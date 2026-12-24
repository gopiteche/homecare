/**
 * Leave: types, the days a request takes, balances (with carry-forward and mid-year joining),
 * and automatic approval.
 *
 * Days a leave takes: every calendar day from start to end, except the nurse's weekly off and
 * company holidays (Rules → Leave → count weekly offs and holidays). A half day takes 0.5.
 * Days beyond the balance, and every day of an unpaid type, are kept on the request as
 * `unpaidDates`; payroll deducts those. They are worked out when the leave is approved, so a
 * later change of policy never changes a past month's salary by surprise.
 *
 * Automatic approval (Rules → Leave): the type allows it, the balance covers it, no document is
 * needed, no visits fall in it (a patient would be left without a nurse), it is not longer than
 * the set number of days, and enough nurses are still working each day. Anything else goes to
 * the office with the reasons.
 */
import { logger } from '../config/logger.js';
import { Holiday, LeaveBalance, LeaveRequest, LeaveType, User } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { audit } from './auditService.js';
import { notify } from './notificationService.js';
import { datesOf, daysOf, istDay, leaveConflicts, leaveDate } from './workforceService.js';

export { datesOf, daysOf };

/** Used when no leave type exists yet (a new install before migration 007, or tests). */
export const DEFAULT_TYPES = [
  { code: 'ANNUAL', name: 'Annual leave', nameTa: 'ஆண்டு விடுப்பு', paid: true, yearlyDays: 12, carryForwardMax: 6, halfDayAllowed: true, documentAfterDays: 0, order: 1 },
  { code: 'SICK', name: 'Sick leave', nameTa: 'மருத்துவ விடுப்பு', paid: true, yearlyDays: 12, carryForwardMax: 0, halfDayAllowed: true, documentAfterDays: 2, order: 2 },
  { code: 'EMERGENCY', name: 'Emergency leave', nameTa: 'அவசர விடுப்பு', paid: true, yearlyDays: 3, carryForwardMax: 0, halfDayAllowed: true, documentAfterDays: 0, order: 3 },
  { code: 'UNPAID', name: 'Unpaid leave', nameTa: 'சம்பளமில்லா விடுப்பு', paid: false, yearlyDays: 0, carryForwardMax: 0, halfDayAllowed: true, documentAfterDays: 0, autoApprove: false, order: 9 },
];

export async function ensureLeaveTypes(overrides = {}) {
  if (await LeaveType.exists({})) return [];
  const rows = DEFAULT_TYPES.map((t) => ({ ...t, ...(overrides[t.code] || {}) }));
  try {
    await LeaveType.insertMany(rows, { ordered: false });
  } catch (err) {
    if (err?.code !== 11000 && !err?.writeErrors) throw err; // created at the same moment elsewhere
  }
  return rows.map((r) => r.code);
}

export async function leaveTypes({ all = false } = {}) {
  await ensureLeaveTypes();
  return LeaveType.find(all ? {} : { active: true }).sort({ order: 1, name: 1 }).lean();
}

export async function leaveType(code) {
  await ensureLeaveTypes();
  const t = await LeaveType.findOne({ code: String(code).toUpperCase() }).lean();
  if (!t) throw badRequest(`Unknown leave type ${code}`);
  return t;
}

const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();

/** The dates a leave from `first` to `last` takes for this nurse, and the day count. */
export async function countLeave(nurse, first, last, halfDay) {
  if (last < first) throw badRequest('End date must be on or after start date');
  if (halfDay && first !== last) throw badRequest('A half day is for one date only');
  const rules = await getRules('leave');
  const all = [];
  for (let d = first; d <= last; d = addDays(d, 1)) all.push(d);
  if (all.length > 92) throw badRequest('One leave request can be at most 3 months');
  let dates = all;
  if (!rules.countOffDays) {
    const off = new Set(nurse.work?.weeklyOff?.length ? nurse.work.weeklyOff : rules.weeklyOff || []);
    const holidays = new Set((await Holiday.find({ date: { $gte: first, $lte: last } }).select('date').lean()).map((h) => h.date));
    dates = all.filter((d) => !off.has(weekday(d)) && !holidays.has(d));
  }
  return { dates, days: halfDay ? (dates.length ? 0.5 : 0) : dates.length };
}


/** Share of the year's days a nurse who joined this year gets (whole months left, from the joining month). */
function joinShare(nurse, year) {
  const j = nurse.work?.joiningDate ? istDay(nurse.work.joiningDate) : null;
  if (!j || Number(j.slice(0, 4)) < year) return 1;
  if (Number(j.slice(0, 4)) > year) return 0;
  return (12 - Number(j.slice(5, 7)) + 1) / 12;
}
const halfRound = (n) => Math.floor(n * 2) / 2; // 7.75 → 7.5

