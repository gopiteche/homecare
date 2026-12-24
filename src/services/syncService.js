/**
 * Offline work. The phone keeps a queue of changes made without signal and sends them in
 * order. Each change has an opId made on the phone; SyncOp's unique index means a change is
 * applied once, however many times it is resent (the earlier result is returned again).
 *
 * Times: the phone sends its own clock (`deviceNow`) with the batch. The difference from the
 * server clock corrects every time in the batch, and a large difference is flagged.
 *
 * A change the server refuses (e.g. the visit was given to another nurse) is kept as REJECTED
 * with the reason; the phone shows it on the Sync screen and the office is told, so clinical
 * entries are never lost silently. A change that failed for a temporary reason is not
 * recorded, so the phone simply retries it.
 */
import crypto from 'node:crypto';
import { CarePlan, Patient, SyncOp, User, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { AppError } from '../utils/errors.js';
import { addPings, dutyStatus, endDuty, startDuty } from './dutyService.js';
import { checkPhone } from './integrityService.js';
import { bagView, visitKitSuggestion } from './kitService.js';
import { notify } from './notificationService.js';
import { effectiveVitalLimits } from './vitalLimits.js';
import { completeVisit, loadNurseVisit, saveAssessment, saveKit, startVisit } from './visitFlow.js';
import { istDay, istDayStart } from './workforceService.js';
import { addDays } from './scheduleService.js';

const V = VISIT_STATUS;
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o ?? null)).digest('hex');

/**
 * Apply one batch. `schemas` are the route validators (zod) for each op type, passed in by the
 * route so the rules for a field are written once.
 */
export async function applyBatch(req, { deviceId, deviceNow, ops }, schemas, now = new Date()) {
  const user = req.user;
  const clockOffsetMs = deviceNow ? now - new Date(deviceNow) : 0;
  // Clock check once per batch (raises a flag, never refuses).
  await checkPhone(user, { deviceId }, { stage: 'SYNC', clockOffsetMs, now });
  const results = [];
  for (const op of ops) {
    results.push(await applyOne(req, op, { deviceId, clockOffsetMs, now, schemas }));
  }
  return { serverTime: now, clockOffsetMs, results };
}

async function applyOne(req, op, { deviceId, clockOffsetMs, now, schemas }) {
  const user = req.user;
  let claim;
  try {
    claim = await SyncOp.create({ opId: op.opId, userId: user._id, deviceId, type: op.type, entityId: op.visitId, payloadHash: hash(op.payload), deviceAt: op.at });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const prev = await SyncOp.findOne({ userId: user._id, opId: op.opId }).lean();
    if (prev?.status === 'APPLYING') return { opId: op.opId, status: 'RETRY', message: 'Still being saved' };
    return { opId: op.opId, status: prev.status, duplicate: true, ...(prev.result || {}) };
  }
  try {
    const result = await run(req, op, { deviceId, clockOffsetMs, now, schemas });
    await SyncOp.updateOne({ _id: claim._id }, { $set: { status: 'APPLIED', appliedAt: new Date(), result } });
    return { opId: op.opId, status: 'APPLIED', ...result };
  } catch (err) {
    if (err instanceof AppError || err?.name === 'ZodError') {
      const error = err instanceof AppError ? { code: err.code, message: err.message } : { code: 'VALIDATION_ERROR', message: err.issues?.map((i) => i.message).join('; ') || 'Invalid data' };
      // Already done (e.g. the same check-in sent before this queue existed): not an error.
      if (['VISIT_NOT_SCHEDULED'].includes(error.code) && op.type === 'VISIT_START') {
        const v = await Visit.findById(op.visitId).select('status nurseId').lean();
        if (v && String(v.nurseId) === String(user._id) && v.status !== V.SCHEDULED && v.status !== V.CANCELLED && v.status !== V.MISSED) {
          const result = { note: 'Already checked in' };
          await SyncOp.updateOne({ _id: claim._id }, { $set: { status: 'APPLIED', appliedAt: new Date(), result } });
          return { opId: op.opId, status: 'APPLIED', ...result };
        }
      }
      await SyncOp.updateOne({ _id: claim._id }, { $set: { status: 'REJECTED', appliedAt: new Date(), result: { error } } });
      if (['VISIT_START', 'ASSESSMENT', 'VISIT_COMPLETE', 'KIT'].includes(op.type)) tellOffice(user, op).catch(() => {});
      return { opId: op.opId, status: 'REJECTED', error };
    }
    await SyncOp.deleteOne({ _id: claim._id }); // temporary failure: let the phone retry
    return { opId: op.opId, status: 'RETRY', message: 'Could not save now, will retry' };
  }
}

async function tellOffice(user, op) {
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
  const who = [user.name?.first, user.name?.last].filter(Boolean).join(' ');
  for (const a of admins) notify(a._id, { type: 'SYNC_REJECTED', title: 'Offline entry not saved', body: `${who}: an offline visit entry could not be saved. Please check with the nurse.`, data: { visitId: op.visitId ? String(op.visitId) : undefined } }).catch(() => {});
}

