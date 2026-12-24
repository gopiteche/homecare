/**
 * Payroll runs: one per month.
 *
 *   ESTIMATE  the current month, worked out again every night (salary estimate for admin and nurse)
 *   DRAFT     the month just ended, made on Rules → Payroll → draft day/time; can be worked out again
 *   APPROVED  by the Super Admin (payroll.approve); payslips appear in the nurse app; can be reopened
 *   LOCKED    final. Counted visits are stamped. A later change to that month (leave approved late,
 *             a correction…) is found every night and becomes an adjustment on the next open month.
 *
 * The rules used are copied onto the run, so a locked month can always be worked out again exactly.
 */
import {
  AttendanceCorrection, AttendanceDay, IncentivePlan, IntegrityFlag, LeaveRequest, PayrollAdjustment, PayrollRun, Payslip, SalaryStructure, Setting, User, Visit,
} from '../../models/index.js';
import { snapshotRules } from '../../rules/service.js';
import { ROLES, VISIT_STATUS } from '../../utils/constants.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { notify } from '../notificationService.js';
import { istDay, istMonth, monthBounds, monthReport } from '../workforceService.js';
import { calculatePayslip, rupees } from './calculator.js';

const V = VISIT_STATUS;
const FINAL = ['APPROVED', 'LOCKED'];
const RULE_GROUPS = ['payroll', 'statutory', 'attendance', 'leave'];

export const nextMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};
export const prevMonth = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};
const values = (snap) => Object.fromEntries(Object.entries(snap).map(([g, x]) => [g, x.value]));

/** Nurses on the payroll for a month: joined by its end and not left before its start. */
async function payrollNurses(month, nurseIds) {
  const { days } = monthBounds(month);
  const first = days[0];
  const lastDay = days[days.length - 1];
  const filter = { role: ROLES.NURSE, ...(nurseIds ? { _id: { $in: nurseIds } } : {}) };
  const nurses = await User.find(filter).select('name employeeId status work').lean();
  return nurses.filter((n) => {
    const j = n.work?.joiningDate ? istDay(n.work.joiningDate) : null;
    const x = n.work?.exitDate ? istDay(n.work.exitDate) : null;
    if (j && j > lastDay) return false;
    if (x && x < first) return false;
    if (!x && n.status !== 'ACTIVE' && !nurseIds) return false; // inactive without an exit date: not paid
    return true;
  });
}

/** Visits that count for incentive: completed and checked (an automatic check-out counts once the office has reviewed that day). */
async function countedVisits(nurseId, month, { runId } = {}) {
  const { from, to } = monthBounds(month);
  if (runId) {
    // Working out a locked month again: exactly the visits stamped with it.
    const ids = await Visit.find({ payrollRunId: runId, nurseId }).distinct('_id');
    return { ids, inMonth: ids.length, fromEarlier: 0, notVerified: 0 };
  }
  const rows = await Visit.find({ nurseId, status: V.COMPLETED, scheduledStart: { $gte: from, $lt: to }, payrollRunId: null }).select('scheduledStart checkOut.source').lean();
  const auto = rows.filter((v) => v.checkOut?.source === 'AUTO');
  const reviewed = auto.length ? new Set((await AttendanceDay.find({ nurseId, date: { $in: [...new Set(auto.map((v) => istDay(v.scheduledStart)))] }, reviewedAt: { $ne: null } }).select('date').lean()).map((d) => d.date)) : new Set();
  const ok = rows.filter((v) => v.checkOut?.source !== 'AUTO' || reviewed.has(istDay(v.scheduledStart)));
  // Visits of earlier, already locked months that were not counted then (completed or checked later).
  const lockedMonths = (await PayrollRun.find({ status: 'LOCKED', month: { $lt: month, $gte: prevMonth(prevMonth(prevMonth(month))) } }).select('month').lean()).map((r) => r.month);
  let earlier = [];
  for (const m of lockedMonths) {
    const b = monthBounds(m);
    const late = await Visit.find({ nurseId, status: V.COMPLETED, scheduledStart: { $gte: b.from, $lt: b.to }, payrollRunId: null }).select('scheduledStart checkOut.source').lean();
    const lateAuto = late.filter((v) => v.checkOut?.source === 'AUTO');
    const lateReviewed = lateAuto.length ? new Set((await AttendanceDay.find({ nurseId, date: { $in: lateAuto.map((v) => istDay(v.scheduledStart)) }, reviewedAt: { $ne: null } }).select('date').lean()).map((d) => d.date)) : new Set();
    earlier = earlier.concat(late.filter((v) => v.checkOut?.source !== 'AUTO' || lateReviewed.has(istDay(v.scheduledStart))));
  }
  return { ids: [...ok, ...earlier].map((v) => v._id), inMonth: ok.length, fromEarlier: earlier.length, notVerified: rows.length - ok.length };
}