/**
 * Balances for one nurse and year: [{ type, name, paid, entitled, carried, adjustment, total,
 * used, pending, remaining }]. Unpaid types show used days only.
 */
export async function leaveBalances(nurseOrId, year, { now = new Date(), _noCarry = false } = {}) {
  // A nurse record (with `work`) or an id (an ObjectId also has `_id`, so check for `work`).
  const isDoc = nurseOrId && typeof nurseOrId === 'object' && 'work' in nurseOrId;
  const nurse = isDoc ? nurseOrId : await User.findById(nurseOrId?._id || nurseOrId).select('work').lean();
  if (!nurse) throw notFound('Nurse not found');
  const [types, rows, requests, rules] = await Promise.all([
    leaveTypes({ all: true }),
    LeaveBalance.find({ nurseId: nurse._id, year }).lean(),
    LeaveRequest.find({ nurseId: nurse._id, status: { $in: ['APPROVED', 'PENDING'] }, startDate: { $lt: new Date(`${year + 1}-01-01T00:00:00Z`) }, endDate: { $gte: new Date(`${year}-01-01T00:00:00Z`) } })
      .select('type status startDate endDate dates days halfDay').lean(),
    getRules('leave'),
  ]);
  const used = {};
  const pending = {};
  for (const l of requests) {
    const inYear = datesOf(l).filter((d) => d.startsWith(String(year)));
    const n = l.halfDay ? (inYear.length ? 0.5 : 0) : inYear.length;
    const bucket = l.status === 'APPROVED' ? used : pending;
    bucket[l.type] = (bucket[l.type] || 0) + n;
  }
  const share = rules.prorateNewJoiners === false ? 1 : joinShare(nurse, year);
  const out = [];
  for (const t of types) {
    const row = rows.find((r) => r.type === t.code);
    const entitled = t.paid ? halfRound(t.yearlyDays * share) : 0;
    let carried = row?.carried ?? 0;
    // Carry-forward is fixed when the year is opened (job on 1 January, or the first look at it).
    if (!row && t.paid && t.carryForwardMax > 0 && !_noCarry && year <= Number(istDay(now).slice(0, 4))) {
      // Nothing carries from a year before this leave type existed (leave was not tracked then;
      // the office enters any opening balance as an adjustment).
      const firstYear = t.createdAt ? Number(istDay(t.createdAt).slice(0, 4)) : 0;
      if (year - 1 >= firstYear) {
        const prev = (await leaveBalances(nurse, year - 1, { now, _noCarry: true })).find((x) => x.type === t.code);
        carried = Math.min(t.carryForwardMax, Math.max(0, prev?.remaining || 0));
      }
      await LeaveBalance.updateOne({ nurseId: nurse._id, year, type: t.code }, { $setOnInsert: { carried } }, { upsert: true });
    }
    const adjustment = row?.adjustment || 0;
    const total = entitled + carried + adjustment;
    const u = used[t.code] || 0;
    if (!t.active && !u && !(pending[t.code] || 0) && !carried && !adjustment) continue;
    out.push({
      type: t.code, name: t.name, nameTa: t.nameTa, paid: t.paid, halfDayAllowed: t.halfDayAllowed, active: t.active,
      entitled, carried, adjustment, total, used: u, pending: pending[t.code] || 0,
      remaining: t.paid ? Math.max(0, total - u) : null,
    });
  }
  return out;
}

/** The shape existing screens use: { year, isDefaultPolicy, types: [...] }. */
export async function leaveBalance(nurseId, year) {
  const types = await leaveBalances(nurseId, year);
  // "Default" until the office changes a leave type (they were created with standard values).
  const edited = await LeaveType.exists({ $expr: { $gt: ['$updatedAt', '$createdAt'] } });
  return { year, isDefaultPolicy: !edited, types };
}

/** Office changes a balance (+/− days) with a note. */
export async function adjustBalance({ nurseId, year, type, days, note, userId }) {
  await leaveType(type);
  await leaveBalances(nurseId, year); // opens the year (carry-forward) first
  return LeaveBalance.findOneAndUpdate(
    { nurseId, year, type },
    { $inc: { adjustment: days }, $push: { adjustments: { days, note, by: userId, at: new Date() } } },
    { upsert: true, returnDocument: 'after' },
  );
}

/** Open every active nurse's balances for a year (carry-forward). Safe to repeat. */
export async function openLeaveYear(year = Number(istDay(new Date()).slice(0, 4)), now = new Date()) {
  const nurses = await User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('work').lean();
  for (const n of nurses) await leaveBalances(n, year, { now });
  return { year, nurses: nurses.length };
}

