/**
 * Phase 4: leave types and balances, salary structures, incentive plans, payroll runs, payslips
 * and adjustments. All money is integer paise. Salary structures are never edited: a change is a
 * new row from a date. Payslips of an approved or locked run are never edited; a change found
 * later becomes an adjustment in the next open month.
 */
import mongoose from 'mongoose';
import { AppError } from '../utils/errors.js';

const { Schema } = mongoose;
const paise = { type: Number, validate: { validator: Number.isInteger, message: 'Money must be whole paise' } };
const day = { type: String, match: /^\d{4}-\d{2}-\d{2}$/ };
const month = { type: String, match: /^\d{4}-(0[1-9]|1[0-2])$/ };

/* ------------------------------------------------------------------ leave */

const leaveTypeSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, match: /^[A-Z][A-Z0-9_]{1,19}$/ },
    name: { type: String, required: true, maxlength: 60 },
    nameTa: { type: String, maxlength: 60 },
    paid: { type: Boolean, default: true },
    yearlyDays: { type: Number, min: 0, max: 365, default: 0 }, // 0 with paid=false: unlimited unpaid leave
    carryForwardMax: { type: Number, min: 0, max: 365, default: 0 },
    halfDayAllowed: { type: Boolean, default: true },
    documentAfterDays: { type: Number, min: 0, max: 60, default: 0 }, // 0 = never; e.g. sick leave over 2 days
    autoApprove: { type: Boolean, default: true }, // still needs Rules → Leave → auto-approve on
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
export const LeaveType = mongoose.model('LeaveType', leaveTypeSchema);

/**
 * One row per nurse, year and leave type, opened at the start of the year: days carried from
 * last year (fixed once that year is over) and any change by the office. The year's days come
 * from the leave type (less for a nurse who joined that year); used and pending days are always
 * counted from the leave requests. Nothing else is stored, so a policy change applies at once.
 */
const leaveBalanceSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    year: { type: Number, required: true },
    type: { type: String, required: true },
    carried: { type: Number, min: 0, default: 0 },
    adjustment: { type: Number, default: 0 }, // + or −, by the office
    adjustments: [{ days: Number, note: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, _id: false }],
  },
  { timestamps: true },
);
leaveBalanceSchema.index({ nurseId: 1, year: 1, type: 1 }, { unique: true });
export const LeaveBalance = mongoose.model('LeaveBalance', leaveBalanceSchema);

/* ------------------------------------------------------------------ salary */

const allowanceSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 60 },
    amountPaise: paise, // fixed a month …
    percentOfBase: { type: Number, min: 0, max: 200 }, // … or a % of base
  },
  { _id: false },
);

const salaryStructureSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    effectiveFrom: { ...day, required: true },
    basePaise: { ...paise, required: true, min: 0 },
    allowances: [allowanceSchema],
    deductions: [{ name: { type: String, required: true, maxlength: 60 }, amountPaise: { ...paise, required: true, min: 0 }, _id: false }], // fixed each month
    incentivePlanId: { type: Schema.Types.ObjectId, ref: 'IncentivePlan' },
    overtimeHourPaise: { ...paise, min: 0, default: 0 }, // 0 = overtime not paid
    statutory: {
      pf: { type: Boolean, default: false },
      esi: { type: Boolean, default: false },
      pt: { type: Boolean, default: false },
      tdsMonthlyPaise: { ...paise, min: 0, default: 0 }, // worked out by the accountant
    },
    note: { type: String, maxlength: 300 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
salaryStructureSchema.index({ nurseId: 1, effectiveFrom: 1 }, { unique: true });
const noEdit = function noEdit() {
  throw new AppError(409, 'STRUCTURE_IMMUTABLE', 'A salary structure is never changed. Add a new one from the date the salary changes.');
};
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) salaryStructureSchema.pre(op, noEdit);
salaryStructureSchema.pre('save', function blockResave() {
  if (!this.isNew) noEdit();
});
export const SalaryStructure = mongoose.model('SalaryStructure', salaryStructureSchema);

const incentivePlanSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    type: { type: String, enum: ['FIXED', 'PER_VISIT', 'SLABS'], required: true },
    target: { type: Number, min: 0, max: 10000, default: 0 }, // visits in the month
    amountPaise: { ...paise, min: 0 }, // FIXED: bonus when visits ≥ target
    ratePaise: { ...paise, min: 0 }, // PER_VISIT: for each visit above target
    slabs: [{ from: { type: Number, min: 1 }, to: { type: Number, min: 1 }, ratePaise: { ...paise, min: 0 }, _id: false }], // SLABS; `to` empty = no upper end
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const IncentivePlan = mongoose.model('IncentivePlan', incentivePlanSchema);

/* ------------------------------------------------------------------ payroll */

export const RUN_STATUS = ['ESTIMATE', 'DRAFT', 'APPROVED', 'LOCKED'];

const payrollRunSchema = new Schema(
  {
    month: { ...month, required: true, unique: true },
    status: { type: String, enum: RUN_STATUS, required: true, index: true },
    rules: Schema.Types.Mixed, // snapshot { group: { version, value } } used for every payslip of the run
    totals: { count: Number, grossPaise: Number, deductionsPaise: Number, netPaise: Number, anomalies: Number, skipped: Number },
    skipped: [{ nurseId: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String, _id: false }],
    calculatedAt: Date,
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    lockedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    lockedAt: Date,
    history: [{ action: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, note: String, _id: false }],
  },
  { timestamps: true },
);
export const PayrollRun = mongoose.model('PayrollRun', payrollRunSchema);

const payslipSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'PayrollRun', required: true, index: true },
    month: { ...month, required: true },
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: { type: String, enum: RUN_STATUS, required: true }, // copy of the run's, so a nurse query needs no join
    lines: [{ code: String, label: String, kind: { type: String, enum: ['EARNING', 'DEDUCTION'] }, amountPaise: paise, note: String, _id: false }],
    grossPaise: paise,
    deductionsPaise: paise,
    netPaise: paise,
    roundingPaise: paise,
    days: { month: Number, salaryDays: Number, employed: Number, unpaid: Number, worked: Number, leave: Number, absent: Number },
    unpaid: [{ date: String, days: Number, why: String, _id: false }],
    visits: { counted: Number, fromEarlier: Number, notVerified: Number, target: Number },
    visitIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Visit' }], select: false }, // counted; stamped when the run is locked
    incentiveWorkings: String,
    overtimeHours: Number,
    structureIds: [{ type: Schema.Types.ObjectId, ref: 'SalaryStructure' }],
    adjustmentIds: [{ type: Schema.Types.ObjectId, ref: 'PayrollAdjustment' }],
    anomalies: [{ code: String, text: String, _id: false }],
    lateDiffPaise: { ...paise, default: 0 }, // already sent on as adjustments after locking
  },
  { timestamps: true },
);
payslipSchema.index({ runId: 1, nurseId: 1 }, { unique: true });
// An approved or locked payslip is final: only its status (approve → lock, or reopen) and the
// amount already sent on as later adjustments may change, and it cannot be deleted.
const FINAL = ['APPROVED', 'LOCKED'];
const ALLOWED = new Set(['status', 'lateDiffPaise', 'updatedAt']);
payslipSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function guardFinal() {
  const u = this.getUpdate() || {};
  const keys = Object.entries(u).flatMap(([k, v]) => (k.startsWith('$') ? Object.keys(v || {}) : [k]));
  if (keys.some((k) => !ALLOWED.has(k))) this.where({ status: { $nin: FINAL } });
});
payslipSchema.pre(['deleteOne', 'deleteMany'], function guardDelete() {
  this.where({ status: { $nin: FINAL } });
});
payslipSchema.index({ nurseId: 1, month: -1 });
export const Payslip = mongoose.model('Payslip', payslipSchema);

const payrollAdjustmentSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    month: { ...month, required: true, index: true }, // month whose payslip it goes on
    amountPaise: { ...paise, required: true }, // + pay more, − recover
    reason: { type: String, required: true, maxlength: 300 },
    source: { type: String, enum: ['MANUAL', 'AFTER_LOCK'], default: 'MANUAL' },
    fromMonth: month, // AFTER_LOCK: the locked month that changed
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelled: { type: Boolean, default: false },
  },
  { timestamps: true },
);
export const PayrollAdjustment = mongoose.model('PayrollAdjustment', payrollAdjustmentSchema);
