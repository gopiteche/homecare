/**
 * Scheduled video consultations end to end: doctor directory, slots, booking, conflicts,
 * permissions, join window, patient-to-doctor call signaling, chat, recording consent,
 * rescheduling, cancellation, payment, feedback and dashboard statistics.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as ioc } from 'socket.io-client';

let mongo, server, base, request, seedData, mongoose, Consultation, clinicToday;

process.env.NODE_ENV = 'test';
process.env.CALL_RECONNECT_GRACE_SECONDS = '2';
process.env.UPLOAD_DIR = './.test-uploads-booking';

const tokens = {};
const sockets = [];

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('homecare_booking');
  mongoose = (await import('mongoose')).default;
  const { connectDb } = await import('../src/config/db.js');
  const { createApp } = await import('../src/app.js');
  const { initSocket } = await import('../src/socket/index.js');
  const { seed } = await import('../src/scripts/seed.js');
  ({ Consultation } = await import('../src/models/index.js'));
  ({ clinicToday } = await import('../src/services/bookingService.js'));
  request = (await import('supertest')).default;
  await connectDb(process.env.MONGODB_URI);
  seedData = await seed();
  await mongoose.connection.syncIndexes();
  server = http.createServer(createApp());
  initSocket(server);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const who of ['admin', 'nurse1', 'nurse2', 'doctor1', 'doctor2', 'patient1', 'family1']) {
    const res = await request(base).post('/api/v1/auth/login').send({ identifier: `${who}@homecare.test`, password: seedData.password, portal: 'web' });
    assert.equal(res.status, 200, `${who} web login: ${JSON.stringify(res.body)}`);
    tokens[who] = res.body.accessToken;
  }
});

after(async () => {
  sockets.forEach((s) => s.disconnect());
  await new Promise((r) => server?.close(r));
  await mongoose?.disconnect();
  await mongo?.stop();
  (await import('node:fs')).rmSync('./.test-uploads-booking', { recursive: true, force: true });
  setTimeout(() => process.exit(0), 200).unref();
});

const api = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (p) => auth(request(base).get(`/api/v1${p}`)),
    post: (p, b) => auth(request(base).post(`/api/v1${p}`)).send(b),
  };
};
const connect = (who) => new Promise((resolve, reject) => {
  const s = ioc(base, { auth: { token: tokens[who] }, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
});
const emit = (s, ev, data) => new Promise((r) => s.emit(ev, data, r));
const once = (s, ev, ms = 4000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms);
  s.once(ev, (d) => { clearTimeout(t); resolve(d); });
});

/** Next Mon-Fri day at least 2 days ahead (doctor 1 works Mon-Fri). */
function futureDay() {
  const [y, m, d] = clinicToday().split('-').map(Number);
  for (let i = 2; i < 10; i += 1) {
    const day = new Date(Date.UTC(y, m - 1, d + i));
    if (day.getUTCDay() >= 1 && day.getUTCDay() <= 5) return day.toISOString().slice(0, 10);
  }
  throw new Error('no day');
}

const lakshmi = () => String(seedData.patients[0]._id);
const doc1 = () => String(seedData.doctor1._id);
let booking;
let slot;

describe('doctor directory and slots', () => {
  test('any role can see verified doctors with fee and next availability', async () => {
    const r = await api('patient1').get('/consultations/doctors');
    assert.equal(r.status, 200);
    const d = r.body.data.find((x) => x._id === doc1());
    assert.equal(d.fee, 600);
    assert.ok(d.specializations.includes('Geriatrics'));
    assert.ok(d.nextAvailable, 'has a next available slot');
    assert.deepEqual(r.body.durations, [15, 30, 45, 60]);
  });

  test('slots follow weekly hours in the clinic time zone; bad duration rejected', async () => {
    const r = await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=30`);
    assert.equal(r.status, 200);
    assert.ok(r.body.slots.length > 10);
    assert.ok(r.body.slots.every((s) => s.available));
    slot = r.body.slots[4];
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(new Date(r.body.slots[0].start));
    assert.equal(hm, '09:00', 'first slot is 09:00 clinic time');
    assert.equal((await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=20`)).status, 400);
  });
});