/**
 * Split a request into paid and unpaid days, using the balance without this request.
 * Returns the dates beyond the balance (the last ones), or all of them for an unpaid type.
 */
async function unpaidSplit(leave, type) {
  const dates = datesOf(leave);
  if (!type.paid) return dates;
  const byYear = new Map();
  for (const d of dates) byYear.set(Number(d.slice(0, 4)), [...(byYear.get(Number(d.slice(0, 4))) || []), d]);
  const unpaid = [];
  for (const [year, ds] of byYear) {
    const bal = (await leaveBalances(leave.nurseId, year)).find((b) => b.type === type.code);
    const self = leave.status === 'APPROVED' ? (leave.halfDay ? 0.5 : ds.length) : 0;
    const left = Math.max(0, (bal?.total || 0) - ((bal?.used || 0) - self));
    const need = leave.halfDay ? 0.5 : ds.length;
    if (need <= left) continue;
    if (leave.halfDay) unpaid.push(...ds); // 0.5 needed, nothing left
    else unpaid.push(...ds.slice(Math.floor(left))); // whole days; a half day left over stays in the balance
  }
  return unpaid;
}

/** Share of active nurses still working on each date if this leave is approved. */
async function staffingCheck(leave, minPercent) {
  const nurses = await User.countDocuments({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE });
  if (!nurses) return { ok: true, worst: 100 };
  let worst = 100;
  for (const d of datesOf(leave)) {
    const start = new Date(`${d}T00:00:00Z`);
    const end = new Date(`${d}T23:59:59.999Z`);
    const away = await LeaveRequest.distinct('nurseId', { _id: { $ne: leave._id }, status: 'APPROVED', startDate: { $lte: end }, endDate: { $gte: start } });
    const off = new Set(away.map(String));
    off.add(String(leave.nurseId));
    worst = Math.min(worst, Math.round(((nurses - off.size) / nurses) * 100));
  }
  return { ok: worst >= minPercent, worst };
}

/** Rule check for a request (shown to the office, and used for automatic approval). */
export async function checkLeave(leave) {
  const [type, rules] = await Promise.all([leaveType(leave.type), getRules('leave')]);
  const reasons = [];
  const unpaid = await unpaidSplit(leave, type);
  const balanceOk = type.paid && unpaid.length === 0;
  if (!type.paid) reasons.push('Unpaid leave');
  else if (!balanceOk) reasons.push(`${unpaid.length || 0.5} day(s) more than the balance (unpaid)`);
  const needsDocument = type.documentAfterDays > 0 && daysOf(leave) > type.documentAfterDays && !leave.documentFileId;
  if (needsDocument) reasons.push(`A document is needed for more than ${type.documentAfterDays} day(s)`);
  const visits = await leaveConflicts(leave);
  if (visits.length) reasons.push(`${visits.length} visit(s) need another nurse`);
  const staffing = await staffingCheck(leave, rules.autoApproveMinWorkingPercent);
  if (!staffing.ok) reasons.push(`Only ${staffing.worst}% of nurses would be working`);
  if (daysOf(leave) > rules.autoApproveMaxDays) reasons.push(`Longer than ${rules.autoApproveMaxDays} day(s)`);
  if (!type.autoApprove) reasons.push('This leave type is always approved by the office');
  if (!rules.autoApprove) reasons.push('Automatic approval is off');
  return { balanceOk, staffingOk: staffing.ok, visitsToCover: visits.length, needsDocument, reasons, unpaid, autoOk: !reasons.length };
}

/**
 * Approve or reject. Shared by the office and by automatic approval. Approval fixes the
 * unpaid days for payroll and tells the nurse.
 */
