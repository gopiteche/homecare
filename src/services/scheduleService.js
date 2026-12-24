/**
 * Scheduling: care plans become visits automatically, and every visit is checked against the
 * nurse's leave, weekly off, shift, other visits and daily limit.
 *
 *  - The planner (generatePlans) makes visits for the next few weeks (Settings → Scheduling).
 *    Each visit has a slot key planId:lineId:day, so running it again never makes a duplicate.
 *  - It only uses the line's preferred nurse, or the patient's primary nurse. If that nurse is
 *    not free, it does not pick someone else by itself: it records a "visit needs a nurse" for the
 *    office, with suggestions (suggestNurses). Replacements stay a human decision.
 *  - When a plan changes (resyncPlan), future visits that no longer match are cancelled and the
 *    new ones made. Visits moved by hand (manualOverride) are left alone.
 * Days and times are India time.
 */
import { Assignment, CarePlan, CareService, Holiday, LeaveRequest, Patient, Shift, User, Visit, VisitNeed } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { AppError, badRequest, conflict, notFound } from '../utils/errors.js';
import { notify } from './notificationService.js';
import { IST_OFFSET_MS, istDay, istDayStart } from './workforceService.js';

const V = VISIT_STATUS;
const LIVE = [V.SCHEDULED, V.STARTED];
const DAY_MS = 86400_000;

export const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** The instant of an IST wall-clock time on an IST day. */
export const atIst = (day, hhmm) => new Date(istDayStart(day).getTime() + toMinutes(hhmm) * 60_000);
const istClock = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Whether a visit lies inside a shift (a shift ending before it starts runs past midnight). */
export function insideShift(shift, start, end) {
  const from = toMinutes(shift.start);
  const to = toMinutes(shift.end);
  const length = to > from ? to - from : to + 1440 - from;
  let offset = toMinutes(istClock(start)) - from;
  if (offset < 0) offset += 1440;
  return offset + (end - start) / 60_000 <= length;
}

export const REASON_TEXT = {
  NO_NURSE_ASSIGNED: 'No nurse is assigned to this patient',
  NURSE_INACTIVE: 'The nurse is not active',
  NURSE_ON_LEAVE: 'The nurse is on approved leave that day',
  NURSE_WEEKLY_OFF: 'It is the nurse’s weekly off',
  OUTSIDE_SHIFT: 'The visit is outside the nurse’s shift',
  NURSE_BUSY: 'The nurse has another visit at that time',
  NURSE_FULL: 'The nurse already has the most visits allowed that day',
};
/** Hard reasons can never be overridden; soft ones can, after the admin confirms. */
const SOFT = new Set(['NURSE_WEEKLY_OFF', 'OUTSIDE_SHIFT', 'NURSE_FULL']);
export const isSoftReason = (r) => SOFT.has(r);

/** Rules, holidays and shifts loaded once for a batch of checks. */
export async function loadContext() {
  const [scheduling, leave, shifts] = await Promise.all([getRules('scheduling'), getRules('leave'), Shift.find().lean()]);
  return { scheduling, leave, shifts: new Map(shifts.map((s) => [String(s._id), s])) };
}

/**
 * Is this nurse free for [start, end)? Returns { ok: true } or { ok: false, reason, message, soft }.
 * `nurse` may be a user document (preloaded) or an id.
 */