/**
 * Everything one nurse's payslip needs, and the payslip.
 * `report` is the month's attendance (monthReport) for the nurses being worked out.
 */
async function payslipFor(nurse, month, { rules, report, run, previousNet }) {
  const { days } = monthBounds(month);
  const structures = await SalaryStructure.find({ nurseId: nurse._id, effectiveFrom: { $lte: days[days.length - 1] } }).sort({ effectiveFrom: 1 }).lean();
  if (!structures.length) return { skip: 'No salary structure' };
  const att = report.nurses.find((n) => String(n.nurse._id) === String(nurse._id));
  const workingDays = new Set((att?.days || []).filter((d) => !['HOLIDAY', 'WEEKLY_OFF'].includes(d.status) || d.visits).map((d) => d.date));

  // Unpaid days: unpaid leave and leave beyond the balance (fixed at approval), and absent days.
  const { from, to } = monthBounds(month);
  const leaves = await LeaveRequest.find({ nurseId: nurse._id, status: 'APPROVED', startDate: { $lt: new Date(to.getTime() + 86400_000) }, endDate: { $gte: new Date(from.getTime() - 86400_000) } })
    .select('type halfDay unpaidDates').lean();
  const unpaid = [];
  const seen = new Set();
  for (const l of leaves) {
    for (const d of l.unpaidDates || []) {
      if (!d.startsWith(month) || seen.has(d)) continue;
      seen.add(d);
      unpaid.push({ date: d, days: l.halfDay ? 0.5 : 1, why: `${l.type.toLowerCase()} leave ${l.type === 'UNPAID' ? '' : 'beyond balance'}`.trim() });
    }
  }
  if (rules.payroll.absentIsUnpaid) {
    for (const d of att?.days || []) if (d.status === 'ABSENT' && !seen.has(d.date)) unpaid.push({ date: d.date, days: 1, why: 'absent (no leave)' });
  }
  unpaid.sort((a, b) => (a.date < b.date ? -1 : 1));

  const visits = await countedVisits(nurse._id, month, { runId: run?.status === 'LOCKED' ? run._id : undefined });
  const last = structures[structures.length - 1];
  const plan = last.incentivePlanId ? await IncentivePlan.findById(last.incentivePlanId).lean() : null;
  const adjustments = await PayrollAdjustment.find({ nurseId: nurse._id, month, cancelled: false }).select('amountPaise reason').lean();
  const overtimeMinutes = Math.round((att?.totals?.overtimeHours || 0) * 60);

  const slip = calculatePayslip({
    days,
    workingDays,
    structures,
    employedFrom: nurse.work?.joiningDate ? istDay(nurse.work.joiningDate) : null,
    employedTo: nurse.work?.exitDate ? istDay(nurse.work.exitDate) : null,
    unpaid,
    visits: visits.ids.length,
    plan,
    overtimeMinutes,
    adjustments,
    rules,
  });

  // Things the office should look at before approving.
  const anomalies = [...slip.anomalies];
  const [pending, toReview, corrections, flags] = await Promise.all([
    LeaveRequest.countDocuments({ nurseId: nurse._id, status: 'PENDING', startDate: { $lt: to }, endDate: { $gte: from } }),
    AttendanceDay.countDocuments({ nurseId: nurse._id, date: { $gte: days[0], $lte: days[days.length - 1] }, needsReview: true, reviewedAt: null }),
    AttendanceCorrection.countDocuments({ nurseId: nurse._id, status: 'PENDING', date: { $gte: days[0], $lte: days[days.length - 1] } }),
    IntegrityFlag.countDocuments({ userId: nurse._id, status: 'OPEN', lastAt: { $gte: from, $lt: to } }),
  ]);
  if (pending) anomalies.push({ code: 'PENDING_LEAVE', text: `${pending} leave request(s) not decided` });
  if (toReview) anomalies.push({ code: 'DAYS_TO_REVIEW', text: `${toReview} attendance day(s) to review` });
  if (corrections) anomalies.push({ code: 'OPEN_CORRECTIONS', text: `${corrections} attendance correction(s) waiting` });
  if (flags) anomalies.push({ code: 'PHONE_CHECKS', text: `${flags} phone check(s) not looked at` });
  if (visits.notVerified) anomalies.push({ code: 'AUTO_CLOSED_VISITS', text: `${visits.notVerified} visit(s) closed automatically, not counted until the day is reviewed` });
  if (slip.days.unpaid >= rules.payroll.unpaidDaysAlert) anomalies.push({ code: 'UNPAID_DAYS', text: `${slip.days.unpaid} unpaid day(s)` });
  if (previousNet && Math.abs(slip.netPaise - previousNet) * 100 > previousNet * rules.payroll.netChangeAlertPercent) {
    anomalies.push({ code: 'NET_CHANGE', text: `Net ₹${rupees(slip.netPaise)} vs ₹${rupees(previousNet)} last month` });
  }

  return {
    slip: {
      ...slip,
      anomalies,
      month,
      nurseId: nurse._id,
      days: { ...slip.days, worked: att?.totals?.daysWorked ?? 0, leave: att?.totals?.leaveDays ?? 0, absent: att?.totals?.absentDays ?? 0 },
      visits: { counted: visits.ids.length, fromEarlier: visits.fromEarlier, notVerified: visits.notVerified, target: plan?.target },
      visitIds: visits.ids,
      adjustmentIds: adjustments.map((a) => a._id),
    },
  };
}

