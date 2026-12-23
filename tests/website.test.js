/**
 * Public website (CareNest) → admin portal flow: catalogue, contact settings, booking/callback/contact
 * submission, validation, tracking without patient data, admin list/update/convert to patient.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-website';
process.env.WEBSITE_SMS_PROVIDER = 'webhook';
process.env.WEBSITE_EMAIL_PROVIDER = 'webhook';
process.env.WEBSITE_WHATSAPP_PROVIDER = 'webhook';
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
  process.env.MONGODB_URI = mongo.getUri('homecare_website');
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
  for (const who of ['admin', 'nurse1']) {
    const res = await request(base).post('/api/v1/auth/login').send({ identifier: `${who}@homecare.test`, password: seedData.password, portal: 'web' });
    assert.equal(res.status, 200, `${who} login: ${JSON.stringify(res.body)}`);
    tokens[who] = res.body.accessToken;
  }
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await new Promise((r) => hookServer?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-website', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const pub = {
  get: (p) => request(base).get(`/api/v1${p}`),
  post: (p, b) => request(base).post(`/api/v1${p}`).send(b),
};
const as = (who) => ({
  get: (p) => request(base).get(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`),
  post: (p, b) => request(base).post(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
  patch: (p, b) => request(base).patch(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
  put: (p, b) => request(base).put(`/api/v1${p}`).set('Authorization', `Bearer ${tokens[who]}`).send(b),
});

const ctx = {};
const tomorrow = () => new Date(Date.now() + 5.5 * 3600_000 + 86_400_000).toISOString().slice(0, 10);

describe('public website: catalogue, serviceability and pricing', () => {
  test('setup through the admin API (cities, localities, service pages, packages, rules)', async () => {
    const svcs = await as('admin').get('/admin/website/services');
    assert.equal(svcs.status, 200);
    ctx.service = svcs.body.data[0];
    ctx.otherService = svcs.body.data[1];

    const city = await as('admin').post('/admin/website/cities', { name: 'Chennai', intro: 'Home nursing across Chennai.', faqs: [{ q: 'Do you cover OMR?', a: 'Yes, selected areas.' }] });
    assert.equal(city.status, 201, JSON.stringify(city.body));
    assert.equal(city.body.data.slug, 'chennai');
    ctx.city = city.body.data;
    assert.equal((await as('admin').post('/admin/website/cities', { name: 'Chennai' })).status, 409);
    ctx.madurai = (await as('admin').post('/admin/website/cities', { name: 'Madurai', isActive: false })).body.data;

    const bulk = await as('admin').post('/admin/website/localities/bulk', { cityId: ctx.city._id, lines: ['Adyar: 600020', 'Velachery: 600042', 'Anna Nagar'], isServiceable: true });
    assert.equal(bulk.status, 201, JSON.stringify(bulk.body));
    assert.equal(bulk.body.created, 3);
    const locs = (await as('admin').get(`/admin/website/localities?cityId=${ctx.city._id}`)).body.data;
    ctx.adyar = locs.find((l) => l.name === 'Adyar');
    ctx.velachery = locs.find((l) => l.name === 'Velachery');
    const tambaram = await as('admin').post('/admin/website/localities', { cityId: ctx.city._id, name: 'Tambaram', pincodes: ['600045'], isServiceable: false });
    assert.equal(tambaram.status, 201);
    ctx.tambaram = tambaram.body.data;
    // Velachery offers only the other service
    assert.equal((await as('admin').patch(`/admin/website/localities/${ctx.velachery._id}`, { serviceIds: [ctx.otherService._id] })).status, 200);

    const page = await as('admin').patch(`/admin/website/services/${ctx.service._id}`, { slug: 'home-nursing-care', benefits: ['Qualified nurses'], inclusions: ['Vital signs'], seoTitle: 'Home Nursing Care' });
    assert.equal(page.status, 200, JSON.stringify(page.body));

    const pkg = await as('admin').post('/admin/website/packages', {
      name: '12-hour day care', durationType: 'HOURS_12_DAY', basePrice: 1500, minUnits: 1, maxUnits: 30,
      includes: ['Personal care'], excludes: ['Medicines'], serviceIds: [ctx.service._id],
    });
    assert.equal(pkg.status, 201, JSON.stringify(pkg.body));
    ctx.pkg = pkg.body.data;
    const quote = await as('admin').post('/admin/website/packages', { name: 'ICU care at home', durationType: 'HOURS_24', basePrice: null, customQuoteRequired: true });
    ctx.quotePkg = quote.body.data;
    assert.equal((await as('admin').post('/admin/website/packages', { name: 'Bad', durationType: 'VISIT', minUnits: 5, maxUnits: 2 })).status, 400);

    for (const r of [
      { name: 'Chennai travel', type: 'TRAVEL', calc: 'FLAT', value: 200, cityIds: [ctx.city._id] },
      { name: 'Blood pressure kit', type: 'ADDON', code: 'BPKIT', calc: 'FLAT', value: 300, isOptional: true },
      { name: 'GST', type: 'TAX', calc: 'PERCENT', value: 5 },
      { name: 'Welcome offer', type: 'DISCOUNT', code: 'WELCOME10', calc: 'PERCENT', value: 10 },
    ]) {
      const res = await as('admin').post('/admin/website/rules', r);
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    const badRule = await as('admin').post('/admin/website/rules', { name: 'GNM premium', type: 'QUALIFICATION', calc: 'FLAT', value: 1 });
    assert.equal(badRule.status, 400);
    assert.ok(badRule.body.error.details.some((d) => d.path === 'qualification'), JSON.stringify(badRule.body));
  });

  test('services expose website fields and a starting price, not admin-only fields', async () => {
    const res = await pub.get('/public/services');
    assert.equal(res.status, 200);
    const s = res.body.data.find((x) => x._id === ctx.service._id);
    assert.equal(s.slug, 'home-nursing-care');
    assert.deepEqual(s.benefits, ['Qualified nurses']);
    assert.equal(s.startingPrice.price, 1500);
    assert.equal(s.requiresNurseSkill, undefined);
    const detail = await pub.get('/public/services/home-nursing-care');
    assert.equal(detail.status, 200);
    assert.ok(detail.body.packages.some((p) => p.name === '12-hour day care'));
    assert.equal((await pub.get('/public/services/nope')).status, 404);
  });

  test('cities list active cities only; city page has serviceable areas and packages', async () => {
    const list = await pub.get('/public/cities');
    assert.deepEqual(list.body.data.map((c) => c.slug), ['chennai']);
    assert.equal(list.body.data[0].serviceableAreas, 3);
    const page = await pub.get('/public/cities/chennai');
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.localities.map((l) => l.name).sort(), ['Adyar', 'Anna Nagar', 'Velachery']);
    assert.ok(page.body.packages.some((p) => p.customQuote && p.price === null));
    assert.equal((await pub.get('/public/cities/madurai')).status, 404);
    const site = await pub.get('/public/site');
    assert.deepEqual(site.body.site.cityLinks, [{ name: 'Chennai', slug: 'chennai' }]);
  });

  test('serviceability never promises unconfirmed areas', async () => {
    const q = (o) => pub.get(`/public/serviceability?${new URLSearchParams(o)}`);
    assert.equal((await q({ cityId: ctx.city._id, localityId: ctx.adyar._id, serviceId: ctx.service._id })).body.result.status, 'SERVICEABLE');
    assert.equal((await q({ cityId: ctx.city._id, pincode: '600020' })).body.result.locality.name, 'Adyar');
    assert.equal((await q({ cityId: ctx.city._id, localityId: ctx.tambaram._id })).body.result.status, 'AREA_NOT_SERVICEABLE');
    assert.equal((await q({ cityId: ctx.city._id, pincode: '641001' })).body.result.status, 'AREA_UNCONFIRMED');
    assert.equal((await q({ cityId: ctx.city._id, localityId: ctx.velachery._id, serviceId: ctx.service._id })).body.result.status, 'SERVICE_UNAVAILABLE');
    assert.equal((await q({ citySlug: 'madurai', pincode: '625001' })).body.result.status, 'CITY_NOT_SERVED');
    assert.equal((await q({ cityId: ctx.city._id })).status, 400);
    assert.equal((await q({ cityId: '{"$gt":""}', pincode: '600020' })).status, 400);
  });

  test('pricing and estimates come from the server', async () => {
    const pricing = await pub.get(`/public/pricing?cityId=${ctx.city._id}&serviceId=${ctx.service._id}`);
    assert.equal(pricing.status, 200);
    assert.ok(pricing.body.addons.some((a) => a.code === 'BPKIT'));
    const sel = { cityId: ctx.city._id, localityId: ctx.adyar._id, serviceId: ctx.service._id, packageId: ctx.pkg._id, units: 3, addonCodes: ['bpkit'], promoCode: 'welcome10' };
    const est = await pub.post('/public/pricing/estimate', sel);
    assert.equal(est.status, 200, JSON.stringify(est.body));
    const e = est.body.estimate;
    // 1500×3 + travel 200 + addon 300 = 5000; −10% = 4500; +5% = 225 → 4725
    assert.equal(e.durationPrice, 4500);
    assert.equal(e.additionalCharges, 500);
    assert.equal(e.discount, 500);
    assert.equal(e.taxes, 225);
    assert.equal(e.total, 4725);
    const tooMany = await pub.post('/public/pricing/estimate', { ...sel, units: 31 });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.error.details[0].path, 'units');
    const q = await pub.post('/public/pricing/estimate', { ...sel, packageId: ctx.quotePkg._id, units: 1 });
    assert.equal(q.body.estimate.isCustomQuote, true);
    assert.equal(q.body.estimate.total, 0);
  });
});

describe('website booking → admin workflow', () => {
  let booking;
  const bookingBody = () => ({
    type: 'BOOKING',
    cityId: ctx.city._id,
    localityId: ctx.adyar._id,
    serviceId: ctx.service._id,
    packageId: ctx.pkg._id,
    units: 3,
    startDate: tomorrow(),
    shiftType: 'DAY',
    addonCodes: ['BPKIT'],
    location: { pincode: '600020', address: '12, 3rd Main Road, Gandhi Nagar' },
    patient: { name: 'Lakshmi Raman', age: 78, gender: 'FEMALE', condition: 'Recovering after hip surgery', mobility: 'Needs support while walking', languages: ['Tamil'] },
    requirements: { nurseGender: 'FEMALE', languages: ['Tamil'] },
    schedule: { preferredTime: 'Morning (9 am–12 pm)' },
    contact: { name: 'Priya Raman', phone: '+91 98400 12345', email: 'priya@example.com', relationship: 'Daughter', whatsappUpdates: true },
    consent: { terms: true, privacy: true, contact: true },
    website: '',
  });

  test('booking is validated, re-priced on the server and snapshotted', async () => {
    const bad = await pub.post('/public/requests', { ...bookingBody(), contact: { name: 'A', phone: '123' }, consent: { terms: true, privacy: false, contact: true } });
    assert.equal(bad.status, 400);
    const paths = bad.body.error.details.map((d) => d.path);
    assert.ok(paths.includes('contact.phone') && paths.includes('consent.privacy'), JSON.stringify(paths));

    const notHere = await pub.post('/public/requests', { ...bookingBody(), localityId: ctx.tambaram._id, location: { pincode: '600045', address: '1 Main Road, Tambaram' } });
    assert.equal(notHere.status, 400);
    assert.equal(notHere.body.error.code, 'NOT_SERVICEABLE');

    const res = await pub.post('/public/requests', bookingBody());
    assert.equal(res.status, 201, JSON.stringify(res.body));
    booking = res.body.request;
    assert.match(booking.reference, /^WR-[2-9A-HJKMNP-Z]{8}$/);
    assert.equal(booking.status, 'PENDING_REVIEW');
    assert.equal(booking.area, 'Adyar');
    assert.equal(booking.pricing.total, 5250); // 4500 + 200 + 300 = 5000, +5%

    // A later price change never alters the stored breakdown
    await as('admin').patch(`/admin/website/packages/${ctx.pkg._id}`, { basePrice: 2000 });
    const list = await as('admin').get(`/admin/website-requests?q=${booking.reference}`);
    assert.equal(list.body.data[0].pricing.total, 5250);
    await as('admin').patch(`/admin/website/packages/${ctx.pkg._id}`, { basePrice: 1500 });

    assert.equal((await pub.post('/public/requests', { ...bookingBody(), startDate: '2020-01-01' })).status, 400);
    assert.equal((await pub.post('/public/requests', { ...bookingBody(), website: 'http://spam' })).status, 400);
  });

  test('callback and contact enquiries are accepted', async () => {
    const cb = await pub.post('/public/requests', { type: 'CALLBACK', contact: { name: 'Arun', phone: '9840011111' }, cityId: ctx.city._id, location: { area: 'Tambaram', pincode: '600045' }, consent: true });
    assert.equal(cb.status, 201, JSON.stringify(cb.body));
    assert.equal(cb.body.request.status, 'NEW');
    const ct = await pub.post('/public/requests', { type: 'CONTACT', contact: { name: 'Meena', phone: '9840022222', email: 'meena@example.com' }, subject: 'Partnership', message: 'We run a clinic and want to refer patients.', consent: true });
    assert.equal(ct.status, 201, JSON.stringify(ct.body));
    const noEmail = await pub.post('/public/requests', { type: 'CONTACT', contact: { name: 'Meena', phone: '9840022222' }, subject: 'Hi', message: 'Hello there, a question.', consent: true });
    assert.equal(noEmail.status, 400);
  });

  test('quick-contact requests record their channel, locality and preferred start', async () => {
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const wa = await pub.post('/public/requests', { type: 'CALLBACK', channel: 'WHATSAPP', contact: { name: 'Lakshmi', phone: '9840033333' }, cityId: ctx.city._id, localityId: ctx.adyar._id, serviceId: ctx.service._id, schedule: { preferredTime: 'Morning', startDate: today }, consent: true });
    assert.equal(wa.status, 201, JSON.stringify(wa.body));
    const call = await pub.post('/public/requests', { type: 'CALLBACK', channel: 'CALL_ME', contact: { name: 'Ravi', phone: '9840044444' }, consent: true });
    assert.equal(call.status, 201, JSON.stringify(call.body));
    // a locality from another city, an unknown channel and a far-off date are refused
    assert.equal((await pub.post('/public/requests', { type: 'CALLBACK', channel: 'SMS', contact: { name: 'Ravi', phone: '9840044444' }, consent: true })).status, 400);
    assert.equal((await pub.post('/public/requests', { type: 'CALLBACK', contact: { name: 'Ravi', phone: '9840044444' }, cityId: ctx.city._id, schedule: { startDate: '2099-01-01' }, consent: true })).status, 400);

    const waList = await as('admin').get('/admin/website-requests?channel=WHATSAPP');
    assert.equal(waList.status, 200);
    const row = waList.body.data.find((r) => r.reference === wa.body.request.reference);
    assert.ok(row, 'WhatsApp request listed under its channel');
    assert.equal(row.location?.area, 'Adyar');
    assert.ok(!waList.body.data.some((r) => r.reference === call.body.request.reference));
    const forms = await as('admin').get('/admin/website-requests?channel=WEB_FORM');
    assert.ok(!forms.body.data.some((r) => r.reference === wa.body.request.reference));
    assert.ok(forms.body.data.length > 0, 'older requests without a channel count as website forms');
  });

  test('admin and customer are notified without medical details', async () => {
    await new Promise((r) => setTimeout(r, 300));
    const res = await as('admin').get('/notifications');
    const n = res.body.data.find((x) => x.type === 'WEBSITE_REQUEST' && x.body.includes(booking.reference));
    assert.ok(n, 'admin notification created');
    assert.ok(n.body.includes('Adyar') === false && n.body.includes('Chennai'));
    assert.ok(!n.body.includes('Lakshmi') && !n.body.includes('hip'));
    const sent = hook.filter((m) => m.text.includes(booking.reference));
    assert.deepEqual(sent.map((m) => m.channel).sort(), ['EMAIL', 'SMS', 'WHATSAPP']);
    for (const m of sent) assert.ok(!/Lakshmi|hip|Gandhi Nagar|surgery/i.test(m.text + (m.subject || '')), m.text);
  });

  test('tracking needs the matching phone and never returns patient details', async () => {
    assert.equal((await pub.post('/public/requests/track', { reference: booking.reference, phone: '9000000000' })).status, 404);
    const res = await pub.post('/public/requests/track', { reference: booking.reference.toLowerCase(), phone: '09840012345' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.request.status, 'PENDING_REVIEW');
    assert.equal(res.body.request.statusLabel, 'Pending review');
    const json = JSON.stringify(res.body);
    assert.ok(!json.includes('Lakshmi') && !json.includes('hip surgery') && !json.includes('Gandhi Nagar'));
  });

  test('status machine, schedule, notes and nurse assignment', async () => {
    assert.equal((await as('nurse1').get('/admin/website-requests')).status, 403);
    assert.equal((await pub.get('/admin/website-requests')).status, 401);

    const list = await as('admin').get(`/admin/website-requests?status=OPEN&cityId=${ctx.city._id}&q=Priya`);
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 1);
    const id = list.body.data[0]._id;
    ctx.bookingId = id;
    const detail = await as('admin').get(`/admin/website-requests/${id}`);
    assert.equal(detail.body.request.patient.name, 'Lakshmi Raman');
    assert.ok(detail.body.allowedNext.includes('CONTACTED'));

    const step = (body) => as('admin').patch(`/admin/website-requests/${id}`, body);
    assert.equal((await step({ status: 'COMPLETED' })).status, 409);
    assert.equal((await step({ status: 'CONTACTED', note: 'Spoke to daughter' })).status, 200);
    assert.equal((await step({ status: 'CANCELLED' })).status, 409); // reason required
    assert.equal((await step({ status: 'CONFIRMED' })).status, 200);
    assert.equal((await step({ status: 'NURSE_ASSIGNED' })).status, 409); // only through assignment
    const sched = await step({ schedule: { preferredTime: 'Afternoon (12–4 pm)' } });
    assert.equal(sched.status, 200);
    assert.equal(sched.body.request.schedule.preferredTime, 'Afternoon (12–4 pm)');

    const sugg = await as('admin').get(`/admin/website-requests/${id}/nurse-suggestions`);
    assert.equal(sugg.status, 200);
    const nurseId = seedData.nurse1._id;
    const assign = await as('admin').post(`/admin/website-requests/${id}/assign-nurse`, { nurseId: String(nurseId) });
    assert.equal(assign.status, 200, JSON.stringify(assign.body));
    assert.equal(assign.body.request.status, 'NURSE_ASSIGNED');
    assert.ok(assign.body.request.patientId);
    // The nurse now sees the patient in the app
    const mine = await as('nurse1').get(`/patients/${assign.body.request.patientId}`);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));

    assert.equal((await step({ status: 'SERVICE_STARTED' })).status, 200);
    const done = await step({ status: 'COMPLETED' });
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.allowedNext, []);
    assert.equal((await as('nurse1').get(`/patients/${assign.body.request.patientId}`)).status, 403); // assignment ended

    const tracked = await pub.post('/public/requests/track', { reference: booking.reference, phone: '9840012345' });
    assert.equal(tracked.body.request.status, 'COMPLETED');
    assert.ok(tracked.body.request.nurse);
    assert.deepEqual(
      [...new Set(tracked.body.request.timeline.map((t) => t.status))],
      ['PENDING_REVIEW', 'CONTACTED', 'CONFIRMED', 'NURSE_ASSIGNED', 'SERVICE_STARTED', 'COMPLETED'],
    );
    const audit = await as('admin').get('/admin/audit?action=NURSE_ASSIGN');
    assert.ok(audit.body.data.length >= 1);
  });

  test('cancel and reject need a reason; enquiries use the simple workflow', async () => {
    const res = await pub.post('/public/requests', bookingBody());
    const id = (await as('admin').get(`/admin/website-requests?q=${res.body.request.reference}`)).body.data[0]._id;
    const rej = await as('admin').patch(`/admin/website-requests/${id}`, { status: 'REJECTED', reason: 'Patient needs hospital care' });
    assert.equal(rej.status, 200);
    assert.equal(rej.body.request.cancelReason, 'Patient needs hospital care');
    const enq = (await as('admin').get('/admin/website-requests?type=ENQUIRY&status=ENQUIRY_OPEN')).body;
    assert.equal(enq.total, 4); // callback + contact + the two quick-contact requests
    const e = await as('admin').patch(`/admin/website-requests/${enq.data[0]._id}`, { status: 'CONFIRMED' });
    assert.equal(e.status, 409);
    assert.equal((await as('admin').patch(`/admin/website-requests/${enq.data[0]._id}`, { status: 'CLOSED' })).status, 200);
  });

  test('dashboard statistics', async () => {
    const res = await as('admin').get('/admin/website/stats');
    assert.equal(res.status, 200);
    assert.equal(res.body.bookings.byStatus.COMPLETED, 1);
    assert.equal(res.body.bookings.byStatus.REJECTED, 1);
    assert.deepEqual(res.body.byCity, [{ city: 'Chennai', count: 2 }]);
    assert.equal(res.body.daily.length, 30);
    assert.equal(res.body.estimatedValue.completed.total, 5250);
  });
});

describe('website: nurses, testimonials, media, roles', () => {
  test('only approved, published nurse profiles are public, without private data', async () => {
    const nurses = (await as('admin').get('/admin/website/nurses')).body.data;
    const n = nurses[0];
    assert.equal((await pub.get('/public/nurses')).body.data.length, 0);
    const upd = await as('admin').patch(`/admin/website/nurses/${n._id}`, { publicProfile: { show: true, displayName: 'Nurse Kavya', qualification: 'GNM', experienceYears: 6, cityIds: [ctx.city._id] } });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.equal((await pub.get('/public/nurses')).body.data.length, 0); // not approved yet
    assert.equal((await as('admin').post(`/admin/website/nurses/${n._id}/approval`, { approved: true })).status, 200);
    const list = await pub.get(`/public/nurses?cityId=${ctx.city._id}`);
    assert.equal(list.body.data.length, 1);
    const json = JSON.stringify(list.body);
    assert.ok(!json.includes('@') && !json.includes('mobile') && !json.includes('registration'), json);
    // Editing reviewed text withdraws approval
    await as('admin').patch(`/admin/website/nurses/${n._id}`, { publicProfile: { bio: 'Changed bio' } });
    assert.equal((await pub.get('/public/nurses')).body.data.length, 0);
  });

  test('testimonials need recorded consent; ratings show only when verified', async () => {
    const noConsent = await as('admin').post('/admin/website/testimonials', { name: 'R. Kumar', content: 'Very caring nurse for my father.', isApproved: true });
    assert.equal(noConsent.status, 400);
    const t = await as('admin').post('/admin/website/testimonials', { name: 'R. Kumar', content: 'Very caring nurse for my father.', rating: 5, consentOnFile: true, isApproved: true, cityId: ctx.city._id });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const pubList = await pub.get('/public/testimonials');
    assert.equal(pubList.body.data.length, 1);
    assert.equal(pubList.body.data[0].rating, null);
    assert.equal(pubList.body.data[0].city, 'Chennai');
  });

  test('testimonial videos: real type checked, private until published with the privacy check, range streaming', async () => {
    const auth = (r) => r.set('Authorization', `Bearer ${tokens.admin}`);
    const t = await as('admin').post('/admin/website/testimonials', { name: 'S. Meena', content: 'The nurse cared for my mother like family.', consentOnFile: true, isApproved: true, transcript: 'Amma was well looked after.' });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const id = t.body.data._id;
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(2000, 7)]);
    // Wrong bytes behind a .mp4 name are refused
    const fake = await auth(request(base).post(`/api/v1/admin/website/testimonials/${id}/video`)).attach('file', Buffer.from('<html>not a video</html>'), { filename: 'x.mp4', contentType: 'video/mp4' });
    assert.equal(fake.status, 400, JSON.stringify(fake.body));
    const up = await auth(request(base).post(`/api/v1/admin/website/testimonials/${id}/video`)).attach('file', mp4, { filename: 'meena.mp4', contentType: 'video/mp4' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.unpublished, true); // a new video goes back to draft
    assert.equal(up.body.data.video.mimeType, 'video/mp4');
    // Admin preview works; the public cannot reach it while unpublished
    assert.equal((await auth(request(base).get(`/api/v1/admin/website/testimonials/${id}/video`))).status, 200);
    assert.equal((await pub.get(`/public/testimonials/${id}/video`)).status, 404);
    // Publishing needs the privacy check
    const noCheck = await as('admin').patch(`/admin/website/testimonials/${id}`, { isApproved: true });
    assert.equal(noCheck.status, 400);
    assert.equal((await as('admin').patch(`/admin/website/testimonials/${id}`, { isApproved: true, videoPrivacyChecked: true })).status, 200);
    const item = (await pub.get('/public/testimonials')).body.data.find((x) => x._id === id);
    assert.ok(item.video?.url, JSON.stringify(item));
    assert.equal(item.transcript, 'Amma was well looked after.');
    assert.ok(!JSON.stringify(item).includes('meena.mp4')); // no stored file names
    const part = await request(base).get(item.video.url).set('Range', 'bytes=0-99');
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 0-99/${mp4.length}`);
    assert.equal(part.headers['content-type'], 'video/mp4');
    // Removing the video keeps the written testimonial
    assert.equal((await auth(request(base).delete(`/api/v1/admin/website/testimonials/${id}/video`))).status, 200);
    assert.equal((await pub.get(`/public/testimonials/${id}/video`)).status, 404);
    assert.equal((await pub.get('/public/testimonials')).body.data.find((x) => x._id === id).video, null);
    assert.equal((await auth(request(base).delete(`/api/v1/admin/website/testimonials/${id}`))).status, 200);
  });

  test('care guides: seeded as drafts; published posts show reviewer, related services and more guides', async () => {
    const { seedBlog, ARTICLES } = await import('../src/scripts/seedBlog.js');
    const first = await seedBlog();
    assert.equal(first.created, ARTICLES.length);
    assert.equal((await seedBlog()).created, 0); // idempotent
    assert.equal((await pub.get('/public/blog')).body.data.length, 0); // drafts are not public
    const list = (await as('admin').get('/admin/website/blog')).body.data;
    const a = list.find((p) => p.slug === ARTICLES[0].slug);
    const b = list.find((p) => p.slug === ARTICLES[1].slug);
    const svc = (await as('admin').get('/admin/website/services')).body.data.find((s) => s.website?.slug);
    const upd = await as('admin').patch(`/admin/website/blog/${a._id}`, { status: 'PUBLISHED', reviewedBy: 'S. Priya, B.Sc Nursing', reviewedAt: '2026-12-01', serviceIds: [svc._id] });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    await as('admin').patch(`/admin/website/blog/${b._id}`, { status: 'PUBLISHED' });
    const one = await pub.get(`/public/blog/${a.slug}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.post.reviewedBy, 'S. Priya, B.Sc Nursing');
    assert.deepEqual(one.body.post.services, [{ name: svc.name, slug: svc.website.slug }]);
    assert.deepEqual(one.body.related.map((r) => r.slug), [b.slug]);
    assert.equal((await pub.get('/public/blog')).body.data.length, 2);
    // Clean up for later tests
    for (const p of list) await request(base).delete(`/api/v1/admin/website/blog/${p._id}`).set('Authorization', `Bearer ${tokens.admin}`);
  });

  test('service FAQs: editable in admin, shown publicly, seed never overwrites edits', async () => {
    const svc = (await as('admin').get('/admin/website/services')).body.data.find((s) => s.website?.slug);
    const upd = await as('admin').patch(`/admin/website/services/${svc._id}`, { faqs: [{ q: 'Can a nurse visit on Sundays?', a: 'Ask the coordinator when you book.' }] });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    const one = (await pub.get(`/public/services/${svc.website.slug}`)).body.service;
    assert.deepEqual(one.faqs, [{ q: 'Can a nurse visit on Sundays?', a: 'Ask the coordinator when you book.' }]);
    const { seedServiceFaqs } = await import('../src/scripts/seedServiceFaqs.js');
    await seedServiceFaqs();
    assert.equal((await pub.get(`/public/services/${svc.website.slug}`)).body.service.faqs.length, 1); // kept
    const bad = await as('admin').patch(`/admin/website/services/${svc._id}`, { faqs: [{ q: 'x', a: '' }] });
    assert.equal(bad.status, 400);
  });

  test('image upload checks the real file type; images are served publicly', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEUlEQVR42mP8z8AARMQBxlEFAEbNA/0Pqp8kAAAAAElFTkSuQmCC', 'base64');
    const up = await request(base).post('/api/v1/admin/website/media').set('Authorization', `Bearer ${tokens.admin}`).field('alt', 'Nurse with patient').attach('file', png, { filename: 'a.png', contentType: 'image/png' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.data.width, 2);
    assert.equal(up.body.data.height, 3);
    const fake = await request(base).post('/api/v1/admin/website/media').set('Authorization', `Bearer ${tokens.admin}`).attach('file', Buffer.from('<svg onload=alert(1)>'), { filename: 'x.png', contentType: 'image/png' });
    assert.equal(fake.status, 400);
    const img = await request(base).get(up.body.data.url);
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    await as('admin').patch(`/admin/website/services/${ctx.service._id}`, { imageId: up.body.data._id });
    assert.equal((await request(base).delete(`/api/v1/admin/website/media/${up.body.data._id}`).set('Authorization', `Bearer ${tokens.admin}`)).status, 409);
    const svc = (await pub.get('/public/services')).body.data.find((s) => s._id === ctx.service._id);
    assert.equal(svc.image.url, up.body.data.url);
  });

  test('admin sub-roles are limited to their area', async () => {
    const mk = async (adminRole, email) => {
      const res = await as('admin').post('/admin/website/team', { email, password: 'Sub-role-pass-12345', name: { first: adminRole }, adminRole });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const login = await request(base).post('/api/v1/auth/login').send({ identifier: email, password: 'Sub-role-pass-12345', portal: 'web' });
      return login.body.accessToken;
    };
    const content = await mk('CONTENT_MANAGER', 'content@homecare.test');
    const coord = await mk('BOOKING_COORDINATOR', 'coord@homecare.test');
    const g = (tok, p) => request(base).get(`/api/v1${p}`).set('Authorization', `Bearer ${tok}`);
    // Content manager: website content yes, bookings / patients / pricing no
    assert.equal((await g(content, '/admin/website-content')).status, 200);
    assert.equal((await g(content, '/admin/website-requests')).status, 403);
    assert.equal((await g(content, '/patients')).status, 403);
    assert.equal((await g(content, '/users')).status, 403);
    assert.equal((await request(base).post('/api/v1/admin/website/packages').set('Authorization', `Bearer ${content}`).send({ name: 'X', durationType: 'VISIT' })).status, 403);
    // Coordinator: bookings yes, content and clinical system no
    assert.equal((await g(coord, '/admin/website-requests')).status, 200);
    assert.equal((await g(coord, `/admin/website-requests/${ctx.bookingId}`)).status, 200);
    assert.equal((await g(coord, '/admin/website-content')).status, 403);
    assert.equal((await g(coord, '/visits')).status, 403);
    assert.deepEqual((await g(coord, '/admin/website/me')).body.adminRole, 'BOOKING_COORDINATOR');
    // Only Super Admins manage the team
    assert.equal((await g(coord, '/admin/website/team')).status, 403);
  });
});

describe('website content (Admin › Website content)', () => {
  test('public content falls back to defaults', async () => {
    const res = await pub.get('/public/content');
    assert.equal(res.status, 200);
    assert.ok(res.body.content.faqs.length >= 3);
    assert.ok(res.body.content.hero.title);
    assert.equal(res.body.content.announcement.enabled, false);
  });

  test('only admins can read or change it', async () => {
    assert.equal((await as('nurse1').get('/admin/website-content')).status, 403);
    assert.equal((await as('nurse1').put('/admin/website-content', { faqs: [] })).status, 403);
    assert.equal((await pub.get('/admin/website-content')).status, 401);
  });

  test('admin saves sections; other sections keep their defaults', async () => {
    const before = await as('admin').get('/admin/website-content');
    assert.deepEqual(before.body.customised, []);
    const res = await as('admin').put('/admin/website-content', {
      faqs: [{ q: 'Do you work on Sundays?', a: 'Yes, every day of the year.\u0007' }],
      announcement: { enabled: true, text: 'Now serving Salem', link: '/contact' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.customised.sort(), ['announcement', 'faqs']);
    const pubRes = await pub.get('/public/content');
    assert.deepEqual(pubRes.body.content.faqs, [{ q: 'Do you work on Sundays?', a: 'Yes, every day of the year.' }]);
    assert.equal(pubRes.body.content.announcement.text, 'Now serving Salem');
    assert.equal(pubRes.body.content.about.intro, before.body.content.about.intro);
  });

  test('invalid content is rejected with field paths', async () => {
    const bad = await as('admin').put('/admin/website-content', {
      announcement: { enabled: true, text: '', link: 'javascript:alert(1)' },
      terms: [],
    });
    assert.equal(bad.status, 400);
    const paths = bad.body.error.details.map((d) => d.path);
    assert.ok(paths.includes('announcement.link'), JSON.stringify(paths));
    assert.ok(paths.includes('terms'), JSON.stringify(paths));
    assert.equal((await as('admin').put('/admin/website-content', {})).status, 400);
    assert.equal((await as('admin').put('/admin/website-content', { faqs: Array.from({ length: 31 }, () => ({ q: 'Question?', a: 'Answer.' })) })).status, 400);
  });

  test('reset restores defaults and is audited', async () => {
    const res = await as('admin').post('/admin/website-content/reset', { sections: ['faqs'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.customised, ['announcement']);
    assert.ok(res.body.content.faqs.length >= 3);
    const auditRes = await as('admin').get('/admin/audit?action=WEBSITE_CONTENT_RESET');
    assert.ok(auditRes.body.data.some((a) => a.action === 'WEBSITE_CONTENT_RESET'));
  });
});

describe('booking alerts for the team (email / SMS / WhatsApp)', () => {
  test('new requests alert the configured addresses without personal details; addresses stay private', async () => {
    const bad = await as('admin').put('/admin/settings', { bookingAlerts: { emails: ['not-an-email'] } });
    assert.equal(bad.status, 400);
    const badPhone = await as('admin').put('/admin/settings', { bookingAlerts: { phones: ['12345'] } });
    assert.equal(badPhone.status, 400);

    const ok = await as('admin').put('/admin/settings', { bookingAlerts: { emails: ['Ops@Example.com'], phones: ['9876500000'], phoneChannel: 'WHATSAPP' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.settings.bookingAlerts.emails, ['ops@example.com']);

    // Never served to the public website
    const site = await pub.get('/public/site');
    assert.ok(!JSON.stringify(site.body).includes('ops@example.com') && !JSON.stringify(site.body).includes('9876500000'));

    const before = hook.length;
    const res = await pub.post('/public/requests', { type: 'CALLBACK', channel: 'QUICK_BOOK', contact: { name: 'Meena Sundaram', phone: '9840055555' }, cityId: ctx.city._id, localityId: ctx.adyar._id, serviceId: ctx.service._id, schedule: { preferredTime: 'Morning', startDate: tomorrow() }, consent: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const ref = res.body.request.reference;
    const alerts = hook.slice(before).filter((m) => m.template === 'staff_alert');
    const email = alerts.find((m) => m.channel === 'EMAIL');
    const wa = alerts.find((m) => m.channel === 'WHATSAPP');
    assert.ok(email && wa, JSON.stringify(hook.slice(before)));
    assert.equal(email.to, 'ops@example.com');
    assert.equal(wa.to, '+919876500000');
    assert.match(email.subject, /New website quick booking/);
    for (const m of [email, wa]) {
      assert.ok(m.text.includes(ref));
      assert.match(m.text, /\/enquiries\?open=[a-f0-9]{24}/);
      assert.ok(!m.text.includes('Meena') && !m.text.includes('9840055555'), m.text);
    }
    const logged = await mongoose.connection.collection('messagelogs').countDocuments({ template: 'staff_alert' });
    assert.ok(logged >= 2);

    const test = await as('admin').post('/admin/settings/booking-alerts/test', {});
    assert.equal(test.status, 200);
    assert.deepEqual(test.body.results.map((r) => r.status), ['SENT', 'SENT']);

    await as('admin').put('/admin/settings', { bookingAlerts: { emails: [], phones: [] } });
  });
});
