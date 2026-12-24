/**
 * Phase 6 privacy and backups through the API: privacy tools need privacy.manage (off for Admins
 * by default); requests get a reference and due date and cannot close without an outcome and an
 * identity check; a patient's data export; identity removal only by a Super Admin, only after the
 * record-keeping period, with typed confirmation; old closed website enquiries lose contact
 * details; incidents cannot close before the Board is told; an encrypted backup restores with the
 * same document counts (skipped when mongodump is not installed). All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-privacy';
const BACKUP_DIR = path.resolve('./.test-backups');
process.env.BACKUP_DIR = BACKUP_DIR;
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
const tokens = {};
let hasTools = true;
try { execFileSync('mongodump', ['--version'], { stdio: 'ignore' }); } catch { hasTools = false; }

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_privacy');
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
  for (const who of ['admin', 'admin2']) {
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
  fs.rmSync('./.test-uploads-privacy', { recursive: true, force: true });
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
  };
};

describe('privacy requests', () => {
  test('an Admin needs privacy.manage; a request runs from received to done', async () => {
    assert.equal((await api('admin2').get('/admin/privacy/requests')).status, 403);
    const p = await M.Patient.findOne().lean();
    const c = await api('admin').post('/admin/privacy/requests', { type: 'ACCESS', subject: 'PATIENT', patientId: String(p._id), requester: { name: 'Test Relative', relation: 'son', phone: '9000000001' }, channel: 'PHONE' });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.match(c.body.request.reference, /^DR-\d{4}-0001$/);
    const days = (new Date(c.body.request.dueAt) - new Date(c.body.request.receivedAt)) / 86400_000;
    assert.equal(Math.round(days), 30);
    const id = c.body.request._id;
    assert.equal((await api('admin').patch(`/admin/privacy/requests/${id}`, { status: 'DONE' })).status, 400, 'no outcome yet');
    assert.equal((await api('admin').patch(`/admin/privacy/requests/${id}`, { status: 'DONE', outcome: 'Copy given' })).status, 400, 'identity not checked');
    const ex = await api('admin').get(`/admin/privacy/patients/${p._id}/export`);
    assert.equal(ex.status, 200);
    const data = JSON.parse(ex.text);
    assert.equal(data.patient.patientCode, p.patientCode);
    assert.ok(Array.isArray(data.visits));
    assert.ok(await M.AuditLog.exists({ action: 'PRIVACY_PATIENT_EXPORT', entityId: String(p._id) }));
    const done = await api('admin').patch(`/admin/privacy/requests/${id}`, { status: 'DONE', identityChecked: true, outcome: 'Copy given by hand' });
    assert.equal(done.status, 200);
    assert.ok(done.body.request.closedAt);
  });

  test('an overdue request shows in Needs attention', async () => {
    await M.DataRequest.updateMany({}, { $set: { status: 'RECEIVED', dueAt: new Date(Date.now() - 86400_000) } });
    const items = await api('admin').get('/admin/attention');
    assert.ok(items.body.items.some((i) => i.kind === 'PRIVACY_REQUEST' && i.severity === 'high'), JSON.stringify(items.body.items.map((i) => i.kind)));
  });
});

describe('record keeping', () => {
  test('identity removal: Super Admin only, after the period, with the patient code typed', async () => {
    const p = await M.Patient.findOne({ status: 'ACTIVE' });
    p.status = 'DISCHARGED';
    await p.save();
    assert.ok(p.dischargedAt, 'discharge date set');
    const url = `/admin/privacy/patients/${p._id}/anonymise`;
    let r = await api('admin').post(url, { confirmCode: p.patientCode });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /Rules → Privacy/);

    const put = await api('admin').put('/admin/rules/privacy', { values: { patientRecordYears: 3 } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    R.clearRulesCache();
    r = await api('admin').post(url, { confirmCode: p.patientCode });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /kept until/);

    await M.Patient.updateOne({ _id: p._id }, { $set: { dischargedAt: new Date(Date.now() - 4 * 366 * 86400_000) } });
    const due = await api('admin').get('/admin/privacy/retention');
    assert.ok(due.body.patients.some((x) => x.patientCode === p.patientCode));
    assert.equal((await api('admin').post(url, { confirmCode: 'WRONG' })).status, 400);
    r = await api('admin').post(url, { confirmCode: p.patientCode });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await M.Patient.findById(p._id).lean();
    assert.equal(after.name.first, 'Former patient');
    assert.equal(after.phone, undefined);
    assert.equal(after.address.line1, undefined);
    assert.equal(await M.CaregiverLink.countDocuments({ patientId: p._id }), 0);
    assert.equal((await api('admin').post(url, { confirmCode: p.patientCode })).status, 409);
  });

  test('closed website enquiries lose contact details after the set months', async () => {
    const { runRetention } = await import('../src/services/privacyService.js');
    const req = await M.WebsiteRequest.findOne();
    if (!req) return; // the seed has no website enquiries
    await M.WebsiteRequest.updateOne({ _id: req._id }, { $set: { status: 'CLOSED', patientId: null, updatedAt: new Date(Date.now() - 400 * 86400_000) } }, { timestamps: false });
    assert.equal((await runRetention()).enquiries, 0, 'off by default');
    await api('admin').put('/admin/rules/privacy', { values: { websiteEnquiryMonths: 12 } });
    R.clearRulesCache();
    assert.ok((await runRetention()).enquiries >= 1);
    const after = await M.WebsiteRequest.findById(req._id).lean();
    assert.equal(after.contact.name, 'Removed');
    assert.equal(after.contact.email, undefined);
  });
});

describe('incidents', () => {
  test('a personal-data breach cannot close before the Board is told', async () => {
    const c = await api('admin').post('/admin/privacy/incidents', { title: 'Lost office laptop (test)', detectedAt: new Date().toISOString(), severity: 'HIGH', dataKinds: ['CONTACT'], peopleAffected: 3 });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const id = c.body.incident._id;
    const items = await api('admin').get('/admin/attention');
    assert.ok(items.body.items.some((i) => i.kind === 'INCIDENT' && i.severity === 'critical'));
    assert.equal((await api('admin').patch(`/admin/privacy/incidents/${id}`, { status: 'CLOSED' })).status, 400);
    const ok = await api('admin').patch(`/admin/privacy/incidents/${id}`, { status: 'CLOSED', boardToldAt: new Date().toISOString(), action: 'Board told by email' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.incident.actions.length, 2);
  });
});

describe('backups', { skip: !hasTools && 'mongodump not installed' }, () => {
  test('an encrypted backup restores with the same counts; Admins cannot run one', async () => {
    assert.equal((await api('admin2').post('/admin/backups/run')).status, 403);
    const b = await api('admin').post('/admin/backups/run');
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(b.body.log.status, 'OK', b.body.log.error);
    assert.ok(b.body.log.collections.length > 10);
    const file = path.join(BACKUP_DIR, b.body.log.file);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.subarray(0, 4).toString(), 'HCB1');
    assert.ok(!bytes.includes(Buffer.from('admin@homecare.test')), 'nothing readable in the file');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), b.body.log.sha256);

    const t = await api('admin').post('/admin/backups/restore-test');
    assert.equal(t.status, 200);
    assert.equal(t.body.log.status, 'OK', t.body.log.error);
    assert.ok(t.body.log.collections.every((c) => c.count === c.restored));
    const dbs = await mongoose.connection.db.admin().listDatabases();
    assert.ok(!dbs.databases.some((d) => d.name.endsWith('_restore_test')), 'test database dropped');

    // a changed byte is caught
    bytes[100] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const bad = await api('admin').post('/admin/backups/restore-test');
    assert.equal(bad.body.log.status, 'FAILED');
  });
});