async function previousNets(month, nurseIds) {
  const prev = await PayrollRun.findOne({ month: prevMonth(month), status: { $in: FINAL } }).select('_id').lean();
  if (!prev) return new Map();
  const rows = await Payslip.find({ runId: prev._id, nurseId: { $in: nurseIds } }).select('nurseId netPaise').lean();
  return new Map(rows.map((r) => [String(r.nurseId), r.netPaise]));
}

/**
 * Work out a month (all nurses) as ESTIMATE or DRAFT. Refuses an approved or locked month.
 * Payslips are replaced as a whole, so a nurse removed from the payroll disappears.
 */
export async function calculateRun(month, { status, userId, now = new Date() } = {}) {
  const current = istMonth(now);
  const want = status || (month >= current ? 'ESTIMATE' : 'DRAFT');
  if (want === 'DRAFT' && month >= current) throw badRequest('A draft can be made only after the month has ended');
  if (month > current) throw badRequest('Payroll cannot be worked out for a future month');
  const existing = await PayrollRun.findOne({ month });
  if (existing && FINAL.includes(existing.status)) throw conflict(`${month} is ${existing.status.toLowerCase()}. Reopen it first.`, 'RUN_FINAL');
  const rules = await snapshotRules(RULE_GROUPS);
  const run = existing || new PayrollRun({ month, status: want });
  run.status = want;
  run.rules = rules;
  run.history = [...(run.history || []), { action: existing ? 'RECALCULATED' : 'CREATED', by: userId, at: now, note: want }].slice(-50);

  const nurses = await payrollNurses(month);
  const report = await monthReport(month, { nurseIds: nurses.map((n) => n._id) });
  const prev = await previousNets(month, nurses.map((n) => n._id));
  const slips = [];
  const skipped = [];
  for (const n of nurses) {
    const r = await payslipFor(n, month, { rules: values(rules), report, previousNet: prev.get(String(n._id)) });
    if (r.skip) skipped.push({ nurseId: n._id, reason: r.skip });
    else slips.push(r.slip);
  }
  run.skipped = skipped;
  run.calculatedAt = now;
  run.totals = {
    count: slips.length,
    grossPaise: slips.reduce((t, s) => t + s.grossPaise, 0),
    deductionsPaise: slips.reduce((t, s) => t + s.deductionsPaise, 0),
    netPaise: slips.reduce((t, s) => t + s.netPaise, 0),
    anomalies: slips.reduce((t, s) => t + s.anomalies.length, 0),
    skipped: skipped.length,
  };
  await run.save();
  await Payslip.deleteMany({ runId: run._id });
  if (slips.length) await Payslip.insertMany(slips.map((s) => ({ ...s, runId: run._id, status: run.status })));
  return run;
}