export async function checkNurse(nurse, start, end, { excludeVisitId, ctx } = {}) {
  const c = ctx || (await loadContext());
  const n = nurse?._id && nurse.role ? nurse : await User.findById(nurse).select('role status name work').lean();
  const fail = (reason) => ({ ok: false, reason, message: REASON_TEXT[reason], soft: SOFT.has(reason) });
  if (!n || n.role !== ROLES.NURSE || n.status !== ACCOUNT_STATUS.ACTIVE) return fail('NURSE_INACTIVE');
  if (n.work?.exitDate && new Date(n.work.exitDate) <= start) return fail('NURSE_INACTIVE');
  const day = istDay(start);
  const dayDate = new Date(`${day}T00:00:00Z`);
  if (await LeaveRequest.exists({ nurseId: n._id, status: 'APPROVED', startDate: { $lte: dayDate }, endDate: { $gte: dayDate } })) return fail('NURSE_ON_LEAVE');
  const notThis = excludeVisitId ? { _id: { $ne: excludeVisitId } } : {};
  if (await Visit.exists({ nurseId: n._id, status: { $in: LIVE }, scheduledStart: { $lt: end }, scheduledEnd: { $gt: start }, ...notThis })) return fail('NURSE_BUSY');
  const weeklyOff = n.work?.weeklyOff?.length ? n.work.weeklyOff : c.leave.weeklyOff || [];
  if (weeklyOff.includes(weekdayOf(day))) return fail('NURSE_WEEKLY_OFF');
  const shift = n.work?.shiftId && c.shifts.get(String(n.work.shiftId));
  if (c.scheduling.keepInsideShift && shift?.active && !insideShift(shift, start, end)) return fail('OUTSIDE_SHIFT');
  const max = n.work?.maxVisitsPerDay || c.scheduling.maxVisitsPerDay;
  const dayStart = istDayStart(day);
  const load = await Visit.countDocuments({ nurseId: n._id, status: { $in: [...LIVE, V.COMPLETED] }, scheduledStart: { $gte: dayStart, $lt: new Date(dayStart.getTime() + DAY_MS) }, ...notThis });
  if (load >= max) return fail('NURSE_FULL');
  return { ok: true };
}

/** Throw the right error for a failed check, unless a soft reason was confirmed with force. */
export function assertFree(check, force) {
  if (check.ok || (check.soft && force)) return;
  if (check.soft) throw new AppError(409, 'NURSE_SOFT_CONFLICT', `${check.message}. Confirm to schedule anyway.`, { reason: check.reason });
  throw new AppError(409, check.reason === 'NURSE_ON_LEAVE' ? 'NURSE_ON_LEAVE' : 'SCHEDULE_CONFLICT', check.message, { reason: check.reason });
}

const lineSig = (item, minutes) => [item.time, minutes, item.nurseId || '', item.serviceId || ''].join('|');
const lineMinutes = (item, services) => item.durationMinutes || services.get(String(item.serviceId))?.defaultDurationMinutes || 60;

/** Days of the planning window, today first. */
function windowDays(now, weeks) {
  const first = istDay(now);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(first, i));
}

const planCovers = (plan, day) => (!plan.startDate || day >= istDay(plan.startDate)) && (!plan.endDate || day <= istDay(plan.endDate));

/**
 * Make missing care-plan visits for the planning window. Safe to run any number of times.
 * Returns { created, needs }.
 */
