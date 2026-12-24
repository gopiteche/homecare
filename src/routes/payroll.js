/**
 * Leave types and balances, salary structures, incentive plans, adjustments, payroll runs and
 * payslips. Admin routes (mounted at /admin) are checked in actionPolicy.js:
 *   read payroll: payroll.view · change: payroll.manage · approve/reopen/lock: payroll.approve
 *   (Super Admin only) · leave types: rules.edit · leave balance changes: leave.approve.
 * Nurse routes: her own payslips (approved or locked only) and her own estimate.
 */
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { z } from 'zod';
import { IncentivePlan, LeaveType, PayrollAdjustment, PayrollRun, Payslip, SalaryStructure, User } from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { adjustBalance, leaveBalances, leaveTypes } from '../services/leaveService.js';
import { approveRun, calculateRun, lockRun, orgName, previewPayslip, reopenRun } from '../services/payroll/runService.js';
import { payslipPdf } from '../services/payroll/payslipPdf.js';
import { istDay, istMonth } from '../services/workforceService.js';
import { ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const paise = z.number().int().min(0).max(100_000_000); // up to ₹10 lakh a line
const FINAL = ['APPROVED', 'LOCKED'];

/* ================================================================== admin */

export const adminPayroll = Router();
adminPayroll.use(requireRole(ROLES.ADMIN));

/* ---------------------------------------------------------------- leave types */

const leaveTypeBody = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,19}$/, 'Code: capital letters, digits, _ (2–20)'),
  name: z.string().trim().min(2).max(60),
  nameTa: z.string().trim().max(60).optional(),
  paid: z.boolean(),
  yearlyDays: z.number().min(0).max(365).multipleOf(0.5),
  carryForwardMax: z.number().min(0).max(365).multipleOf(0.5).default(0),
  halfDayAllowed: z.boolean().default(true),
  documentAfterDays: z.number().int().min(0).max(60).default(0),
  autoApprove: z.boolean().default(true),
  order: z.number().int().min(0).max(100).default(10),
  active: z.boolean().default(true),
});

adminPayroll.get('/leave-types', async (_req, res) => res.json({ data: await leaveTypes({ all: true }) }));

adminPayroll.post('/leave-types', validate({ body: leaveTypeBody }), async (req, res) => {
  await leaveTypes(); // the standard ones first, so a new install keeps them
  if (await LeaveType.exists({ code: req.body.code })) throw conflict('A leave type with this code exists');
  const t = await LeaveType.create(req.body);
  await audit(req, 'LEAVE_TYPE_CREATE', 'LeaveType', t._id, undefined, { code: t.code });
  res.status(201).json({ leaveType: t });
});

adminPayroll.patch('/leave-types/:id', validate({ params: idParam, body: leaveTypeBody.omit({ code: true }).partial() }), async (req, res) => {
  const before = await LeaveType.findById(req.params.id).lean();
  if (!before) throw notFound('Leave type not found');
  const t = await LeaveType.findByIdAndUpdate(req.params.id, { $set: req.body }, { returnDocument: 'after' });
  const changes = Object.fromEntries(Object.keys(req.body).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(t[k])).map((k) => [k, { from: before[k], to: t[k] }]));
  await audit(req, 'LEAVE_TYPE_UPDATE', 'LeaveType', t._id, changes);
  res.json({ leaveType: t });
});

/* ---------------------------------------------------------------- leave balances */

adminPayroll.get('/leave-balances', validate({ query: z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }) }), async (req, res) => {
  const year = req.query.year || Number(istDay(new Date()).slice(0, 4));
  const nurses = await User.find({ role: ROLES.NURSE, status: 'ACTIVE' }).select('name employeeId work').sort({ 'name.first': 1 }).lean();
  const data = [];
  for (const n of nurses) data.push({ nurse: { _id: n._id, name: n.name, employeeId: n.employeeId }, types: await leaveBalances(n, year) });
  res.json({ year, types: await leaveTypes({ all: true }), data });
});