async function loadRun(month) {
  const run = await PayrollRun.findOne({ month });
  if (!run) throw notFound(`No payroll for ${month}`);
  return run;
}

/** Super Admin approves a draft: payslips go to the nurses (the notice has no amount). */
export async function approveRun(month, { userId, note, now = new Date() }) {
  const run = await loadRun(month);
  if (run.status !== 'DRAFT') throw conflict(run.status === 'ESTIMATE' ? 'This month has not ended yet' : `${month} is already ${run.status.toLowerCase()}`, 'RUN_NOT_DRAFT');
  const updated = await PayrollRun.findOneAndUpdate(
    { _id: run._id, status: 'DRAFT' },
    { $set: { status: 'APPROVED', approvedBy: userId, approvedAt: now }, $push: { history: { action: 'APPROVED', by: userId, at: now, note } } },
    { returnDocument: 'after' },
  );
  if (!updated) throw conflict('Someone changed this payroll a moment ago. Reload.');
  await Payslip.updateMany({ runId: run._id }, { $set: { status: 'APPROVED' } });
  const nurseIds = await Payslip.find({ runId: run._id }).distinct('nurseId');
  for (const id of nurseIds) notify(id, { type: 'PAYSLIP_READY', title: 'Payslip ready', body: `Your payslip for ${month} is in the app.`, data: { month } }).catch(() => {});
  return updated;
}

/** Back to draft (before locking), e.g. to correct something. */
export async function reopenRun(month, { userId, note, now = new Date() }) {
  const run = await loadRun(month);
  if (run.status !== 'APPROVED') throw conflict(run.status === 'LOCKED' ? 'A locked month cannot be reopened; changes become adjustments next month' : 'Only an approved month can be reopened', 'RUN_NOT_APPROVED');
  if (!note?.trim()) throw badRequest('Say why it is reopened');
  const updated = await PayrollRun.findOneAndUpdate({ _id: run._id, status: 'APPROVED' }, { $set: { status: 'DRAFT' }, $push: { history: { action: 'REOPENED', by: userId, at: now, note } } }, { returnDocument: 'after' });
  if (!updated) throw conflict('Someone changed this payroll a moment ago. Reload.');
  await Payslip.updateMany({ runId: run._id }, { $set: { status: 'DRAFT' } });
  return updated;
}

/** Final. The visits counted are stamped so they are never counted again. */
export async function lockRun(month, { userId, note, now = new Date() }) {
  const run = await loadRun(month);
  if (run.status !== 'APPROVED') throw conflict('Approve the payroll before locking it', 'RUN_NOT_APPROVED');
  const updated = await PayrollRun.findOneAndUpdate({ _id: run._id, status: 'APPROVED' }, { $set: { status: 'LOCKED', lockedBy: userId, lockedAt: now }, $push: { history: { action: 'LOCKED', by: userId, at: now, note } } }, { returnDocument: 'after' });
  if (!updated) throw conflict('Someone changed this payroll a moment ago. Reload.');
  const slips = await Payslip.find({ runId: run._id }).select('+visitIds').lean();
  const ids = slips.flatMap((s) => s.visitIds || []);
  if (ids.length) await Visit.updateMany({ _id: { $in: ids }, payrollRunId: null }, { $set: { payrollRunId: run._id } });
  await Payslip.updateMany({ runId: run._id }, { $set: { status: 'LOCKED' } });
  return updated;
}

/** First month after `month` whose payroll is still open (no run, estimate or draft). */
async function nextOpenMonth(month) {
  let m = nextMonth(month);
  for (let i = 0; i < 24; i += 1) {
    const r = await PayrollRun.findOne({ month: m }).select('status').lean();
    if (!r || !FINAL.includes(r.status)) return m;
    m = nextMonth(m);
  }
  return m;
}

