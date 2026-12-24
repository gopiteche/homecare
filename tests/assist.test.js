/**
 * Phase 5 through the API: voice drafts (vitals, case sheet, commands) never save anything;
 * health alerts for readings outside the limits (message without readings, sent once);
 * replacements when a nurse is away (suggest mode and automatic mode); visit and medicine
 * reminders (sent once, no medicine names); summary sharing follows the patient's choice;
 * OCR patient entry (ID numbers dropped, document text not audited). All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, W, S;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-assist';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_assist');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
  W = await import('../src/services/workforceService.js');
  S = await import('../src/services/scheduleService.js');
  request = (await import('supertest')).default;
  await connectDb(process.env.MONGODB_URI);
  seedData = await seed();
  await mongoose.connection.syncIndexes();
  const { runMigrations } = await import('../src/migrations/runner.js');
  await runMigrations();
  R.clearRulesCache();
  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const who of ['admin', 'admin2', 'nurse1', 'nurse2', 'doctor1']) {
    const res = await request(base).post('/api/v1/auth/login')
      .send({ identifier: `${who}@homecare.test`, password: seedData.password, device: { deviceId: `${who}-phone`, deviceName: 'test phone', platform: 'android' } });
    assert.equal(res.status, 200, `${who} login`);
    tokens[who] = res.body.accessToken;
  }
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-assist', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
    upload: (p, field, buf, name, type) => auth(request(base).post(`/api/v1${p}`)).attach(field, buf, { filename: name, contentType: type }),
  };
};

/** A future IST day (not Sunday) and an instant on it. */
function futureDay(n) {
  let d = W.istDay(new Date(Date.now() + n * 86400_000));
  while (new Date(`${d}T00:00:00Z`).getUTCDay() === 0) d = S.addDays(d, 1);
  return d;
}

describe('voice drafts', () => {
  test('spoken vitals come back as form values, and nothing is saved', async () => {
    const before = await M.Visit.countDocuments({ 'assessment.vitals': { $exists: true } });
    const r = await api('nurse1').post('/voice/vitals', { text: 'BP 130 over 80, pulse eighty two, temperature 101 F, spo2 45' });
    assert.equal(r.status, 200);
    assert.equal(r.body.vitals.systolic, 130);
    assert.equal(r.body.vitals.pulse, 82);
    assert.equal(r.body.vitals.temperatureC, 38.3);
    assert.equal(r.body.vitals.spo2, undefined, 'impossible value left out');
    assert.ok(r.body.uncertain.some((u) => u.key === 'spo2'));
    assert.equal(await M.Visit.countDocuments({ 'assessment.vitals': { $exists: true } }), before);
    assert.equal((await api('admin').post('/voice/vitals', { text: 'bp 120/80' })).status, 403, 'nurse only');
  });

  test('Tamil speech and a whole case sheet draft', async () => {
    const r = await api('nurse1').post('/voice/assessment', { text: 'பிபி 140 ஓவர் 90, காய்ச்சல் இல்லை, இருமல் இருக்கு, வீக்கம்' });
    assert.equal(r.status, 200);
    assert.equal(r.body.vitals.systolic, 140);
    assert.deepEqual(r.body.symptoms.sort(), ['Cough', 'Swelling']);
  });

  test('a leave command becomes a proposal; the confirmed call makes the request', async () => {
    const r = await api('nurse2').post('/voice/command', { text: 'sick leave day after tomorrow' });
    assert.equal(r.status, 200);
    assert.equal(r.body.intent, 'LEAVE');
    assert.equal(r.body.type, 'SICK');
    assert.equal(await M.LeaveRequest.countDocuments({ nurseId: seedData.nurse2._id }), 0, 'nothing requested yet');
    const a = r.body.action;
    assert.equal(a.path, '/leaves');
    const made = await api('nurse2').post(a.path, a.body);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await M.LeaveRequest.deleteMany({ nurseId: seedData.nurse2._id });
    await M.VisitNeed.deleteMany({ awayNurseId: seedData.nurse2._id });
  });

  test('admin commands are looked up but never acted on', async () => {
    const leave = await M.LeaveRequest.create({ nurseId: seedData.nurse2._id, type: 'ANNUAL', status: 'PENDING', startDate: new Date(`${futureDay(20)}T00:00:00Z`), endDate: new Date(`${futureDay(20)}T23:59:59Z`), reason: 'test leave' });
    const r = await api('admin').post('/admin/voice/command', { text: 'approve leave for Joseph' });
    assert.equal(r.status, 200);
    assert.equal(r.body.intent, 'APPROVE_LEAVE');
    assert.equal(r.body.choices.length, 1);
    assert.equal(r.body.choices[0].action.path, `/admin/leaves/${leave._id}`);
    assert.equal((await M.LeaveRequest.findById(leave._id)).status, 'PENDING', 'still pending until confirmed');
    const c = await api('admin').post('/admin/voice/command', { text: 'Priya is sick tomorrow' });
    assert.equal(c.body.intent, 'COVER_NURSE');
    assert.equal(c.body.choices[0].action.path, '/admin/replacements/cover');
    await M.LeaveRequest.deleteOne({ _id: leave._id });
  });
});