async function run(req, op, { deviceId, clockOffsetMs, now, schemas }) {
  const user = req.user;
  const p = op.payload || {};
  const timing = { source: 'OFFLINE', deviceAt: op.at, clockOffsetMs, now };
  switch (op.type) {
    case 'VISIT_START': {
      const body = schemas.start.parse(p);
      const visit = await loadNurseVisit(user, op.visitId);
      const v = await startVisit(req, visit, { ...body, device: { ...(body.device || {}), deviceId } }, timing);
      return { visitStatus: v.status, checkInAt: v.checkIn.at };
    }
    case 'ASSESSMENT': {
      const body = schemas.assessment.parse(p);
      const visit = await loadNurseVisit(user, op.visitId);
      // Vitals keep the time they were taken on the phone (corrected), not the sync time.
      const takenAt = new Date(Math.min(now, new Date(op.at).getTime() + clockOffsetMs));
      const v = await saveAssessment(req, visit, body, { now: takenAt });
      return { visitStatus: v.status };
    }
    case 'KIT': {
      const body = schemas.kit.parse(p);
      const visit = await loadNurseVisit(user, op.visitId);
      const v = await saveKit(req, visit, body.items);
      return { kitOveruse: v.kitOveruse };
    }
    case 'VISIT_COMPLETE': {
      const body = schemas.complete.parse(p);
      const visit = await loadNurseVisit(user, op.visitId);
      const v = await completeVisit(req, visit, { ...body, device: { ...(body.device || {}), deviceId } }, timing);
      return { visitStatus: v.status, checkOutAt: v.checkOut.at };
    }
    case 'DUTY_START': {
      const at = new Date(Math.min(now, new Date(op.at).getTime() + clockOffsetMs));
      const d = await startDuty(user, { deviceId, at });
      return { dutyId: d._id };
    }
    case 'DUTY_END': {
      const at = new Date(Math.min(now, new Date(op.at).getTime() + clockOffsetMs));
      const d = await endDuty(user._id, { at });
      return { ended: !!d };
    }
    case 'PINGS': {
      const body = schemas.pings.parse(p);
      return addPings(user, body.pings, { now, deviceId, clockOffsetMs });
    }
    default:
      throw new AppError(400, 'UNKNOWN_OP', `Unknown change type ${op.type}`);
  }
}

/**
 * What the phone keeps for working offline: today's and tomorrow's visits with the patient
 * details needed to care safely (name, code, address and map pin, allergies, current
 * medicines, vital limits, checklist), kit lists and the nurse's bag.
 * Kept on the phone only until sign-out.
 */
export async function offlineBundle(user, now = new Date()) {
  const today = istDay(now);
  const from = istDayStart(today);
  const to = istDayStart(addDays(today, 2));
  const visits = await Visit.find({ nurseId: user._id, scheduledStart: { $gte: from, $lt: to }, status: { $in: [V.SCHEDULED, V.STARTED, V.COMPLETED] } })
    .sort({ scheduledStart: 1 }).populate('serviceId', 'name').lean();
  const patientIds = [...new Set(visits.map((v) => String(v.patientId)))];
  const patients = await Patient.find({ _id: { $in: patientIds } })
    .select('patientCode name address allergies currentMedications vitalLimits').lean();
  const plans = await CarePlan.find({ patientId: { $in: patientIds }, status: 'ACTIVE' }).select('patientId interventions precautions').lean();
  const [visitRules, tracking, bag, duty] = await Promise.all([getRules('visits'), getRules('tracking'), bagView(user._id), dutyStatus(user._id)]);
  const kits = {};
  for (const v of visits) if (v.status !== V.COMPLETED) kits[String(v._id)] = await visitKitSuggestion(v);
  const limits = new Map();
  for (const p of patients) limits.set(String(p._id), await effectiveVitalLimits(p).catch(() => null));
  return {
    serverTime: now,
    rules: {
      checkInRadiusMeters: visitRules.checkInRadiusMeters, outsideRadiusMode: visitRules.outsideRadiusMode, selfieAtCheckIn: visitRules.selfieAtCheckIn,
      tracking: { enabled: tracking.enabled, pingMinutes: tracking.pingMinutes },
    },
    duty,
    visits: visits.map((v) => ({
      _id: v._id, patientId: v.patientId, scheduledStart: v.scheduledStart, scheduledEnd: v.scheduledEnd, status: v.status,
      service: v.serviceId ? { _id: v.serviceId._id, name: v.serviceId.name } : null, carePlanId: v.carePlanId,
      checkInAt: v.checkIn?.at, checkOutAt: v.checkOut?.at, assessment: v.status === V.STARTED ? v.assessment : undefined, kitUsage: v.kitUsage,
    })),
    patients: patients.map((p) => {
      const plan = plans.find((x) => String(x.patientId) === String(p._id));
      return {
        _id: p._id, patientCode: p.patientCode, name: p.name,
        address: { line1: p.address?.line1, area: p.address?.area, city: p.address?.city, geo: p.address?.geo?.lat ? { lat: p.address.geo.lat, lng: p.address.geo.lng } : null },
        allergies: (p.allergies || []).map((a) => ({ substance: a.substance, severity: a.severity })),
        medications: (p.currentMedications || []).map((m) => ({ name: m.name, dose: m.dose, frequency: m.frequency })),
        vitalLimits: limits.get(String(p._id)),
        checklist: (plan?.interventions || []).map((i) => i.description).filter(Boolean),
        precautions: plan?.precautions || [],
      };
    }),
    kits,
    bag,
  };
}
