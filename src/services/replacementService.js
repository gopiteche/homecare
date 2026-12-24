/**
 * Replacements and automatic assignment.
 *
 *  - When leave is approved, or the office says a nurse is away ("Joseph is sick today"), each of
 *    that nurse's scheduled visits in those days becomes a "visit needs a nurse" that points at
 *    the visit (replacesVisitId). Filling it moves the same visit to the new nurse, so the
 *    patient's schedule, slot key and history stay as they were.
 *  - Rules → Scheduling → assignMode:
 *      SUGGEST (default): the office sees one card and can tap "Use suggestions".
 *      AUTO: the best free nurse who is already in the patient's care team is given the visit at
 *            once. Nobody is added to a care team automatically (that would open the patient's
 *            record to a new nurse); such visits stay with the office.
 */
import { LeaveRequest, User, Visit, VisitNeed } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { badRequest, notFound } from '../utils/errors.js';
import { notify } from './notificationService.js';
import { fillNeed, suggestNurses } from './scheduleService.js';
import { IST_OFFSET_MS, istDayStart } from './workforceService.js';

const DAY_MS = 86400_000;
const istHour = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).getUTCHours();

/** The best free nurse in the care team for a need, or null (with the reason). */
export async function bestNurseFor(need) {
  const list = await suggestNurses({
    patientId: need.patientId, start: need.scheduledStart, end: need.scheduledEnd, skills: need.skills || [],
    excludeVisitId: need.replacesVisitId, limit: 20,
  });
  const away = need.awayNurseId ? String(need.awayNurseId) : null;
  const pick = list.find((s) => s.available && s.assigned && String(s.nurse._id) !== away);
  if (pick) return { pick };
  const outsideTeam = list.find((s) => s.available && String(s.nurse._id) !== away);
  return { pick: null, reason: outsideTeam ? 'Only nurses outside the care team are free' : 'No nurse is free at that time' };
}

/** Fill one need with the best nurse in the care team. Returns { ok, nurse?, reason? }. */
export async function autoFill(needId, { userId, auto = true } = {}) {
  const need = await VisitNeed.findById(needId).lean();
  if (!need || need.status !== 'OPEN') return { ok: false, reason: 'Already handled' };
  const { pick, reason } = await bestNurseFor(need);
  if (!pick) return { ok: false, reason };
  try {
    await fillNeed(need._id, pick.nurse._id, { userId });
    if (auto) await VisitNeed.updateOne({ _id: need._id }, { $set: { autoFilled: true } });
    return { ok: true, nurse: pick.nurse };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * Open a replacement need for each scheduled visit of `nurseId` between two IST days.
 * halfDay 'AM' / 'PM' (one-day leave) covers only visits before / after 1 pm.
 * Returns { needs, autoFilled, left }.
 */
export async function coverNurse({ nurseId, startDay, endDay, halfDay, reason = 'NURSE_ON_LEAVE', leaveId, userId, note }) {
  if (!startDay || !endDay || endDay < startDay) throw badRequest('Choose the days to cover');
  const from = istDayStart(startDay);
  const to = new Date(istDayStart(endDay).getTime() + DAY_MS);
  const visits = await Visit.find({ nurseId, status: VISIT_STATUS.SCHEDULED, scheduledStart: { $gte: new Date(Math.max(from, Date.now())), $lt: to } })
    .select('patientId serviceId carePlanId scheduledStart scheduledEnd').lean();
  const chosen = visits.filter((v) => !halfDay || (halfDay === 'AM' ? istHour(v.scheduledStart) < 13 : istHour(v.scheduledStart) >= 13));
  const ids = [];
  for (const v of chosen) {
    try {
      const need = await VisitNeed.create({
        patientId: v.patientId, carePlanId: v.carePlanId, serviceId: v.serviceId, scheduledStart: v.scheduledStart, scheduledEnd: v.scheduledEnd,
        preferredNurseId: nurseId, awayNurseId: nurseId, reason, replacesVisitId: v._id, leaveId, note,
      });
      ids.push(need._id);
    } catch (err) {
      if (err?.code !== 11000) throw err; // already open for this visit
    }
  }
  let autoFilled = 0;
  const { assignMode } = await getRules('scheduling');
  if (assignMode === 'AUTO') {
    for (const id of ids) if ((await autoFill(id, { userId })).ok) autoFilled += 1;
  }
  const left = ids.length - autoFilled;
  if (left) {
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
    for (const a of admins) {
      notify(a._id, { type: 'REPLACEMENTS_NEEDED', title: 'Visits need another nurse', body: `${left} visit${left === 1 ? '' : 's'} need a replacement nurse. Open Needs attention to use the suggestions.` }).catch(() => {});
    }
  }
  return { needs: ids.length, autoFilled, left, needIds: ids };
}

/** After leave is approved: cover its visits. */
export async function coverLeave(leaveOrId, { userId } = {}) {
  const leave = leaveOrId?._id && leaveOrId.startDate ? leaveOrId : await LeaveRequest.findById(leaveOrId).lean();
  if (!leave || leave.status !== 'APPROVED') return { needs: 0, autoFilled: 0, left: 0 };
  const day = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const nurseId = leave.nurseId?._id || leave.nurseId;
  return coverNurse({ nurseId, startDay: day(leave.startDate), endDay: day(leave.endDate), halfDay: leave.halfDay, leaveId: leave._id, userId, reason: 'NURSE_ON_LEAVE' });
}

/** "Use suggestions": fill each open need with the best nurse in its care team. */
export async function applySuggestions(needIds, { userId }) {
  const results = [];
  for (const id of needIds) {
    const r = await autoFill(id, { userId, auto: false });
    results.push({ needId: id, ...r, nurse: r.nurse ? { _id: r.nurse._id, name: r.nurse.name } : undefined });
  }
  return { filled: results.filter((r) => r.ok).length, results };
}

/** Planner needs in AUTO mode (called after the planner makes new needs). */
export async function autoFillOpen({ userId, limit = 200 } = {}) {
  const { assignMode } = await getRules('scheduling');
  if (assignMode !== 'AUTO') return { filled: 0 };
  const open = await VisitNeed.find({ status: 'OPEN', scheduledStart: { $gt: new Date() }, autoTried: { $ne: true } }).select('_id').limit(limit).lean();
  let filled = 0;
  for (const n of open) {
    if ((await autoFill(n._id, { userId })).ok) filled += 1;
    else await VisitNeed.updateOne({ _id: n._id }, { $set: { autoTried: true } });
  }
  return { filled };
}

/** Find an active nurse by spoken name ("joseph", "joseph mathew"). */
export async function nursesByName(name) {
  const words = String(name || '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) throw notFound('Say the nurse’s name');
  const nurses = await User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('name employeeId').lean();
  const full = (n) => `${n.name?.first || ''} ${n.name?.last || ''}`.toLowerCase();
  const score = (n) => words.filter((w) => full(n).split(/\s+/).some((p) => p.startsWith(w))).length;
  const ranked = nurses.map((n) => ({ n, s: score(n) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  if (!ranked.length) return [];
  return ranked.filter((x) => x.s === ranked[0].s).map((x) => x.n);
}