/**
 * Locked months changed afterwards (leave approved late, correction approved, absence excused…):
 * each locked month of the last three is worked out again with its own rules and its own counted
 * visits; a difference becomes an adjustment on the next open month. Safe to repeat.
 */
export async function adjustAfterLock({ now = new Date() } = {}) {
  const since = prevMonth(prevMonth(prevMonth(istMonth(now))));
  const runs = await PayrollRun.find({ status: 'LOCKED', month: { $gte: since } }).lean();
  let created = 0;
  for (const run of runs) {
    const slips = await Payslip.find({ runId: run._id }).lean();
    if (!slips.length) continue;
    const nurses = await payrollNurses(run.month, slips.map((s) => s.nurseId));
    const report = await monthReport(run.month, { nurseIds: nurses.map((n) => n._id) });
    for (const s of slips) {
      const nurse = nurses.find((n) => String(n._id) === String(s.nurseId));
      if (!nurse) continue;
      const r = await payslipFor(nurse, run.month, { rules: values(run.rules), report, run });
      if (r.skip) continue;
      const exactNow = r.slip.netPaise - r.slip.roundingPaise;
      const exactThen = s.netPaise - (s.roundingPaise || 0);
      // Adjustments that were on the locked payslip itself are not a change.
      const diff = exactNow - exactThen - (s.lateDiffPaise || 0);
      if (Math.abs(diff) < 100) continue; // under a rupee
      const target = await nextOpenMonth(run.month);
      const claimed = await Payslip.updateOne({ _id: s._id, lateDiffPaise: s.lateDiffPaise || 0 }, { $inc: { lateDiffPaise: diff } });
      if (!claimed.modifiedCount) continue; // another server did it
      await PayrollAdjustment.create({
        nurseId: s.nurseId, month: target, amountPaise: diff, source: 'AFTER_LOCK', fromMonth: run.month,
        reason: `Change to ${run.month} after it was locked (${diff > 0 ? 'more' : 'less'} pay)`,
      });
      created += 1;
    }
  }
  return { checked: runs.length, created };
}

/** Nightly: the current month's estimate; on the draft day, last month's draft. */
export async function runPayrollJobs({ now = new Date() } = {}) {
  const { payroll } = values(await snapshotRules(['payroll']));
  const month = istMonth(now);
  const out = {};
  const est = await PayrollRun.findOne({ month }).select('status calculatedAt').lean();
  if (!est || (est.status === 'ESTIMATE' && istDay(est.calculatedAt) !== istDay(now))) {
    await calculateRun(month, { status: 'ESTIMATE', now });
    out.estimate = month;
  }
  const today = istDay(now);
  const ist = new Date(now.getTime() + 330 * 60_000);
  const hhmm = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
  if (Number(today.slice(8)) >= payroll.draftDay && hhmm >= payroll.draftTime) {
    const last = prevMonth(month);
    const run = await PayrollRun.findOne({ month: last }).select('status').lean();
    if (!run || run.status === 'ESTIMATE') {
      await calculateRun(last, { status: 'DRAFT', now });
      out.draft = last;
      await notifyApprovers(`Payroll draft for ${last} is ready to check.`, last);
    }
  }
  out.afterLock = await adjustAfterLock({ now });
  return out;
}

async function notifyApprovers(body, month) {
  const supers = await User.find({ role: ROLES.ADMIN, status: 'ACTIVE' }).select('adminRole').lean();
  for (const a of supers.filter((u) => u.adminRole === 'SUPER_ADMIN' || !u.adminRole)) {
    notify(a._id, { type: 'PAYROLL_DRAFT', title: 'Payroll draft ready', body, data: { month } }).catch(() => {});
  }
}

/** One nurse's estimate for a month, worked out now and not saved (nurse app). */
export async function previewPayslip(nurseId, month = istMonth()) {
  const nurses = await payrollNurses(month, [nurseId]);
  if (!nurses.length) return null;
  const rules = await snapshotRules(RULE_GROUPS);
  const report = await monthReport(month, { nurseIds: [nurseId] });
  const r = await payslipFor(nurses[0], month, { rules: values(rules), report });
  return r.skip ? null : r.slip;
}

export const orgName = async () => (await Setting.findOne({ key: 'organizationName' }).lean())?.value || 'Clinician India';
