/**
 * Family accounts on the website and online payments: OTP sign-in, only your own bookings,
 * cancel / date-change requests, coordinator payment request, simulated checkout, receipts,
 * Razorpay webhook signature and coordinator resolution of family requests.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongo, server, base, request, seedData, mongoose, WebsiteRequest, WebsitePayment;
process.env.NODE_ENV = 'test';
process.env.UPLOAD_DIR = './.test-uploads-account';
process.env.EXPOSE_DEV_OTP = 'true';
process.env.PAYMENT_PROVIDER = 'test';
process.env.RAZORPAY_WEBHOOK_SECRET = 'webhook-secret-for-tests-0123456789';
process.env.OTP_RESEND_COOLDOWN_SECONDS = '0';
const tokens = {};

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_account');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { seed } = await import('../src/scripts/seed.js');
  ({ WebsiteRequest, WebsitePayment } = await import('../src/models/index.js'));
  request = (await import('supertest')).default;
  await connectDb(process.env.MONGODB_URI);
  seedData = await seed();
  await mongoose.connection.syncIndexes();
  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await request(base).post('/api/v1/auth/login').send({ identifier: 'admin@homecare.test', password: seedData.password, portal: 'web' });
  assert.equal(res.status, 200);
  tokens.admin = res.body.accessToken;
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-account', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const PHONE = '9876500001';
const OTHER = '9876500002';
const ctx = {};
const inDays = (n) => new Date(Date.now() + 5.5 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);

const fam = (cookie) => ({
  get: (p) => request(base).get(`/api/v1${p}`).set('Cookie', cookie || ''),
  post: (p, b) => request(base).post(`/api/v1${p}`).set('Cookie', cookie || '').send(b),
});
const admin = {
  get: (p) => request(base).get(`/api/v1${p}`).set('Authorization', `Bearer ${tokens.admin}`),
  post: (p, b) => request(base).post(`/api/v1${p}`).set('Authorization', `Bearer ${tokens.admin}`).send(b),
  patch: (p, b) => request(base).patch(`/api/v1${p}`).set('Authorization', `Bearer ${tokens.admin}`).send(b),
};

async function signIn(phone) {
  const otp = await request(base).post('/api/v1/public/account/otp').send({ phone });
  assert.equal(otp.status, 200, JSON.stringify(otp.body));
  assert.match(otp.body.devCode, /^\d{6}$/);
  const s = await request(base).post('/api/v1/public/account/session').send({ challengeId: otp.body.challengeId, code: otp.body.devCode });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const cookie = s.headers['set-cookie'].find((c) => c.startsWith('cn_family='));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Path=\/api\/v1\/public\/account/);
  return cookie.split(';')[0];
}

const booking = (over = {}) => ({
  reference: `WR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
  type: 'BOOKING',
  status: 'PENDING_REVIEW',
  contact: { name: 'Lakshmi R', phone: PHONE },
  patient: { name: 'Ramasamy', age: 78, condition: 'Post-stroke care – PRIVATE CONDITION' },
  serviceName: 'Elderly care',
  location: { city: 'Chennai', area: 'Adyar', pincode: '600020', address: '12 First Street' },
  schedule: { startDate: inDays(3), preferredTime: 'Morning' },
  history: [{ status: 'PENDING_REVIEW', note: 'Internal: family sounded anxious' }],
  ...over,
});

describe('family sign-in', () => {
  test('setup: two bookings for the family, one for someone else', async () => {
    ctx.a = await WebsiteRequest.create(booking());
    ctx.b = await WebsiteRequest.create(booking({ status: 'CONFIRMED' }));
    ctx.other = await WebsiteRequest.create(booking({ contact: { name: 'Someone', phone: OTHER } }));
  });

  test('account endpoints need a session', async () => {
    assert.equal((await fam().get('/public/account/requests')).status, 401);
    const forged = await fam('cn_family=forged.token.value').get('/public/account/me');
    assert.equal(forged.status, 200);
    assert.equal(forged.body.signedIn, false);
    assert.equal(forged.body.phone, undefined);
  });

  test('wrong code is refused; right code gives an httpOnly cookie', async () => {
    const otp = await request(base).post('/api/v1/public/account/otp').send({ phone: PHONE });
    const wrong = String((Number(otp.body.devCode) + 1) % 1_000_000).padStart(6, '0');
    assert.equal((await request(base).post('/api/v1/public/account/session').send({ challengeId: otp.body.challengeId, code: wrong })).status, 400);
    assert.equal((await request(base).post('/api/v1/public/account/otp').send({ phone: '12345' })).status, 400);
    ctx.cookie = await signIn(PHONE);
    const me = await fam(ctx.cookie).get('/public/account/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.name, 'Lakshmi R');
    assert.ok(!JSON.stringify(me.body).includes(PHONE), 'phone is masked');
    assert.equal(me.body.payments.provider, 'test');
  });

  test('a code from another number unlocks only that number', async () => {
    const otherCookie = await signIn(OTHER);
    const list = await fam(otherCookie).get('/public/account/requests');
    assert.deepEqual(list.body.data.map((r) => r.reference), [ctx.other.reference]);
    assert.equal((await fam(otherCookie).get(`/public/account/requests/${ctx.a.reference}`)).status, 404);
  });
});

describe('mobile app sign-in', () => {
  test('client "app" gets a bearer token instead of a cookie; it opens only that family', async () => {
    const otp = await request(base).post('/api/v1/public/account/otp').send({ phone: PHONE });
    const s = await request(base).post('/api/v1/public/account/session').send({ challengeId: otp.body.challengeId, code: otp.body.devCode, client: 'app' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.headers['set-cookie'], undefined, 'no cookie for the app');
    assert.match(s.body.token, /^[\w-]+\.[\w-]+\.[\w-]+$/);
    const app = (p) => request(base).get(`/api/v1${p}`).set('Authorization', `Bearer ${s.body.token}`);
    const list = await app('/public/account/requests');
    assert.equal(list.status, 200);
    assert.ok(list.body.data.every((r) => r.reference !== ctx.other.reference));
    assert.equal((await app('/public/account/me')).body.signedIn, true);
  });

  test('a staff access token or a forged bearer cannot open a family account', async () => {
    const staff = await request(base).get('/api/v1/public/account/requests').set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(staff.status, 401);
    const forged = await request(base).get('/api/v1/public/account/requests').set('Authorization', 'Bearer forged.token.value');
    assert.equal(forged.status, 401);
  });

  test('other client values are refused', async () => {
    const otp = await request(base).post('/api/v1/public/account/otp').send({ phone: PHONE });
    const s = await request(base).post('/api/v1/public/account/session').send({ challengeId: otp.body.challengeId, code: otp.body.devCode, client: 'browser' });
    assert.equal(s.status, 400);
  });
});

describe('bookings in the account', () => {
  test('list shows only own bookings; detail has no internal notes or medical condition', async () => {
    const list = await fam(ctx.cookie).get('/public/account/requests');
    assert.equal(list.status, 200);
    assert.deepEqual(new Set(list.body.data.map((r) => r.reference)), new Set([ctx.a.reference, ctx.b.reference]));
    const d = await fam(ctx.cookie).get(`/public/account/requests/${ctx.a.reference.toLowerCase()}`);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const text = JSON.stringify(d.body);
    assert.ok(!text.includes('PRIVATE CONDITION'), 'condition not returned');
    assert.ok(!text.includes('anxious'), 'internal notes not returned');
    assert.equal(d.body.request.can.cancelDirect, true);
    assert.equal(d.body.request.can.pay, false);
  });

  test('date change is a request for the coordinator; only one open at a time', async () => {
    const bad = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/reschedule`, { startDate: '2020-01-01' });
    assert.equal(bad.status, 400);
    const ok = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/reschedule`, { startDate: inDays(5), preferredTime: 'Evening' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/reschedule`, { startDate: inDays(6) })).status, 400);
    const d = await fam(ctx.cookie).get(`/public/account/requests/${ctx.b.reference}`);
    assert.equal(d.body.request.openRequests[0].kind, 'RESCHEDULE');
    assert.equal(d.body.request.can.reschedule, false);
  });

  test('cancel before confirmation is immediate; after confirmation it is a request', async () => {
    const c = await fam(ctx.cookie).post(`/public/account/requests/${ctx.a.reference}/cancel`, { reason: 'Family arranged care' });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.status, 'CANCELLED');
    assert.equal(c.body.requested, false);
    const c2 = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/cancel`, { reason: 'Moving to Coimbatore' });
    assert.equal(c2.body.status, 'CONFIRMED');
    assert.equal(c2.body.requested, true);
    assert.equal((await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/cancel`, { reason: 'again' })).status, 400);
  });

  test('coordinator sees and resolves the family requests', async () => {
    const d = await admin.get(`/admin/website-requests/${ctx.b._id}`);
    assert.equal(d.status, 200);
    const open = d.body.request.customerRequests.filter((c) => c.status === 'OPEN');
    assert.equal(open.length, 2);
    for (const cr of open) {
      const r = await admin.post(`/admin/website-requests/${ctx.b._id}/customer-requests/${cr._id}`, { decision: cr.kind === 'CANCEL' ? 'DECLINED' : 'DONE', note: 'Spoke to the family' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    assert.equal((await admin.post(`/admin/website-requests/${ctx.b._id}/customer-requests/${open[0]._id}`, { decision: 'DONE' })).status, 409);
    const fd = await fam(ctx.cookie).get(`/public/account/requests/${ctx.b.reference}`);
    assert.equal(fd.body.request.openRequests.length, 0);
    assert.ok(fd.body.request.timeline.some((t) => /^Your date change/.test(t.note || '')));
  });
});

describe('online payments (test provider)', () => {
  test('nothing to pay until a coordinator requests an amount', async () => {
    assert.equal((await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/payments`, {})).status, 400);
    assert.equal((await admin.patch(`/admin/website-requests/${ctx.b._id}/payment`, { amountDue: -5 })).status, 400);
    const p = await admin.patch(`/admin/website-requests/${ctx.b._id}/payment`, { amountDue: 5000, purpose: 'ADVANCE', note: 'First week advance' });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.outstanding, 5000);
  });

  test('order is reused on double click; a failed attempt changes nothing', async () => {
    const o1 = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/payments`, {});
    assert.equal(o1.status, 201, JSON.stringify(o1.body));
    assert.equal(o1.body.order.amount, 5000);
    const o2 = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/payments`, {});
    assert.equal(o2.body.order.orderId, o1.body.order.orderId);
    const fail = await fam(ctx.cookie).post(`/public/account/payments/${o1.body.order.orderId}/test`, { outcome: 'fail' });
    assert.equal(fail.body.status, 'FAILED');
    const d = await fam(ctx.cookie).get(`/public/account/requests/${ctx.b.reference}`);
    assert.equal(d.body.request.payment.amountDue, 5000);
  });

  test('another family cannot pay or see this order', async () => {
    const o = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/payments`, {});
    ctx.orderId = o.body.order.orderId;
    const otherCookie = await signIn(OTHER);
    assert.equal((await fam(otherCookie).post(`/public/account/payments/${ctx.orderId}/test`, { outcome: 'success' })).status, 404);
  });

  test('successful payment gives a receipt and clears the amount due (idempotent)', async () => {
    const ok = await fam(ctx.cookie).post(`/public/account/payments/${ctx.orderId}/test`, { outcome: 'success' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(ok.body.receiptNo, /^CN-\d{4}-\d{6}$/);
    const again = await fam(ctx.cookie).post(`/public/account/payments/${ctx.orderId}/test`, { outcome: 'success' });
    assert.equal(again.body.receiptNo, ok.body.receiptNo);
    const d = await fam(ctx.cookie).get(`/public/account/requests/${ctx.b.reference}`);
    assert.equal(d.body.request.payment.status, 'PAID');
    assert.equal(d.body.request.payment.amountPaid, 5000);
    assert.equal(d.body.request.receipts.length, 1);
    assert.equal(d.body.request.can.pay, false);
    assert.equal(d.body.request.can.cancelDirect, false);
    assert.equal(await WebsitePayment.countDocuments({ status: 'PAID' }), 1);
  });

  test('a balance can be requested on top of what was paid', async () => {
    assert.equal((await admin.patch(`/admin/website-requests/${ctx.b._id}/payment`, { amountDue: 4000 })).status, 400);
    const p = await admin.patch(`/admin/website-requests/${ctx.b._id}/payment`, { amountDue: 8000, purpose: 'BALANCE' });
    assert.equal(p.body.outstanding, 3000);
    const d = await admin.get(`/admin/website-requests/${ctx.b._id}`);
    assert.equal(d.body.payments.length, 2);
    assert.equal(d.body.outstanding, 3000);
  });

  test('webhook needs a valid signature and is idempotent', async () => {
    const o = await fam(ctx.cookie).post(`/public/account/requests/${ctx.b.reference}/payments`, {});
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_X1', order_id: o.body.order.orderId, method: 'upi' } } } });
    const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    const send = (s) => request(base).post('/api/v1/public/payments/razorpay/webhook').set('content-type', 'application/json').set('x-razorpay-signature', s).send(body);
    assert.equal((await send('bad')).status, 400);
    assert.equal((await send(sig)).status, 200);
    assert.equal((await send(sig)).status, 200);
    const d = await fam(ctx.cookie).get(`/public/account/requests/${ctx.b.reference}`);
    assert.equal(d.body.request.payment.amountPaid, 8000);
    assert.equal(d.body.request.receipts.length, 2);
  });

  test('sign out clears the cookie', async () => {
    const r = await request(base).delete('/api/v1/public/account/session').set('Cookie', ctx.cookie);
    assert.equal(r.status, 204);
    assert.match(r.headers['set-cookie'][0], /cn_family=;/);
  });
});

describe('coverage map', () => {
  test('lists only serviceable localities in active cities, with their map position', async () => {
    const { City, Locality } = await import('../src/models/index.js');
    const city = await City.create({ name: 'Mapcity', slug: 'mapcity' });
    const off = await City.create({ name: 'Offcity', slug: 'offcity', isActive: false });
    await Locality.create({ cityId: city._id, name: 'Covered', slug: 'covered', pincodes: ['600020'], isServiceable: true, geo: { lat: 13.0, lng: 80.25 } });
    await Locality.create({ cityId: city._id, name: 'Not yet', slug: 'not-yet', isServiceable: false, geo: { lat: 13.1, lng: 80.2 } });
    await Locality.create({ cityId: off._id, name: 'Hidden', slug: 'hidden', isServiceable: true });
    const res = await request(base).get('/api/v1/public/coverage');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.areas.map((a) => a.name), ['Covered']);
    assert.equal(res.body.areas[0].citySlug, 'mapcity');
    assert.equal(res.body.areas[0].lat, 13);
    assert.deepEqual(res.body.cities.map((c) => c.slug), ['mapcity']);
    const bad = await admin.post('/admin/website/localities', { cityId: String(city._id), name: 'Far away', geo: { lat: 51.5, lng: -0.1 } });
    assert.equal(bad.status, 400);
  });
});

describe('Tamil website content', () => {
  const content = (locale) => request(base).get(`/api/v1/public/content${locale ? `?locale=${locale}` : ''}`);

  test('Tamil defaults are served while the English text is untouched; legal pages stay English', async () => {
    const en = await content();
    const ta = await content('ta');
    assert.equal(ta.status, 200);
    assert.match(ta.body.content.hero.title, /[\u0B80-\u0BFF]/, 'hero title is Tamil');
    assert.equal(ta.body.content.steps.length, en.body.content.steps.length);
    assert.deepEqual(ta.body.content.privacy, en.body.content.privacy);
    assert.match(ta.headers['x-content-fallback'], /privacy/);
    assert.equal((await content('fr')).status, 400);
  });

  test('once the English hero is customised, Tamil shows it until a Tamil hero is saved', async () => {
    const put = await admin.patch('/admin/website-content', {}); // wrong verb guard
    assert.notEqual(put.status, 200);
    const hero = { title: 'Custom English title', highlight: 'At home', subtitle: 'A custom English subtitle for testing.', badge: '' };
    assert.equal((await request(base).put('/api/v1/admin/website-content').set('Authorization', `Bearer ${tokens.admin}`).send({ hero })).status, 200);
    let ta = await content('ta');
    assert.equal(ta.body.content.hero.title, 'Custom English title');
    assert.match(ta.headers['x-content-fallback'], /hero/);

    const taHero = { title: 'தனிப்பயன் தலைப்பு', highlight: 'வீட்டிலேயே', subtitle: 'சோதனைக்கான தனிப்பயன் துணைத் தலைப்பு.', badge: '' };
    const save = await request(base).put('/api/v1/admin/website-content?locale=ta').set('Authorization', `Bearer ${tokens.admin}`).send({ hero: taHero });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    ta = await content('ta');
    assert.equal(ta.body.content.hero.title, 'தனிப்பயன் தலைப்பு');
    assert.equal((await content()).body.content.hero.title, 'Custom English title', 'English unchanged');

    const legal = await request(base).put('/api/v1/admin/website-content?locale=ta').set('Authorization', `Bearer ${tokens.admin}`).send({ privacy: [{ heading: 'தனியுரிமை', body: 'சோதனை உரை' }] });
    assert.equal(legal.status, 400);

    const reset = await request(base).post('/api/v1/admin/website-content/reset?locale=ta').set('Authorization', `Bearer ${tokens.admin}`).send({ sections: ['hero'] });
    assert.equal(reset.status, 200);
    await request(base).post('/api/v1/admin/website-content/reset').set('Authorization', `Bearer ${tokens.admin}`).send({ sections: ['hero'] });
    assert.match((await content('ta')).body.content.hero.title, /[\u0B80-\u0BFF]/);
  });
});
