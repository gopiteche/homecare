/**
 * One working day across every role, through the API (fake data only):
 *  website visitor → callback and privacy request; admin → schedules a visit; nurse → checks in,
 *  records a reading outside the limits, checks out; doctor → sees the alert; patient → sees the
 *  visit, rates it, asks for a copy of their data; family → asks too and sees only their own
 *  requests; admin → sees everything in Needs attention, answers, runs the day's reports.
 * Also checks that no message sent during the day carries a reading or a medicine name.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-workflows';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_workflows');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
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
  for (const who of ['admin', 'admin2', 'nurse1', 'doctor1', 'patient1', 'family1']) {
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
  (await import('node:fs')).rmSync('./.test-uploads-workflows', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => (who ? r.set('Authorization', `Bearer ${tokens[who]}`) : r);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
  };
};
const geo = { lat: 13.04, lng: 80.25, accuracy: 5 };

describe('a working day', () => {
  let visitId;
  const p1 = () => String(seedData.patients[0]._id);

  test('website visitor: asks for a callback and makes a privacy request', async () => {
    const cb = await api().post('/public/requests', { type: 'CALLBACK', contact: { name: 'Test Visitor', phone: '9000011111' }, consent: true });
    assert.equal(cb.status, 201, JSON.stringify(cb.body));
    const bad = await api().post('/public/privacy-requests', { type: 'ERASURE', name: 'Test Visitor', phone: '9000011111' });
    assert.equal(bad.status, 400, 'consent needed');
    const pr = await api().post('/public/privacy-requests', { type: 'ERASURE', name: 'Test Visitor', phone: '9000011111', enquiryReference: cb.body.request.reference, consent: true });
    assert.equal(pr.status, 201, JSON.stringify(pr.body));
    assert.match(pr.body.reference, /^DR-/);
    const row = await M.DataRequest.findOne({ reference: pr.body.reference }).lean();
    assert.ok(row.websiteRequestId, 'linked to the enquiry because the phone matched');
    const wrongPhone = await api().post('/public/privacy-requests', { type: 'ACCESS', name: 'Someone', phone: '9000022222', enquiryReference: cb.body.request.reference, consent: true });
    assert.equal(wrongPhone.status, 201, 'same answer either way');
    assert.equal((await M.DataRequest.findOne({ reference: wrongPhone.body.reference }).lean()).websiteRequestId, undefined, 'not linked');
    const told = await M.Notification.find({ type: 'PRIVACY_REQUEST' }).lean();
    assert.ok(told.some((n) => String(n.userId) === String(seedData.admin._id)), 'Super Admin told');
    for (const n of told) assert.doesNotMatch(n.body, /9000011111|Visitor/, 'no personal details in the message');
  });

  test('admin: schedules a visit for now', async () => {
    const start = new Date(Date.now() - 10 * 60_000);
    // the seed may already have something for this nurse now: clear the hour
    await M.Visit.deleteMany({ nurseId: seedData.nurse1._id, scheduledStart: { $lt: new Date(start.getTime() + 2 * 3600_000) }, scheduledEnd: { $gt: new Date(start.getTime() - 3600_000) } });
    const r = await api('admin').post('/visits', { patientId: p1(), nurseId: String(seedData.nurse1._id), start, durationMinutes: 60 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    visitId = r.body.data[0]._id;
    const n = await M.Notification.findOne({ userId: seedData.nurse1._id, type: 'VISIT_ASSIGNED' }).lean();
    assert.ok(n, 'nurse told');
  });

  test('nurse: checks in, records a reading outside the limits, checks out', async () => {
    const start = await api('nurse1').post(`/visits/${visitId}/start`, { patientVerified: true, verificationMethod: 'NAME_DOB', geo });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const a = await api('nurse1').put(`/visits/${visitId}/assessment`, { vitals: { systolic: 150, diastolic: 90, pulse: 88, spo2: 86, temperatureC: 37 }, observations: 'Breathless on exertion (test).' });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const alert = await M.HealthAlert.findOne({ visitId }).lean();
    assert.ok(alert?.readings.some((x) => x.key === 'spo2'));
    const done = await api('nurse1').post(`/visits/${visitId}/complete`, { summary: 'Vitals taken; office informed about oxygen reading (test).', geo });
    assert.equal(done.status, 200, JSON.stringify(done.body));
  });

  test('doctor: the alert is on their list and the push opens the patient', async () => {
    const r = await api('doctor1').get('/health-alerts');
    assert.equal(r.status, 200);
    assert.equal(r.body.data.length, 1);
    assert.equal(String(r.body.data[0].patientId._id), p1());
    const n = await M.Notification.findOne({ userId: seedData.doctor1._id, type: 'HEALTH_ALERT' }).lean();
    assert.equal(n.data.patientId, p1(), 'the app can open the patient');
    assert.doesNotMatch(`${n.title} ${n.body}`, /86|spo|oxygen/i);
  });

  test('patient: sees the visit, rates it, asks for a copy of their data', async () => {
    const visits = await api('patient1').get(`/patients/${p1()}/visits`);
    assert.equal(visits.status, 200, JSON.stringify(visits.body));
    const v = (visits.body.data || []).find((x) => String(x._id) === String(visitId));
    assert.ok(v, 'visit listed');
    assert.equal(v.assessment?.nursingNotes, undefined);
    const rate = await api('patient1').post(`/visits/${visitId}/feedback`, { rating: 5, comment: 'Kind and on time (test)' });
    assert.equal(rate.status, 200, JSON.stringify(rate.body));
    const pr = await api('patient1').post(`/patients/${p1()}/privacy-requests`, { type: 'ACCESS' });
    assert.equal(pr.status, 201, JSON.stringify(pr.body));
    assert.equal((await M.DataRequest.findOne({ reference: pr.body.request.reference }).lean()).requester.relation, 'self');
  });

  test('family: can ask too, sees only their own requests; nurses cannot use it', async () => {
    const pr = await api('family1').post(`/patients/${p1()}/privacy-requests`, { type: 'CORRECTION', details: 'Phone number is old (test)' });
    assert.equal(pr.status, 201, JSON.stringify(pr.body));
    const mine = await api('family1').get(`/patients/${p1()}/privacy-requests`);
    assert.deepEqual(mine.body.data.map((r) => r.type), ['CORRECTION']);
    const self = await api('patient1').get(`/patients/${p1()}/privacy-requests`);
    assert.equal(self.body.data.length, 2, 'the patient sees all requests about them');
    assert.equal((await api('nurse1').post(`/patients/${p1()}/privacy-requests`, { type: 'ACCESS' })).status, 403);
  });

  test('admin: inbox, answers the request, acknowledges the alert, runs the day’s reports', async () => {
    const inbox = (await api('admin').get('/admin/attention')).body.items;
    assert.ok(inbox.some((i) => i.kind === 'HEALTH_ALERT'));
    const reqs = await api('admin').get('/admin/privacy/requests');
    assert.equal(reqs.body.requests.length, 4);
    const access = reqs.body.requests.find((r) => r.type === 'ACCESS' && r.patientId);
    const ex = await api('admin').get(`/admin/privacy/patients/${p1()}/export`);
    assert.equal(ex.status, 200);
    assert.ok(JSON.parse(ex.text).visits.some((v) => String(v._id) === String(visitId)));
    const close = await api('admin').put(`/admin/privacy/requests/${access._id}`, {});
    assert.equal(close.status, 404, 'PATCH only');
    const alert = await M.HealthAlert.findOne({ visitId }).lean();
    assert.equal((await api('admin').post(`/admin/health-alerts/${alert._id}/acknowledge`, { note: 'Called the family (test)' })).status, 200);
    const after = (await api('admin').get('/admin/attention')).body.items;
    assert.ok(!after.some((i) => i.kind === 'HEALTH_ALERT'), 'gone from the inbox once seen');

    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const visits = await api('admin').get(`/admin/reports/run/visits-outcome?from=${day}&to=${day}`);
    assert.equal(visits.status, 200);
    assert.ok(visits.body.rows.some((r) => r.completed >= 1));
    const alerts = await api('admin').get(`/admin/reports/run/health-alerts?from=${day}&to=${day}`);
    assert.equal(alerts.body.rows.length, 1);
    assert.equal(typeof alerts.body.rows[0].minutes, 'number');
    assert.equal(alerts.body.rows[0].readings, alert.readings.length, 'count, not the values');
    const feedback = await api('admin').get(`/admin/reports/run/feedback?from=${day}&to=${day}`);
    assert.equal(feedback.body.rows[0].rating, 5);
  });

  test('no message sent today carries a reading, a medicine name or a phone number', async () => {
    const all = await M.Notification.find().lean();
    assert.ok(all.length > 5);
    for (const n of all) {
      const text = `${n.title || ''} ${n.body || ''}`;
      assert.doesNotMatch(text, /\b(spo2|SpO|oxygen|86%|150\/90|Metformin|Amlodipine|9000011111)\b/i, `${n.type}: ${text}`);
    }
  });
});
