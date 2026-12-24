/**
 * Phase 6 reports through the API: every report runs and exports to PDF, Excel and CSV; each
 * report checks its own permission (salary reports hidden from an Admin without payroll.view);
 * filters are checked; formula injection is guarded; scheduled reports keep the file on the
 * server and the notification has no data in it. All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, RS;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-reports';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_reports');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
  RS = await import('../src/services/reports/reportService.js');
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
  for (const who of ['admin', 'admin2', 'nurse1']) {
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
  (await import('node:fs')).rmSync('./.test-uploads-reports', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    raw: (p) => auth(request(base).get(`/api/v1${p}`)).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
    del: (p) => auth(request(base).delete(`/api/v1${p}`)),
  };
};

describe('report catalogue and runs', () => {
  test('a Super Admin sees all 21 reports; each runs and exports in every format', async () => {
    const cat = await api('admin').get('/admin/reports/catalog');
    assert.equal(cat.status, 200);
    assert.equal(cat.body.reports.length, 21);
    for (const r of cat.body.reports) {
      const run = await api('admin').get(`/admin/reports/run/${r.id}`);
      assert.equal(run.status, 200, `${r.id}: ${JSON.stringify(run.body)}`);
      assert.ok(Array.isArray(run.body.columns) && run.body.columns.length, `${r.id} columns`);
      for (const format of ['pdf', 'xlsx', 'csv']) {
        const ex = await api('admin').raw(`/admin/reports/run/${r.id}/export?format=${format}`);
        assert.equal(ex.status, 200, `${r.id} ${format}`);
        assert.match(ex.headers['content-disposition'], new RegExp(`${r.id}.*\\.${format}`));
        const head = ex.body.subarray(0, 4).toString('latin1');
        if (format === 'pdf') assert.equal(head, '%PDF');
        if (format === 'xlsx') assert.equal(head.slice(0, 2), 'PK');
      }
    }
    const audits = await M.AuditLog.countDocuments({ action: 'REPORT_EXPORT' });
    assert.equal(audits, 63);
  });

  test('the visits report counts the seeded visits and groups by area', async () => {
    const all = await M.Visit.countDocuments();
    const first = await M.Visit.findOne().sort({ scheduledStart: 1 }).lean();
    const last = await M.Visit.findOne().sort({ scheduledStart: -1 }).lean();
    const from = new Date(first.scheduledStart.getTime() - 86400_000).toISOString().slice(0, 10);
    const to = new Date(last.scheduledStart.getTime() + 86400_000).toISOString().slice(0, 10);
    const r = await api('admin').get(`/admin/reports/run/visits-outcome?from=${from}&to=${to}&groupBy=area`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.rows.reduce((s, x) => s + x.planned, 0), all);
    assert.equal(r.body.columns[0].label, 'Area');
  });

  test('salary reports are hidden from an Admin without payroll.view and refused if asked', async () => {
    const cat = await api('admin2').get('/admin/reports/catalog');
    assert.equal(cat.status, 200);
    const ids = cat.body.reports.map((r) => r.id);
    for (const id of ['payroll-summary', 'incentives', 'statutory']) {
      assert.ok(!ids.includes(id), `${id} hidden`);
      const r = await api('admin2').get(`/admin/reports/run/${id}`);
      assert.equal(r.status, 403);
    }
    assert.ok(ids.includes('visits-outcome'));
  });

  test('nurses cannot run reports; bad filters are refused', async () => {
    assert.equal((await api('nurse1').get('/admin/reports/catalog')).status, 403);
    assert.equal((await api('admin').get('/admin/reports/run/visits-outcome?from=2026-13-01')).status, 400);
    assert.equal((await api('admin').get('/admin/reports/run/visits-outcome?from=2026-05-10&to=2026-05-01')).status, 400);
    assert.equal((await api('admin').get('/admin/reports/run/visits-outcome?groupBy=salary')).status, 400);
    assert.equal((await api('admin').get('/admin/reports/run/no-such-report')).status, 404);
  });

  test('CSV cells typed by people cannot become spreadsheet formulas', async () => {
    const v = await M.Visit.findOne();
    await M.Visit.updateOne({ _id: v._id }, { $set: { feedback: { rating: 2, comment: '=HYPERLINK("http://x")', at: new Date() } } });
    const day = v.scheduledStart.toISOString().slice(0, 10);
    const ex = await api('admin').raw(`/admin/reports/run/feedback/export?format=csv&from=${day}&to=${day}`);
    assert.equal(ex.status, 200);
    const text = ex.body.toString('utf8');
    assert.ok(text.includes(`"'=HYPERLINK(""http://x"")"`), text);
  });
});

describe('scheduled reports', () => {
  test('schedule runs, keeps the file, and the message has no report data', async () => {
    const admin = await M.User.findOne({ email: 'admin@homecare.test' }).lean();
    const nurse = await M.User.findOne({ email: 'nurse1@homecare.test' }).lean();
    const bad = await api('admin').post('/admin/reports/schedules', { name: 'Weekly visits', reportId: 'visits-outcome', period: 'LAST_WEEK', frequency: 'WEEKLY', recipients: [String(nurse._id)] });
    assert.equal(bad.status, 400, 'a nurse cannot receive reports');
    const c = await api('admin').post('/admin/reports/schedules', { name: 'Weekly visits', reportId: 'visits-outcome', period: 'LAST_MONTH', frequency: 'WEEKLY', dayOfWeek: 1, hour: 7, format: 'xlsx', recipients: [String(admin._id)] });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const next = new Date(c.body.schedule.nextRunAt);
    assert.ok(next > new Date());
    assert.equal(new Date(next.getTime() + 330 * 60_000).getUTCDay(), 1, 'Monday IST');
    assert.equal(new Date(next.getTime() + 330 * 60_000).getUTCHours(), 7, '07:00 IST');

    await M.ReportSchedule.updateOne({ _id: c.body.schedule._id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } });
    const r = await RS.runDueSchedules();
    assert.equal(r.ran, 1);
    assert.equal((await RS.runDueSchedules()).ran, 0, 'not twice');
    const s = await M.ReportSchedule.findById(c.body.schedule._id).lean();
    assert.equal(s.lastResult.ok, true, JSON.stringify(s.lastResult));
    const n = await M.Notification.findOne({ userId: admin._id, type: 'REPORT_READY' }).lean();
    assert.ok(n);
    assert.equal(n.body, '“Weekly visits” is ready. Log in to Reports to download it.');

    const files = await api('admin').get('/admin/reports/files');
    assert.equal(files.body.files.length, 1);
    assert.equal(files.body.files[0].data, undefined, 'list has no file content');
    const dl = await api('admin').raw(`/admin/reports/files/${files.body.files[0]._id}/download`);
    assert.equal(dl.status, 200);
    assert.equal(dl.body.subarray(0, 2).toString(), 'PK');
    const other = await api('admin2').raw(`/admin/reports/files/${files.body.files[0]._id}/download`);
    assert.equal(other.status, 404, 'not a recipient');

    const off = await api('admin').patch(`/admin/reports/schedules/${c.body.schedule._id}`, { active: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.schedule.nextRunAt, null);
    assert.equal((await api('admin').del(`/admin/reports/schedules/${c.body.schedule._id}`)).status, 200);
  });

  test('period dates', () => {
    const at = new Date('2026-12-24T03:00:00Z'); // Thursday 08:30 IST
    assert.deepEqual(RS.periodFilters('YESTERDAY', at), { from: '2026-12-23', to: '2026-12-23' });
    assert.deepEqual(RS.periodFilters('LAST_7_DAYS', at), { from: '2026-12-17', to: '2026-12-23' });
    assert.deepEqual(RS.periodFilters('LAST_WEEK', at), { from: '2026-12-14', to: '2026-12-20' });
    assert.deepEqual(RS.periodFilters('LAST_MONTH', at), { month: '2026-11' });
    assert.deepEqual(RS.periodFilters('LAST_MONTH', new Date('2027-01-05T03:00:00Z')), { month: '2026-12' });
  });
});
