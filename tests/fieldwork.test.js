/**
 * Phase 3 field work: check-in with phone checks (flag, never refuse), distance rule and selfie,
 * checklist from the care plan, medical kits (FEFO issue, visit use, overuse, bag count),
 * offline sync (applied once, phone clock corrected, refused entries reported), duty and
 * location sharing, SOS, the nightly close with automatic fixes, corrections and half days.
 * All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, W, S, AC;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-fieldwork';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_fieldwork');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
  W = await import('../src/services/workforceService.js');
  S = await import('../src/services/scheduleService.js');
  AC = await import('../src/services/attendanceClose.js');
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
  for (const who of ['admin', 'admin2', 'nurse1', 'nurse2']) {
    const res = await request(base).post('/api/v1/auth/login')
      .send({ identifier: `${who}@homecare.test`, password: seedData.password, device: { deviceId: `${who}-phone`, deviceName: 'test phone', platform: 'android' } });
    assert.equal(res.status, 200, `${who} login`);
    tokens[who] = res.body.accessToken;
  }
  // Every patient gets a fake map pin.
  await M.Patient.updateMany({}, { $set: { 'address.geo': { lat: 13.04, lng: 80.25 } } });
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-fieldwork', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
    upload: (p, buf) => auth(request(base).post(`/api/v1${p}`)).attach('file', buf, { filename: 'selfie.jpg', contentType: 'image/jpeg' }),
  };
};
const HOME = { lat: 13.04, lng: 80.25, accuracy: 8 };
const FAR = { lat: 13.04 + 300 / 111_320, lng: 80.25, accuracy: 8 }; // about 300 m north
const START = { patientVerified: true, verificationMethod: 'KNOWN_PATIENT', geo: HOME };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const nurse = (n) => seedData[n]._id;
const pat = (i) => seedData.patients[i]._id;
let svcWound;

async function visit(n, i, { startMin = 0, minutes = 60, at, ...extra } = {}) {
  svcWound ||= (await M.CareService.findOne({ name: 'Wound dressing' }))._id;
  const s = at || new Date(Date.now() + startMin * 60_000);
  return M.Visit.create({ patientId: pat(i), nurseId: nurse(n), serviceId: svcWound, scheduledStart: s, scheduledEnd: new Date(s.getTime() + minutes * 60_000), createdBy: seedData.admin._id, ...extra });
}
const checkout = (id, who = 'nurse1') => api(who).post(`/visits/${id}/complete`, { summary: 'Dressing done, patient comfortable.', geo: HOME });
const vitals = (id, who = 'nurse1') => api(who).put(`/visits/${id}/assessment`, { isDraft: true, vitals: { pulse: 80 } });
const notes = (type) => M.Notification.find({ type }).lean();

describe('check-in', () => {
  test('phone checks raise flags but never refuse; checklist comes from the care plan', async () => {
    const plan = await M.CarePlan.findOne({ patientId: pat(0) });
    const v = await visit('nurse1', 0, { carePlanId: plan._id });
    const r = await api('nurse1').post(`/visits/${v._id}/start`, { ...START, device: { deviceId: 'nurse1-phone', rooted: true, mocked: true, deviceTime: new Date(Date.now() - 20 * 60_000) } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([...r.body.visit.checkIn.flags].sort(), ['CLOCK_CHANGED', 'MOCK_GPS', 'ROOTED']);
    assert.equal(r.body.visit.checkIn.source, 'ONLINE');
    assert.deepEqual(r.body.visit.assessment.activities.map((a) => a.name), ['Alternate-day wound dressing', 'Capillary glucose monitoring']);
    const flags = await M.IntegrityFlag.find({ userId: nurse('nurse1'), status: 'OPEN' }).lean();
    assert.equal(flags.length, 3);
    assert.equal(flags.find((f) => f.type === 'CLOCK_CHANGED').evidence.minutesOff, 20);
    assert.ok((await notes('INTEGRITY_FLAG')).length >= 3);
    await vitals(v._id);
    assert.equal((await checkout(v._id)).status, 200);

    // The same rooted phone again: counted on the open flag, not a new one.
    const v2 = await visit('nurse1', 0);
    assert.equal((await api('nurse1').post(`/visits/${v2._id}/start`, { ...START, device: { deviceId: 'nurse1-phone', rooted: true } })).status, 200);
    const rooted = await M.IntegrityFlag.find({ userId: nurse('nurse1'), type: 'ROOTED' }).lean();
    assert.equal(rooted.length, 1);
    assert.equal(rooted[0].count, 2);
    await vitals(v2._id);
    assert.equal((await checkout(v2._id)).status, 200);
  });

  test('an unregistered phone is flagged; the office can mark a flag OK', async () => {
    const v = await visit('nurse2', 2);
    assert.equal((await api('nurse2').post(`/visits/${v._id}/start`, { ...START, device: { deviceId: 'someone-elses-phone' } })).status, 200);
    const f = await M.IntegrityFlag.findOne({ userId: nurse('nurse2'), type: 'UNKNOWN_DEVICE' });
    assert.ok(f);
    assert.equal((await api('nurse1').post(`/admin/integrity-flags/${f._id}`, { status: 'OK' })).status, 403);
    const list = await api('admin').get('/admin/integrity-flags');
    assert.ok(list.body.data.some((x) => String(x._id) === String(f._id) && x.text === 'Phone not registered'));
    assert.equal((await api('admin').post(`/admin/integrity-flags/${f._id}`, { status: 'OK', note: 'New phone, approved' })).body.flag.status, 'OK');
    await vitals(v._id, 'nurse2');
    assert.equal((await checkout(v._id, 'nurse2')).status, 200);
  });

  test('too far: refused by default; with the REASON rule a reason lets it through and is flagged', async () => {
    const v = await visit('nurse1', 1);
    const far = await api('nurse1').post(`/visits/${v._id}/start`, { ...START, geo: FAR });
    assert.equal(far.status, 403);
    assert.equal(far.body.error.code, 'OUTSIDE_PATIENT_LOCATION');
    await R.updateRules('visits', { outsideRadiusMode: 'REASON' }, { userId: seedData.admin._id });
    const noReason = await api('nurse1').post(`/visits/${v._id}/start`, { ...START, geo: FAR });
    assert.equal(noReason.body.error.code, 'OUTSIDE_NEEDS_REASON');
    const ok = await api('nurse1').post(`/visits/${v._id}/start`, { ...START, geo: FAR, outsideReason: 'Patient moved to daughter’s house next street' });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.visit.checkIn.distanceMeters > 250);
    const f = await M.IntegrityFlag.findOne({ visitId: v._id, type: 'OUTSIDE_GEOFENCE', stage: 'CHECK_IN' }).lean();
    assert.match(f.evidence.reason, /daughter/);
    await R.updateRules('visits', { outsideRadiusMode: 'BLOCK' }, { userId: seedData.admin._id });
    await vitals(v._id);
    assert.equal((await checkout(v._id)).status, 200);
  });

  test('selfie required: check-in needs one; a selfie can only be the nurse’s own for that visit', async () => {
    await R.updateRules('visits', { selfieAtCheckIn: 'REQUIRED' }, { userId: seedData.admin._id });
    const v = await visit('nurse1', 0);
    assert.equal((await api('nurse1').post(`/visits/${v._id}/start`, START)).body.error.code, 'SELFIE_REQUIRED');
    const other = await visit('nurse2', 2);
    assert.equal((await api('nurse1').upload(`/visits/${other._id}/selfie`, JPEG)).status, 403);
    const up = await api('nurse1').upload(`/visits/${v._id}/selfie`, JPEG);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const file = await M.FileObject.findById(up.body.file._id).lean();
    assert.equal(file.visibility, 'ADMIN_ONLY');
    assert.equal(file.category, 'SELFIE');
    const r = await api('nurse1').post(`/visits/${v._id}/start`, { ...START, selfieFileId: up.body.file._id });
    assert.equal(r.status, 200);
    assert.equal(String(r.body.visit.checkIn.selfieFileId), up.body.file._id);
    await R.updateRules('visits', { selfieAtCheckIn: 'ASK' }, { userId: seedData.admin._id });
    await vitals(v._id);
    assert.equal((await checkout(v._id)).status, 200);
  });
});

describe('medical kits', () => {
  let gauze, saline, tpl;
  test('items, a kit list for the service, stock in with batches; only kits.manage may change stock', async () => {
    gauze = (await api('admin').post('/admin/kits/items', { name: 'Gauze pad (demo)', unit: 'piece', unitCostPaise: 500, reorderLevel: 50, bagLevel: 5 })).body.item;
    saline = (await api('admin').post('/admin/kits/items', { name: 'Saline 100 ml (demo)', unit: 'bottle', unitCostPaise: 3500, trackBatches: false })).body.item;
    assert.ok(gauze?._id && saline?._id);
    svcWound ||= (await M.CareService.findOne({ name: 'Wound dressing' }))._id;
    tpl = (await api('admin').post('/admin/kits/templates', { name: 'Dressing kit (demo)', serviceIds: [String(svcWound)], items: [{ itemId: gauze._id, qty: 4 }, { itemId: saline._id, qty: 1 }] })).body.template;
    assert.ok(tpl?._id);
    assert.equal((await api('admin').post('/admin/kits/receive', { itemId: gauze._id, qty: 10 })).status, 400); // batch needed
    const soon = new Date(Date.now() + 10 * 86400_000);
    const later = new Date(Date.now() + 200 * 86400_000);
    assert.equal((await api('admin').post('/admin/kits/receive', { itemId: gauze._id, qty: 20, batch: 'LATE-1', expiresAt: later })).status, 201);
    assert.equal((await api('admin').post('/admin/kits/receive', { itemId: gauze._id, qty: 6, batch: 'SOON-1', expiresAt: soon })).status, 201);
    assert.equal((await api('admin').post('/admin/kits/receive', { itemId: saline._id, qty: 5 })).status, 201);
    assert.equal((await api('nurse1').post('/admin/kits/receive', { itemId: saline._id, qty: 5 })).status, 403);
    // admin2 loses kits.manage → refused on the server
    const { ADMIN } = await R.getRules('permissions');
    await R.updateRules('permissions', { ADMIN: ADMIN.filter((a) => a !== 'kits.manage') }, { userId: seedData.admin._id });
    assert.equal((await api('admin2').post('/admin/kits/receive', { itemId: saline._id, qty: 5 })).status, 403);
    assert.equal((await api('admin2').get('/admin/kits/stock')).status, 200);
    await R.updateRules('permissions', { ADMIN }, { userId: seedData.admin._id });
  });

  test('issue to a bag takes the batch that expires first; too much is refused whole', async () => {
    const r = await api('admin').post('/admin/kits/issue', { nurseId: String(nurse('nurse1')), lines: [{ itemId: gauze._id, qty: 8 }, { itemId: saline._id, qty: 2 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const bag = (await api('nurse1').get('/kit/bag')).body;
    const g = bag.items.find((i) => i.name === 'Gauze pad (demo)');
    assert.equal(g.qty, 8);
    assert.deepEqual(g.batches.map((b) => [b.batch, b.qty]).sort(), [['LATE-1', 2], ['SOON-1', 6]]);
    assert.equal(g.expiringSoon, true);
    const tooMuch = await api('admin').post('/admin/kits/issue', { nurseId: String(nurse('nurse1')), lines: [{ itemId: saline._id, qty: 1 }, { itemId: gauze._id, qty: 999 }] });
    assert.equal(tooMuch.status, 409);
    assert.equal(tooMuch.body.error.code, 'NOT_ENOUGH_STOCK');
    const store = (await api('admin').get('/admin/kits/stock')).body.store.lines.filter((l) => l.item === 'Saline 100 ml (demo)');
    assert.equal(store.reduce((s, l) => s + l.qty, 0), 3); // nothing moved by the refused issue
    assert.equal((await api('nurse2').get('/kit/bag')).body.items.length, 0); // another nurse's bag is not visible
  });

  test('a visit pre-fills the kit list; more than listed is flagged; stock moves once at check-out', async () => {
    const v = await visit('nurse1', 0);
    await api('nurse1').post(`/visits/${v._id}/start`, START);
    const s = await api('nurse1').get(`/visits/${v._id}/kit`);
    assert.equal(s.body.template.name, 'Dressing kit (demo)');
    assert.deepEqual(s.body.lines.map((l) => [l.name, l.expected, l.inBag]), [['Gauze pad (demo)', 4, 8], ['Saline 100 ml (demo)', 1, 2]]);
    const k = await api('nurse1').put(`/visits/${v._id}/kit`, { items: [{ itemId: gauze._id, qty: 7 }, { itemId: saline._id, qty: 1 }] });
    assert.equal(k.body.kitOveruse, true); // 7 > 4 + 50%
    await vitals(v._id);
    assert.equal((await checkout(v._id)).status, 200);
    const uses = await M.StockMovement.find({ visitId: v._id, type: 'USE' }).lean();
    assert.equal(uses.reduce((s2, m) => s2 + m.qty, 0), 8);
    assert.equal(uses.find((m) => String(m.itemId) === gauze._id && m.batch === 'SOON-1').qty, 6); // first-expiry first
    const KS = await import('../src/services/kitService.js');
    assert.equal(await KS.postVisitUsage(v._id, nurse('nurse1')), 0); // never twice
    const bag = (await api('nurse1').get('/kit/bag')).body.items;
    assert.equal(bag.find((i) => i.name === 'Gauze pad (demo)').qty, 1);
    assert.equal(bag.find((i) => i.name === 'Gauze pad (demo)').low, true);
    const attention = (await api('admin').get('/admin/attention')).body;
    const kinds = new Set((attention.items || attention.data || attention).map((i) => i.kind));
    assert.ok(kinds.has('KIT_OVERUSE') && kinds.has('KIT_LOW'), [...kinds].join(','));
    // the soon-expiring batch was all used; a new one shows up
    await api('admin').post('/admin/kits/receive', { itemId: gauze._id, qty: 3, batch: 'SOON-2', expiresAt: new Date(Date.now() + 5 * 86400_000) });
    const again = (await api('admin').get('/admin/attention')).body;
    assert.ok((again.items || again.data || again).some((i) => i.kind === 'KIT_EXPIRING'));
  });

  test('bag count: differences become adjustments when the office approves', async () => {
    const c = await api('nurse1').post('/kit/counts', { lines: [{ itemId: saline._id, counted: 0 }] }); // gauze not listed = 0 as well
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal((await api('nurse1').post('/kit/counts', { lines: [] })).body.error.code, 'COUNT_PENDING');
    const d = await api('admin').post(`/admin/kits/counts/${c.body.count._id}`, { approve: true });
    assert.equal(d.status, 200);
    assert.equal(d.body.adjusted, 2);
    assert.equal((await api('nurse1').get('/kit/bag')).body.items.length, 0);
  });
});

describe('offline sync', () => {
  test('a day worked offline is applied once, with the phone clock corrected', async () => {
    const v = await visit('nurse1', 1, { startMin: -60 });
    const deviceNow = new Date(Date.now() - 10 * 60_000); // phone is 10 minutes slow
    const checkedInPhone = new Date(deviceNow.getTime() - 40 * 60_000);
    const ops = [
      { opId: 'op-start-0001', type: 'VISIT_START', visitId: String(v._id), at: checkedInPhone, payload: { ...START, geo: FAR } },
      { opId: 'op-assess-0001', type: 'ASSESSMENT', visitId: String(v._id), at: new Date(checkedInPhone.getTime() + 5 * 60_000), payload: { isDraft: true, vitals: { pulse: 76, spo2: 97 } } },
      { opId: 'op-done-0001', type: 'VISIT_COMPLETE', visitId: String(v._id), at: new Date(checkedInPhone.getTime() + 30 * 60_000), payload: { summary: 'Offline visit, all well.', geo: HOME } },
    ];
    const r = await api('nurse1').post('/sync', { deviceId: 'nurse1-phone', deviceNow, ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.results.map((x) => x.status), ['APPLIED', 'APPLIED', 'APPLIED']);
    const saved = await M.Visit.findById(v._id).lean();
    assert.equal(saved.status, 'COMPLETED');
    assert.equal(saved.checkIn.source, 'OFFLINE');
    // phone time + 10 minutes
    assert.ok(Math.abs(saved.checkIn.at - (checkedInPhone.getTime() + 10 * 60_000)) < 5000);
    assert.ok(Math.abs(saved.assessment.vitals.recordedAt - (checkedInPhone.getTime() + 15 * 60_000)) < 5000);
    assert.ok(saved.checkIn.flags.includes('OUTSIDE_GEOFENCE')); // offline: accepted and flagged, never refused
    assert.ok(await M.IntegrityFlag.exists({ userId: nurse('nurse1'), type: 'CLOCK_CHANGED', stage: 'SYNC' }) || await M.IntegrityFlag.exists({ userId: nurse('nurse1'), type: 'CLOCK_CHANGED' }));

    const again = await api('nurse1').post('/sync', { deviceId: 'nurse1-phone', deviceNow: new Date(), ops });
    assert.deepEqual(again.body.results.map((x) => [x.status, x.duplicate]), [['APPLIED', true], ['APPLIED', true], ['APPLIED', true]]);
    assert.equal((await M.SyncOp.countDocuments({ userId: nurse('nurse1') })), 3);
  });

  test('an entry the server cannot accept is reported back and the office is told', async () => {
    const theirs = await visit('nurse2', 2);
    const r = await api('nurse1').post('/sync', { deviceNow: new Date(), ops: [{ opId: 'op-bad-00001', type: 'ASSESSMENT', visitId: String(theirs._id), at: new Date(), payload: { isDraft: true, vitals: { pulse: 70 } } }] });
    assert.equal(r.body.results[0].status, 'REJECTED');
    assert.equal(r.body.results[0].error.code, 'FORBIDDEN');
    await new Promise((res) => setTimeout(res, 200));
    const n = await notes('SYNC_REJECTED');
    assert.ok(n.length >= 1);
    assert.doesNotMatch(n[0].body, /HC-|pulse/i); // no patient details
  });

  test('the offline bundle has only the nurse’s own visits and patients', async () => {
    const b = await api('nurse2').get('/sync/bundle');
    assert.equal(b.status, 200);
    const mine = new Set((await M.Assignment.find({ nurseId: nurse('nurse2') }).lean()).map((a) => String(a.patientId)));
    assert.ok(b.body.patients.length >= 1);
    for (const p of b.body.patients) assert.ok(mine.has(String(p._id)));
    assert.ok(b.body.rules.checkInRadiusMeters > 0);
    assert.ok(b.body.patients[0].vitalLimits?.limits);
  });
});

describe('duty, location and SOS', () => {
  test('location is kept only while on duty, and deleted after the keep days', async () => {
    const pings = [{ at: new Date(), lat: 13.05, lng: 80.24, accuracy: 15, battery: 70 }];
    assert.equal((await api('nurse2').post('/duty/pings', { pings })).body.accepted, 0);
    assert.equal(await M.LocationPing.countDocuments({ nurseId: nurse('nurse2') }), 0);
    assert.equal((await api('nurse2').post('/duty/start', {})).body.sharingLocation, true);
    const r = await api('nurse2').post('/duty/pings', { pings: [...pings, { at: new Date(Date.now() - 24 * 3600_000), lat: 1, lng: 1 }] });
    assert.deepEqual([r.body.accepted, r.body.ignored], [1, 1]); // the point from before duty is dropped
    const p = await M.LocationPing.findOne({ nurseId: nurse('nurse2') }).lean();
    assert.ok(Math.abs(p.expiresAt - p.at - 30 * 86400_000) < 1000);
    const live = (await api('admin').get('/admin/live-map')).body;
    const me = live.nurses.find((x) => String(x.nurse._id) === String(nurse('nurse2')));
    assert.equal(me.last.lat, 13.05);
    assert.equal(me.battery, 70);
    assert.equal((await api('nurse2').get('/admin/live-map')).status, 403);
  });

  test('SOS tells every admin (no patient details), follows the nurse, and the nurse can cancel', async () => {
    const r = await api('nurse2').post('/sos', { geo: { lat: 13.05, lng: 80.24, accuracy: 10 } });
    assert.equal(r.status, 201);
    const again = await api('nurse2').post('/sos', { geo: { lat: 13.051, lng: 80.24, accuracy: 10 } });
    assert.equal(again.body.repeated, true);
    const n = await notes('SOS');
    assert.equal(new Set(n.map((x) => String(x.userId))).size, 2); // both admins
    assert.match(n[0].body, /Joseph Mathew pressed SOS/);
    assert.doesNotMatch(n[0].body, /HC-/);
    await api('nurse2').post('/duty/pings', { pings: [{ at: new Date(), lat: 13.052, lng: 80.241, accuracy: 12 }] });
    const sos = await M.SosEvent.findById(r.body.sos._id).lean();
    assert.equal(sos.trail.length, 3);
    assert.equal((await api('admin2').post(`/admin/sos/${sos._id}/acknowledge`, {})).body.sos.status, 'ACKNOWLEDGED'); // any admin
    assert.ok((await notes('SOS_ACK')).some((x) => String(x.userId) === String(nurse('nurse2'))));
    const items = (await api('admin').get('/admin/attention')).body;
    assert.ok((items.items || items.data || items).some((i) => i.kind === 'SOS'));
    assert.equal((await api('nurse2').post(`/sos/${sos._id}/cancel`)).body.sos.status, 'CANCELLED');
    assert.equal((await api('nurse2').post('/duty/end')).body.onDuty, false);
  });
});

describe('nightly close and corrections', () => {
  let day, autoV, unclearV;
  test('a forgotten check-out with a case sheet is fixed; one without goes to the office', async () => {
    day = S.addDays(W.istDay(new Date()), -2);
    autoV = await visit('nurse1', 0, { at: S.atIst(day, '09:00'), minutes: 45 });
    unclearV = await visit('nurse1', 1, { at: S.atIst(day, '11:00'), minutes: 60 });
    await M.Visit.updateOne({ _id: autoV._id }, { status: 'STARTED', checkIn: { at: S.atIst(day, '09:05') }, assessment: { isDraft: true, vitals: { pulse: 78 } } });
    await M.Visit.updateOne({ _id: unclearV._id }, { status: 'STARTED', checkIn: { at: S.atIst(day, '11:10') } });
    const r = await AC.closeDay(day, { nurseIds: [nurse('nurse1')] });
    assert.deepEqual([r.autoFixed, r.needsReview], [1, 1]);
    const a = await M.Visit.findById(autoV._id).lean();
    assert.equal(a.status, 'COMPLETED');
    assert.equal(a.checkOut.source, 'AUTO');
    assert.equal(+a.checkOut.at, +S.atIst(day, '09:45'));
    assert.equal(a.summaryApproved, false);
    const rec = await M.AttendanceDay.findOne({ nurseId: nurse('nurse1'), date: day }).lean();
    assert.equal(rec.status, 'PRESENT');
    assert.equal(rec.needsReview, true);
    assert.deepEqual(rec.reviewReasons, ['VISIT_NOT_CHECKED_OUT']);
    assert.equal(rec.autoFixes[0].kind, 'AUTO_CHECKOUT');
    // The forgotten visit does not stop today's work.
    const today = await visit('nurse1', 0);
    assert.equal((await api('nurse1').post(`/visits/${today._id}/start`, START)).status, 200);
    await vitals(today._id);
    assert.equal((await checkout(today._id)).status, 200);
  });

  test('nurse asks “I forgot to check out”; the office approves; the day closes again', async () => {
    const bad = await api('nurse1').post('/attendance/corrections', { date: day, visitId: String(unclearV._id), type: 'MISSED_CHECKOUT', checkOutAt: S.atIst(day, '11:00'), reason: 'Forgot to check out' });
    assert.equal(bad.status, 400); // before check-in
    const c = await api('nurse1').post('/attendance/corrections', { date: day, visitId: String(unclearV._id), type: 'MISSED_CHECKOUT', checkOutAt: S.atIst(day, '12:05'), reason: 'Phone battery died' });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal((await api('nurse2').post('/attendance/corrections', { date: day, visitId: String(unclearV._id), type: 'MISSED_CHECKOUT', checkOutAt: S.atIst(day, '12:05'), reason: 'x y z' })).status, 404);
    assert.ok((await notes('CORRECTION_REQUESTED')).length >= 1);
    const d = await api('admin').post(`/admin/attendance/corrections/${c.body.correction._id}`, { approve: true });
    assert.equal(d.status, 200);
    const v = await M.Visit.findById(unclearV._id).lean();
    assert.equal(v.status, 'COMPLETED');
    assert.equal(v.checkOut.source, 'CORRECTION');
    const rec = await M.AttendanceDay.findOne({ nurseId: nurse('nurse1'), date: day }).lean();
    assert.equal(rec.needsReview, false);
    assert.equal(rec.workedMinutes, 180); // 09:05 → 12:05
    assert.ok((await notes('CORRECTION_APPROVED')).length >= 1);
    const day2 = await api('admin').get(`/admin/attendance/day?nurseId=${nurse('nurse1')}&date=${day}`);
    assert.equal(day2.body.visits.length, 2);
  });

  test('half days only when the rule is set; the nightly job closes each day once', async () => {
    await R.updateRules('attendance', { halfDayUnderHours: 4 }, { userId: seedData.admin._id });
    const rep = await W.monthReport(day.slice(0, 7), { nurseIds: [nurse('nurse1')] });
    assert.equal(rep.nurses[0].days.find((x) => x.date === day).status, 'HALF_DAY'); // 3 hours
    await R.updateRules('attendance', { halfDayUnderHours: 0 }, { userId: seedData.admin._id });
    const late = new Date(S.atIst(W.istDay(new Date()), '23:45'));
    const first = await AC.runNightlyClose(late);
    assert.ok(first?.days.length >= 1);
    assert.equal(await AC.runNightlyClose(late), null);
  });
});
