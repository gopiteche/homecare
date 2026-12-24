/**
 * Phase 1 platform: migrations, versioned rules (Settings), admin action permissions with a
 * route inventory, staff phone registration, app config and language, rules used by visits,
 * and a patient-access inventory (a nurse can never open another nurse's patient).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, migrationResult;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-platform';
const tokens = {};
const refresh = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_platform');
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

  // An installation as it was before Phase 1: old settings keys and a phone already in use.
  await M.Setting.create([
    { key: 'attendancePolicy', value: { lateGraceMinutes: 20, checkoutReminderMinutes: 45, leaveEntitlements: { ANNUAL: 15, SICK: 10 } } },
    { key: 'missedVisitGraceHours', value: 3 },
  ]);
  await M.Session.create({ userId: seedData.nurse2._id, familyId: 'old-family', tokenHash: 'old-hash-0123456789', deviceId: 'nurse2-old-phone', deviceName: 'Old phone', platform: 'android', expiresAt: new Date(Date.now() + 86400_000) });
  const { runMigrations } = await import('../src/migrations/runner.js');
  migrationResult = await runMigrations();
  R.clearRulesCache();

  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const who of ['admin', 'admin2', 'nurse1', 'nurse2', 'patient1']) {
    const res = await login(who, `${who}-phone`);
    assert.equal(res.status, 200, `${who} login`);
    tokens[who] = res.body.accessToken;
    refresh[who] = res.body.refreshToken;
  }
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-platform', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const login = (who, deviceId) => request(base).post('/api/v1/auth/login')
  .send({ identifier: `${who}@homecare.test`, password: seedData.password, device: { deviceId, deviceName: `${who} test phone`, platform: 'android' } });
const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
  };
};

describe('migrations', () => {
  test('all migrations ran once and recorded DONE', async () => {
    assert.deepEqual(migrationResult.map((m) => m.id), ['001-ensure-indexes', '002-rules-from-old-settings', '003-register-existing-staff-phones', '004-platform-validators', '005-scheduling', '006-fieldwork', '007-leave-payroll', '008-assist', '009-reports', '010-privacy']);
    const { migrationStatus, runMigrations } = await import('../src/migrations/runner.js');
    assert.ok((await migrationStatus()).every((m) => m.status === 'DONE'));
    assert.deepEqual(await runMigrations(), [], 'second run does nothing');
  });

  test('old settings moved into versioned rules and the old keys removed', async () => {
    const att = await R.getRules('attendance');
    assert.equal(att.lateGraceMinutes, 20);
    assert.equal(att.checkoutReminderMinutes, 45);
    assert.equal(att._version, 1);
    const leave = await R.getRules('leave');
    assert.equal(leave.annualDays, 15);
    assert.equal(leave.sickDays, 10);
    // Migration 007 turned the yearly days into leave types; a missing value took the standard one.
    const types = Object.fromEntries((await M.LeaveType.find().lean()).map((t) => [t.code, t.yearlyDays]));
    assert.equal(types.ANNUAL, 15);
    assert.equal(types.SICK, 10);
    assert.equal(types.EMERGENCY, 3, 'missing values take the default');
    assert.equal((await R.getRules('visits')).missedAfterHours, 3);
    assert.equal(await M.Setting.countDocuments({ key: { $in: ['attendancePolicy', 'missedVisitGraceHours'] } }), 0);
    assert.equal(await M.RuleVersion.countDocuments({ group: 'attendance', note: /old settings/ }), 1);
  });

  test('a phone already in use was registered as approved', async () => {
    const d = await M.Device.findOne({ userId: seedData.nurse2._id, deviceId: 'nurse2-old-phone' }).lean();
    assert.equal(d.status, 'APPROVED');
  });

  test('database validation rejects a bad phone record written around the app', async () => {
    await assert.rejects(() => mongoose.connection.collection('devices').insertOne({ userId: seedData.nurse1._id, deviceId: 'x', status: 'WHATEVER' }));
    await assert.rejects(() => mongoose.connection.collection('rulesets').insertOne({ group: 'x', value: {}, version: 0 }));
  });
});

describe('rules (Settings)', () => {
  test('lists every group with fields, values, versions and edit rights', async () => {
    const r = await api('admin').get('/admin/rules');
    assert.equal(r.status, 200);
    const keys = r.body.groups.map((g) => g.key);
    for (const k of ['attendance', 'leave', 'visits', 'alerts', 'security', 'permissions']) assert.ok(keys.includes(k), k);
    assert.equal(r.body.values.visits.checkInRadiusMeters, 100);
    assert.equal(r.body.values.alerts._isDefault, true);
    assert.equal(r.body.canEdit.security, true);
    const r2 = await api('admin2').get('/admin/rules');
    assert.equal(r2.body.canEdit.security, false, 'Admin cannot edit security');
    assert.equal(r2.body.canEdit.attendance, true);
    assert.equal((await api('nurse1').get('/admin/rules')).status, 403);
  });

  test('a change makes a new version, keeps history and writes the audit log', async () => {
    const r = await api('admin').put('/admin/rules/alerts', { values: { lowRatingAtOrBelow: 3 }, note: 'Stricter for launch', expectedVersion: 0 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.changed, ['lowRatingAtOrBelow']);
    assert.equal(r.body.rules._version, 1);
    assert.equal(r.body.rules.dailyDigestTime, '20:00', 'other fields keep their value');
    const h = await api('admin').get('/admin/rules/alerts/history');
    assert.equal(h.body.data[0].version, 1);
    assert.equal(h.body.data[0].note, 'Stricter for launch');
    const log = await M.AuditLog.findOne({ action: 'RULES_UPDATE' }).sort({ _id: -1 }).lean();
    assert.ok(log, 'audit entry');
    assert.equal(JSON.stringify(log).includes('lowRatingAtOrBelow'), true);
  });

  test('saving the same value again changes nothing', async () => {
    const r = await api('admin').put('/admin/rules/alerts', { values: { lowRatingAtOrBelow: 3 } });
    assert.deepEqual(r.body.changed, []);
    assert.equal(r.body.rules._version, 1);
  });

  test('stale version is refused (two admins editing at once)', async () => {
    const r = await api('admin2').put('/admin/rules/alerts', { values: { lowRatingAtOrBelow: 2 }, expectedVersion: 0 });
    assert.equal(r.status, 409);
    assert.equal(r.body.error?.code || r.body.code, 'RULES_CHANGED');
  });

  test('values outside the limits are refused with a clear message', async () => {
    const r = await api('admin').put('/admin/rules/visits', { values: { checkInRadiusMeters: 5 } });
    assert.equal(r.status, 400);
    assert.match(JSON.stringify(r.body), /checkInRadiusMeters/);
    assert.equal((await api('admin').put('/admin/rules/alerts', { values: { dailyDigestTime: '25:00' } })).status, 400);
    assert.equal((await api('admin').put('/admin/rules/alerts', { values: { madeUp: 1 } })).status, 400);
  });

  test('restricted groups: only the Super Admin', async () => {
    assert.equal((await api('admin2').put('/admin/rules/security', { values: { appLockMinutes: 1 } })).status, 403);
    assert.equal((await api('admin2').put('/admin/rules/permissions', { values: { ADMIN: ['reports.view'] } })).status, 403);
  });
});

describe('admin permissions', () => {
  test('Super Admin has everything; Admin has the default list', async () => {
    assert.deepEqual((await api('admin').get('/admin/access')).body.actions, ['*']);
    const a = (await api('admin2').get('/admin/access')).body;
    assert.equal(a.adminRole, 'ADMIN');
    assert.ok(a.actions.includes('leave.approve'));
    assert.ok(!a.actions.includes('admins.manage'));
  });

  test('Super-Admin-only actions can never be given to an Admin', async () => {
    const r = await api('admin').put('/admin/rules/permissions', { values: { ADMIN: ['reports.view', 'admins.manage'] } });
    assert.equal(r.status, 400);
  });

  test('taking an action away from Admins blocks it on the server', async () => {
    const leave = await M.LeaveRequest.create({ nurseId: seedData.nurse1._id, type: 'SICK', startDate: new Date('2030-01-10T00:00:00Z'), endDate: new Date('2030-01-10T23:59:59.999Z'), reason: 'Test leave for permissions' });
    const all = (await R.getRules('permissions')).ADMIN;
    const without = all.filter((a) => a !== 'leave.approve' && a !== 'reports.export');
    assert.equal((await api('admin').put('/admin/rules/permissions', { values: { ADMIN: without } })).status, 200);

    const denied = await api('admin2').patch(`/admin/leaves/${leave._id}`, { status: 'APPROVED' });
    assert.equal(denied.status, 403);
    assert.match(JSON.stringify(denied.body), /ACTION_NOT_ALLOWED/);
    assert.equal((await api('admin2').get('/admin/attendance/export?month=2030-01&format=csv')).status, 403);
    assert.equal((await api('admin2').get('/admin/attendance/report?month=2030-01')).status, 200, 'still allowed to view');
    assert.equal((await api('admin').patch(`/admin/leaves/${leave._id}`, { status: 'APPROVED' })).status, 200, 'Super Admin unaffected');

    assert.equal((await api('admin').put('/admin/rules/permissions', { values: { ADMIN: all } })).status, 200);
    assert.equal((await api('admin2').get('/admin/attendance/export?month=2030-01&format=csv')).status, 200);
  });

  test('only a Super Admin can create an administrator', async () => {
    const r = await api('admin2').post('/users', { role: 'ADMIN', email: 'x@homecare.test', mobile: '+919000000099', name: { first: 'X' }, password: 'DevPass12345!' });
    assert.equal(r.status, 403);
  });

  test('every /admin route is listed in the action policy (no route skips the check)', async () => {
    const { matchPolicy } = await import('../src/middleware/actionPolicy.js');
    const routers = [(await import('../src/routes/admin.js')).adminRouter, (await import('../src/routes/adminPlatform.js')).default, (await import('../src/routes/adminScheduling.js')).default, (await import('../src/routes/adminFieldwork.js')).default, (await import('../src/routes/payroll.js')).adminPayroll, (await import('../src/routes/assist.js')).adminAssist, (await import('../src/routes/reports.js')).adminReports, (await import('../src/routes/privacy.js')).adminPrivacy];
    const missing = [];
    let count = 0;
    for (const r of routers) {
      for (const layer of r.stack) {
        if (!layer.route) continue;
        for (const method of Object.keys(layer.route.methods)) {
          count += 1;
          const path = `/admin${layer.route.path}`.replace(/:[A-Za-z]+/g, 'x');
          if (!matchPolicy(method.toUpperCase(), path)) missing.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    assert.ok(count > 20, `found ${count} admin routes`);
    assert.deepEqual(missing, []);
  });
});

describe('staff phones', () => {
  test('first sign-in on a phone registers it as pending and tells the office', async () => {
    const r = await login('nurse1', 'nurse1-new-phone');
    assert.equal(r.status, 200, 'not blocked');
    assert.equal(r.body.device.status, 'PENDING');
    const note = await M.Notification.findOne({ userId: seedData.admin._id, type: 'DEVICE_NEW' }).lean();
    assert.ok(note);
    assert.doesNotMatch(JSON.stringify(note), /patient/i);
    const att = await api('admin').get('/admin/attention');
    assert.ok(att.body.items.some((i) => i.kind === 'DEVICE_PENDING'));
  });

  test('patients and families are not tracked', async () => {
    const r = await login('patient1', 'patient1-other-phone');
    assert.equal(r.status, 200);
    assert.equal(r.body.device, undefined);
    assert.equal(await M.Device.countDocuments({ userId: seedData.patientUser._id }), 0);
  });

  test('admin approves; app config shows the status and lock rules', async () => {
    const list = await api('admin2').get('/admin/devices?status=PENDING');
    const mine = list.body.data.filter((x) => String(x.user._id) === String(seedData.nurse1._id));
    assert.equal(mine.length, 2, 'both of nurse1’s phones wait for approval');
    for (const d of mine) assert.equal((await api('admin2').patch(`/admin/devices/${d._id}`, { status: 'APPROVED' })).status, 200);
    const cfg = await api('nurse1').get('/me/app-config?deviceId=nurse1-phone');
    assert.equal(cfg.body.device.status, 'APPROVED');
    assert.equal(cfg.body.appLockMinutes, 5);
    assert.equal(cfg.body.pinRequired, false);
    assert.equal(cfg.body.checkInRadiusMeters, 100);
  });

  test('blocking a phone signs it out and stops sign-in on it', async () => {
    const d = await M.Device.findOne({ userId: seedData.nurse2._id, deviceId: 'nurse2-phone' });
    assert.equal((await api('admin').patch(`/admin/devices/${d._id}`, { status: 'BLOCKED', note: 'Lost phone' })).status, 200);
    const again = await login('nurse2', 'nurse2-phone');
    assert.equal(again.status, 403);
    assert.match(JSON.stringify(again.body), /DEVICE_BLOCKED/);
    const rt = await request(base).post('/api/v1/auth/refresh').send({ refreshToken: refresh.nurse2 });
    assert.equal(rt.status, 401, 'old session revoked');
    assert.equal((await login('nurse2', 'nurse2-other-phone')).status, 200, 'other phones still work');
    assert.equal(await M.AuditLog.countDocuments({ action: 'DEVICE_DECISION' }), 3); // 2 approvals + 1 block
  });

  test('with tracking off, new phones are not registered', async () => {
    await api('admin').put('/admin/rules/security', { values: { newDeviceMode: 'OFF' } });
    const r = await login('nurse1', 'nurse1-untracked');
    assert.equal(r.body.device, undefined);
    await api('admin').put('/admin/rules/security', { values: { newDeviceMode: 'FLAG' } });
  });
});

describe('language', () => {
  test('staff choose Tamil; app config returns it', async () => {
    assert.equal((await api('nurse1').patch('/me', { preferredLanguage: 'ta' })).body.user.preferredLanguage, 'ta');
    assert.equal((await api('nurse1').get('/me/app-config')).body.language, 'ta');
    assert.equal((await api('nurse1').patch('/me', { preferredLanguage: 'fr' })).status, 400);
  });
});

describe('visit rules come from Settings', () => {
  test('check-in distance follows the setting', async () => {
    const p3 = seedData.patients[2];
    await M.Patient.updateOne({ _id: p3._id }, { 'address.geo': { lat: 13.05, lng: 80.26 } });
    const visit = await M.Visit.create({ patientId: p3._id, nurseId: seedData.nurse2._id, serviceId: (await M.CareService.findOne())._id, scheduledStart: new Date(), scheduledEnd: new Date(Date.now() + 3600_000), createdBy: seedData.admin._id });
    const tokenRes = await login('nurse2', 'nurse2-other-phone');
    tokens.nurse2 = tokenRes.body.accessToken;
    const geo = { lat: 13.05 + 120 / 111_320, lng: 80.26, accuracy: 10 }; // about 120 m north
    const body = { patientVerified: true, verificationMethod: 'KNOWN_PATIENT', geo };
    const far = await api('nurse2').post(`/visits/${visit._id}/start`, body);
    assert.equal(far.status, 403);
    assert.match(far.body.error?.message || far.body.message || JSON.stringify(far.body), /100 metres/);
    await api('admin').put('/admin/rules/visits', { values: { checkInRadiusMeters: 150 } });
    assert.equal((await api('nurse2').post(`/visits/${visit._id}/start`, body)).status, 200);
  });
});

describe('patient access inventory', () => {
  test('a nurse cannot open any record of a patient assigned to another nurse', async () => {
    const patientRouter = (await import('../src/routes/patients.js')).default;
    const otherPatient = seedData.patients[2]._id; // assigned to nurse2 only
    const paths = [];
    for (const layer of patientRouter.stack) {
      if (!layer.route?.methods.get || !layer.route.path.startsWith('/:id')) continue;
      paths.push(layer.route.path.replace(':id', String(otherPatient)).replace(/:[A-Za-z]+/g, '000000000000000000000000'));
    }
    assert.ok(paths.length >= 10, `checked ${paths.length} patient routes`);
    const opened = [];
    for (const p of paths) {
      const r = await api('nurse1').get(`/patients${p}`);
      if (r.status < 400) opened.push(`${p} → ${r.status}`);
    }
    assert.deepEqual(opened, []);
  });

  test("a nurse cannot open another nurse's visit; a patient cannot open another patient", async () => {
    const v = await M.Visit.findOne({ nurseId: seedData.nurse2._id });
    assert.ok((await api('nurse1').get(`/visits/${v._id}`)).status >= 400);
    assert.equal((await api('patient1').get(`/patients/${seedData.patients[2]._id}`)).status, 403);
  });
});
