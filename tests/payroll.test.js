/**
 * Phase 4 through the API: leave types, days a leave takes (weekly off left out, half days),
 * automatic approval and its checks, leave beyond the balance becoming unpaid, carry-forward
 * and mid-year joining; salary structures (never edited), the payroll run (draft → approved →
 * locked), who may see and approve it, payslip PDF, final payslips protected in the database,
 * and a change after locking becoming an adjustment next month. All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, L, RS, W;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-payroll';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_payroll');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
  L = await import('../src/services/leaveService.js');
  RS = await import('../src/services/payroll/runService.js');
  W = await import('../src/services/workforceService.js');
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
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-payroll', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
  };
};
const R$ = (n) => n * 100;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
/** First date on or after `day` that falls on `wd` (0 = Sunday). */
const nextWeekday = (day, wd) => { let d = day; while (weekday(d) !== wd) d = addDays(d, 1); return d; };

const CUR = () => W.istMonth();
const M1 = () => RS.prevMonth(CUR()); // last month
const M2 = () => RS.prevMonth(M1()); // the month we pay in this test

describe('leave', () => {
  test('standard leave types exist and the nurse can list them', async () => {
    const r = await api('nurse1').get('/leave-types');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.map((t) => t.code), ['ANNUAL', 'SICK', 'EMERGENCY', 'UNPAID']);
    assert.equal(r.body.data.find((t) => t.code === 'UNPAID').paid, false);
  });

  test('a half day is approved automatically when every check passes', async () => {
    await R.updateRules('leave', { autoApproveMinWorkingPercent: 50 }); // two nurses in the seed: one away = 50%
    const d = nextWeekday(addDays(W.istDay(new Date()), 20), 3); // a Wednesday without visits
    const r = await api('nurse1').post('/leaves', { startDate: d, endDate: d, type: 'ANNUAL', halfDay: 'AM', reason: 'Bank work (test)' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.autoApproved, true, r.body.reasons?.join());
    assert.equal(r.body.leave.status, 'APPROVED');
    assert.equal(r.body.leave.days, 0.5);
    assert.deepEqual(r.body.leave.unpaidDates, []);
    const bal = (await L.leaveBalances(seedData.nurse1._id, Number(d.slice(0, 4)))).find((b) => b.type === 'ANNUAL');
    assert.equal(bal.used, 0.5);
  });

  test('weekly off inside a leave is not counted; too short staffing goes to the office', async () => {
    await R.updateRules('leave', { autoApproveMinWorkingPercent: 80 });
    const sat = nextWeekday(addDays(W.istDay(new Date()), 40), 6);
    const r = await api('nurse2').post('/leaves', { startDate: sat, endDate: addDays(sat, 2), type: 'ANNUAL', reason: 'Family wedding (test)' });
    assert.equal(r.status, 201);
    assert.equal(r.body.leave.days, 2, 'Saturday and Monday; Sunday is the weekly off');
    assert.equal(r.body.leave.status, 'PENDING');
    assert.ok(r.body.reasons.some((x) => /nurses would be working/.test(x)));
    // Only weekly offs: nothing to ask for.
    const sun = nextWeekday(sat, 0);
    assert.equal((await api('nurse2').post('/leaves', { startDate: sun, endDate: sun, type: 'ANNUAL', reason: 'Sunday only (test)' })).status, 400);
  });

  test('a half day of a type that does not allow it is refused', async () => {
    const t = await M.LeaveType.findOne({ code: 'EMERGENCY' });
    assert.equal((await api('admin').patch(`/admin/leave-types/${t._id}`, { halfDayAllowed: false, yearlyDays: 1 })).status, 200);
    const d = nextWeekday(addDays(W.istDay(new Date()), 60), 2);
    assert.equal((await api('nurse2').post('/leaves', { startDate: d, endDate: d, type: 'EMERGENCY', halfDay: 'PM', reason: 'Test half' })).status, 400);
  });

  test('leave beyond the balance: the extra days are unpaid, fixed when approved', async () => {
    const mon = nextWeekday(`${M2()}-02`, 1);
    const r = await api('nurse2').post('/leaves', { startDate: mon, endDate: addDays(mon, 2), type: 'EMERGENCY', reason: 'Family emergency (test)' });
    assert.equal(r.status, 201);
    assert.equal(r.body.leave.status, 'PENDING');
    assert.ok(r.body.reasons.some((x) => /more than the balance/.test(x)));
    const ok = await api('admin').patch(`/admin/leaves/${r.body.leave._id}`, { status: 'APPROVED' });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.leave.unpaidDates, [addDays(mon, 1), addDays(mon, 2)], '1 day paid, 2 unpaid');
  });

  test('carry-forward from last year (up to the limit) and part of the year for a new joiner', async () => {
    const n = await M.User.create({ role: 'NURSE', email: 'carry@homecare.test', mobile: '+919000000099', name: { first: 'Carry', last: 'Test' }, passwordHash: 'x', status: 'ACTIVE' });
    await M.LeaveRequest.create({ nurseId: n._id, type: 'ANNUAL', status: 'APPROVED', startDate: new Date('2029-03-04T00:00:00Z'), endDate: new Date('2029-03-06T23:59:59.999Z'), dates: ['2029-03-04', '2029-03-05', '2029-03-06'], days: 3, reason: 'test' });
    const y30 = (await L.leaveBalances(n._id, 2030, { now: new Date('2030-02-01') })).find((b) => b.type === 'ANNUAL');
    assert.equal(y30.carried, 6, '9 left in 2029, carry limit 6');
    assert.equal(y30.total, 18);
    assert.equal(await M.LeaveBalance.countDocuments({ nurseId: n._id, year: 2030, type: 'ANNUAL' }), 1, 'carry fixed once');
    const firstYear = Number(W.istDay((await M.LeaveType.findOne({ code: 'ANNUAL' }).lean()).createdAt).slice(0, 4));
    const y0 = (await L.leaveBalances(n._id, firstYear)).find((b) => b.type === 'ANNUAL');
    assert.equal(y0.carried, 0, 'nothing carries from before leave was tracked');

    const j = await M.User.create({ role: 'NURSE', email: 'join@homecare.test', mobile: '+919000000098', name: { first: 'Join', last: 'Test' }, passwordHash: 'x', status: 'ACTIVE', work: { joiningDate: new Date('2031-07-10') } });
    const y31 = (await L.leaveBalances(j._id, 2031, { now: new Date('2031-08-01') })).find((b) => b.type === 'ANNUAL');
    assert.equal(y31.entitled, 6, 'July to December: 6 of 12 months');
    await M.User.deleteMany({ _id: { $in: [n._id, j._id] } });
  });

  test('the office can add or take away days, with a note', async () => {
    const year = Number(W.istDay(new Date()).slice(0, 4));
    const before = (await L.leaveBalances(seedData.nurse2._id, year)).find((b) => b.type === 'SICK').total;
    const r = await api('admin2').post('/admin/leave-balances/adjust', { nurseId: String(seedData.nurse2._id), year, type: 'SICK', days: 1.5, note: 'Worked on a holiday (test)' });
    assert.equal(r.status, 200);
    const after = (await L.leaveBalances(seedData.nurse2._id, year)).find((b) => b.type === 'SICK').total;
    assert.equal(after, before + 1.5);
    assert.equal((await api('nurse1').post('/admin/leave-balances/adjust', { nurseId: String(seedData.nurse2._id), year, type: 'SICK', days: 1, note: 'nope' })).status, 403);
  });
});

