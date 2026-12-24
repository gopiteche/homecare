/**
 * Nightly close (Rules → Attendance → close time, IST): for each nurse, fix what can safely be
 * fixed, save the day (AttendanceDay), and send only unclear cases to the office.
 *
 * Safe automatic fix: a visit checked in that day, with a case sheet (vitals or observations),
 * but no check-out → checked out at its planned end (or the next check-in, if earlier), marked
 * "auto". The summary is not shared with the family (no nurse wrote one).
 * Unclear: a visit checked in with no case sheet and no check-out → the day needs review.
 *
 * Corrections: the nurse asks ("I forgot to check out"), the office approves, the visit times
 * are changed (marked "correction") and the day is closed again.
 */
import { AttendanceCorrection, AttendanceDay, IntegrityFlag, Setting, User, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { AppError, badRequest, notFound } from '../utils/errors.js';
import { postVisitUsage } from './kitService.js';
import { notify } from './notificationService.js';
import { addDays } from './scheduleService.js';
import { istDay, istDayStart, monthReport } from './workforceService.js';

const V = VISIT_STATUS;

/** Close one IST day for every active nurse (or the given ones). Safe to run again. */
export async function closeDay(day, { nurseIds, now = new Date() } = {}) {
  const from = istDayStart(day);
  const to = istDayStart(addDays(day, 1));
  const rules = await getRules('attendance');
  const nurses = nurseIds
    ? await User.find({ _id: { $in: nurseIds }, role: ROLES.NURSE }).select('_id').lean()
    : await User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
  const ids = nurses.map((n) => n._id);
  const fixes = new Map(ids.map((id) => [String(id), []]));
  const review = new Map(ids.map((id) => [String(id), []]));

  // 1. Forgotten check-outs.
  const open = await Visit.find({ nurseId: { $in: ids }, status: V.STARTED, scheduledStart: { $gte: from, $lt: to } }).sort({ 'checkIn.at': 1 });
  for (const v of open) {
    const hasSheet = !!(v.assessment?.vitals || v.assessment?.observations);
    if (rules.autoCheckout && hasSheet) {
      const next = await Visit.findOne({ nurseId: v.nurseId, _id: { $ne: v._id }, 'checkIn.at': { $gt: v.checkIn.at } }).sort({ 'checkIn.at': 1 }).select('checkIn.at').lean();
      let at = v.scheduledEnd;
      if (next?.checkIn?.at && next.checkIn.at < at) at = next.checkIn.at;
      if (at < v.checkIn.at) at = v.checkIn.at;
      if (at > now) at = now;
      v.status = V.COMPLETED;
      v.checkOut = { at, source: 'AUTO', flags: [] };
      v.summaryApproved = false;
      v.assessment.isDraft = false;
      await v.save();
      await postVisitUsage(v._id, v.nurseId);
      fixes.get(String(v.nurseId)).push({ visitId: v._id, kind: 'AUTO_CHECKOUT', detail: 'Checked out automatically at the planned end time' });
    } else {
      review.get(String(v.nurseId)).push('VISIT_NOT_CHECKED_OUT');
    }
  }

  // 2. Work the day out (same rules as the live report) and save it.
  const report = await monthReport(day.slice(0, 7), { nurseIds: ids });
  const flagRows = await IntegrityFlag.find({ userId: { $in: ids }, lastAt: { $gte: from, $lt: to } }).select('userId type').lean();
  const flagsBy = new Map();
  for (const f of flagRows) flagsBy.set(String(f.userId), [...new Set([...(flagsBy.get(String(f.userId)) || []), f.type])]);
  const pending = await AttendanceCorrection.find({ nurseId: { $in: ids }, date: day, status: 'PENDING' }).select('nurseId').lean();
  for (const c of pending) review.get(String(c.nurseId))?.push('CORRECTION_PENDING');

  let saved = 0;
  for (const n of report.nurses) {
    const d = n.days.find((x) => x.date === day);
    if (!d) continue;
    const id = String(n.nurse._id);
    const prev = await AttendanceDay.findOne({ nurseId: n.nurse._id, date: day }).lean();
    const reasons = [...new Set(review.get(id) || [])];
    const autoFixes = [...(prev?.autoFixes || []), ...(fixes.get(id) || [])];
    const changed = !prev || prev.status !== d.status;
    // A day the office already reviewed stays reviewed unless something new comes up.
    const alreadySeen = prev?.reviewedAt && !changed && reasons.every((r) => (prev.reviewReasons || []).includes(r));
    await AttendanceDay.updateOne(
      { nurseId: n.nurse._id, date: day },
      {
        $set: {
          status: d.status, leaveType: d.leaveType, firstIn: d.firstIn, lastOut: d.lastOut,
          workedMinutes: d.dayMinutes || 0, careMinutes: d.minutes || 0, dutyMinutes: d.dutyMinutes || 0,
          lateMinutes: d.lateMinutes, overtimeMinutes: d.overtimeMinutes || 0,
          visits: d.visits, completed: d.completed, missed: d.missed,
          autoFixes, flags: flagsBy.get(id) || [], needsReview: reasons.length > 0 && !alreadySeen, reviewReasons: reasons,
          closedAt: now, rulesVersion: report.policy.versions?.attendance,
          ...(alreadySeen ? {} : { reviewedBy: null, reviewedAt: null }),
        },
      },
      { upsert: true },
    );
    saved += 1;
  }
  return { day, saved, autoFixed: [...fixes.values()].reduce((s, l) => s + l.length, 0), needsReview: [...review.values()].filter((l) => l.length).length };
}

const LAST_CLOSED = 'attendance.lastClosedDay';

/**
 * Run by the scheduler every few minutes. Closes today once the close time has passed, and
 * catches up on up to 7 earlier days the server missed (e.g. it was down).
 */
export async function runNightlyClose(now = new Date()) {
  const { closeTime } = await getRules('attendance');
  const today = istDay(now);
  const istNow = new Date(now.getTime() + 330 * 60_000).toISOString().slice(11, 16);
  const lastDone = (await Setting.findOne({ key: LAST_CLOSED }).lean())?.value;
  const target = istNow >= closeTime ? today : addDays(today, -1);
  if (lastDone && lastDone >= target) return null;
  let day = lastDone && lastDone >= addDays(target, -7) ? addDays(lastDone, 1) : target;
  const results = [];
  while (day <= target) {
    results.push(await closeDay(day, { now }));
    await Setting.updateOne({ key: LAST_CLOSED }, { $set: { value: day } }, { upsert: true });
    day = addDays(day, 1);
  }
  const reviewCount = results.reduce((s, r) => s + r.needsReview, 0);
  if (reviewCount) {
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
    for (const a of admins) notify(a._id, { type: 'ATTENDANCE_REVIEW', title: 'Attendance to check', body: `${reviewCount} nurse day${reviewCount === 1 ? '' : 's'} could not be closed automatically. Open Needs attention.` }).catch(() => {});
  }
  return { days: results.map((r) => r.day), autoFixed: results.reduce((s, r) => s + r.autoFixed, 0), needsReview: reviewCount };
}

/* ------------------------------------------------------------------ corrections */

/** Nurse asks for a change. `body`: { date, visitId?, type, checkInAt?, checkOutAt?, reason }. */
export async function requestCorrection(nurse, body, now = new Date()) {
  const today = istDay(now);
  if (body.date > today) throw badRequest('You cannot correct a day that has not happened yet');
  if (body.date < addDays(today, -31)) throw badRequest('Corrections can be asked for the last 31 days only');
  let visit = null;
  if (body.visitId) {
    visit = await Visit.findOne({ _id: body.visitId, nurseId: nurse._id }).select('scheduledStart status checkIn checkOut');
    if (!visit) throw notFound('Visit not found');
    if (istDay(visit.scheduledStart) !== body.date) throw badRequest('That visit is on another day');
    if (visit.status === V.CANCELLED) throw badRequest('That visit was cancelled');
  }
  if (body.type === 'MISSED_CHECKOUT' && !body.checkOutAt) throw badRequest('Enter the time you left');
  if (body.type === 'MISSED_CHECKIN' && !body.checkInAt) throw badRequest('Enter the time you arrived');
  if ((body.type === 'MISSED_CHECKOUT' || body.type === 'MISSED_CHECKIN' || body.type === 'WRONG_TIME') && !visit) throw badRequest('Choose the visit');
  if (body.type === 'WRONG_TIME' && !body.checkInAt && !body.checkOutAt) throw badRequest('Enter the right time');
  for (const t of [body.checkInAt, body.checkOutAt]) {
    if (t && t > now) throw badRequest('A time cannot be in the future');
    if (t && (istDay(t) < addDays(body.date, 0) || istDay(t) > addDays(body.date, 1))) throw badRequest('The time must be on that day');
  }
  const inAt = body.checkInAt || visit?.checkIn?.at;
  const outAt = body.checkOutAt || visit?.checkOut?.at;
  if (inAt && outAt && new Date(outAt) <= new Date(inAt)) throw badRequest('The time you left must be after the time you arrived');
  if (visit && (await AttendanceCorrection.exists({ visitId: visit._id, status: 'PENDING' }))) throw new AppError(409, 'CORRECTION_PENDING', 'You already asked for a change to this visit');
  const c = await AttendanceCorrection.create({ ...body, nurseId: nurse._id });
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
  const who = [nurse.name?.first, nurse.name?.last].filter(Boolean).join(' ');
  for (const a of admins) notify(a._id, { type: 'CORRECTION_REQUESTED', title: 'Attendance correction', body: `${who} asked to correct ${body.date}.`, data: { correctionId: String(c._id) } }).catch(() => {});
  return c;
}

/** Office approves (visit times changed, day closed again) or rejects. */
export async function decideCorrection(id, approve, { by, note, now = new Date() }) {
  const c = await AttendanceCorrection.findOneAndUpdate({ _id: id, status: 'PENDING' }, { $set: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: by, decidedAt: now, decisionNote: note } }, { returnDocument: 'after' });
  if (!c) throw new AppError(409, 'NOT_PENDING', 'This correction was already decided');
  if (approve && c.visitId) {
    const v = await Visit.findById(c.visitId);
    if (v) {
      if (c.checkInAt) {
        v.checkIn = { ...(v.checkIn?.toObject?.() || {}), at: c.checkInAt, source: 'CORRECTION' };
        if (v.status === V.SCHEDULED || v.status === V.MISSED) v.status = V.STARTED;
      }
      if (c.checkOutAt && v.checkIn?.at) {
        v.checkOut = { ...(v.checkOut?.toObject?.() || {}), at: c.checkOutAt, source: 'CORRECTION' };
        if (v.status === V.STARTED) {
          v.status = V.COMPLETED;
          if (v.assessment) v.assessment.isDraft = false;
        }
      }
      await v.save();
      if (v.status === V.COMPLETED) await postVisitUsage(v._id, v.nurseId);
    }
  }
  if (approve && c.date < istDay(now)) await closeDay(c.date, { nurseIds: [c.nurseId], now });
  else if (approve) await AttendanceDay.updateOne({ nurseId: c.nurseId, date: c.date }, { $pull: { reviewReasons: 'CORRECTION_PENDING' } });
  notify(c.nurseId, { type: approve ? 'CORRECTION_APPROVED' : 'CORRECTION_REJECTED', title: approve ? 'Correction approved' : 'Correction not approved', body: `Your attendance change for ${c.date} was ${approve ? 'approved' : 'not approved'}${note ? `: ${note}` : '.'}`, data: { correctionId: String(c._id) } }).catch(() => {});
  return c;
}

/** Office marks a day reviewed (after a phone call, for example). */
export async function markDayReviewed(nurseId, day, by) {
  const r = await AttendanceDay.findOneAndUpdate({ nurseId, date: day }, { $set: { needsReview: false, reviewedBy: by, reviewedAt: new Date() } }, { returnDocument: 'after' });
  if (!r) throw notFound('That day has not been closed yet');
  return r;
}
