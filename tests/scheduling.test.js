/**
 * Phase 2 scheduling: care plan → visits (no duplicates, changes resync, hand-moved visits kept),
 * nurse checks (leave, weekly off, shift, busy, daily limit), visits that need a nurse with
 * suggestions and filling, holidays (planner and attendance), patient map pin and vital limits,
 * and staff document expiry reminders. All data is fake.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, M, R, S, W;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-scheduling';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_scheduling');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  M = await import('../src/models/index.js');
  R = await import('../src/rules/service.js');
  S = await import('../src/services/scheduleService.js');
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
  // A one-week planning window keeps the numbers small.
  await R.updateRules('scheduling', { generateWeeksAhead: 1 }, { userId: seedData.admin._id });
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-scheduling', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
    put: (p, b) => auth(request(base).put(`/api/v1${p}`)).send(b),
    patch: (p, b) => auth(request(base).patch(`/api/v1${p}`)).send(b),
    del: (p) => auth(request(base).delete(`/api/v1${p}`)),
  };
};

/** The IST days in the 1-week window whose slot at `hhmm` is still in the future. */
function futureDays(hhmm) {
  const today = W.istDay(new Date());
  return Array.from({ length: 7 }, (_, i) => S.addDays(today, i)).filter((d) => S.atIst(d, hhmm) > new Date());
}
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const p = (i) => String(seedData.patients[i]._id);