export async function generatePlans({ planIds, now = new Date() } = {}) {
  const ctx = await loadContext();
  const days = windowDays(now, ctx.scheduling.generateWeeksAhead);
  const from = istDayStart(days[0]);
  const to = istDayStart(addDays(days[days.length - 1], 1));
  const plans = await CarePlan.find({ status: 'ACTIVE', 'schedule.0': { $exists: true }, ...(planIds && { _id: { $in: planIds } }) }).lean();
  if (!plans.length) return { created: 0, needs: 0 };

  const [holidayRows, existingVisits, existingNeeds, services] = await Promise.all([
    ctx.scheduling.skipHolidays ? Holiday.find({ date: { $gte: days[0], $lte: days[days.length - 1] } }).select('date').lean() : [],
    Visit.find({ carePlanId: { $in: plans.map((p) => p._id) }, slotKey: { $type: 'string' } }).select('slotKey').lean(),
    VisitNeed.find({ carePlanId: { $in: plans.map((p) => p._id) }, slotKey: { $type: 'string' } }).select('slotKey').lean(),
    CareService.find().select('defaultDurationMinutes').lean(),
  ]);
  const holidays = new Set(holidayRows.map((h) => h.date));
  const taken = new Set([...existingVisits, ...existingNeeds].map((r) => r.slotKey));
  const serviceMap = new Map(services.map((s) => [String(s._id), s]));
  const nurseCache = new Map();
  const nurseDoc = async (id) => {
    const k = String(id);
    if (!nurseCache.has(k)) nurseCache.set(k, await User.findById(id).select('role status name work').lean());
    return nurseCache.get(k);
  };

  let created = 0;
  let needs = 0;
  const perNurse = new Map();
  for (const plan of plans) {
    const patient = await Patient.findById(plan.patientId).select('status').lean();
    if (!patient || patient.status !== 'ACTIVE') continue;
    const assigned = await Assignment.find({ patientId: plan.patientId, active: true }).sort({ isPrimary: -1, startDate: 1 }).select('nurseId').lean();
    const assignedIds = new Set(assigned.map((a) => String(a.nurseId)));
    for (const item of plan.schedule || []) {
      if (item.active === false || !item.time || !item.daysOfWeek?.length) continue;
      const minutes = lineMinutes(item, serviceMap);
      const sig = lineSig(item, minutes);
      const nurseId = item.nurseId ? (assignedIds.has(String(item.nurseId)) ? item.nurseId : null) : assigned[0]?.nurseId || null;
      for (const day of days) {
        if (!planCovers(plan, day) || !item.daysOfWeek.includes(weekdayOf(day)) || holidays.has(day)) continue;
        const slotKey = `${plan._id}:${item._id}:${day}`;
        if (taken.has(slotKey)) continue;
        const start = atIst(day, item.time);
        if (start <= now || start < from || start >= to) continue;
        const end = new Date(start.getTime() + minutes * 60_000);
        const base = { patientId: plan.patientId, carePlanId: plan._id, serviceId: item.serviceId, slotKey, slotSig: sig, scheduledStart: start, scheduledEnd: end };
        const check = nurseId ? await checkNurse(await nurseDoc(nurseId), start, end, { ctx }) : { ok: false, reason: 'NO_NURSE_ASSIGNED' };
        try {
          if (check.ok) {
            await Visit.create({ ...base, nurseId, source: 'CARE_PLAN' });
            created += 1;
            perNurse.set(String(nurseId), (perNurse.get(String(nurseId)) || 0) + 1);
          } else {
            await VisitNeed.create({ ...base, skills: item.skills || [], preferredNurseId: nurseId || item.nurseId, reason: check.reason });
            needs += 1;
          }
          taken.add(slotKey);
        } catch (err) {
          if (err?.code !== 11000) throw err; // another run made it first
        }
      }
    }
  }

  // Short messages only: counts, no patient details.
  for (const [nurse, count] of perNurse) {
    notify(nurse, { type: 'VISITS_PLANNED', title: 'New visits on your schedule', body: `${count} visit${count === 1 ? '' : 's'} added from care plans.`, push: count > 0 }).catch(() => {});
  }
  // Automatic mode (Rules → Scheduling): give what it can to a free nurse in the care team first.
  let autoFilled = 0;
  if (needs) {
    const { autoFillOpen } = await import('./replacementService.js');
    autoFilled = (await autoFillOpen()).filled;
  }
  const left = needs - autoFilled;
  if (left > 0) {
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
    for (const a of admins) notify(a._id, { type: 'VISIT_NEEDS_NURSE', title: 'Visits need a nurse', body: `${left} care-plan visit${left === 1 ? '' : 's'} could not be given to the usual nurse. Open Schedule to choose.` }).catch(() => {});
  }
  return { created, needs, autoFilled };
}

/**
 * A care plan changed: cancel its future planner visits (and open needs) that no longer match a
 * plan line, then make what is missing. Visits moved by hand are kept.
 */
