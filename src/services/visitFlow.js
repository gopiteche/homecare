/**
 * The nurse's visit steps, shared by the live routes (routes/visits.js) and the offline sync
 * (services/syncService.js), so both apply exactly the same rules.
 *
 *   start    → check-in: patient identity, distance from the map pin, optional selfie, phone checks
 *   assess   → case sheet (checklist, vitals, medicines, notes)
 *   kit      → medical kit used (stock moves at check-out)
 *   complete → check-out: distance, summary confirmed by the nurse, kit posted
 *
 * Live (`source: 'ONLINE'`): times are server time; a check-in too far away is refused or
 * needs a reason (Rules → Visits). Offline (`source: 'OFFLINE'`): the phone's time is used,
 * corrected by the clock difference measured at sync, and nothing already done in the home is
 * refused for distance: it is flagged for the office instead.
 */
import { Assignment, CarePlan, FileObject, Patient, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ROLES, VISIT_STATUS } from '../utils/constants.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { audit } from './auditService.js';
import { notifyPatientSide } from './automationService.js';
import { checkVisitVitals } from './healthAlertService.js';
import { checkPhone, raiseFlag } from './integrityService.js';
import { postVisitUsage, usageLines } from './kitService.js';

const V = VISIT_STATUS;

/** May this patient's visit summaries be shown to the patient and family? */
export async function summaryShareAllowed(patientId) {
  const p = await Patient.findById(patientId).select('privacy consents');
  if (!p || p.privacy?.shareSummariesWithCaregivers === false) return false;
  const family = (p.consents || []).filter((c) => c.type === 'DATA_SHARING_FAMILY');
  return !family.length || p.hasConsent('DATA_SHARING_FAMILY');
}

/** Load a visit the user may act on as its nurse (assignment re-checked on every write). */
export async function loadNurseVisit(user, visitId) {
  const visit = await Visit.findById(visitId);
  if (!visit) throw notFound('Visit not found');
  if (user.role !== ROLES.NURSE || !visit.nurseId.equals(user._id)) throw forbidden('This visit is not assigned to you');
  if (!(await Assignment.exists({ nurseId: user._id, patientId: visit.patientId, active: true }))) {
    throw forbidden('You are no longer assigned to this patient');
  }
  return visit;
}