describe('booking', () => {
  test('patient books for themselves and gets a reference, fee and confirmation', async () => {
    const r = await api('patient1').post('/consultations/book', { patientId: lakshmi(), doctorId: doc1(), start: slot.start, durationMinutes: 30, reason: 'Review of blood sugar readings', consultType: 'VIDEO' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    booking = r.body.consultation;
    assert.equal(booking.status, 'SCHEDULED');
    assert.match(booking.bookingRef, /^BK-[A-Z2-9]{6}$/);
    assert.equal(booking.fee, 600);
    assert.equal(booking.payment.status, 'PENDING');
    assert.equal(booking.callerId, String(seedData.patientUser._id));
    assert.equal(booking.roomId, undefined);
    const n = await api('doctor1').get('/notifications');
    assert.ok(n.body.data.some((x) => x.type === 'CONSULT_BOOKED'));
  });

  test('the same slot cannot be booked twice; slot now shows as taken', async () => {
    const dup = await api('nurse1').post('/consultations/book', { patientId: String(seedData.patients[1]._id), doctorId: doc1(), start: slot.start, durationMinutes: 30, reason: 'Another patient same time', consent: true });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'SLOT_TAKEN');
    const r = await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=30`);
    assert.equal(r.body.slots.find((s) => s.start === slot.start).available, false);
  });

  test('outsiders cannot book or view; doctors cannot book; online payment is not configured', async () => {
    assert.equal((await api('nurse2').post('/consultations/book', { patientId: lakshmi(), doctorId: doc1(), start: slot.start, durationMinutes: 30, reason: 'Not my patient' })).status, 403);
    assert.equal((await api('doctor2').post('/consultations/book', { patientId: lakshmi(), doctorId: doc1(), start: slot.start, durationMinutes: 30, reason: 'Doctor booking' })).status, 403);
    assert.equal((await api('doctor2').get(`/consultations/${booking._id}`)).status, 403);
    assert.equal((await api('nurse2').get(`/consultations/${booking._id}`)).status, 403);
    const pay = await api('patient1').post('/consultations/book', { patientId: lakshmi(), doctorId: doc1(), start: slot.start, durationMinutes: 30, reason: 'Pay online please', paymentMethod: 'ONLINE' });
    assert.equal(pay.status, 501);
    assert.equal(pay.body.error.code, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
  });

  test('patient sees the booking; doctor sees it under upcoming; search and stats work', async () => {
    const mine = await api('patient1').get('/consultations?group=upcoming');
    assert.ok(mine.body.data.some((c) => c._id === booking._id));
    const d = await api('doctor1').get(`/consultations?group=upcoming&q=${booking.bookingRef}`);
    assert.equal(d.body.data.length, 1);
    assert.equal(d.body.data[0].patientId.name.first, 'Lakshmi');
    const byName = await api('doctor1').get('/consultations?q=lakshmi');
    assert.ok(byName.body.data.length >= 1);
    const stats = await api('doctor1').get('/consultations/stats');
    assert.equal(stats.status, 200);
    assert.ok(stats.body.groups.upcoming >= 1);
    assert.equal(stats.body.next.bookingRef, booking.bookingRef);
    const detail = await api('patient1').get(`/consultations/${booking._id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.consultation.routing, undefined, 'patient does not see routing internals');
  });

  test('rescheduling moves the booking and frees the old slot', async () => {
    const slots = (await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=30`)).body.slots;
    const target = slots.filter((s) => s.available)[6];
    const r = await api('patient1').post(`/consultations/${booking._id}/reschedule`, { start: target.start, reason: 'Clashes with lab visit' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(new Date(r.body.consultation.scheduledStart).toISOString(), target.start);
    assert.equal(r.body.consultation.reschedules.length, 1);
    const after = (await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=30`)).body.slots;
    assert.equal(after.find((s) => s.start === slot.start).available, true);
  });
});