export async function resyncPlan(planId, { userId, now = new Date() } = {}) {
  const plan = await CarePlan.findById(planId).lean();
  if (!plan) return { cancelled: 0, created: 0, needs: 0 };
  const ctx = await loadContext();
  const services = new Map((await CareService.find().select('defaultDurationMinutes').lean()).map((s) => [String(s._id), s]));
  const lines = new Map();
  if (plan.status === 'ACTIVE') {
    for (const item of plan.schedule || []) {
      if (item.active === false || !item.time || !item.daysOfWeek?.length) continue;
      lines.set(String(item._id), { sig: lineSig(item, lineMinutes(item, services)), days: new Set(item.daysOfWeek) });
    }
  }
  const holidays = ctx.scheduling.skipHolidays ? new Set((await Holiday.find({ date: { $gte: istDay(now) } }).select('date').lean()).map((h) => h.date)) : new Set();
  const stillWanted = (row) => {
    const [, lineId, day] = row.slotKey.split(':');
    const line = lines.get(lineId);
    return !!line && line.sig === row.slotSig && line.days.has(weekdayOf(day)) && planCovers(plan, day) && !holidays.has(day);
  };

  const future = { carePlanId: plan._id, scheduledStart: { $gt: now }, slotKey: { $type: 'string' } };
  const visits = await Visit.find({ ...future, source: 'CARE_PLAN', status: V.SCHEDULED, manualOverride: { $ne: true } }).select('slotKey slotSig nurseId').lean();
  const dropVisits = visits.filter((v) => !stillWanted(v));
  if (dropVisits.length) {
    await Visit.updateMany(
      { _id: { $in: dropVisits.map((v) => v._id) }, status: V.SCHEDULED },
      { $set: { status: V.CANCELLED, cancellation: { reason: 'Care plan changed', by: userId, at: now } }, $unset: { slotKey: 1 } },
    );
    const byNurse = dropVisits.reduce((m, v) => m.set(String(v.nurseId), (m.get(String(v.nurseId)) || 0) + 1), new Map());
    for (const [nurse, count] of byNurse) notify(nurse, { type: 'VISITS_CANCELLED', title: 'Visits removed from your schedule', body: `${count} visit${count === 1 ? '' : 's'} removed after a care plan change.` }).catch(() => {});
  }
  const needs = await VisitNeed.find({ ...future, status: 'OPEN' }).select('slotKey slotSig').lean();
  const dropNeeds = needs.filter((n) => !stillWanted(n));
  if (dropNeeds.length) {
    await VisitNeed.updateMany({ _id: { $in: dropNeeds.map((n) => n._id) } }, { $set: { status: 'CANCELLED', decidedBy: userId, decidedAt: now, note: 'Care plan changed' }, $unset: { slotKey: 1 } });
  }
  const made = plan.status === 'ACTIVE' ? await generatePlans({ planIds: [plan._id], now }) : { created: 0, needs: 0 };
  return { cancelled: dropVisits.length, cancelledNeeds: dropNeeds.length, ...made };
}

const km = (a, b) => {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(b.lat)) return null;
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

/**
 * Nurses ranked for a visit: free nurses first, then by a simple score with the reasons shown,
 * so the admin can see why. Score: already caring for the patient, skills, distance, workload.
 */
