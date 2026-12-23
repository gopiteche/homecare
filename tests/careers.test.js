/**
 * Careers: vacancies, applications with resume upload, HR/candidate emails and the admin workflow.
 * Run: node --test tests/careers.test.js
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-careers';
process.env.WEBSITE_EMAIL_PROVIDER = 'webhook';

let mongo;
let mongoose;
let server;
let base;
let request;
let seedData;
const hook = [];
let hookServer;
const tokens = {};

before(async () => {
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hook.push(JSON.parse(body));
      res.end('ok');
    });
  });
  await new Promise((r) => hookServer.listen(0, r));
  process.env.MESSAGE_WEBHOOK_URL = `http://127.0.0.1:${hookServer.address().port}/hook`;
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_careers');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  request = (await import('supertest')).default;
  await connectDb(process.env.MONGODB_URI);
  seedData = await seed();
  await mongoose.connection.syncIndexes();
  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await request(base).post('/api/v1/auth/login').send({ identifier: 'admin@homecare.test', password: seedData.password, portal: 'web' });
  tokens.admin = login.body.accessToken;
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await new Promise((r) => hookServer?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  fs.rmSync('./.test-uploads-careers', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const as = (who) => ({
  get: (p) => request(base).get(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`),
  post: (p, b) => request(base).post(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
  patch: (p, b) => request(base).patch(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
  put: (p, b) => request(base).put(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
  del: (p) => request(base).delete(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`),
});

const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2000, 0x20), Buffer.from('\n%%EOF')]);
const fields = (over = {}) => ({
  name: 'Kavitha Murugan',
  email: 'kavitha@example.com',
  phone: '+91 98400 77777',
  qualification: 'B.Sc Nursing',
  experienceYears: '3',
  currentLocation: 'Velachery, Chennai',
  message: 'Available for day shifts. Previously at a cardiac ICU.',
  consent: 'true',
  ...over,
});
function apply(f, file = PDF, name = 'resume.pdf') {
  let r = request(base).post('/api/v1/public/careers/apply');
  for (const [k, v] of Object.entries(f)) r = r.field(k, v);
  return file ? r.attach('resume', file, name) : r;
}

const ctx = {};

describe('careers', () => {
  test('admins publish vacancies; the site lists only open ones', async () => {
    const nurse = await as('admin').post('/admin/website/careers/openings', { title: 'Home Care Nurse', category: 'NURSING', summary: 'Nursing at home', qualifications: ['GNM or B.Sc Nursing'], experience: '1+ years', location: 'Chennai', employmentType: 'FULL_TIME', show: true });
    assert.equal(nurse.status, 201, JSON.stringify(nurse.body));
    assert.equal(nurse.body.data.slug, 'home-care-nurse');
    ctx.nurse = nurse.body.data;
    const hidden = await as('admin').post('/admin/website/careers/openings', { title: 'Draft role', show: false });
    ctx.hidden = hidden.body.data;
    const closed = await as('admin').post('/admin/website/careers/openings', { title: 'Old role', show: true, closingDate: '2020-01-01' });
    ctx.closed = closed.body.data;
    const dup = await as('admin').post('/admin/website/careers/openings', { title: 'Home Care Nurse' });
    assert.equal(dup.status, 409);

    const list = await request(base).get('/api/v1/public/careers');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data.map((o) => o.title), ['Home Care Nurse']);
    assert.equal((await request(base).get('/api/v1/public/careers/home-care-nurse')).status, 200);
    assert.equal((await request(base).get('/api/v1/public/careers/draft-role')).status, 404);
  });

  test('applications are validated; the resume must really be a PDF/DOC/DOCX', async () => {
    const noFile = await apply(fields({ openingId: ctx.nurse._id }), null);
    assert.equal(noFile.status, 400);
    assert.equal(noFile.body.error.details[0].path, 'resume');

    const fake = await apply(fields({ openingId: ctx.nurse._id }), Buffer.from('MZ this is an exe'), 'resume.pdf');
    assert.equal(fake.status, 400);
    assert.match(fake.body.error.message, /PDF, DOC or DOCX/);

    const wrongExt = await apply(fields({ openingId: ctx.nurse._id }), PDF, 'resume.exe');
    assert.equal(wrongExt.status, 400);

    const big = await apply(fields({ openingId: ctx.nurse._id }), Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]), 'big.pdf');
    assert.equal(big.status, 400);
    assert.match(big.body.error.message, /5 MB/);

    const bad = await apply(fields({ openingId: ctx.nurse._id, email: 'nope', phone: '12345', consent: 'false' }));
    assert.equal(bad.status, 400);
    const paths = bad.body.error.details.map((d) => d.path);
    assert.ok(paths.includes('email') && paths.includes('phone') && paths.includes('consent'), JSON.stringify(paths));

    const closed = await apply(fields({ openingId: ctx.closed._id }));
    assert.equal(closed.status, 400);
    assert.equal(closed.body.error.details[0].path, 'openingId');
  });

  test('a valid application is stored encrypted, confirmed to the candidate and announced to HR without private details', async () => {
    await as('admin').put('/admin/website/careers/settings', { emails: ['hr@example.com'] });
    const before = hook.length;
    const res = await apply(fields({ openingId: ctx.nurse._id }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.application.reference, /^JA-[2-9A-HJKMNP-Z]{8}$/);
    ctx.ref = res.body.application.reference;
    assert.equal(res.body.application.emailed, true);

    const mail = hook.slice(before);
    const toCandidate = mail.find((m) => m.to === 'kavitha@example.com');
    const toHr = mail.find((m) => m.to === 'hr@example.com');
    assert.ok(toCandidate && toHr, JSON.stringify(mail));
    assert.ok(toCandidate.text.includes(ctx.ref) && toCandidate.text.includes('Home Care Nurse'));
    assert.ok(toHr.text.includes(ctx.ref) && toHr.text.includes('/careers?open='));
    for (const secret of ['kavitha@example.com', '9840077777', 'cardiac ICU', 'Kavitha']) assert.ok(!toHr.text.includes(secret), `HR email leaks ${secret}`);

    // Stored encrypted: the PDF bytes are not on disk in the clear
    const app = await mongoose.connection.collection('jobapplications').findOne({ reference: ctx.ref });
    ctx.appId = String(app._id);
    assert.equal(app.phone, '9840077777');
    const onDisk = fs.readFileSync(path.join('./.test-uploads-careers', app.resume.storageKey));
    assert.equal(onDisk.subarray(0, 4).toString(), 'HCE1');
    assert.ok(!onDisk.includes(Buffer.from('%PDF')));

    // In-app notification for admins
    const notes = await mongoose.connection.collection('notifications').countDocuments({ type: 'JOB_APPLICATION' });
    assert.ok(notes >= 1);

    // Same person, same vacancy → refused with the earlier reference
    const again = await apply(fields({ openingId: ctx.nurse._id, email: 'other@example.com' }));
    assert.equal(again.status, 409);
    assert.ok(again.body.error.message.includes(ctx.ref));

    // General application (no vacancy) and a DOCX
    const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('....word/document.xml....')]);
    const gen = await apply(fields({ openingId: 'GENERAL', email: 'ravi@example.com', phone: '9840088888', name: 'Ravi K' }), docx, 'cv.docx');
    assert.equal(gen.status, 201, JSON.stringify(gen.body));
    assert.equal(gen.body.application.position, 'General application');

    // Honeypot: pretend success, store nothing
    const count = await mongoose.connection.collection('jobapplications').countDocuments();
    const bot = await apply(fields({ openingId: ctx.nurse._id, email: 'bot@example.com', phone: '9840099999', website: 'http://spam' }));
    assert.equal(bot.status, 201);
    assert.equal(await mongoose.connection.collection('jobapplications').countDocuments(), count);
  });

  test('admins filter, download the resume, move the status, add notes and export CSV', async () => {
    const list = await as('admin').get('/admin/website/careers/applications?status=PENDING');
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    assert.equal(list.body.counts.PENDING, 2);
    assert.ok(!JSON.stringify(list.body).includes('storageKey'));
    const byVacancy = await as('admin').get(`/admin/website/careers/applications?openingId=${ctx.nurse._id}`);
    assert.equal(byVacancy.body.total, 1);
    const search = await as('admin').get('/admin/website/careers/applications?q=ravi');
    assert.equal(search.body.data[0].position, 'General application');

    const file = await as('admin').get(`/admin/website/careers/applications/${ctx.appId}/resume`).buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    assert.equal(file.status, 200);
    assert.equal(file.headers['content-type'], 'application/pdf');
    assert.match(file.headers['content-disposition'], /attachment; filename="Kavitha-Murugan-resume\.pdf"/);
    assert.ok(Buffer.compare(file.body, PDF) === 0);

    const noDate = await as('admin').patch(`/admin/website/careers/applications/${ctx.appId}`, { status: 'INTERVIEW_SCHEDULED' });
    assert.equal(noDate.status, 400);
    const sched = await as('admin').patch(`/admin/website/careers/applications/${ctx.appId}`, { interviewAt: '2027-01-05T10:30:00+05:30', interviewNote: 'Office, Anna Nagar', status: 'INTERVIEW_SCHEDULED' });
    assert.equal(sched.status, 200, JSON.stringify(sched.body));
    assert.equal(sched.body.data.status, 'INTERVIEW_SCHEDULED');
    assert.deepEqual(sched.body.data.history.map((h) => h.to), ['PENDING', 'INTERVIEW_SCHEDULED']);
    const sel = await as('admin').patch(`/admin/website/careers/applications/${ctx.appId}`, { status: 'SELECTED' });
    assert.equal(sel.body.data.status, 'SELECTED');
    const note = await as('admin').post(`/admin/website/careers/applications/${ctx.appId}/notes`, { text: 'Strong ICU background' });
    assert.equal(note.status, 201);
    assert.equal(note.body.data.notes.at(-1).text, 'Strong ICU background');

    const csv = await as('admin').get('/admin/website/careers/applications/export.csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.ok(csv.text.includes(ctx.ref) && csv.text.includes('SELECTED'));

    const openings = await as('admin').get('/admin/website/careers/openings');
    assert.equal(openings.body.data.find((o) => o._id === ctx.nurse._id).applications, 1);
  });

  test('only admins with the careers permission can see applications; deleting removes the resume', async () => {
    assert.equal((await request(base).get('/api/v1/admin/website/careers/applications')).status, 401);
    const mk = async (adminRole, email) => {
      await as('admin').post('/admin/website/team', { email, password: 'Sub-role-pass-12345', name: { first: adminRole }, adminRole });
      const login = await request(base).post('/api/v1/auth/login').send({ identifier: email, password: 'Sub-role-pass-12345', portal: 'web' });
      return login.body.accessToken;
    };
    tokens.content = await mk('CONTENT_MANAGER', 'content-c@homecare.test');
    tokens.nm = await mk('NURSE_MANAGER', 'nm-c@homecare.test');
    assert.equal((await as('content').get('/admin/website/careers/applications')).status, 403);
    assert.equal((await as('nm').get('/admin/website/careers/applications')).status, 200);

    const app = await mongoose.connection.collection('jobapplications').findOne({ reference: ctx.ref });
    const file = path.join('./.test-uploads-careers', app.resume.storageKey);
    assert.ok(fs.existsSync(file));
    assert.equal((await as('admin').del(`/admin/website/careers/applications/${ctx.appId}`)).status, 200);
    assert.ok(!fs.existsSync(file));
    assert.equal((await as('admin').get(`/admin/website/careers/applications/${ctx.appId}`)).status, 404);
  });
});
