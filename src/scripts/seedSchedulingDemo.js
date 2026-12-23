/**
 * DEVELOPMENT DEMO DATA ONLY for the scheduling screens: a demo shift, two clearly fake demo
 * holidays, work details for the seeded nurses, map pins for the seeded patients (only where
 * missing), repeating visits on the seeded care plans, and then one planner run.
 * Everything it adds is named "(demo)". `--remove` takes it out again.
 * Refuses to run when NODE_ENV=production.
 *
 *   npm run seed:scheduling-demo
 *   npm run seed:scheduling-demo -- --remove
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { Assignment, CarePlan, CareService, Holiday, Patient, Shift, User } from '../models/index.js';
import { generatePlans, resyncPlan, addDays } from '../services/scheduleService.js';
import { istDay } from '../services/workforceService.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create demo scheduling data in production.');
  process.exit(1);
}

await connectDb(env.MONGODB_URI);
const DEMO_PLAN = 'Demo repeating visits';
const nurses = await User.find({ role: 'NURSE', email: /@homecare\.test$/ }).sort({ email: 1 }).lean();
const plans = await CarePlan.find({ title: DEMO_PLAN }).lean();
for (const p of plans) {
  await CarePlan.updateOne({ _id: p._id }, { status: 'COMPLETED', schedule: [] });
  await resyncPlan(p._id);
}
await CarePlan.deleteMany({ title: DEMO_PLAN });
await Holiday.deleteMany({ name: /\(demo\)$/ });
await Shift.deleteMany({ name: /\(demo\)$/ });
await User.updateMany({ _id: { $in: nurses.map((n) => n._id) } }, { $unset: { work: 1 } });
console.log('Removed earlier demo scheduling data.');

if (!process.argv.includes('--remove')) {
  const shift = await Shift.create({ name: 'Day shift (demo)', start: '07:00', end: '19:00', breakMinutes: 30 });
  const today = istDay(new Date());
  await Holiday.create([
    { date: addDays(today, 9), name: 'Demo holiday A (demo)' },
    { date: addDays(today, 23), name: 'Demo holiday B (demo)', optional: true },
  ]);
  const skills = [['WOUND_CARE', 'ELDER_CARE', 'DIABETIC_CARE'], ['IV', 'CATHETER', 'ELDER_CARE']];
  for (const [i, n] of nurses.entries()) {
    await User.updateOne({ _id: n._id }, { work: { skills: skills[i % 2], shiftId: shift._id, maxVisitsPerDay: 6, weeklyOff: i % 2 ? [6] : [0], joiningDate: new Date('2025-06-01') } });
  }
  // Fake map pins for demo patients that have none (spread around central Chennai).
  const pins = [[13.0418, 80.2341], [13.0569, 80.2425], [13.0067, 80.2206]];
  const patients = await Patient.find({ patientCode: { $exists: true } }).sort({ createdAt: 1 }).limit(3);
  for (const [i, p] of patients.entries()) {
    if (!Number.isFinite(p.address?.geo?.lat)) {
      p.address = { ...(p.address?.toObject?.() || {}), geo: { lat: pins[i][0], lng: pins[i][1] } };
      await p.save();
    }
  }
  const service = await CareService.findOne({ active: true }).lean();
  let made = 0;
  for (const [i, p] of patients.entries()) {
    const a = await Assignment.findOne({ patientId: p._id, active: true, isPrimary: true }).lean();
    if (!a) continue;
    const time = ['09:00', '11:30', '15:00'][i];
    const days = i === 1 ? [1, 3, 5] : [1, 2, 3, 4, 5, 6, 0];
    const existing = await CarePlan.findOne({ patientId: p._id, status: 'ACTIVE' });
    const line = { serviceId: service?._id, daysOfWeek: days, time, durationMinutes: 45, active: true };
    if (existing) {
      // Add a demo plan only where the patient has no active plan; otherwise add a line to it.
      if (!existing.schedule?.length) {
        existing.schedule = [line];
        await existing.save();
        await resyncPlan(existing._id);
        made += 1;
      }
    } else {
      const plan = await CarePlan.create({ patientId: p._id, title: DEMO_PLAN, schedule: [line], startDate: new Date() });
      await resyncPlan(plan._id);
      made += 1;
    }
  }
  const r = await generatePlans();
  console.log(`Demo scheduling ready: 1 shift, 2 holidays, ${nurses.length} nurse profiles, ${made} plans with repeating visits. Planner: ${r.created} more visits, ${r.needs} needs.`);
}
await disconnectDb();