adminPayroll.post(
  '/leave-balances/adjust',
  validate({ body: z.object({ nurseId: objectId, year: z.number().int().min(2000).max(2100), type: z.string().trim().toUpperCase(), days: z.number().min(-365).max(365).multipleOf(0.5).refine((d) => d !== 0, 'Enter the days to add or take away'), note: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    const row = await adjustBalance({ ...req.body, userId: req.user._id });
    await audit(req, 'LEAVE_BALANCE_ADJUST', 'LeaveBalance', row._id, undefined, { nurseId: req.body.nurseId, year: req.body.year, type: req.body.type, days: req.body.days, note: req.body.note });
    res.json({ balance: row });
  },
);

/* ---------------------------------------------------------------- salary structures */

const structureBody = z.object({
  nurseId: objectId,
  effectiveFrom: day,
  basePaise: paise,
  allowances: z.array(z.object({ name: z.string().trim().min(1).max(60), amountPaise: paise.optional(), percentOfBase: z.number().min(0).max(200).optional() })
    .refine((a) => (a.amountPaise === undefined) !== (a.percentOfBase === undefined), 'An allowance is an amount or a % of base'))
    .max(20).default([]),
  deductions: z.array(z.object({ name: z.string().trim().min(1).max(60), amountPaise: paise })).max(20).default([]),
  incentivePlanId: objectId.nullable().optional(),
  overtimeHourPaise: paise.default(0),
  statutory: z.object({ pf: z.boolean().default(false), esi: z.boolean().default(false), pt: z.boolean().default(false), tdsMonthlyPaise: paise.default(0) }).default({}),
  note: z.string().trim().max(300).optional(),
});

/** Nurses with their salary structure today (and the next one, if a change is set). */
adminPayroll.get('/payroll/nurses', async (_req, res) => {
  const today = istDay(new Date());
  const nurses = await User.find({ role: ROLES.NURSE }).select('name employeeId status work.joiningDate work.exitDate').sort({ 'name.first': 1 }).lean();
  const all = await SalaryStructure.find({ nurseId: { $in: nurses.map((n) => n._id) } }).populate('incentivePlanId', 'name type').sort({ effectiveFrom: 1 }).lean();
  const data = nurses.map((n) => {
    const mine = all.filter((s) => String(s.nurseId) === String(n._id));
    const current = [...mine].reverse().find((s) => s.effectiveFrom <= today) || null;
    const next = mine.find((s) => s.effectiveFrom > today) || null;
    return { nurse: n, current, next, count: mine.length };
  });
  res.json({ data });
});

adminPayroll.get('/payroll/structures', validate({ query: z.object({ nurseId: objectId }) }), async (req, res) => {
  const data = await SalaryStructure.find({ nurseId: req.query.nurseId }).populate('incentivePlanId', 'name type').populate('createdBy', 'name').sort({ effectiveFrom: -1 }).lean();
  res.json({ data });
});

adminPayroll.post('/payroll/structures', validate({ body: structureBody }), async (req, res) => {
  const nurse = await User.findOne({ _id: req.body.nurseId, role: ROLES.NURSE }).select('_id').lean();
  if (!nurse) throw notFound('Nurse not found');
  // A month already approved or locked cannot get a new salary from inside it.
  const finalRun = await PayrollRun.findOne({ month: { $gte: req.body.effectiveFrom.slice(0, 7) }, status: { $in: FINAL } }).sort({ month: -1 }).select('month status').lean();
  if (finalRun) throw conflict(`Payroll for ${finalRun.month} is ${finalRun.status.toLowerCase()}. A new salary can start after it; use an adjustment for earlier months.`, 'MONTH_FINAL');
  if (req.body.incentivePlanId && !(await IncentivePlan.exists({ _id: req.body.incentivePlanId }))) throw badRequest('Incentive plan not found');
  if (await SalaryStructure.exists({ nurseId: req.body.nurseId, effectiveFrom: req.body.effectiveFrom })) throw conflict('This nurse already has a salary starting that day');
  const s = await SalaryStructure.create({ ...req.body, incentivePlanId: req.body.incentivePlanId || undefined, createdBy: req.user._id });
  await audit(req, 'SALARY_STRUCTURE_CREATE', 'SalaryStructure', s._id, undefined, { nurseId: req.body.nurseId, effectiveFrom: s.effectiveFrom, basePaise: s.basePaise });
  res.status(201).json({ structure: s });
});

/* ---------------------------------------------------------------- incentive plans */

const planBody = z.object({
  name: z.string().trim().min(2).max(80),
  type: z.enum(['FIXED', 'PER_VISIT', 'SLABS']),
  target: z.number().int().min(0).max(10000),
  amountPaise: paise.optional(),
  ratePaise: paise.optional(),
  slabs: z.array(z.object({ from: z.number().int().min(1), to: z.number().int().min(1).nullable().optional(), ratePaise: paise })).max(10).optional(),
  active: z.boolean().default(true),
}).superRefine((p, ctx) => {
  if (p.type === 'FIXED' && p.amountPaise === undefined) ctx.addIssue({ code: 'custom', message: 'Enter the bonus amount' });
  if (p.type === 'PER_VISIT' && p.ratePaise === undefined) ctx.addIssue({ code: 'custom', message: 'Enter the amount for each visit above target' });
  if (p.type === 'SLABS') {
    const s = [...(p.slabs || [])].sort((a, b) => a.from - b.from);
    if (!s.length) ctx.addIssue({ code: 'custom', message: 'Add at least one slab' });
    for (let i = 0; i < s.length; i += 1) {
      if (s[i].to && s[i].to < s[i].from) ctx.addIssue({ code: 'custom', message: `Slab ${s[i].from}: “to” is before “from”` });
      if (i && (!s[i - 1].to || s[i - 1].to >= s[i].from)) ctx.addIssue({ code: 'custom', message: `Slabs overlap at ${s[i].from}` });
    }
  }
});

adminPayroll.get('/payroll/incentive-plans', async (_req, res) => res.json({ data: await IncentivePlan.find().sort({ active: -1, name: 1 }).lean() }));
adminPayroll.post('/payroll/incentive-plans', validate({ body: planBody }), async (req, res) => {
  const p = await IncentivePlan.create({ ...req.body, createdBy: req.user._id });
  await audit(req, 'INCENTIVE_PLAN_CREATE', 'IncentivePlan', p._id, undefined, { name: p.name, type: p.type });
  res.status(201).json({ plan: p });
});
// A plan in use is not changed (past payslips must stay explainable): only switched off.
adminPayroll.patch('/payroll/incentive-plans/:id', validate({ params: idParam, body: z.object({ active: z.boolean() }) }), async (req, res) => {
  const p = await IncentivePlan.findByIdAndUpdate(req.params.id, { $set: { active: req.body.active } }, { returnDocument: 'after' });
  if (!p) throw notFound('Plan not found');
  await audit(req, 'INCENTIVE_PLAN_UPDATE', 'IncentivePlan', p._id, { active: { to: p.active } });
  res.json({ plan: p });
});

/* ---------------------------------------------------------------- adjustments */

adminPayroll.get('/payroll/adjustments', validate({ query: z.object({ month: month.optional() }) }), async (req, res) => {
  const data = await PayrollAdjustment.find(req.query.month ? { month: req.query.month } : {}).populate('nurseId', 'name employeeId').populate('createdBy', 'name').sort({ createdAt: -1 }).limit(300).lean();
  res.json({ data });
});
adminPayroll.post(
  '/payroll/adjustments',
  validate({ body: z.object({ nurseId: objectId, month, amountPaise: z.number().int().min(-100_000_000).max(100_000_000).refine((v) => v !== 0, 'Enter an amount'), reason: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    const run = await PayrollRun.findOne({ month: req.body.month }).select('status').lean();
    if (run && FINAL.includes(run.status)) throw conflict(`Payroll for ${req.body.month} is ${run.status.toLowerCase()}. Choose a later month.`, 'MONTH_FINAL');
    const a = await PayrollAdjustment.create({ ...req.body, source: 'MANUAL', createdBy: req.user._id });
    await audit(req, 'PAYROLL_ADJUSTMENT', 'PayrollAdjustment', a._id, undefined, { nurseId: req.body.nurseId, month: a.month, amountPaise: a.amountPaise });
    res.status(201).json({ adjustment: a });
  },
);
adminPayroll.post('/payroll/adjustments/:id/cancel', validate({ params: idParam }), async (req, res) => {
  const a = await PayrollAdjustment.findById(req.params.id);
  if (!a || a.cancelled) throw notFound('Adjustment not found');
  const run = await PayrollRun.findOne({ month: a.month }).select('status').lean();
  if (run && FINAL.includes(run.status)) throw conflict('That month is already approved or locked');
  if (a.source === 'AFTER_LOCK') throw conflict('This adjustment comes from a change to a locked month and cannot be removed');
  a.cancelled = true;
  await a.save();
  await audit(req, 'PAYROLL_ADJUSTMENT_CANCEL', 'PayrollAdjustment', a._id);
  res.json({ adjustment: a });
});

/* ---------------------------------------------------------------- runs and payslips */

adminPayroll.get('/payroll/runs', async (_req, res) => {
  res.json({ data: await PayrollRun.find().select('-rules').populate('approvedBy lockedBy', 'name').sort({ month: -1 }).limit(36).lean(), currentMonth: istMonth() });
});

adminPayroll.get('/payroll/runs/:month', validate({ params: z.object({ month }) }), async (req, res) => {
  const run = await PayrollRun.findOne({ month: req.params.month }).populate('approvedBy lockedBy history.by skipped.nurseId', 'name employeeId').lean();
  if (!run) return res.json({ run: null, payslips: [] });
  const payslips = await Payslip.find({ runId: run._id }).populate('nurseId', 'name employeeId').lean();
  payslips.sort((a, b) => (a.nurseId?.name?.first || '').localeCompare(b.nurseId?.name?.first || ''));
  res.json({ run, payslips });
});

adminPayroll.post('/payroll/runs/:month/calculate', validate({ params: z.object({ month }) }), async (req, res) => {
  const run = await calculateRun(req.params.month, { userId: req.user._id });
  await audit(req, 'PAYROLL_CALCULATE', 'PayrollRun', run._id, undefined, { month: run.month, status: run.status, count: run.totals.count });
  res.json({ run });
});

const decisionBody = z.object({ note: z.string().trim().max(300).optional() });
for (const [action, fn] of [['approve', approveRun], ['reopen', reopenRun], ['lock', lockRun]]) {
  adminPayroll.post(`/payroll/runs/:month/${action}`, validate({ params: z.object({ month }), body: decisionBody }), async (req, res) => {
    const run = await fn(req.params.month, { userId: req.user._id, note: req.body.note });
    await audit(req, `PAYROLL_${action.toUpperCase()}`, 'PayrollRun', run._id, { status: { to: run.status } }, { month: run.month, note: req.body.note });
    res.json({ run });
  });
}

async function sendPdf(res, slip) {
  const [run, nurse, org] = await Promise.all([PayrollRun.findById(slip.runId).lean(), User.findById(slip.nurseId).select('name employeeId').lean(), orgName()]);
  const pdf = await payslipPdf({ slip, nurse, org, run });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="payslip_${slip.month}.pdf"`, 'Cache-Control': 'private, no-store' });
  res.send(pdf);
}

adminPayroll.get('/payroll/payslips/:id/pdf', validate({ params: idParam }), async (req, res) => {
  const slip = await Payslip.findById(req.params.id).lean();
  if (!slip) throw notFound('Payslip not found');
  await audit(req, 'PAYSLIP_VIEW', 'Payslip', slip._id, undefined, { nurseId: String(slip.nurseId), month: slip.month });
  await sendPdf(res, slip);
});

/* ================================================================== nurse */

export const nursePay = Router();
nursePay.use(['/payslips', '/salary-estimate'], requireRole(ROLES.NURSE));

const ownFields = 'month status lines grossPaise deductionsPaise netPaise roundingPaise days unpaid visits incentiveWorkings overtimeHours createdAt';

/** Her own payslips, approved or locked only (a draft is not shown to the nurse). */
nursePay.get('/payslips', async (req, res) => {
  const data = await Payslip.find({ nurseId: req.user._id, status: { $in: FINAL } }).select(ownFields).sort({ month: -1 }).limit(24).lean();
  res.json({ data });
});

nursePay.get('/payslips/:id/pdf', validate({ params: idParam }), async (req, res) => {
  const slip = await Payslip.findOne({ _id: req.params.id, nurseId: req.user._id, status: { $in: FINAL } }).lean();
  if (!slip) throw notFound('Payslip not found');
  await sendPdf(res, slip);
});

/**
 * A link to open the PDF in the phone's browser (the app has no file viewer): valid for
 * 5 minutes, for this payslip only, and never accepted as a login token (own audience).
 */
const LINK_AUD = 'payslip-pdf';
nursePay.post('/payslips/:id/link', validate({ params: idParam }), async (req, res) => {
  const slip = await Payslip.findOne({ _id: req.params.id, nurseId: req.user._id, status: { $in: FINAL } }).select('_id').lean();
  if (!slip) throw notFound('Payslip not found');
  const t = jwt.sign({ sid: String(slip._id), uid: String(req.user._id) }, env.JWT_ACCESS_SECRET, { expiresIn: '5m', audience: LINK_AUD, issuer: env.JWT_ISSUER });
  res.json({ url: `/api/v1/public/payslip-pdf?t=${encodeURIComponent(t)}`, expiresInSeconds: 300 });
});

/** Opened from the link above, without a login. */
export const publicPay = Router();
publicPay.get('/public/payslip-pdf', validate({ query: z.object({ t: z.string().min(20).max(2000) }) }), async (req, res) => {
  let claims;
  try {
    claims = jwt.verify(req.query.t, env.JWT_ACCESS_SECRET, { audience: LINK_AUD, issuer: env.JWT_ISSUER });
  } catch {
    throw notFound('This link has expired. Open the payslip again from the app.');
  }
  const slip = await Payslip.findOne({ _id: claims.sid, nurseId: claims.uid, status: { $in: FINAL } }).lean();
  if (!slip) throw notFound('Payslip not found');
  await sendPdf(res, slip);
});

/** This month so far: worked out now from her attendance, leave and visits. Not final. */
nursePay.get('/salary-estimate', async (req, res) => {
  const slip = await previewPayslip(req.user._id, istMonth());
  if (!slip) return res.json({ estimate: null });
  const { visitIds, structureIds, adjustmentIds, nurseId, ...rest } = slip; // eslint-disable-line no-unused-vars
  res.json({ estimate: rest });
});