describe('health alerts', () => {
  let visit;
  before(async () => {
    visit = await M.Visit.create({
      patientId: seedData.patients[0]._id, nurseId: seedData.nurse1._id, scheduledStart: new Date(Date.now() - 30 * 60_000), scheduledEnd: new Date(Date.now() + 30 * 60_000),
      status: 'STARTED', checkIn: { at: new Date(Date.now() - 20 * 60_000), source: 'ONLINE' },
    });
  });

  test('a reading outside the limits tells admins and the doctor once, without the reading', async () => {
    await M.Notification.deleteMany({ type: 'HEALTH_ALERT' });
    const r = await api('nurse1').put(`/visits/${visit._id}/assessment`, { isDraft: true, vitals: { spo2: 85, pulse: 80 } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const alert = await M.HealthAlert.findOne({ visitId: visit._id }).lean();
    assert.ok(alert, 'alert raised');
    assert.deepEqual(alert.readings.map((x) => x.key), ['spo2']);
    const sent = await M.Notification.find({ type: 'HEALTH_ALERT' }).lean();
    assert.ok(sent.some((n) => String(n.userId) === String(seedData.doctor1._id)), 'doctor told');
    assert.ok(sent.some((n) => String(n.userId) === String(seedData.admin._id)), 'admin told');
    for (const n of sent) assert.doesNotMatch(`${n.title} ${n.body}`, /85|spo|oxygen|HC-/i, 'no reading or patient in the message');

    await api('nurse1').put(`/visits/${visit._id}/assessment`, { isDraft: true, vitals: { spo2: 85, pulse: 80, recordedAt: alert.readings[0].at } });
    assert.equal(await M.Notification.countDocuments({ type: 'HEALTH_ALERT' }), sent.length, 'same reading: not sent again');

    const items = (await api('admin').get('/admin/attention')).body;
    const list = items.items || items.data || items;
    assert.ok(list.some((i) => i.kind === 'HEALTH_ALERT' && i.severity === 'critical'));
    const doc = await api('doctor1').get('/health-alerts');
    assert.equal(doc.status, 200);
    assert.equal(doc.body.data.length, 1);
    const ack = await api('admin2').post(`/admin/health-alerts/${alert._id}/acknowledge`, { note: 'Called the family (test)' });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.alert.status, 'ACKNOWLEDGED');
  });

  test('a summary is shared only if the patient allows it', async () => {
    const { summaryShareAllowed } = await import('../src/services/visitFlow.js');
    const p = seedData.patients[0]._id;
    assert.equal(await summaryShareAllowed(p), true, 'no refusal on record');
    await M.Patient.updateOne({ _id: p }, { $push: { consents: { type: 'DATA_SHARING_FAMILY', granted: false, method: 'VERBAL' } } });
    assert.equal(await summaryShareAllowed(p), false, 'refused');
    await M.Patient.updateOne({ _id: p }, { $pull: { consents: { type: 'DATA_SHARING_FAMILY' } } });
  });
});

describe('replacements', () => {
  let day, visit;
  before(async () => {
    day = futureDay(9);
    // Nurse 2 joins patient 1's care team so she can cover nurse 1.
    await M.Assignment.create({ patientId: seedData.patients[0]._id, nurseId: seedData.nurse2._id, assignedBy: seedData.admin._id });
    await M.User.updateMany({ _id: { $in: [seedData.nurse1._id, seedData.nurse2._id] } }, { $unset: { 'work.shiftId': 1 }, $set: { 'work.weeklyOff': [] } });
  });
  const makeVisit = () => M.Visit.create({ patientId: seedData.patients[0]._id, nurseId: seedData.nurse1._id, scheduledStart: S.atIst(day, '15:00'), scheduledEnd: S.atIst(day, '16:00'), createdBy: seedData.admin._id });

  test('the office covers an away nurse and uses the suggestions', async () => {
    visit = await makeVisit();
    const c = await api('admin2').post('/admin/replacements/cover', { nurseId: String(seedData.nurse1._id), startDay: day, endDay: day });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.needs, 1);
    assert.equal(c.body.autoFilled, 0, 'suggest mode by default');
    const again = await api('admin2').post('/admin/replacements/cover', { nurseId: String(seedData.nurse1._id), startDay: day, endDay: day });
    assert.equal(again.body.needs, 0, 'one open need per visit');
    const list = await api('admin2').get('/admin/replacements');
    const row = list.body.data.find((x) => x.patientCode === seedData.patients[0].patientCode);
    assert.equal(String(row.suggestion.nurseId), String(seedData.nurse2._id));
    const items = await api('admin').get('/admin/attention');
    const all = items.body.items || items.body.data || items.body;
    assert.ok(all.some((i) => i.kind === 'REPLACEMENTS' && i.needIds.length === 1));
    const ap = await api('admin2').post('/admin/replacements/apply', { needIds: c.body.needIds });
    assert.equal(ap.body.filled, 1);
    const moved = await M.Visit.findById(visit._id).lean();
    assert.equal(String(moved.nurseId), String(seedData.nurse2._id), 'same visit, new nurse');
    assert.equal(moved.source, 'REPLACEMENT');
    await M.Visit.deleteOne({ _id: visit._id });
  });

  test('automatic mode moves visits as soon as leave is approved', async () => {
    await R.updateRules('scheduling', { assignMode: 'AUTO' }, { userId: seedData.admin._id });
    visit = await makeVisit();
    const leave = await M.LeaveRequest.create({ nurseId: seedData.nurse1._id, type: 'ANNUAL', status: 'PENDING', startDate: new Date(`${day}T00:00:00Z`), endDate: new Date(`${day}T23:59:59Z`), reason: 'test leave', dates: [day], days: 1 });
    const ok = await api('admin').patch(`/admin/leaves/${leave._id}`, { status: 'APPROVED' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const moved = await M.Visit.findById(visit._id).lean();
    assert.equal(String(moved.nurseId), String(seedData.nurse2._id));
    const need = await M.VisitNeed.findOne({ replacesVisitId: visit._id }).lean();
    assert.equal(need.status, 'FILLED');
    assert.equal(need.autoFilled, true);
    await R.updateRules('scheduling', { assignMode: 'SUGGEST' }, { userId: seedData.admin._id });
    await M.LeaveRequest.deleteOne({ _id: leave._id });
    await M.Visit.deleteOne({ _id: visit._id });
  });
});

describe('reminders', () => {
  test('nurse and family visit reminders, each once', async () => {
    const { runReminders } = await import('../src/services/reminderService.js');
    const v = await M.Visit.create({ patientId: seedData.patients[0]._id, nurseId: seedData.nurse1._id, scheduledStart: new Date(Date.now() + 40 * 60_000), scheduledEnd: new Date(Date.now() + 100 * 60_000), createdBy: seedData.admin._id });
    await M.Notification.deleteMany({ type: 'VISIT_REMINDER' });
    const r1 = await runReminders();
    assert.ok(r1.nurse >= 1 && r1.family >= 1);
    const n1 = await M.Notification.countDocuments({ type: 'VISIT_REMINDER', 'data.visitId': String(v._id) });
    assert.ok(n1 >= 2, 'nurse and patient side');
    await runReminders();
    assert.equal(await M.Notification.countDocuments({ type: 'VISIT_REMINDER', 'data.visitId': String(v._id) }), n1, 'not sent twice');
    await M.Visit.deleteOne({ _id: v._id });
  });

  test('medicine time reminders: once, and never the medicine name', async () => {
    const { runReminders } = await import('../src/services/reminderService.js');
    const now = new Date();
    const t = new Date(now.getTime() + 330 * 60_000 - 2 * 60_000).toISOString().slice(11, 16); // 2 minutes ago, IST
    await M.Patient.updateOne({ _id: seedData.patients[0]._id }, { $set: { currentMedications: [{ name: 'Metformin', dose: '500 mg', times: [t], remind: true }, { name: 'Amlodipine', dose: '5 mg', times: [t] }] } });
    await M.Notification.deleteMany({ type: 'MEDICINE_REMINDER' });
    const r = await runReminders(now);
    assert.equal(r.medicine, 1);
    const sent = await M.Notification.find({ type: 'MEDICINE_REMINDER' }).lean();
    assert.ok(sent.length >= 1);
    for (const n of sent) assert.doesNotMatch(`${n.title} ${n.body}`, /metformin|amlodipine|mg/i);
    await runReminders(now);
    assert.equal(await M.Notification.countDocuments({ type: 'MEDICINE_REMINDER' }), sent.length);
    await M.Patient.updateOne({ _id: seedData.patients[0]._id }, { $set: { 'privacy.allowCommunications': false } });
    await M.ReminderLog.deleteMany({});
    assert.equal((await runReminders(now)).medicine, 0, 'patient said no messages');
    await M.Patient.updateOne({ _id: seedData.patients[0]._id }, { $set: { 'privacy.allowCommunications': true } });
  });
});

describe('OCR patient entry', () => {
  test('a photo becomes a form draft; ID numbers dropped; text not kept in the audit log', async () => {
    const { setOcrEngine } = await import('../src/services/ocr/engine.js');
    setOcrEngine(async () => ({ text: 'Patient Name: Mrs. Test Kamala\nAge: 70 yrs Sex: F\nMobile 98400 12345\nAddress: 1, Test Street\nChennai 600040\nAadhaar 1234 5678 9012\nTab. Metformin 500 mg BD', confidence: 90 }));
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
    const r = await api('admin').upload('/admin/ocr/patient', 'image', png, 'letter.png', 'image/png');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fields.name.first, 'Test');
    assert.equal(r.body.fields.phone, '+919840012345');
    assert.equal(r.body.fields.address.postalCode, '600040');
    assert.equal(r.body.idNumbersRemoved, true);
    assert.doesNotMatch(r.body.text, /1234 5678 9012/);
    assert.ok(r.body.uncertain.includes('currentMedications'));
    const log = await M.AuditLog.findOne({ action: 'OCR_PATIENT_READ' }).lean();
    assert.doesNotMatch(JSON.stringify(log), /Kamala|98400|Metformin/);
    assert.equal(await M.Patient.countDocuments({ 'name.first': 'Test' }), 0, 'nothing saved');
    assert.equal((await api('nurse1').upload('/admin/ocr/patient', 'image', png, 'x.png', 'image/png')).status, 403);
    setOcrEngine(null);
  });
});