describe('join window, call and in-call features', () => {
  let ps; let ds;

  test('room does not open early', async () => {
    ps = await connect('patient1');
    const j = await emit(ps, 'call:join', { consultationId: booking._id });
    assert.equal(j.ok, false);
    assert.equal(j.error.code, 'TOO_EARLY');
  });

  test('inside the window the patient opens the room and offers; the doctor answers', async () => {
    const start = new Date(Date.now() + 5 * 60_000);
    await Consultation.updateOne({ _id: booking._id }, { scheduledStart: start, scheduledEnd: new Date(start.getTime() + 30 * 60_000) });
    ds = await connect('doctor1');
    const jp = await emit(ps, 'call:join', { consultationId: booking._id });
    assert.equal(jp.ok, true, JSON.stringify(jp));
    assert.equal(jp.isOfferer, true);
    assert.equal(jp.role, 'caller');
    assert.equal(jp.mode, 'SCHEDULED');
    const outsider = await connect('doctor2');
    assert.equal((await emit(outsider, 'call:join', { consultationId: booking._id })).ok, false);

    const ready = once(ps, 'call:ready');
    const jd = await emit(ds, 'call:join', { consultationId: booking._id });
    assert.equal(jd.ok, true);
    assert.equal(jd.isOfferer, false);
    const { negotiationId, offererId } = await ready;
    assert.equal(offererId, String(seedData.patientUser._id));
    const gotOffer = once(ds, 'webrtc:offer');
    assert.equal((await emit(ps, 'webrtc:offer', { consultationId: booking._id, negotiationId, description: { type: 'offer', sdp: 'v=0 patient offer' } })).ok, true);
    await gotOffer;
    assert.equal((await emit(ds, 'webrtc:offer', { consultationId: booking._id, negotiationId, description: { type: 'offer', sdp: 'v=0 doctor offer' } })).ok, false, 'doctor may not offer');
    assert.equal((await emit(ps, 'call:connected', { consultationId: booking._id })).ok, true);
    const c = await Consultation.findById(booking._id);
    assert.equal(c.status, 'IN_CALL');
  });

  test('chat reaches both participants and is stored; outsiders cannot read it', async () => {
    const got = once(ds, 'chat:message');
    const r = await emit(ps, 'chat:send', { consultationId: booking._id, text: 'Hello doctor, can you see my readings?' });
    assert.equal(r.ok, true, JSON.stringify(r));
    const m = await got;
    assert.equal(m.message.text, 'Hello doctor, can you see my readings?');
    const rest = await api('doctor1').post(`/consultations/${booking._id}/messages`, { text: 'Yes, thank you.' });
    assert.equal(rest.status, 201);
    const list = await api('patient1').get(`/consultations/${booking._id}/messages`);
    assert.equal(list.body.data.length, 2);
    assert.equal((await api('doctor2').get(`/consultations/${booking._id}/messages`)).status, 403);
  });

  test('screen sharing state is relayed to the other side', async () => {
    const got = once(ds, 'call:media-state');
    await emit(ps, 'call:media-state', { consultationId: booking._id, audio: true, video: true, screen: true });
    assert.equal((await got).screen, true);
  });

  test('recording needs the other participant to consent', async () => {
    const asked = once(ps, 'recording:requested');
    assert.equal((await emit(ds, 'recording:request', { consultationId: booking._id })).ok, true);
    await asked;
    const declined = once(ds, 'recording:declined');
    await emit(ps, 'recording:respond', { consultationId: booking._id, accept: false });
    await declined;

    await emit(ds, 'recording:request', { consultationId: booking._id });
    const state = once(ds, 'recording:state');
    const ok = await emit(ps, 'recording:respond', { consultationId: booking._id, accept: true });
    assert.equal(ok.ok, true);
    const s = await state;
    assert.equal(s.active, true);
    assert.equal((await emit(ps, 'recording:respond', { consultationId: booking._id, accept: true })).ok, false, 'cannot answer twice');

    const fakeWebm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2048, 7)]);
    const up = await request(base).post(`/api/v1/consultations/${booking._id}/recordings/${s.recordingId}`)
      .set('Authorization', `Bearer ${tokens.doctor1}`).attach('file', fakeWebm, { filename: 'rec.webm', contentType: 'video/webm' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.file.category, 'CONSULT_RECORDING');
    const stopped = once(ps, 'recording:state');
    await emit(ds, 'recording:stop', { consultationId: booking._id });
    assert.equal((await stopped).active, false);
    const c = await Consultation.findById(booking._id);
    assert.equal(c.recordings.length, 1);
    assert.ok(c.recordings[0].consentedBy.equals(seedData.patientUser._id));
    assert.ok(c.recordings[0].fileId);
    const patientSees = await api('patient1').get(`/files/${up.body.file._id}`);
    assert.equal(patientSees.status, 403, 'recordings stay with the clinical team');
  });

  test('ending completes the call; patient can rate once; admin records payment', async () => {
    const ended = once(ps, 'call:end');
    await emit(ds, 'call:end', { consultationId: booking._id });
    assert.equal((await ended).status, 'COMPLETED');
    assert.equal((await api('doctor1').post(`/consultations/${booking._id}/feedback`, { rating: 5 })).status, 403);
    const fb = await api('patient1').post(`/consultations/${booking._id}/feedback`, { rating: 5, comment: 'Very clear advice' });
    assert.equal(fb.status, 200);
    assert.equal((await api('patient1').post(`/consultations/${booking._id}/feedback`, { rating: 4 })).status, 409);
    assert.equal((await api('patient1').post(`/consultations/${booking._id}/payment`, { status: 'PAID' })).status, 403);
    const pay = await api('admin').post(`/consultations/${booking._id}/payment`, { status: 'PAID', method: 'UPI', reference: 'UPI-123' });
    assert.equal(pay.body.consultation.payment.status, 'PAID');
    const docs = await api('patient1').get('/consultations/doctors');
    assert.equal(docs.body.data.find((x) => x._id === doc1()).rating, 5);
  });
});