describe('payroll', () => {
  let plan, run, slip;
  const n1 = () => seedData.nurse1._id;

  test('salary is private: an Admin needs payroll actions from the Super Admin', async () => {
    assert.equal((await api('admin2').get('/admin/payroll/runs')).status, 403);
    assert.equal((await api('admin2').get('/admin/payroll/nurses')).status, 403);
    assert.equal((await api('nurse1').get('/admin/payroll/runs')).status, 403);
  });

  test('incentive plan and salary structure; a structure is never edited', async () => {
    const p = await api('admin').post('/admin/payroll/incentive-plans', { name: 'Per visit above 5 (test)', type: 'PER_VISIT', target: 5, ratePaise: R$(50) });
    assert.equal(p.status, 201, JSON.stringify(p.body));
    plan = p.body.plan;
    const bad = await api('admin').post('/admin/payroll/incentive-plans', { name: 'Overlap', type: 'SLABS', target: 0, slabs: [{ from: 1, to: 10, ratePaise: 1 }, { from: 5, ratePaise: 2 }] });
    assert.equal(bad.status, 400);

    const s = await api('admin').post('/admin/payroll/structures', { nurseId: String(n1()), effectiveFrom: '2026-01-01', basePaise: R$(18000), incentivePlanId: plan._id });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.equal((await api('admin').post('/admin/payroll/structures', { nurseId: String(n1()), effectiveFrom: '2026-01-01', basePaise: 1 })).status, 409);
    assert.equal((await api('admin').post('/admin/payroll/structures', { nurseId: String(n1()), effectiveFrom: '2026-02-01', basePaise: 100.5 })).status, 400, 'whole paise only');
    await assert.rejects(M.SalaryStructure.updateOne({ _id: s.body.structure._id }, { $set: { basePaise: 1 } }), /never changed/);
  });

  test('draft for a past month: base − unpaid half day + incentive; the nurse cannot see a draft', async () => {
    // 8 completed visits in the month (3 above target) and one closed automatically, not yet reviewed.
    const mon = nextWeekday(`${M2()}-10`, 1);
    for (let i = 0; i < 9; i += 1) {
      const d = addDays(mon, i % 4);
      const s = new Date(`${d}T04:00:00Z`);
      await M.Visit.create({
        patientId: seedData.patients[0]._id, nurseId: n1(), scheduledStart: s, scheduledEnd: new Date(s.getTime() + 3600_000), status: 'COMPLETED', createdBy: seedData.admin._id,
        checkIn: { at: s, source: 'ONLINE' }, checkOut: { at: new Date(s.getTime() + 3000_000), source: i === 8 ? 'AUTO' : 'ONLINE' },
      });
    }
    // Unpaid half day (an unpaid type always goes to the office).
    const fri = nextWeekday(`${M2()}-20`, 5);
    const lv = await api('nurse1').post('/leaves', { startDate: fri, endDate: fri, type: 'UNPAID', halfDay: 'PM', reason: 'Personal work (test)' });
    assert.equal(lv.body.leave.status, 'PENDING');
    assert.equal((await api('admin').patch(`/admin/leaves/${lv.body.leave._id}`, { status: 'APPROVED' })).status, 200);

    const r = await api('admin').post(`/admin/payroll/runs/${M2()}/calculate`, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.run.status, 'DRAFT');
    const detail = (await api('admin').get(`/admin/payroll/runs/${M2()}`)).body;
    run = detail.run;
    slip = detail.payslips.find((p) => String(p.nurseId._id) === String(n1()));
    assert.ok(slip, 'nurse1 has a payslip');
    assert.ok(run.skipped.some((x) => String(x.nurseId._id) === String(seedData.nurse2._id)), 'nurse2 has no salary: listed, not paid');
    assert.equal(slip.visits.counted, 8);
    assert.equal(slip.lines.find((l) => l.code === 'UNPAID').amountPaise, R$(300));
    assert.equal(slip.lines.find((l) => l.code === 'INCENTIVE').amountPaise, R$(150));
    assert.equal(slip.netPaise, R$(18000 - 300 + 150));
    assert.ok(slip.anomalies.some((a) => a.code === 'AUTO_CLOSED_VISITS'));
    assert.equal(run.rules.payroll.version, 0, 'rules snapshot kept on the run');

    assert.deepEqual((await api('nurse1').get('/payslips')).body.data, []);
  });

  test('only the Super Admin approves; then the nurse sees her payslip and its PDF', async () => {
    await R.updateRules('permissions', { ADMIN: [...(await R.getRules('permissions')).ADMIN, 'payroll.view', 'payroll.manage'] });
    assert.equal((await api('admin2').get(`/admin/payroll/runs/${M2()}`)).status, 200, 'granted payroll.view');
    assert.equal((await api('admin2').post(`/admin/payroll/runs/${M2()}/approve`, {})).status, 403, 'approval is Super Admin only');
    const ok = await api('admin').post(`/admin/payroll/runs/${M2()}/approve`, { note: 'Checked (test)' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.run.status, 'APPROVED');

    const mine = (await api('nurse1').get('/payslips')).body.data;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].netPaise, R$(17850));
    assert.equal(mine[0].visitIds, undefined);
    const pdf = await api('nurse1').get(`/payslips/${mine[0]._id}/pdf`).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
    assert.equal((await api('nurse2').get(`/payslips/${mine[0]._id}/pdf`)).status, 404, 'not another nurse’s');
    assert.ok(await M.Notification.exists({ userId: n1(), type: 'PAYSLIP_READY' }));
    const note = await M.Notification.findOne({ userId: n1(), type: 'PAYSLIP_READY' }).lean();
    assert.doesNotMatch(note.body, /₹|Rs|17,?850/, 'no amount in the notice');
  });

  test('the app opens the PDF through a 5-minute link that works only for that payslip', async () => {
    const mine = (await api('nurse1').get('/payslips')).body.data[0];
    const l = await api('nurse1').post(`/payslips/${mine._id}/link`, {});
    assert.equal(l.status, 200);
    const fetchPdf = (url) => request(base).get(url).buffer(true).parse((res, cb) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const ok = await fetchPdf(l.body.url);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.subarray(0, 4).toString(), '%PDF');
    assert.equal((await fetchPdf(`${l.body.url}x`)).status, 404, 'changed link');
    const token = new URL(l.body.url, 'http://x').searchParams.get('t');
    assert.equal((await request(base).get('/api/v1/payslips').set('Authorization', `Bearer ${token}`)).status, 401, 'not a login');
    assert.equal((await api('nurse2').post(`/payslips/${mine._id}/link`, {})).status, 404);
  });

  test('an approved payslip cannot be changed or deleted in the database, nor worked out again', async () => {
    const u = await M.Payslip.updateOne({ _id: slip._id }, { $set: { netPaise: 1 } });
    assert.equal(u.modifiedCount, 0);
    const d = await M.Payslip.deleteMany({ runId: run._id });
    assert.equal(d.deletedCount, 0);
    assert.equal((await api('admin').post(`/admin/payroll/runs/${M2()}/calculate`, {})).status, 409);
    assert.equal((await api('admin').post('/admin/payroll/structures', { nurseId: String(n1()), effectiveFrom: `${M2()}-15`, basePaise: R$(20000) })).status, 409, 'no new salary inside an approved month');
  });

  test('lock stamps the counted visits; a later change becomes an adjustment next month, once', async () => {
    assert.equal((await api('admin').post(`/admin/payroll/runs/${M2()}/lock`, {})).status, 200);
    assert.equal(await M.Visit.countDocuments({ payrollRunId: run._id }), 8);
    assert.equal((await api('admin').post(`/admin/payroll/runs/${M2()}/reopen`, { note: 'x' })).status, 409, 'locked is final');

    // A full unpaid day approved afterwards for the locked month: ₹600 less.
    const thu = nextWeekday(`${M2()}-22`, 4);
    const lv = await api('nurse1').post('/leaves', { startDate: thu, endDate: thu, type: 'UNPAID', reason: 'Forgot to apply (test)' });
    await api('admin').patch(`/admin/leaves/${lv.body.leave._id}`, { status: 'APPROVED' });
    const first = await RS.adjustAfterLock();
    assert.equal(first.created, 1);
    const again = await RS.adjustAfterLock();
    assert.equal(again.created, 0, 'not twice');
    const adj = await M.PayrollAdjustment.findOne({ nurseId: n1(), source: 'AFTER_LOCK' }).lean();
    assert.equal(adj.amountPaise, -R$(600));
    assert.equal(adj.fromMonth, M2());
    assert.equal(adj.month, M1());

    // Next month's draft carries it.
    const r = await api('admin').post(`/admin/payroll/runs/${M1()}/calculate`, {});
    assert.equal(r.status, 200);
    const next = (await api('admin').get(`/admin/payroll/runs/${M1()}`)).body.payslips.find((p) => String(p.nurseId._id) === String(n1()));
    assert.equal(next.lines.find((l) => l.code === 'ADJUSTMENT').amountPaise, R$(600));
    assert.equal(next.lines.find((l) => l.code === 'ADJUSTMENT').kind, 'DEDUCTION');
  });

  test('an estimate (current month) cannot be approved; the nurse sees her own estimate', async () => {
    assert.equal((await api('admin').post(`/admin/payroll/runs/${CUR()}/calculate`, {})).body.run.status, 'ESTIMATE');
    assert.equal((await api('admin').post(`/admin/payroll/runs/${CUR()}/approve`, {})).status, 409);
    const e = await api('nurse1').get('/salary-estimate');
    assert.equal(e.status, 200);
    assert.ok(Number.isInteger(e.body.estimate.netPaise));
    assert.equal(e.body.estimate.visitIds, undefined);
    assert.equal((await api('nurse2').get('/salary-estimate')).body.estimate, null, 'no salary structure');
  });

  test('a manual adjustment can go only on an open month', async () => {
    assert.equal((await api('admin').post('/admin/payroll/adjustments', { nurseId: String(n1()), month: M2(), amountPaise: R$(100), reason: 'Late bonus' })).status, 409);
    assert.equal((await api('admin').post('/admin/payroll/adjustments', { nurseId: String(n1()), month: CUR(), amountPaise: R$(100), reason: 'Festival bonus (test)' })).status, 201);
  });
});
