/**
 * DEVELOPMENT DEMO DATA ONLY: practice visits so the attendance screens have something to show.
 * Not real attendance. Every visit it creates has seriesId "demo-attendance", and
 * `--remove` deletes exactly those. Refuses to run when NODE_ENV=production.
 *
 *   npm run seed:attendance-demo            create the last 3 weeks for the seeded nurses
 *   npm run seed:attendance-demo -- --remove
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import { Assignment, User, Visit } from '../models/index.js';
import { istDay } from '../services/workforceService.js';

const TAG = 'demo-attendance';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create demo attendance in production.');
  process.exit(1);
}

await connectDb(env.MONGODB_URI);
const removed = await Visit.deleteMany({ seriesId: TAG });
console.log(`Removed ${removed.deletedCount} earlier demo visits.`);

if (!process.argv.includes('--remove')) {
  const nurses = await User.find({ role: 'NURSE', email: /@homecare\.test$/ }).select('_id email').lean();
  // Simple repeatable pattern (no randomness): mostly on time, some late, an occasional miss, Sundays off.
  const lateEvery = { 0: 4, 1: 6 };
  const missEvery = { 0: 9, 1: 11 };
  let created = 0;
  for (const [i, nurse] of nurses.entries()) {
    const assignment = await Assignment.findOne({ nurseId: nurse._id, active: true }).lean();
    if (!assignment) continue;
    for (let back = 21; back >= 1; back -= 1) {
      const day = istDay(new Date(Date.now() - back * 86400_000));
      if (new Date(`${day}T00:00:00Z`).getUTCDay() === 0) continue; // Sunday off
      const start = new Date(`${day}T09:00:00+05:30`);
      const end = new Date(`${day}T10:00:00+05:30`);
      const base = { patientId: assignment.patientId, nurseId: nurse._id, scheduledStart: start, scheduledEnd: end, seriesId: TAG };
      if (back % (missEvery[i] || 10) === 0) {
        await Visit.create({ ...base, status: 'MISSED' });
      } else {
        const lateBy = back % (lateEvery[i] || 5) === 0 ? 25 : 3;
        const inAt = new Date(start.getTime() + lateBy * 60_000);
        await Visit.create({
          ...base,
          status: 'COMPLETED',
          checkIn: { at: inAt },
          checkOut: { at: new Date(inAt.getTime() + 55 * 60_000) },
          assessment: {
            isDraft: false,
            vitals: back % 7 === 3 ? undefined : { systolic: 128 + (back % 6), diastolic: 82, pulse: 76 + (back % 5), spo2: 97, recordedAt: new Date(inAt.getTime() + 10 * 60_000) },
            intakeOutput: back % 2 ? { oralMl: 600 + back * 10, urineMl: 450 } : undefined,
            handoverNote: back % 3 === 1 ? `Demo handover note (day -${back}). Development data only.` : undefined,
            observations: 'Demo entry',
          },
          summary: 'Demo visit for testing the attendance screens.',
          summaryApproved: false,
        });
      }
      created += 1;
    }
  }
  console.log(`Created ${created} DEMO visits tagged "${TAG}" for ${nurses.length} test nurses. Remove with --remove.`);
}
await disconnectDb();