describe('leaving early, cancelling and no-shows', () => {
  test('leaving a booked room before anyone connects reopens the booking', async () => {
    const slots = (await api('patient1').get(`/consultations/slots?doctorId=${doc1()}&date=${futureDay()}&duration=15`)).body.slots;
    const b = (await api('patient1').post('/consultations/book', { patientId: lakshmi(), doctorId: doc1(), start: slots.filter((s) => s.available)[0].start, durationMinutes: 15, reason: 'Quick follow-up question' })).body.consultation;
    const start = new Date(Date.now() + 2 * 60_000);
    await Consultation.updateOne({ _id: b._id }, { scheduledStart: start, scheduledEnd: new Date(start.getTime() + 15 * 60_000) });
    const s = await connect('patient1');
    assert.equal((await emit(s, 'call:join', { consultationId: b._id })).ok, true);
    assert.equal((await Consultation.findById(b._id)).status, 'ACCEPTED');
    await emit(s, 'call:end', { consultationId: b._id, reason: 'LEFT_SCREEN' });
    assert.equal((await Consultation.findById(b._id)).status, 'SCHEDULED');

    const cancel = await api('doctor1').post(`/consultations/${b._id}/cancel-booking`, { reason: 'Doctor unwell' });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.consultation.status, 'CANCELLED');
    assert.equal((await api('patient1').post(`/consultations/${b._id}/cancel-booking`, {})).status, 409);
    const n = await api('patient1').get('/notifications');
    assert.ok(n.body.data.some((x) => x.type === 'CONSULT_CANCELLED'));
  });

  test('past appointments that never connected become no-shows', async () => {
    const { markNoShows } = await import('../src/services/bookingService.js');
    const past = new Date(Date.now() - 3 * 3600_000);
    const c = await Consultation.create({
      consultationNo: 'CN-NOSHOW', bookingRef: 'BK-NOSHOW', mode: 'SCHEDULED', status: 'SCHEDULED', patientId: lakshmi(), callerId: seedData.patientUser._id,
      doctorId: seedData.doctor1._id, reason: 'old', urgency: 'ROUTINE', scheduledStart: past, scheduledEnd: new Date(past.getTime() + 30 * 60_000), roomId: 'r-noshow', when: past,
    });
    await markNoShows();
    assert.equal((await Consultation.findById(c._id)).status, 'NO_SHOW');
    const cancelled = await api('patient1').get('/consultations?group=cancelled');
    assert.ok(cancelled.body.data.some((x) => x._id === String(c._id)));
  });

  test('nurse on-demand flow still works unchanged', async () => {
    const r = await api('nurse1').post('/consultations', { patientId: lakshmi(), reason: 'Bedside question about dressing', urgency: 'ROUTINE', consent: { obtained: true, method: 'VERBAL' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.consultation.mode, 'ON_DEMAND');
    assert.equal(r.body.consultation.callerId, String(seedData.nurse1._id));
  });
});

describe('doctor availability, time off and profile', () => {
  test('invalid hours are rejected', async () => {
    const r = await request(base).put('/api/v1/me/availability').set('Authorization', `Bearer ${tokens.doctor2}`)
      .send({ weekly: [{ day: 1, start: '10:00', end: '09:00' }] });
    assert.equal(r.status, 400);
    const overlap = await request(base).put('/api/v1/me/availability').set('Authorization', `Bearer ${tokens.doctor2}`)
      .send({ weekly: [{ day: 1, start: '09:00', end: '12:00' }, { day: 1, start: '11:00', end: '13:00' }] });
    assert.equal(overlap.status, 400);
  });

  test('time off removes slots and reports bookings that clash', async () => {
    const doc2 = String(seedData.doctor2._id);
    const day = futureDay();
    const before = (await api('patient1').get(`/consultations/slots?doctorId=${doc2}&date=${day}&duration=30`)).body.slots;
    assert.ok(before.length > 0);
    const b = await api('patient1').post('/consultations/book', { patientId: lakshmi(), doctorId: doc2, start: before[0].start, durationMinutes: 30, reason: 'Booked before leave' });
    assert.equal(b.status, 201);
    const from = new Date(new Date(before[0].start).getTime() - 3600_000);
    const to = new Date(new Date(before[0].start).getTime() + 24 * 3600_000);
    const r = await request(base).put('/api/v1/me/availability').set('Authorization', `Bearer ${tokens.doctor2}`)
      .send({ timeOff: [{ from, to, reason: 'Conference' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.conflicts.length, 1, 'existing booking is reported');
    assert.equal(r.body.conflicts[0].bookingRef, b.body.consultation.bookingRef);
    const after = (await api('patient1').get(`/consultations/slots?doctorId=${doc2}&date=${day}&duration=30`)).body.slots;
    assert.ok(after.every((s) => new Date(s.start) >= to || new Date(s.end) <= from), 'no slots offered during leave');
  });

  test('admin sets fee, bio and hours; doctor edits bio and languages but not fee', async () => {
    const doc2 = String(seedData.doctor2._id);
    const up = await request(base).patch(`/api/v1/users/${doc2}`).set('Authorization', `Bearer ${tokens.admin}`).send({ professional: { consultationFee: 750 } });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const hours = await request(base).put(`/api/v1/users/${doc2}/availability`).set('Authorization', `Bearer ${tokens.admin}`).send({ weekly: [{ day: 2, start: '14:00', end: '18:00' }] });
    assert.equal(hours.status, 200);
    const self = await request(base).put('/api/v1/me/consult-profile').set('Authorization', `Bearer ${tokens.doctor2}`).send({ bio: 'Updated bio', languages: ['English', 'Tamil'] });
    assert.equal(self.status, 200);
    const sneaky = await request(base).put('/api/v1/me/consult-profile').set('Authorization', `Bearer ${tokens.doctor2}`).send({ consultationFee: 1 });
    assert.equal(sneaky.status, 400, 'doctors cannot change their own fee');
    assert.equal((await request(base).put(`/api/v1/users/${doc2}/availability`).set('Authorization', `Bearer ${tokens.doctor1}`).send({ weekly: [] })).status, 403);
    const d = (await api('patient1').get('/consultations/doctors')).body.data.find((x) => x._id === doc2);
    assert.equal(d.fee, 750);
    assert.equal(d.bio, 'Updated bio');
    assert.deepEqual(d.weekly.map((w) => [w.day, w.start, w.end]), [[2, '14:00', '18:00']]);
  });
});

test('overlapping time off is rejected', async () => {
  const d = new Date(Date.now() + 20 * 86400000);
  const r = await request(base).put('/api/v1/me/availability').set('Authorization', `Bearer ${tokens.doctor1}`)
    .send({ timeOff: [{ from: d, to: new Date(d.getTime() + 86400000) }, { from: new Date(d.getTime() + 3600000), to: new Date(d.getTime() + 2 * 86400000) }] });
  assert.equal(r.status, 400);
});