describe('care plan → visits', () => {
  let plan;
  test('a plan schedule makes visits for the window; the nurse’s weekly off becomes a need', async () => {
    const days = futureDays('16:00');
    const r = await api('admin').post('/care/care-plans', { patientId: p(2), title: 'Demo daily visit plan', schedule: [{ daysOfWeek: ALL_DAYS, time: '16:00', durationMinutes: 60 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    plan = r.body.carePlan;
    const sundays = days.filter((d) => S.weekdayOf(d) === 0).length; // Settings → Leave weekly off = Sunday
    assert.equal(r.body.planner.created, days.length - sundays);
    assert.equal(r.body.planner.needs, sundays);
    const visits = await M.Visit.find({ carePlanId: plan._id }).lean();
    assert.ok(visits.every((v) => v.source === 'CARE_PLAN' && String(v.nurseId) === String(seedData.nurse2._id) && v.slotKey));
    assert.ok(visits.every((v) => new Date(v.scheduledStart).toISOString().slice(11, 16) === '10:30'), '16:00 IST');
    if (sundays) assert.equal((await M.VisitNeed.findOne({ carePlanId: plan._id })).reason, 'NURSE_WEEKLY_OFF');
  });

  test('running the planner again makes nothing new', async () => {
    const r = await api('admin').post('/admin/schedule/generate', {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { created: 0, needs: 0, autoFilled: 0 });
  });

  test('changing the time cancels the old future visits and makes new ones; a hand-moved visit stays', async () => {
    const before = await M.Visit.find({ carePlanId: plan._id, status: 'SCHEDULED' }).sort({ scheduledStart: 1 }).lean();
    const moved = before[before.length - 1];
    const mv = await api('admin').patch(`/visits/${moved._id}`, { start: new Date(new Date(moved.scheduledStart).getTime() + 30 * 60000).toISOString() });
    assert.equal(mv.status, 200, JSON.stringify(mv.body));
    assert.equal(mv.body.visit.manualOverride, true);

    const line = { ...plan.schedule[0], time: '17:00' };
    const r = await api('admin').patch(`/care/care-plans/${plan._id}`, { schedule: [line] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.planner.cancelled, before.length - 1);
    assert.equal(String(r.body.carePlan.schedule[0]._id), String(plan.schedule[0]._id), 'line id kept');
    const kept = await M.Visit.findById(moved._id).lean();
    assert.equal(kept.status, 'SCHEDULED');
    const cancelled = await M.Visit.find({ carePlanId: plan._id, status: 'CANCELLED' }).lean();
    assert.ok(cancelled.every((v) => !v.slotKey && v.cancellation.reason === 'Care plan changed'));
    const fresh = await M.Visit.find({ carePlanId: plan._id, status: 'SCHEDULED', manualOverride: false }).lean();
    assert.ok(fresh.every((v) => new Date(v.scheduledStart).toISOString().slice(11, 16) === '11:30'), '17:00 IST');
    plan = r.body.carePlan;
  });

  test('only administrators may set visit times on a plan', async () => {
    const r = await api('nurse2').patch(`/care/care-plans/${plan._id}`, { schedule: [] });
    assert.equal(r.status, 403);
  });

  test('ending the plan removes its future visits', async () => {
    const r = await api('admin').patch(`/care/care-plans/${plan._id}`, { status: 'COMPLETED' });
    assert.equal(r.status, 200);
    const left = await M.Visit.countDocuments({ carePlanId: plan._id, status: 'SCHEDULED', manualOverride: false });
    assert.equal(left, 0);
    assert.equal(await M.VisitNeed.countDocuments({ carePlanId: plan._id, status: 'OPEN' }), 0);
  });
});

describe('nurse checks', () => {
  test('approved leave turns the usual nurse’s slot into a need', async () => {
    const day = futureDays('20:00').find((d) => S.weekdayOf(d) !== 0);
    await M.LeaveRequest.create({ nurseId: seedData.nurse1._id, type: 'SICK', startDate: new Date(`${day}T00:00:00Z`), endDate: new Date(`${day}T23:59:59.999Z`), reason: 'Demo leave', status: 'APPROVED' });
    const r = await api('admin').post('/care/care-plans', { patientId: p(1), title: 'Demo evening plan', schedule: [{ daysOfWeek: ALL_DAYS, time: '20:00', durationMinutes: 30 }] });
    assert.equal(r.status, 201);
    const need = await M.VisitNeed.findOne({ carePlanId: r.body.carePlan._id, reason: 'NURSE_ON_LEAVE' }).lean();
    assert.ok(need, 'leave day needs a nurse');
    assert.equal(W.istDay(need.scheduledStart), day);
  });

  test('shift, daily limit and the night-shift window', async () => {
    assert.equal(S.insideShift({ start: '20:00', end: '08:00' }, S.atIst('2027-01-05', '23:00'), S.atIst('2027-01-06', '01:00')), true);
    assert.equal(S.insideShift({ start: '08:00', end: '14:00' }, S.atIst('2027-01-05', '13:30'), S.atIst('2027-01-05', '14:30')), false);
    const sh = await api('admin').post('/admin/shifts', { name: 'Demo day shift', start: '08:00', end: '14:00' });
    assert.equal(sh.status, 201);
    assert.equal((await api('admin').post('/admin/shifts', { name: 'Demo day shift', start: '09:00', end: '15:00' })).status, 409);
    const w = await api('admin').put(`/admin/nurses/${seedData.nurse2._id}/work`, { shiftId: sh.body.shift._id, maxVisitsPerDay: 1, weeklyOff: [6], skills: ['wound care', 'IV'] });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.deepEqual(w.body.work.skills, ['WOUND_CARE', 'IV']);
    // Not today: the seed gives nurse2 a visit at 10:00 today (this failed when run before 9 am).
    const day = futureDays('09:00').find((d) => S.weekdayOf(d) !== 6 && d !== W.istDay(new Date()));
    try {
      const late = await S.checkNurse(seedData.nurse2._id, S.atIst(day, '15:00'), S.atIst(day, '16:00'));
      assert.equal(late.reason, 'OUTSIDE_SHIFT');
      await M.Visit.create({ patientId: p(2), nurseId: seedData.nurse2._id, scheduledStart: S.atIst(day, '08:00'), scheduledEnd: S.atIst(day, '08:30') });
      const full = await S.checkNurse(seedData.nurse2._id, S.atIst(day, '10:00'), S.atIst(day, '10:30'));
      assert.equal(full.reason, 'NURSE_FULL');
      assert.equal(full.soft, true);
      const busy = await S.checkNurse(seedData.nurse2._id, S.atIst(day, '08:15'), S.atIst(day, '08:45'));
      assert.equal(busy.reason, 'NURSE_BUSY');
      assert.equal(busy.soft, false);
    } finally {
      await api('admin').put(`/admin/nurses/${seedData.nurse2._id}/work`, { shiftId: null, maxVisitsPerDay: null, weeklyOff: [] });
    }
  });

  test('moving a visit onto another visit is refused; a soft clash needs confirming', async () => {
    const day = futureDays('09:00').find((d) => S.weekdayOf(d) === 0) || futureDays('09:00')[0];
    const a = await M.Visit.create({ patientId: p(0), nurseId: seedData.nurse1._id, scheduledStart: S.atIst(day, '07:00'), scheduledEnd: S.atIst(day, '07:30') });
    const b = await M.Visit.create({ patientId: p(1), nurseId: seedData.nurse1._id, scheduledStart: S.atIst(day, '06:00'), scheduledEnd: S.atIst(day, '06:30') });
    const clash = await api('admin').patch(`/visits/${b._id}`, { start: S.atIst(day, '07:10').toISOString() });
    assert.equal(clash.status, 409);
    assert.equal(clash.body.error.code, 'SCHEDULE_CONFLICT');
    await api('admin').put(`/admin/nurses/${seedData.nurse1._id}/work`, { weeklyOff: [S.weekdayOf(day)] });
    const soft = await api('admin').patch(`/visits/${b._id}`, { start: S.atIst(day, '05:00').toISOString() });
    assert.equal(soft.status, 409);
    assert.equal(soft.body.error.code, 'NURSE_SOFT_CONFLICT');
    const forced = await api('admin').patch(`/visits/${b._id}`, { start: S.atIst(day, '05:00').toISOString(), force: true });
    assert.equal(forced.status, 200);
    await api('admin').put(`/admin/nurses/${seedData.nurse1._id}/work`, { weeklyOff: [] });
    await M.Visit.deleteMany({ _id: { $in: [a._id, b._id] } });
  });
});

describe('visits that need a nurse', () => {
  let need;
  test('suggestions rank free nurses and say why', async () => {
    need = await M.VisitNeed.findOne({ status: 'OPEN', reason: 'NURSE_ON_LEAVE' }).lean();
    const r = await api('admin2').get(`/admin/visit-needs/${need._id}/suggestions`);
    assert.equal(r.status, 200);
    const n2 = r.body.data.find((s) => String(s.nurse._id) === String(seedData.nurse2._id));
    const n1 = r.body.data.find((s) => String(s.nurse._id) === String(seedData.nurse1._id));
    assert.equal(n1.available, false);
    assert.match(n1.unavailableReason, /leave/);
    assert.equal(n2.available, true);
    assert.ok(n2.reasons.length);
  });

  test('a nurse outside the care team must be added first; then the visit is made once', async () => {
    const no = await api('admin').post(`/admin/visit-needs/${need._id}/fill`, { nurseId: String(seedData.nurse2._id) });
    assert.equal(no.status, 400);
    assert.equal(no.body.error.code, 'NOT_ASSIGNED');
    const ok = await api('admin').post(`/admin/visit-needs/${need._id}/fill`, { nurseId: String(seedData.nurse2._id), alsoAssign: true });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.visit.source, 'REPLACEMENT');
    assert.equal(ok.body.need.status, 'FILLED');
    assert.ok(await M.Assignment.exists({ patientId: need.patientId, nurseId: seedData.nurse2._id, active: true, isPrimary: false }));
    assert.equal((await api('admin').post(`/admin/visit-needs/${need._id}/fill`, { nurseId: String(seedData.nurse2._id) })).status, 409);
    const again = await api('admin').post('/admin/schedule/generate', {});
    assert.equal(again.body.created + again.body.needs, 0, 'the planner does not remake a filled slot');
  });

  test('an Admin without schedule rights cannot fill or run the planner', async () => {
    const all = (await R.getRules('permissions')).ADMIN;
    await R.updateRules('permissions', { ADMIN: all.filter((a) => a !== 'schedule.manage') }, { userId: seedData.admin._id });
    const other = await M.VisitNeed.findOne({ status: 'OPEN' }).lean();
    if (other) assert.equal((await api('admin2').post(`/admin/visit-needs/${other._id}/fill`, { nurseId: String(seedData.nurse1._id) })).status, 403);
    assert.equal((await api('admin2').post('/admin/schedule/generate', {})).status, 403);
    assert.equal((await api('admin2').get('/admin/visit-needs')).status, 200, 'can still look');
    await R.updateRules('permissions', { ADMIN: all }, { userId: seedData.admin._id });
  });

  test('the calendar returns nurses, visits, needs and holidays; long ranges are refused', async () => {
    const from = W.istDay(new Date());
    const r = await api('admin').get(`/admin/schedule?from=${from}&to=${S.addDays(from, 6)}`);
    assert.equal(r.status, 200);
    assert.ok(r.body.nurses.length >= 2 && Array.isArray(r.body.visits) && Array.isArray(r.body.needs) && Array.isArray(r.body.holidays));
    assert.equal((await api('admin').get(`/admin/schedule?from=${from}&to=${S.addDays(from, 40)}`)).status, 400);
    const att = await api('admin').get('/admin/attention');
    assert.ok(att.body.items.some((i) => i.kind === 'VISIT_NEEDS_NURSE') || !(await M.VisitNeed.countDocuments({ status: 'OPEN' })));
  });
});

describe('holidays', () => {
  test('add, refuse a duplicate date, and skip planning on holidays when the rule is on', async () => {
    const day = futureDays('21:00')[1] || futureDays('21:00')[0];
    const h = await api('admin').post('/admin/holidays', { date: day, name: 'Demo holiday (fake)' });
    assert.equal(h.status, 201);
    assert.equal((await api('admin').post('/admin/holidays', { date: day, name: 'Another' })).status, 409);
    await R.updateRules('scheduling', { skipHolidays: true }, { userId: seedData.admin._id });
    const r = await api('admin').post('/care/care-plans', { patientId: p(0), title: 'Demo night plan', schedule: [{ daysOfWeek: ALL_DAYS, time: '21:00', durationMinutes: 30 }] });
    assert.equal(r.status, 201);
    const onHoliday = [...(await M.Visit.find({ carePlanId: r.body.carePlan._id }).lean()), ...(await M.VisitNeed.find({ carePlanId: r.body.carePlan._id }).lean())]
      .filter((v) => W.istDay(v.scheduledStart) === day);
    assert.equal(onHoliday.length, 0);
    await R.updateRules('scheduling', { skipHolidays: false }, { userId: seedData.admin._id });
    const list = await api('admin2').get(`/admin/holidays?year=${day.slice(0, 4)}`);
    assert.ok(list.body.data.some((x) => x.date === day));
  });

  test('attendance shows holidays and weekly offs on days with nothing scheduled', () => {
    const days = ['2027-01-03', '2027-01-04', '2027-01-05']; // Sun, Mon, Tue
    const policy = { lateGraceMinutes: 15, weeklyOff: [0] };
    const r = W.buildMonth({ days, visits: [], leaves: [], policy, holidays: new Map([['2027-01-04', 'Demo holiday']]), now: new Date('2027-02-01T00:00:00Z') });
    assert.deepEqual(r.days.map((d) => d.status), ['WEEKLY_OFF', 'HOLIDAY', 'OFF']);
    assert.equal(r.totals.holidays, 1);
    assert.equal(r.totals.offDays, 2);
    const own = W.buildMonth({ days, visits: [], leaves: [], policy, weeklyOff: [2], now: new Date('2027-02-01T00:00:00Z') });
    assert.deepEqual(own.days.map((d) => d.status), ['OFF', 'OFF', 'WEEKLY_OFF'], 'a nurse’s own weekly off wins');
  });
});

describe('patients: map pin and vital limits', () => {
  test('setting the map pin is audited without the coordinates', async () => {
    const r = await api('admin').put(`/admin/patients/${p(0)}/location`, { lat: 13.0827, lng: 80.2707 });
    assert.equal(r.status, 200);
    const log = await M.AuditLog.findOne({ action: 'PATIENT_LOCATION_SET' }).lean();
    assert.ok(log);
    assert.doesNotMatch(JSON.stringify(log), /80\.27|13\.08/);
  });

  test('own limits override the defaults; bad ranges are refused; care team only', async () => {
    const bad = await api('admin').put(`/admin/patients/${p(0)}/vital-limits`, { systolic: { min: 150, max: 120 } });
    assert.equal(bad.status, 400);
    const ok = await api('admin').put(`/admin/patients/${p(0)}/vital-limits`, { spo2: { min: 94 }, note: 'Set with the doctor (demo)' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.limits.spo2.min, 94);
    assert.equal(ok.body.limits.spo2.own, true);
    assert.equal(ok.body.limits.systolic.own, false);
    assert.equal(ok.body.limits.systolic.max, 160);
    const nurse = await api('nurse1').get(`/patients/${p(0)}/vital-limits`);
    assert.equal(nurse.status, 200);
    assert.equal(nurse.body.limits.spo2.min, 94);
    assert.equal((await api('nurse1').get(`/patients/${p(2)}/vital-limits`)).status, 403);
    const rule = await api('admin').put('/admin/rules/vitalLimits', { values: { systolicMin: 200 } });
    assert.equal(rule.status, 400);
    const { outsideLimits } = await import('../src/services/vitalLimits.js');
    assert.deepEqual(outsideLimits({ spo2: 90, pulse: 80 }, ok.body.limits).map((x) => x.key), ['spo2']);
  });
});

describe('staff documents', () => {
  test('expiry reminders go out once per step, show in the inbox and restart for a new date', async () => {
    const nurse = await M.User.findById(seedData.nurse1._id);
    nurse.professional.documents.push({ kind: 'BLS_CERT', title: 'BLS certificate', expiresAt: new Date(Date.now() + 5 * 86400_000) });
    await nurse.save();
    const doc = nurse.professional.documents[nurse.professional.documents.length - 1];
    const { runExpiryReminders } = await import('../src/services/automationService.js');
    assert.equal((await runExpiryReminders()).sent, 1);
    assert.equal((await runExpiryReminders()).sent, 0, 'once per step');
    const note = await M.Notification.findOne({ userId: seedData.nurse1._id, type: 'DOCUMENT_EXPIRING' }).lean();
    assert.match(note.body, /bls certificate expires in 5 days/i);
    const att = await api('admin').get('/admin/attention');
    assert.ok(att.body.items.some((i) => i.kind === 'DOCUMENT_EXPIRING'));
    const list = await api('admin2').get('/admin/documents/expiring?days=30');
    assert.ok(list.body.data.some((d) => d.label === 'BLS certificate'));
    const set = await api('admin').patch(`/admin/nurses/${seedData.nurse1._id}/documents/${doc._id}`, { expiresAt: new Date(Date.now() + 20 * 86400_000).toISOString() });
    assert.equal(set.status, 200);
    assert.deepEqual(set.body.document.remindersSent, []);
    assert.equal((await runExpiryReminders()).sent, 1, '30-day step for the new date');
  });
});
