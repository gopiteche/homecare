/**
 * Nurse attendance and automation: day status worked out from check-ins and leave (IST days),
 * month totals, leave balance, admin report and export, leave clashes, automatic late /
 * checkout alerts, evening digest, case sheets, patient visit ratings and health trends.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, W, A;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-workforce';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_workforce');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  W = await import('../src/services/workforceService.js');
  A = await import('../src/services/automationService.js');
  request = (await import('supertest')).default;
  await connectDb(process.env.MONGODB_URI);
  seedData = await seed();
  await mongoose.connection.syncIndexes();
  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const who of ['admin', 'nurse1', 'nurse2', 'patient1', 'family1']) {
    const res = await request(base).post('/api/v1/auth/login').send({ identifier: `${who}@homecare.test`, password: seedData.password, device: { deviceId: `${who}-wf`, platform: 'android' } });
    assert.equal(res.status, 200, `${who} login`);
    tokens[who] = res.body.accessToken;
  }
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-workforce', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
  };
};
/** An IST wall-clock time as a Date. */
const ist = (s) => new Date(`${s}:00+05:30`);
const HOME = { lat: 13.04, lng: 80.25, accuracy: 5 };
const notes = (userId, type) => M.Notification.find({ userId, type }).lean();

describe('attendance worked out from visits', () => {
  const MONTH = '2025-03';

  before(async () => {
    const n1 = seedData.nurse1._id;
    const p1 = seedData.patients[0]._id;
    const base = { nurseId: n1, patientId: p1 };
    await M.Visit.create([
      // on time, case sheet with vitals, rated 5
      { ...base, scheduledStart: ist('2025-03-03T09:00'), scheduledEnd: ist('2025-03-03T10:00'), status: 'COMPLETED', checkIn: { at: ist('2025-03-03T09:05') }, checkOut: { at: ist('2025-03-03T10:00') }, assessment: { isDraft: false, vitals: { pulse: 80 } }, feedback: { rating: 5, at: new Date() } },
      // 40 minutes late, no vitals
      { ...base, scheduledStart: ist('2025-03-04T09:00'), scheduledEnd: ist('2025-03-04T10:00'), status: 'COMPLETED', checkIn: { at: ist('2025-03-04T09:40') }, checkOut: { at: ist('2025-03-04T10:30') }, assessment: { isDraft: false, observations: 'ok' } },
      // never checked in
      { ...base, scheduledStart: ist('2025-03-05T09:00'), scheduledEnd: ist('2025-03-05T10:00'), status: 'MISSED' },
      // cancelled: the day stays off
      { ...base, scheduledStart: ist('2025-03-06T09:00'), scheduledEnd: ist('2025-03-06T10:00'), status: 'CANCELLED' },
      // on approved leave that day
      { ...base, scheduledStart: ist('2025-03-11T10:00'), scheduledEnd: ist('2025-03-11T11:00'), status: 'MISSED' },
      // 12-hour night shift belongs to its start day
      { ...base, scheduledStart: ist('2025-03-20T20:00'), scheduledEnd: ist('2025-03-21T08:00'), status: 'COMPLETED', checkIn: { at: ist('2025-03-20T19:55') }, checkOut: { at: ist('2025-03-21T08:05') }, assessment: { isDraft: false, vitals: { pulse: 72 } } },
    ]);
    await M.LeaveRequest.create({ nurseId: n1, type: 'SICK', reason: 'Fever and rest', status: 'APPROVED', startDate: new Date('2025-03-10T00:00:00Z'), endDate: new Date('2025-03-11T23:59:59.999Z') });
  });

  test('nurse sees each day and the month totals', async () => {
    const r = await api('nurse1').get(`/attendance/summary?month=${MONTH}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const day = (d) => r.body.days.find((x) => x.date === `${MONTH}-${d}`);
    assert.equal(r.body.days.length, 31);
    assert.equal(day('03').status, 'PRESENT');
    assert.equal(day('04').status, 'LATE');
    assert.equal(day('04').lateMinutes, 40);
    assert.equal(day('05').status, 'ABSENT');
    assert.equal(day('06').status, 'OFF');
    assert.equal(day('10').status, 'LEAVE');
    assert.equal(day('11').status, 'LEAVE');
    assert.equal(day('11').leaveType, 'SICK');
    assert.equal(day('20').status, 'PRESENT');
    assert.equal(day('20').minutes, 730);
    assert.equal(day('21').status, 'OFF');

    const t = r.body.totals;
    assert.equal(t.daysWorked, 3);
    assert.equal(t.lateDays, 1);
    assert.equal(t.absentDays, 1);
    assert.equal(t.leaveDays, 2);
    assert.equal(t.hoursWorked, 13.9); // 55 + 50 + 730 minutes
    assert.equal(t.visitsScheduled, 5);
    assert.equal(t.visitsCompleted, 3);
    assert.equal(t.visitsMissed, 2);
    assert.equal(t.visitsCancelled, 1);
    assert.equal(t.onTimeRate, 67);
    assert.equal(t.completionRate, 60);
    assert.equal(t.caseSheetRate, 67);
    assert.equal(t.rating, 5);
    assert.equal(t.patientsServed, 1);

    const sick = r.body.leaveBalance.types.find((x) => x.type === 'SICK');
    assert.equal(r.body.leaveBalance.year, 2025);
    assert.equal(sick.used, 2);
    assert.equal(sick.remaining, sick.entitled - 2);
  });

  test('another nurse sees only her own month', async () => {
    const r = await api('nurse2').get(`/attendance/summary?month=${MONTH}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.totals.daysWorked, 0);
    assert.equal(r.body.totals.visitsScheduled, 0);
  });

  test('a stricter late rule set in Settings changes the result', async () => {
    assert.equal((await api('admin').put('/admin/rules/attendance', { values: { lateGraceMinutes: 2 } })).status, 200);
    const r = await api('nurse1').get(`/attendance/summary?month=${MONTH}`);
    assert.equal(r.body.totals.lateDays, 2); // 5 minutes late now counts
    assert.equal((await api('admin').put('/admin/rules/attendance', { values: { lateGraceMinutes: 15 } })).status, 200);
  });

  test('admin report covers every nurse; nurses cannot open it', async () => {
    assert.equal((await api('nurse1').get(`/admin/attendance/report?month=${MONTH}`)).status, 403);
    const r = await api('admin').get(`/admin/attendance/report?month=${MONTH}`);
    assert.equal(r.status, 200);
    const n1 = r.body.nurses.find((n) => String(n.nurse._id) === String(seedData.nurse1._id));
    const n2 = r.body.nurses.find((n) => String(n.nurse._id) === String(seedData.nurse2._id));
    assert.ok(n1 && n2);
    assert.equal(n1.totals.daysWorked, 3);
    assert.equal(n1.days.find((d) => d.date === '2025-03-04').status, 'LATE');
  });

  test('admin opens one nurse: visits, case sheet state and ratings', async () => {
    const r = await api('admin').get(`/admin/attendance/nurse/${seedData.nurse1._id}?month=${MONTH}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.visits.length, 6);
    const v3 = r.body.visits.find((v) => v.date === '2025-03-03');
    assert.equal(v3.caseSheet, 'COMPLETE');
    assert.equal(v3.feedback.rating, 5);
    assert.equal(r.body.visits.find((v) => v.date === '2025-03-04').caseSheet, 'NO_VITALS');
    assert.equal(r.body.leaves.length, 1);
  });

  test('export as spreadsheet and CSV', async () => {
    const x = await api('admin').get(`/admin/attendance/export?month=${MONTH}`).buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
    assert.equal(x.status, 200);
    assert.match(x.headers['content-type'], /spreadsheetml/);
    const c = await api('admin').get(`/admin/attendance/export?month=${MONTH}&format=csv`);
    assert.equal(c.status, 200);
    const [head, ...rows] = c.text.split('\n');
    assert.match(head, /^Nurse,Employee ID,Days worked/);
    assert.ok(rows.some((row) => row.includes(',3,1,1,2,13.9,')));
  });

  test('day maths in IST, whatever the server zone', () => {
    assert.equal(W.istDay(new Date('2025-03-03T18:29:00Z')), '2025-03-03');
    assert.equal(W.istDay(new Date('2025-03-03T18:30:00Z')), '2025-03-04');
    const b = W.monthBounds('2025-02');
    assert.equal(b.days.length, 28);
    assert.equal(b.from.toISOString(), '2025-01-31T18:30:00.000Z');
  });
});

describe('leave requests that clash with visits', () => {
  let leaveId;
  let visitDay;

  test('nurse is told how many visits need cover; admins are notified', async () => {
    const seeded = await M.Visit.findOne({ nurseId: seedData.nurse1._id, scheduledStart: { $gt: new Date(Date.now() + 86400_000) } }).lean();
    visitDay = W.istDay(seeded.scheduledStart);
    const r = await api('nurse1').post('/leaves', { startDate: visitDay, endDate: visitDay, type: 'ANNUAL', reason: 'Family function' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.conflicts, 1);
    leaveId = r.body.leave._id;
    const n = await notes(seedData.admin._id, 'LEAVE_REQUESTED');
    assert.equal(n.length, 1);
    assert.match(n[0].body, /1 visit to reassign/);
  });

  test('admin sees the clash, approves, and the nurse is told', async () => {
    const list = await api('admin').get(`/admin/leaves?month=${visitDay.slice(0, 7)}`);
    assert.equal(list.body.data.find((l) => l._id === leaveId).conflicts, 1);
    const attention = await api('admin').get('/admin/attention');
    assert.ok(attention.body.items.some((i) => i.kind === 'LEAVE_PENDING' && i.conflicts === 1 && i.severity === 'high'));

    const r = await api('admin').patch(`/admin/leaves/${leaveId}`, { status: 'APPROVED' });
    assert.equal(r.status, 200);
    assert.equal(r.body.conflicts.length, 1);
    assert.equal((await notes(seedData.nurse1._id, 'LEAVE_APPROVED')).length, 1);
    const after = await api('admin').get('/admin/attention');
    // Phase 5: the clashing visit gets a replacement card ("Use suggestions") instead of a warning.
    assert.ok(after.body.items.some((i) => i.kind === 'REPLACEMENTS' && i.needIds.length === 1));
    assert.ok(!after.body.items.some((i) => i.kind === 'LEAVE_CLASH' && String(i.leaveId) === String(leaveId)));
  });
});

describe('visit day: case sheet, patient updates and rating', () => {
  let visitId;

  test('arrival and completion are shared with the patient and family', async () => {
    const v = await M.Visit.create({ nurseId: seedData.nurse1._id, patientId: seedData.patients[0]._id, scheduledStart: new Date(Date.now() - 60 * 60_000), scheduledEnd: new Date(Date.now() + 60 * 60_000), alerts: { lateAt: new Date() } });
    visitId = String(v._id);
    // nurse1 has seeded visits that may be in progress elsewhere: none are STARTED, so this can start
    const s = await api('nurse1').post(`/visits/${visitId}/start`, { patientVerified: true, verificationMethod: 'KNOWN_PATIENT', geo: HOME });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await notes(seedData.patientUser._id, 'VISIT_NURSE_ARRIVED')).length, 1);
    assert.equal((await notes(seedData.caregiver._id, 'VISIT_NURSE_ARRIVED')).length, 1);

    const a = await api('nurse1').put(`/visits/${visitId}/assessment`, {
      isDraft: false,
      vitals: { systolic: 132, diastolic: 84, pulse: 78, spo2: 97 },
      vitalsLog: [{ systolic: 128, diastolic: 80, pulse: 74, recordedAt: new Date().toISOString() }],
      intakeOutput: { oralMl: 1200, urineMl: 900, stools: 1 },
      handoverNote: 'Dressing changed; check heel at next visit.',
      nursingNotes: 'Private note',
    });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.visit.assessment.intakeOutput.oralMl, 1200);
    const bad = await api('nurse1').put(`/visits/${visitId}/assessment`, { vitalsLog: [{ systolic: 70, diastolic: 90, recordedAt: new Date().toISOString() }] });
    assert.equal(bad.status, 400);

    const c = await api('nurse1').post(`/visits/${visitId}/complete`, { summary: 'Wound dressed, vitals stable.', shareSummaryWithPatient: true, geo: HOME });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await notes(seedData.patientUser._id, 'VISIT_COMPLETED')).length, 1);
  });

  test('case sheets are for the care team only', async () => {
    const r = await api('nurse1').get(`/patients/${seedData.patients[0]._id}/case-sheets`);
    assert.equal(r.status, 200);
    const sheet = r.body.data.find((x) => x._id === visitId);
    assert.equal(sheet.handoverNote, 'Dressing changed; check heel at next visit.');
    assert.equal(sheet.vitalsLog.length, 1);
    assert.equal(sheet.nursingNotes, 'Private note'); // own note
    assert.equal((await api('patient1').get(`/patients/${seedData.patients[0]._id}/case-sheets`)).status, 403);
    assert.equal((await api('nurse2').get(`/patients/${seedData.patients[0]._id}/case-sheets`)).status, 403);
  });

  test('patient sees vitals trends but no notes', async () => {
    const r = await api('patient1').get(`/patients/${seedData.patients[0]._id}/vitals-trend`);
    assert.equal(r.status, 200);
    assert.equal(r.body.points.length, 2);
    assert.ok(r.body.points.every((p) => p.systolic && !('observations' in p)));
  });

  test('patient rates the visit once; nurse cannot rate or read it', async () => {
    assert.equal((await api('nurse1').post(`/visits/${visitId}/feedback`, { rating: 5 })).status, 403);
    const r = await api('patient1').post(`/visits/${visitId}/feedback`, { rating: 2, comment: 'Arrived late' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.visit.feedback.rating, 2);
    assert.equal(r.body.visit.canRate, false);
    assert.equal((await api('family1').post(`/visits/${visitId}/feedback`, { rating: 5 })).status, 409);
    const nv = await api('nurse1').get(`/visits/${visitId}`);
    assert.equal(nv.body.visit.feedback, undefined);
    const attention = await api('admin').get('/admin/attention');
    assert.ok(attention.body.items.some((i) => i.kind === 'LOW_RATING' && String(i.visitId) === visitId));
  });
});

describe('automatic reminders', () => {
  test('late check-in: nurse and admins are told once', async () => {
    const v = await M.Visit.create({ nurseId: seedData.nurse2._id, patientId: seedData.patients[2]._id, scheduledStart: new Date(Date.now() - 30 * 60_000), scheduledEnd: new Date(Date.now() + 30 * 60_000) });
    await A.runVisitAlerts();
    const nurse = (await notes(seedData.nurse2._id, 'VISIT_LATE')).filter((n) => n.data?.visitId === String(v._id));
    const admin = (await notes(seedData.admin._id, 'NURSE_LATE')).filter((n) => n.data?.visitId === String(v._id));
    assert.equal(nurse.length, 1);
    assert.equal(admin.length, 1);
    assert.doesNotMatch(nurse[0].body, /Parkinson/); // no clinical detail
    const again = await A.runVisitAlerts();
    assert.equal((await notes(seedData.nurse2._id, 'VISIT_LATE')).filter((n) => n.data?.visitId === String(v._id)).length, 1);
    assert.ok(again.late >= 0);
    const attention = await api('admin').get('/admin/attention');
    assert.ok(attention.body.items.some((i) => i.kind === 'LATE_CHECKIN' && String(i.visitId) === String(v._id)));
  });

  test('checkout reminder once for a visit running over', async () => {
    const v = await M.Visit.create({ nurseId: seedData.nurse2._id, patientId: seedData.patients[2]._id, status: 'STARTED', checkIn: { at: new Date(Date.now() - 3 * 3600_000) }, scheduledStart: new Date(Date.now() - 3 * 3600_000), scheduledEnd: new Date(Date.now() - 2 * 3600_000) });
    await A.runVisitAlerts();
    await A.runVisitAlerts();
    const n = (await notes(seedData.nurse2._id, 'CHECKOUT_REMINDER')).filter((x) => x.data?.visitId === String(v._id));
    assert.equal(n.length, 1);
  });

  test('evening digest goes out once a day, after 8 pm IST', async () => {
    assert.equal(await A.runDailyDigest(new Date('2026-12-23T08:00:00Z')), null); // 1:30 pm IST
    const first = await A.runDailyDigest(new Date('2026-12-23T16:00:00Z')); // 9:30 pm IST
    assert.ok(first?.body);
    assert.equal(await A.runDailyDigest(new Date('2026-12-23T17:00:00Z')), null);
    assert.ok(await A.runDailyDigest(new Date('2026-12-24T16:00:00Z')));
    assert.ok((await notes(seedData.admin._id, 'DAILY_DIGEST')).length >= 2);
  });
});