export async function decideLeave(leaveId, { status, note, userId, auto = false, req } = {}) {
  const leave = await LeaveRequest.findById(leaveId);
  if (!leave) throw notFound('Leave request not found');
  if (leave.status !== 'PENDING') throw conflict('Only pending leave requests can be reviewed');
  const set = { status, reviewNote: note, reviewedBy: userId, reviewedAt: new Date(), autoApproved: auto };
  if (status === 'APPROVED') {
    const overlapping = await LeaveRequest.exists({ _id: { $ne: leave._id }, nurseId: leave.nurseId, status: 'APPROVED', startDate: { $lte: leave.endDate }, endDate: { $gte: leave.startDate } });
    if (overlapping) throw conflict('This leave overlaps an already approved leave');
    if (!leave.dates?.length && leave.days === undefined) {
      // A request made before leave dates were stored: count it now.
      const nurse = await User.findById(leave.nurseId).select('work').lean();
      Object.assign(set, await countLeave(nurse, leaveDate(leave.startDate), leaveDate(leave.endDate), leave.halfDay));
    }
    set.unpaidDates = await unpaidSplit({ ...leave.toObject(), ...set, status: 'PENDING' }, await leaveType(leave.type));
  }
  const updated = await LeaveRequest.findOneAndUpdate({ _id: leave._id, status: 'PENDING' }, { $set: set }, { returnDocument: 'after' })
    .populate('nurseId', 'name employeeId').populate('reviewedBy', 'name');
  if (!updated) throw conflict('Leave request has already been reviewed');
  if (req) await audit(req, `LEAVE_${status}`, 'LeaveRequest', updated._id, { status: { from: 'PENDING', to: status } }, auto ? { auto: true } : undefined);
  const approved = status === 'APPROVED';
  const unpaidText = approved && updated.unpaidDates?.length ? ` · ${updated.unpaidDates.length} day(s) unpaid` : '';
  notify(updated.nurseId._id, {
    type: approved ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED',
    title: approved ? (auto ? 'Leave approved automatically' : 'Leave approved') : 'Leave not approved',
    body: `${leaveDate(updated.startDate)} to ${leaveDate(updated.endDate)}${unpaidText}${updated.reviewNote ? ` · ${updated.reviewNote}` : ''}`,
    data: { leaveId: String(updated._id) },
  }).catch(() => {});
  // Visits in the leave get replacement suggestions (or are moved automatically: Rules → Scheduling).
  if (approved) {
    try {
      const { coverLeave } = await import('./replacementService.js');
      await coverLeave(updated, { userId });
    } catch (err) {
      logger.error({ err, leaveId: String(updated._id) }, 'Leave replacements failed');
    }
  }
  return updated;
}

/** New request from a nurse: count the days, check the rules, approve automatically if allowed. */
export async function requestLeave(req, { startDate, endDate, type, reason, halfDay }) {
  const t = await leaveType(type);
  if (!t.active) throw badRequest('This leave type is not in use');
  if (halfDay && !t.halfDayAllowed) throw badRequest('This leave type cannot be taken as a half day');
  const first = leaveDate(startDate);
  const last = leaveDate(endDate);
  const nurse = await User.findById(req.user._id).select('name work').lean();
  const { dates, days } = await countLeave(nurse, first, last, halfDay);
  if (!days) throw badRequest('These dates are all weekly offs or holidays; no leave is needed');
  const start = new Date(`${first}T00:00:00Z`);
  const end = new Date(`${last}T23:59:59.999Z`);
  const overlap = await LeaveRequest.exists({ nurseId: nurse._id, status: { $in: ['PENDING', 'APPROVED'] }, startDate: { $lte: end }, endDate: { $gte: start } });
  if (overlap) throw conflict('You already have a pending or approved leave request for these dates', 'LEAVE_OVERLAP');

  let leave = await LeaveRequest.create({ nurseId: nurse._id, startDate: start, endDate: end, type: t.code, reason, halfDay, dates, days });
  await audit(req, 'LEAVE_REQUEST', 'LeaveRequest', leave._id, undefined, { startDate: first, endDate: last, type: t.code, days });
  const check = await checkLeave(leave);
  await LeaveRequest.updateOne({ _id: leave._id }, { $set: { check: { balanceOk: check.balanceOk, staffingOk: check.staffingOk, visitsToCover: check.visitsToCover, needsDocument: check.needsDocument, reasons: check.reasons } } });
  if (check.autoOk) {
    leave = await decideLeave(leave._id, { status: 'APPROVED', note: 'Approved automatically', auto: true, req });
  } else {
    leave = await LeaveRequest.findById(leave._id);
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean();
    const who = [nurse.name?.first, nurse.name?.last].filter(Boolean).join(' ');
    const cover = check.visitsToCover ? ` · ${check.visitsToCover} visit${check.visitsToCover === 1 ? '' : 's'} to reassign` : '';
    const other = check.reasons.filter((x) => !/visit/.test(x))[0];
    const body = `${who} · ${t.name.toLowerCase()} · ${first}${first === last ? '' : ` to ${last}`}${halfDay ? ` (half day ${halfDay})` : ''}${cover}${other ? ` · ${other}` : ''}`;
    for (const a of admins) notify(a._id, { type: 'LEAVE_REQUESTED', title: 'New leave request', body, data: { leaveId: String(leave._id) } }).catch(() => {});
  }
  return { leave, conflicts: check.visitsToCover, autoApproved: !!leave.autoApproved, reasons: check.reasons };
}