export async function suggestNurses({ patientId, start, end, skills = [], excludeVisitId, limit = 6 }) {
  const ctx = await loadContext();
  const [patient, nurses, assigned] = await Promise.all([
    Patient.findById(patientId).select('address.geo').lean(),
    User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('role status name employeeId work professional.languages').lean(),
    Assignment.find({ patientId, active: true }).select('nurseId isPrimary').lean(),
  ]);
  const assignedMap = new Map(assigned.map((a) => [String(a.nurseId), a]));
  const dayStart = istDayStart(istDay(start));
  const out = [];
  for (const n of nurses) {
    const check = await checkNurse(n, start, end, { ctx, excludeVisitId });
    const reasons = [];
    let score = 0;
    const a = assignedMap.get(String(n._id));
    if (a) { score += a.isPrimary ? 40 : 30; reasons.push(a.isPrimary ? 'Primary nurse for this patient' : 'Already in this patient’s care team'); } else reasons.push('Not in this patient’s care team');
    if (skills.length) {
      const have = skills.filter((s) => (n.work?.skills || []).includes(s));
      score += Math.round((have.length / skills.length) * 20);
      reasons.push(have.length === skills.length ? 'Has the skills needed' : `Has ${have.length} of ${skills.length} skills needed`);
    }
    const distance = km(n.work?.homeGeo, patient?.address?.geo);
    if (distance !== null) { score += Math.max(0, Math.round(20 - distance)); reasons.push(`${distance.toFixed(1)} km from home`); }
    const load = await Visit.countDocuments({ nurseId: n._id, status: { $in: [...LIVE, V.COMPLETED] }, scheduledStart: { $gte: dayStart, $lt: new Date(dayStart.getTime() + DAY_MS) } });
    score -= load * 3;
    reasons.push(`${load} visit${load === 1 ? '' : 's'} that day`);
    out.push({ nurse: { _id: n._id, name: n.name, employeeId: n.employeeId }, available: check.ok, unavailableReason: check.ok ? undefined : check.message, soft: check.soft || false, assigned: !!a, score, reasons });
  }
  return out.sort((x, y) => Number(y.available) - Number(x.available) || y.score - x.score).slice(0, limit);
}

/** Give an open need to a nurse. alsoAssign adds the nurse to the patient's care team first. */
export async function fillNeed(needId, nurseId, { userId, alsoAssign = false, force = false } = {}) {
  const need = await VisitNeed.findById(needId);
  if (!need) throw notFound('Visit need not found');
  if (need.status !== 'OPEN') throw conflict('This visit has already been handled');
  const isAssigned = await Assignment.exists({ patientId: need.patientId, nurseId, active: true });
  if (!isAssigned && !alsoAssign) throw badRequest('This nurse is not in the patient’s care team. Tick “add to care team” to assign them.', undefined, 'NOT_ASSIGNED');
  assertFree(await checkNurse(nurseId, need.scheduledStart, need.scheduledEnd, { excludeVisitId: need.replacesVisitId }), force);
  if (!isAssigned) await Assignment.create({ patientId: need.patientId, nurseId, isPrimary: false, assignedBy: userId, reason: need.replacesVisitId ? 'Covering for a nurse who is away' : 'Covering a care-plan visit' });
  if (need.replacesVisitId) {
    // Replacement: move the same visit to the new nurse.
    const moved = await Visit.findOneAndUpdate(
      { _id: need.replacesVisitId, status: V.SCHEDULED },
      { $set: { nurseId, source: 'REPLACEMENT', manualOverride: true } },
      { returnDocument: 'after' },
    );
    if (!moved) {
      need.status = 'CANCELLED';
      need.note = 'The visit is no longer scheduled';
      await need.save();
      throw conflict('This visit is no longer scheduled', 'VISIT_GONE');
    }
    need.status = 'FILLED';
    need.visitId = moved._id;
    need.decidedBy = userId;
    need.decidedAt = new Date();
    await need.save();
    notify(nurseId, { type: 'VISIT_ASSIGNED', title: 'New visit scheduled', body: '1 visit added to your schedule', data: { visitId: String(moved._id) } }).catch(() => {});
    return { need, visit: moved };
  }
  const visit = await Visit.create({
    patientId: need.patientId, nurseId, serviceId: need.serviceId, carePlanId: need.carePlanId, scheduledStart: need.scheduledStart, scheduledEnd: need.scheduledEnd,
    source: need.preferredNurseId && String(need.preferredNurseId) !== String(nurseId) ? 'REPLACEMENT' : 'CARE_PLAN',
    slotKey: need.slotKey, slotSig: need.slotSig, manualOverride: true, createdBy: userId,
  });
  need.status = 'FILLED';
  need.visitId = visit._id;
  need.decidedBy = userId;
  need.decidedAt = new Date();
  await need.save();
  notify(nurseId, { type: 'VISIT_ASSIGNED', title: 'New visit scheduled', body: '1 visit added to your schedule', data: { visitId: String(visit._id) } }).catch(() => {});
  return { need, visit };
}
