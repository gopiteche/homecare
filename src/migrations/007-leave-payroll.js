/**
 * Phase 4 leave and payroll: leave types (from the yearly days already set in Rules → Leave, or
 * the standard ones), indexes, and database validation for money (whole paise) and run status.
 * Payroll actions are not given to Admin: the Super Admin turns them on if wanted.
 * Safe to run again.
 */
import { IncentivePlan, LeaveBalance, LeaveRequest, LeaveType, PayrollAdjustment, PayrollRun, Payslip, RuleSet, SalaryStructure, Visit } from '../models/index.js';
import { ensureLeaveTypes } from '../services/leaveService.js';

const INT = ['int', 'long'];
const VALIDATORS = {
  salarystructures: {
    bsonType: 'object',
    required: ['nurseId', 'effectiveFrom', 'basePaise'],
    properties: {
      nurseId: { bsonType: 'objectId' },
      effectiveFrom: { bsonType: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
      basePaise: { bsonType: INT, minimum: 0 },
      overtimeHourPaise: { bsonType: INT, minimum: 0 },
    },
  },
  payrollruns: {
    bsonType: 'object',
    required: ['month', 'status'],
    properties: { month: { bsonType: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' }, status: { enum: ['ESTIMATE', 'DRAFT', 'APPROVED', 'LOCKED'] } },
  },
  payslips: {
    bsonType: 'object',
    required: ['runId', 'nurseId', 'month', 'status', 'netPaise'],
    properties: {
      status: { enum: ['ESTIMATE', 'DRAFT', 'APPROVED', 'LOCKED'] },
      grossPaise: { bsonType: INT }, deductionsPaise: { bsonType: INT }, netPaise: { bsonType: INT }, roundingPaise: { bsonType: INT },
    },
  },
  payrolladjustments: {
    bsonType: 'object',
    required: ['nurseId', 'month', 'amountPaise', 'reason'],
    properties: { amountPaise: { bsonType: INT }, month: { bsonType: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' } },
  },
};

export default {
  id: '007-leave-payroll',
  description: 'Leave types and balances, salary structures, incentive plans, payroll runs, payslips and adjustments',
  async up(conn) {
    const existing = new Set((await conn.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, schema] of Object.entries(VALIDATORS)) {
      const opts = { validator: { $jsonSchema: schema }, validationLevel: 'moderate', validationAction: 'error' };
      if (existing.has(name)) await conn.db.command({ collMod: name, ...opts });
      else {
        try {
          await conn.db.createCollection(name, opts);
        } catch (err) {
          if (err?.code !== 48) throw err;
          await conn.db.command({ collMod: name, ...opts });
        }
      }
    }
    for (const model of [LeaveType, LeaveBalance, LeaveRequest, SalaryStructure, IncentivePlan, PayrollRun, Payslip, PayrollAdjustment, Visit]) await model.createIndexes();

    // Yearly days already chosen in Rules → Leave become the leave types' days.
    const old = (await RuleSet.findOne({ group: 'leave' }).lean())?.value || {};
    const overrides = {};
    if (old.annualDays !== undefined) overrides.ANNUAL = { yearlyDays: old.annualDays };
    if (old.sickDays !== undefined) overrides.SICK = { yearlyDays: old.sickDays };
    if (old.emergencyDays !== undefined) overrides.EMERGENCY = { yearlyDays: old.emergencyDays };
    const created = await ensureLeaveTypes(overrides);
    if (created.length && old.otherDays > 0 && !(await LeaveType.exists({ code: 'OTHER' }))) {
      await LeaveType.create({ code: 'OTHER', name: 'Other leave', paid: true, yearlyDays: old.otherDays, order: 4 });
      created.push('OTHER');
    }
    // Requests made with the old "OTHER" type keep working even if no OTHER type was made.
    if (!(await LeaveType.exists({ code: 'OTHER' })) && (await LeaveRequest.exists({ type: 'OTHER' }))) {
      await LeaveType.create({ code: 'OTHER', name: 'Other leave', paid: true, yearlyDays: 0, active: false, order: 4 });
      created.push('OTHER (inactive)');
    }
    return { collections: Object.keys(VALIDATORS), leaveTypes: created };
  },
};