export function distanceMeters(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

/**
 * Distance check for check-in/out. Returns { distance, outside }. Throws for a live check-in
 * that is too far when the rules say so (BLOCK), or when a reason is needed and missing.
 */
async function placeCheck(patientId, geo, { source, outsideReason }) {
  const rules = await getRules('visits');
  const patient = await Patient.findById(patientId).select('address.geo');
  if (!patient) throw notFound('Patient not found');
  const target = patient.address?.geo;
  if (!target || !Number.isFinite(target.lat) || !Number.isFinite(target.lng)) {
    if (source === 'OFFLINE') return { distance: null, outside: true, noPin: true, radius: rules.checkInRadiusMeters };
    throw new AppError(409, 'PATIENT_LOCATION_MISSING', 'Patient address coordinates are missing. Ask an administrator to add them before check-in or check-out.');
  }
  const distance = distanceMeters(target, geo);
  const outside = distance > rules.checkInRadiusMeters;
  if (outside && source === 'ONLINE') {
    if (rules.outsideRadiusMode === 'BLOCK') {
      throw new AppError(403, 'OUTSIDE_PATIENT_LOCATION', `You must be within ${rules.checkInRadiusMeters} metres of the patient to check in or out.`, [{ distanceMeters: distance, radius: rules.checkInRadiusMeters }]);
    }
    if (!outsideReason?.trim()) {
      throw new AppError(403, 'OUTSIDE_NEEDS_REASON', `You are ${distance} m from the patient’s map pin (limit ${rules.checkInRadiusMeters} m). Give a reason to continue.`, [{ distanceMeters: distance, radius: rules.checkInRadiusMeters }]);
    }
  }
  return { distance, outside, radius: rules.checkInRadiusMeters };
}

/** Offline time → server time, kept inside sensible bounds. */
function stampTime({ source, deviceAt, clockOffsetMs, now, notBefore }) {
  if (source !== 'OFFLINE' || !deviceAt) return now;
  let t = new Date(new Date(deviceAt).getTime() + (clockOffsetMs || 0));
  if (t > now) t = now;
  if (notBefore && t < notBefore) t = notBefore;
  return t;
}

async function lateSyncCheck(user, { source, deviceAt, clockOffsetMs, now, visitId, stage, deviceId }) {
  if (source !== 'OFFLINE' || !deviceAt) return [];
  const { offlineMaxHours } = await getRules('visits');
  const age = now - (new Date(deviceAt).getTime() + (clockOffsetMs || 0));
  if (age > offlineMaxHours * 3600_000) {
    await raiseFlag('LATE_SYNC', { userId: user._id, deviceId, visitId, stage, evidence: { hoursLate: Math.round(age / 360_000) / 10 } });
    return ['LATE_SYNC'];
  }
  return [];
}

/** Checklist for the visit: the care plan's interventions, ticked by the nurse. */
async function checklistFor(visit) {
  const plan = visit.carePlanId
    ? await CarePlan.findById(visit.carePlanId).select('interventions').lean()
    : await CarePlan.findOne({ patientId: visit.patientId, status: 'ACTIVE' }).sort({ createdAt: -1 }).select('interventions').lean();
  return (plan?.interventions || []).map((i) => (typeof i === 'string' ? i : i.name || i.title || i.description)).filter(Boolean).slice(0, 30)
    .map((name) => ({ name: String(name).slice(0, 100), done: false }));
}

/**
 * Check in. `input`: { patientVerified, verificationMethod, geo, outsideReason, selfieFileId,
 * selfiePending, device: { deviceId, mocked, rooted, emulator, deviceTime } }.
 */
export async function startVisit(req, visit, input, { source = 'ONLINE', deviceAt, clockOffsetMs, now = new Date() } = {}) {
  const user = req.user;
  if (visit.status !== V.SCHEDULED) throw conflict(`Visit is already ${visit.status.toLowerCase()}`, 'VISIT_NOT_SCHEDULED');
  // Only a visit started in the last day blocks a new one (an old forgotten one is closed at the day close).
  const other = await Visit.exists({ nurseId: user._id, status: V.STARTED, _id: { $ne: visit._id }, 'checkIn.at': { $gte: new Date(now - 24 * 3600_000) } });
  if (other && source === 'ONLINE') throw conflict('Complete your current visit before starting another', 'VISIT_IN_PROGRESS');

  const rules = await getRules('visits');
  if (source === 'ONLINE' && rules.selfieAtCheckIn === 'REQUIRED' && !input.selfieFileId) {
    throw new AppError(400, 'SELFIE_REQUIRED', 'Take a selfie to check in.');
  }
  if (input.selfieFileId && !(await FileObject.exists({ _id: input.selfieFileId, uploadedBy: user._id, category: 'SELFIE', visitId: visit._id }))) {
    throw badRequest('Selfie not found');
  }
  const place = await placeCheck(visit.patientId, input.geo, { source, outsideReason: input.outsideReason });
  const at = stampTime({ source, deviceAt, clockOffsetMs, now, notBefore: new Date(visit.scheduledStart.getTime() - 12 * 3600_000) });
  const deviceId = input.device?.deviceId;
  const flags = await checkPhone(user, input.device, { visitId: visit._id, stage: 'CHECK_IN', geo: input.geo, clockOffsetMs, now });
  if (place.outside) {
    await raiseFlag('OUTSIDE_GEOFENCE', { userId: user._id, deviceId, visitId: visit._id, stage: 'CHECK_IN', evidence: { distanceMeters: place.distance, radius: place.radius, accuracy: input.geo.accuracy, reason: input.outsideReason?.slice(0, 300), offline: source === 'OFFLINE', noPin: place.noPin || undefined } });
    flags.push('OUTSIDE_GEOFENCE');
  }
  if (input.geo.accuracy > place.radius) {
    await raiseFlag('LOW_ACCURACY', { userId: user._id, deviceId, visitId: visit._id, stage: 'CHECK_IN', evidence: { accuracy: Math.round(input.geo.accuracy), radius: place.radius } });
    flags.push('LOW_ACCURACY');
  }
  flags.push(...(await lateSyncCheck(user, { source, deviceAt, clockOffsetMs, now, visitId: visit._id, stage: 'CHECK_IN', deviceId })));

  const activities = await checklistFor(visit);
  const updated = await Visit.findOneAndUpdate(
    { _id: visit._id, status: V.SCHEDULED },
    {
      status: V.STARTED,
      checkIn: {
        at, geo: { lat: input.geo.lat, lng: input.geo.lng, accuracy: input.geo.accuracy }, distanceMeters: place.distance ?? undefined,
        outsideReason: place.outside ? input.outsideReason?.slice(0, 300) : undefined, selfieFileId: input.selfieFileId,
        source, deviceAt: source === 'OFFLINE' ? deviceAt : undefined, deviceId, flags,
      },
      verification: { patientVerified: true, method: input.verificationMethod, verifiedAt: at },
      assessment: { isDraft: true, activities, updatedAt: now, updatedBy: user._id },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw conflict('Visit state changed, refresh and try again');
  await audit(req, 'VISIT_START', 'Visit', visit._id, undefined, { method: input.verificationMethod, distanceMeters: place.distance, locationAccuracy: input.geo.accuracy, source, flags });
  notifyPatientSide(updated, 'arrived').catch(() => {});
  return updated;
}

/** Selfie uploaded after an offline check-in: attach it if the check-in has none. */
export async function attachSelfie(visitId, fileId) {
  await Visit.updateOne({ _id: visitId, 'checkIn.at': { $ne: null }, 'checkIn.selfieFileId': null }, { $set: { 'checkIn.selfieFileId': fileId } });
}

/** Save the case sheet (draft or final). Allowed only while the visit is in progress. */
export async function saveAssessment(req, visit, body, { now = new Date() } = {}) {
  if (visit.status !== V.STARTED) throw conflict('Assessment can only be edited during an active visit', 'VISIT_NOT_STARTED');
  const prev = visit.assessment?.toObject?.() || {};
  visit.assessment = {
    ...prev,
    ...body,
    vitals: body.vitals ? { ...body.vitals, recordedAt: body.vitals.recordedAt || now } : prev.vitals,
    updatedAt: now,
    updatedBy: req.user._id,
  };
  await visit.save();
  await audit(req, body.isDraft ? 'ASSESSMENT_DRAFT_SAVE' : 'ASSESSMENT_SAVE', 'Visit', visit._id, { fields: Object.keys(body) });
  // Readings outside the patient's limits: admins (and the doctor) are told. Never blocks saving.
  if (body.vitals || body.vitalsLog) await checkVisitVitals(visit).catch(() => null);
  return visit;
}

/** Kit used: replaces the visit's draft list. */
export async function saveKit(req, visit, items) {
  if (visit.status !== V.STARTED) throw conflict('Kit use can only be changed during an active visit', 'VISIT_NOT_STARTED');
  const { kitUsage, kitOveruse } = await usageLines(visit, items);
  visit.kitUsage = kitUsage;
  visit.kitOveruse = kitOveruse;
  await visit.save();
  await audit(req, 'VISIT_KIT_SAVE', 'Visit', visit._id, undefined, { lines: kitUsage.length, overuse: kitOveruse });
  return visit;
}

/** Check out. `input`: { summary, shareSummaryWithPatient, geo, outsideReason, device }. */
export async function completeVisit(req, visit, input, { source = 'ONLINE', deviceAt, clockOffsetMs, now = new Date() } = {}) {
  const user = req.user;
  if (visit.status !== V.STARTED) throw conflict('Only an in-progress visit can be completed', 'VISIT_NOT_STARTED');
  if (!visit.assessment?.vitals && !visit.assessment?.observations) throw badRequest('Record vitals or observations before checking out');
  const place = await placeCheck(visit.patientId, input.geo, { source, outsideReason: input.outsideReason });
  const at = stampTime({ source, deviceAt, clockOffsetMs, now, notBefore: visit.checkIn.at });
  const deviceId = input.device?.deviceId;
  const flags = await checkPhone(user, input.device, { visitId: visit._id, stage: 'CHECK_OUT', geo: input.geo, clockOffsetMs, now });
  if (place.outside) {
    await raiseFlag('OUTSIDE_GEOFENCE', { userId: user._id, deviceId, visitId: visit._id, stage: 'CHECK_OUT', evidence: { distanceMeters: place.distance, radius: place.radius, accuracy: input.geo.accuracy, reason: input.outsideReason?.slice(0, 300), offline: source === 'OFFLINE', noPin: place.noPin || undefined } });
    flags.push('OUTSIDE_GEOFENCE');
  }
  if (input.geo.accuracy > place.radius) {
    await raiseFlag('LOW_ACCURACY', { userId: user._id, deviceId, visitId: visit._id, stage: 'CHECK_OUT', evidence: { accuracy: Math.round(input.geo.accuracy), radius: place.radius } });
    flags.push('LOW_ACCURACY');
  }
  flags.push(...(await lateSyncCheck(user, { source, deviceAt, clockOffsetMs, now, visitId: visit._id, stage: 'CHECK_OUT', deviceId })));

  visit.status = V.COMPLETED;
  visit.checkOut = {
    at, geo: { lat: input.geo.lat, lng: input.geo.lng, accuracy: input.geo.accuracy }, distanceMeters: place.distance ?? undefined,
    outsideReason: place.outside ? input.outsideReason?.slice(0, 300) : undefined, source, deviceAt: source === 'OFFLINE' ? deviceAt : undefined, deviceId, flags,
  };
  visit.summary = input.summary;
  // Shared with the patient and family only when the patient allows it (privacy setting and no
  // refusal of family sharing on record). The nurse's choice cannot override that.
  visit.summaryApproved = !!input.shareSummaryWithPatient && (await summaryShareAllowed(visit.patientId));
  visit.assessment.isDraft = false;
  await visit.save();
  const kitMoves = await postVisitUsage(visit._id, user._id);
  await audit(req, 'VISIT_COMPLETE', 'Visit', visit._id, undefined, { minutes: Math.round((at - visit.checkIn.at) / 60000), distanceMeters: place.distance, locationAccuracy: input.geo.accuracy, source, flags, kitMoves });
  notifyPatientSide(visit, 'completed').catch(() => {});
  return visit;
}
