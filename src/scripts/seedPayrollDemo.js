/**
 * DEVELOPMENT DEMO DATA ONLY for the leave and payroll screens: one demo incentive plan and a
 * demo salary structure for each seeded test nurse (notes and names end in "(demo)"). The
 * amounts are made-up placeholders to show the screens working, not real salaries or rates.
 * Statutory deductions stay off. `--remove` takes the demo plan, structures and adjustments
 * out again (payroll runs already worked out are left alone; work them out again after).
 * Refuses to run when NODE_ENV=production.
 *
 *   npm run seed:payroll-demo
 *   npm run seed:payroll-demo -- --remove
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { IncentivePlan, PayrollAdjustment, SalaryStructure, User } from '../models/index.js';
import { ensureLeaveTypes } from '../services/leaveService.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create demo payroll data in production.');
  process.exit(1);
}

await connectDb(env.MONGODB_URI);
await SalaryStructure.deleteMany({ note: /\(demo\)$/ });
await PayrollAdjustment.deleteMany({ reason: /\(demo\)$/ });
await IncentivePlan.deleteMany({ name: /\(demo\)$/ });
console.log('Removed earlier demo payroll data.');

if (!process.argv.includes('--remove')) {
  await ensureLeaveTypes();
  const admin = await User.findOne({ role: 'ADMIN' }).select('_id').lean();
  const nurses = await User.find({ role: 'NURSE', email: /@homecare\.test$/ }).select('_id').sort({ createdAt: 1 }).lean();
  const plan = await IncentivePlan.create({
    name: 'Visit bonus (demo)', type: 'PER_VISIT', target: 20, ratePaise: 10000, active: true, createdBy: admin?._id,
  });
  const ist = new Date(Date.now() + 330 * 60000);
  const firstOfLastMonth = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  let n = 0;
  for (const nurse of nurses) {
    // Placeholder figures, stepped per nurse so the table is not all the same.
    const basePaise = (15000 + n * 1000) * 100;
    await SalaryStructure.create({
      nurseId: nurse._id, effectiveFrom: firstOfLastMonth, basePaise,
      allowances: [{ name: 'Travel (demo)', amountPaise: 150000 }],
      deductions: [], incentivePlanId: plan._id, overtimeHourPaise: 10000,
      statutory: { pf: false, esi: false, pt: false, tdsMonthlyPaise: 0 },
      note: 'Placeholder salary (demo)', createdBy: admin?._id,
    });
    n += 1;
  }
  if (nurses[0]) {
    await PayrollAdjustment.create({
      nurseId: nurses[0]._id, month: ist.toISOString().slice(0, 7), amountPaise: 50000,
      reason: 'Uniform refund (demo)', source: 'MANUAL', createdBy: admin?._id,
    });
  }
  console.log(`Demo payroll: 1 incentive plan, ${n} salary structures from ${firstOfLastMonth}, ${nurses[0] ? 1 : 0} adjustment. Placeholder amounts only.`);
}
await disconnectDb();
