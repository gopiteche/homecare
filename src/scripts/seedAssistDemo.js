/**
 * DEVELOPMENT DEMO DATA ONLY for Phase 5: medicine times with reminders on the seeded test
 * patients' existing medicines (morning 08:00 and night 20:00), so medicine reminders can be
 * seen working. `--remove` takes the times and reminders off again.
 * Refuses to run when NODE_ENV=production.
 *
 *   npm run seed:assist-demo
 *   npm run seed:assist-demo -- --remove
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { CaregiverLink, Patient, User } from '../models/index.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to change data for a demo in production.');
  process.exit(1);
}
await connectDb(env.MONGODB_URI);
// Only patients linked to the seeded test accounts (@homecare.test).
const testUsers = (await User.find({ email: /@homecare\.test$/ }).select('_id').lean()).map((u) => u._id);
const linked = (await CaregiverLink.find({ caregiverUserId: { $in: testUsers } }).select('patientId').lean()).map((l) => l.patientId);
const patients = await Patient.find({ $or: [{ userId: { $in: testUsers } }, { _id: { $in: linked } }] });
const remove = process.argv.includes('--remove');
for (const p of patients) {
  p.currentMedications = (p.currentMedications || []).map((m) => {
    const o = m.toObject();
    if (remove) { delete o.times; delete o.remind; } else { o.times = ['08:00', '20:00']; o.remind = true; }
    return o;
  });
  await p.save();
}
console.log(`${remove ? 'Removed' : 'Set'} demo medicine times on ${patients.length} test patient(s).`);
await disconnectDb();
