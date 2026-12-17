/**
 * Scheduled consultations (appointments), in-call chat, recording consent and dashboard
 * statistics. On-demand bedside requests stay in consultationService; both kinds share the
 * Consultation model, the signaling server and the call clients.
 */
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Consultation, ConsultMessage, FileObject, Patient, User, nextSequence } from '../models/index.js';
import { ACCOUNT_STATUS, CONSULT_GROUPS, CONSULT_MODE, CONSULT_STATUS, ROLES } from '../utils/constants.js';
import { randomToken } from '../utils/crypto.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { accessiblePatientIds, resolvePatientAccess } from './accessService.js';
import { notify } from './notificationService.js';
import { emitToRole, emitToUser } from './realtime.js';

const S = CONSULT_STATUS;
export const JOIN_EARLY_MINUTES = 10; // the room opens this long before the start time
export const JOIN_LATE_MINUTES = 30; // and stays joinable this long after the planned end
const SLOT_STEP_MINUTES = 15;
const MIN_LEAD_MINUTES = 15; // earliest bookable start from now
const MAX_DAYS_AHEAD = 60;
export const DURATIONS = [15, 30, 45, 60];
const DEFAULT_WEEKLY = [1, 2, 3, 4, 5, 6].map((day) => ({ day, start: '09:00', end: '18:00' }));
const DEFAULT_FEE = 500;
const BUSY = [S.SCHEDULED, S.ACCEPTED, S.IN_CALL];

/* ----------------------------------------------------------------------------- time zone */

/** Offset of `tz` from UTC in minutes at `date` (e.g. +330 for Asia/Kolkata). */
function tzOffsetMinutes(date, tz) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(date).find((p) => p.type === 'timeZoneName')?.value || 'GMT';
  const m = name.match(/GMT([+-])(\d{1,2}):?(\d{2})?/);
  return m ? (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
}

/** Wall-clock date + time in the clinic's time zone -> absolute Date. */
export function clinicTime(ymd, hm, tz = env.CLINIC_TIMEZONE) {
  const [y, mo, d] = ymd.split('-').map(Number);
  const [h, mi] = hm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  return new Date(guess - tzOffsetMinutes(new Date(guess), tz) * 60_000);
}

/** Today's date (YYYY-MM-DD) in the clinic's time zone. */
export function clinicToday(tz = env.CLINIC_TIMEZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const addDays = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const weekday = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/* ----------------------------------------------------------------------------- doctors and slots */

const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const feeOf = (doctor) => doctor.professional?.consultationFee ?? DEFAULT_FEE;
const weeklyOf = (doctor) => (doctor.availability?.weekly?.length ? doctor.availability.weekly : DEFAULT_WEEKLY);

async function bookableDoctor(doctorId) {
  const d = await User.findById(doctorId);
  if (!d || d.role !== ROLES.DOCTOR || d.status !== ACCOUNT_STATUS.ACTIVE || d.professional?.verificationStatus !== 'VERIFIED') {
    throw notFound('Doctor not available for booking');
  }
  return d;
}

/** Free start times for one doctor on one clinic-local day. */
export async function slotsFor(doctor, ymd, durationMinutes, { excludeId } = {}) {
  const now = Date.now();
  const today = clinicToday();
  if (ymd < today || ymd > addDays(today, MAX_DAYS_AHEAD)) return [];
  const windows = weeklyOf(doctor).filter((w) => w.day === weekday(ymd));
  if (!windows.length) return [];

  const dayStart = clinicTime(ymd, '00:00');
  const dayEnd = new Date(dayStart.getTime() + 36 * 3600_000);
  const busy = await Consultation.find({
    doctorId: doctor._id,
    status: { $in: BUSY },
    scheduledStart: { $lt: dayEnd },
    scheduledEnd: { $gt: new Date(dayStart.getTime() - 3600_000) },
    ...(excludeId && { _id: { $ne: excludeId } }),
  }).select('scheduledStart scheduledEnd');

  const out = [];
  for (const w of windows) {
    const winStart = clinicTime(ymd, w.start);
    const winEnd = clinicTime(ymd, w.end);
    for (let t = winStart.getTime(); t + durationMinutes * 60_000 <= winEnd.getTime(); t += SLOT_STEP_MINUTES * 60_000) {
      const end = t + durationMinutes * 60_000;
      if (t < now + MIN_LEAD_MINUTES * 60_000) continue;
      const clash = busy.some((b) => b.scheduledStart.getTime() < end && b.scheduledEnd.getTime() > t);
      if ((doctor.availability?.timeOff || []).some((o) => o.from.getTime() < end && o.to.getTime() > t)) continue; // on leave: not offered at all
      out.push({ start: new Date(t).toISOString(), end: new Date(end).toISOString(), available: !clash });
    }
  }
  return out;
}

async function nextAvailable(doctor, durationMinutes = 30) {
  let ymd = clinicToday();
  for (let i = 0; i < 14; i += 1, ymd = addDays(ymd, 1)) {
    const free = (await slotsFor(doctor, ymd, durationMinutes)).find((s) => s.available);
    if (free) return free.start;
  }
  return null;
}

/** Bookable doctors with profile, fee, rating and next free slot. */
export async function listDoctors({ q } = {}) {
  const f = { role: ROLES.DOCTOR, status: ACCOUNT_STATUS.ACTIVE, 'professional.verificationStatus': 'VERIFIED' };
  const doctors = await User.find(f).select('name professional availability');
  const ratings = await Consultation.aggregate([
    { $match: { doctorId: { $in: doctors.map((d) => d._id) }, 'feedback.rating': { $gte: 1 } } },
    { $group: { _id: '$doctorId', avg: { $avg: '$feedback.rating' }, count: { $sum: 1 } } },
  ]);
  const completed = await Consultation.aggregate([
    { $match: { doctorId: { $in: doctors.map((d) => d._id) }, status: S.COMPLETED } },
    { $group: { _id: '$doctorId', n: { $sum: 1 } } },
  ]);
  const needle = q?.trim().toLowerCase();
  const out = [];
  for (const d of doctors) {
    const p = d.professional || {};
    const text = [fullName(d.name), ...(p.specializations || []), ...(p.languages || [])].join(' ').toLowerCase();
    if (needle && !text.includes(needle)) continue;
    const r = ratings.find((x) => x._id.equals(d._id));
    out.push({
      _id: d._id,
      name: d.name,
      specializations: p.specializations || [],
      qualifications: (p.qualifications || []).map((x) => x.title).filter(Boolean),
      languages: p.languages || [],
      yearsOfExperience: p.yearsOfExperience,
      bio: p.bio,
      canPrescribe: Boolean(p.canPrescribe),
      fee: feeOf(d),
      currency: 'INR',
      rating: r ? Math.round(r.avg * 10) / 10 : null,
      ratingCount: r?.count || 0,
      consultations: completed.find((x) => x._id.equals(d._id))?.n || 0,
      weekly: weeklyOf(d),
      timeOff: (d.availability?.timeOff || []).filter((o) => o.to > new Date()).map((o) => ({ from: o.from, to: o.to })),
      nextAvailable: await nextAvailable(d),
    });
  }
  return out.sort((a, b) => (a.nextAvailable || '9') .localeCompare(b.nextAvailable || '9'));
}

export async function doctorSlots(doctorId, ymd, durationMinutes) {
  if (!DURATIONS.includes(durationMinutes)) throw badRequest(`Duration must be one of ${DURATIONS.join(', ')} minutes`);
  const doctor = await bookableDoctor(doctorId);
  return { date: ymd, timeZone: env.CLINIC_TIMEZONE, durationMinutes, slots: await slotsFor(doctor, ymd, durationMinutes) };
}

/* ----------------------------------------------------------------------------- booking */

const bookingRef = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  return `BK-${Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('')}`;
};

async function assertSlotFree(doctor, start, durationMinutes, excludeId) {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: env.CLINIC_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
  const slot = (await slotsFor(doctor, ymd, durationMinutes, { excludeId })).find((s) => s.start === start.toISOString());
  if (!slot) throw badRequest('That time is outside the doctor\'s bookable hours');
  if (!slot.available) throw conflict('That time was just booked. Please choose another slot.', 'SLOT_TAKEN');
}

/**
 * Book an appointment. Patients book for themselves (or a family member who granted access),
 * nurses for assigned patients, administrators for anyone.
 */
export async function bookConsultation(user, input) {
  const ctx = await resolvePatientAccess(user, input.patientId);
  let callerId;
  let nurseId;
  if (user.role === ROLES.PATIENT) {
    if (ctx.relation === 'CAREGIVER' && !ctx.permissions.includes('VIEW_APPOINTMENTS')) throw forbidden('This family access does not include appointments');
    callerId = user._id;
  } else if (user.role === ROLES.NURSE) {
    if (ctx.relation !== 'ASSIGNED_NURSE') throw forbidden('Patient is not assigned to you');
    callerId = user._id;
    nurseId = user._id;
  } else if (user.role === ROLES.ADMIN) {
    callerId = ctx.patient.userId;
    if (input.attendingNurseId) {
      const n = await User.findById(input.attendingNurseId);
      if (!n || n.role !== ROLES.NURSE) throw badRequest('Attending nurse not found');
      nurseId = n._id;
      callerId = n._id;
    }
    if (!callerId) throw badRequest('This patient has no app login. Choose an attending nurse who will join the call.');
  } else {
    throw forbidden('Doctors cannot book consultations');
  }

  const patient = ctx.patient;
  if (!patient.hasConsent('TELECONSULTATION')) {
    if (!input.consent) throw new AppError(422, 'CONSENT_REQUIRED', 'Consent for video consultation is required');
    patient.consents.push({ type: 'TELECONSULTATION', granted: true, method: user.role === ROLES.PATIENT ? 'IN_APP' : 'VERBAL', recordedBy: user._id });
    await patient.save();
  }

  const doctor = await bookableDoctor(input.doctorId);
  if (!DURATIONS.includes(input.durationMinutes)) throw badRequest('Invalid duration');
  const start = new Date(input.start);
  await assertSlotFree(doctor, start, input.durationMinutes);

  const fee = feeOf(doctor);
  let c;
  try {
    c = await Consultation.create({
      consultationNo: await nextSequence('consultation', 'CN-'),
      bookingRef: bookingRef(),
      mode: CONSULT_MODE.SCHEDULED,
      status: S.SCHEDULED,
      patientId: patient._id,
      callerId,
      nurseId,
      doctorId: doctor._id,
      requestedDoctorId: doctor._id,
      reason: input.reason,
      urgency: 'ROUTINE',
      consultType: input.consultType || 'VIDEO',
      audioOnly: input.consultType === 'AUDIO',
      scheduledStart: start,
      scheduledEnd: new Date(start.getTime() + input.durationMinutes * 60_000),
      durationMinutes: input.durationMinutes,
      when: start,
      bookedBy: user._id,
      bookedAt: new Date(),
      fee,
      payment: fee > 0 ? { status: 'PENDING', method: input.paymentMethod || 'PAY_LATER' } : { status: 'NOT_REQUIRED' },
      roomId: randomToken(24),
      consent: { obtained: true, method: user.role === ROLES.PATIENT ? 'IN_APP' : 'VERBAL', recordedAt: new Date(), recordedBy: user._id },
    });
  } catch (err) {
    if (err?.code === 11000) throw conflict('That time was just booked. Please choose another slot.', 'SLOT_TAKEN');
    throw err;
  }

  const when = fmtWhen(start);
  const pName = fullName(patient.name);
  notify(doctor._id, { type: 'CONSULT_BOOKED', title: 'New video consultation booked', body: `${pName} · ${when} · ${c.bookingRef}`, data: { consultationId: String(c._id) } }).catch(() => {});
  for (const uid of new Set([String(callerId), patient.userId && String(patient.userId)].filter(Boolean))) {
    notify(uid, { type: 'CONSULT_BOOKED', title: 'Consultation confirmed', body: `With Dr ${fullName(doctor.name).replace(/^Dr\.?\s*/i, '')} · ${when} · Ref ${c.bookingRef}`, data: { consultationId: String(c._id) } }).catch(() => {});
  }
  broadcast(c, 'consultation:booked');
  return publicView(c);
}

export const fmtWhen = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: env.CLINIC_TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(d);

function publicView(c) {
  const o = c.toObject ? c.toObject() : { ...c };
  delete o.roomId;
  delete o.__v;
  return o;
}

function broadcast(c, event) {
  const payload = { consultationId: String(c._id), status: c.status, scheduledStart: c.scheduledStart };
  for (const uid of new Set(c.participantIds())) emitToUser(uid, event, payload);
  emitToRole(ROLES.ADMIN, 'admin:consultation-update', payload);
}

/** Who may change a booking: the people in it, the booker, the patient's own login, or an admin. */
async function assertCanManage(user, c) {
  if (user.role === ROLES.ADMIN) return;
  const uid = String(user._id);
  if (c.participantIds().includes(uid) || String(c.bookedBy) === uid) return;
  if (user.role === ROLES.PATIENT) {
    const ctx = await resolvePatientAccess(user, c.patientId).catch(() => null);
    if (ctx) return;
  }
  throw forbidden('You cannot change this booking');
}

export async function rescheduleConsultation(user, id, { start, durationMinutes, reason }) {
  const c = await Consultation.findById(id);
  if (!c || c.mode !== CONSULT_MODE.SCHEDULED) throw notFound('Booking not found');
  await assertCanManage(user, c);
  if (c.status !== S.SCHEDULED) throw conflict(`A ${c.status.toLowerCase()} consultation cannot be rescheduled`);
  const doctor = await bookableDoctor(c.doctorId);
  const dur = durationMinutes || c.durationMinutes;
  const newStart = new Date(start);
  await assertSlotFree(doctor, newStart, dur, c._id);
  c.reschedules.push({ from: c.scheduledStart, to: newStart, by: user._id, at: new Date(), reason });
  c.scheduledStart = newStart;
  c.scheduledEnd = new Date(newStart.getTime() + dur * 60_000);
  c.durationMinutes = dur;
  c.when = newStart;
  c.reminderSentAt = undefined;
  try {
    await c.save();
  } catch (err) {
    if (err?.code === 11000) throw conflict('That time was just booked. Please choose another slot.', 'SLOT_TAKEN');
    throw err;
  }
  for (const uid of new Set(c.participantIds().filter((x) => x !== String(user._id)))) {
    notify(uid, { type: 'CONSULT_RESCHEDULED', title: 'Consultation rescheduled', body: `${c.bookingRef} is now ${fmtWhen(newStart)}`, data: { consultationId: String(c._id) } }).catch(() => {});
  }
  broadcast(c, 'consultation:updated');
  return publicView(c);
}

export async function cancelBooking(user, id, reason) {
  const c = await Consultation.findById(id);
  if (!c || c.mode !== CONSULT_MODE.SCHEDULED) throw notFound('Booking not found');
  await assertCanManage(user, c);
  const updated = await Consultation.findOneAndUpdate(
    { _id: c._id, status: S.SCHEDULED },
    { status: S.CANCELLED, failureReason: 'CANCELLED_BY_USER', endedAt: new Date(), cancellation: { by: user._id, at: new Date(), reason } },
    { returnDocument: 'after' },
  );
  if (!updated) throw conflict('Only upcoming bookings can be cancelled');
  for (const uid of new Set(updated.participantIds().filter((x) => x !== String(user._id)))) {
    notify(uid, { type: 'CONSULT_CANCELLED', title: 'Consultation cancelled', body: `${updated.bookingRef} on ${fmtWhen(updated.scheduledStart)} was cancelled${reason ? `: ${reason}` : ''}`, data: { consultationId: String(updated._id) } }).catch(() => {});
  }
  broadcast(updated, 'consultation:updated');
  return publicView(updated);
}

/** Admin records an offline payment, a waiver or a refund. Online card/UPI capture needs a gateway (not configured). */
export async function recordPayment(admin, id, { status, method, reference }) {
  const c = await Consultation.findById(id);
  if (!c) throw notFound('Consultation not found');
  if (!c.fee) throw badRequest('This consultation has no fee');
  c.payment = { status, method: method || c.payment?.method, reference, paidAt: status === 'PAID' ? new Date() : c.payment?.paidAt, recordedBy: admin._id };
  await c.save();
  broadcast(c, 'consultation:updated');
  return publicView(c);
}

export async function leaveFeedback(user, id, { rating, comment }) {
  const c = await Consultation.findById(id);
  if (!c) throw notFound('Consultation not found');
  if (String(c.callerId) !== String(user._id) && !(user.role === ROLES.PATIENT && (await resolvePatientAccess(user, c.patientId).catch(() => null)))) {
    throw forbidden('Only the patient side can rate a consultation');
  }
  if (c.status !== S.COMPLETED) throw badRequest('You can rate a consultation after it is completed');
  if (c.feedback?.rating) throw conflict('Feedback already submitted');
  c.feedback = { rating, comment, by: user._id, at: new Date() };
  await c.save();
  return publicView(c);
}

/* ----------------------------------------------------------------------------- joining */

/** Opens the room of a scheduled consultation inside its join window (SCHEDULED -> ACCEPTED). */
export async function openScheduledRoom(c) {
  if (c.status !== S.SCHEDULED) return c;
  const now = Date.now();
  const opens = c.scheduledStart.getTime() - JOIN_EARLY_MINUTES * 60_000;
  const closes = c.scheduledEnd.getTime() + JOIN_LATE_MINUTES * 60_000;
  if (now < opens) {
    throw Object.assign(new AppError(409, 'TOO_EARLY', `The room opens at ${fmtWhen(new Date(opens))}`), { details: { opensAt: new Date(opens) } });
  }
  if (now > closes) throw new AppError(409, 'TOO_LATE', 'This appointment time has passed');
  const opened = await Consultation.findOneAndUpdate({ _id: c._id, status: S.SCHEDULED }, { status: S.ACCEPTED, acceptedAt: new Date() }, { returnDocument: 'after' });
  if (opened) broadcast(opened, 'consultation:updated');
  return opened || Consultation.findById(c._id);
}

/* ----------------------------------------------------------------------------- chat */

export async function assertParticipant(user, c) {
  if (c.participantIds().includes(String(user._id))) return;
  throw forbidden('Only participants can use the consultation chat');
}

const messageView = async (m) => {
  const o = m.toObject();
  if (o.fileId) o.file = await FileObject.findById(o.fileId).select('title mimeType sizeBytes category');
  return o;
};

export async function listMessages(user, id) {
  const c = await Consultation.findById(id);
  if (!c) throw notFound('Consultation not found');
  if (user.role !== ROLES.ADMIN) await assertParticipant(user, c);
  const msgs = await ConsultMessage.find({ consultationId: c._id }).sort({ createdAt: 1 }).limit(500).populate('senderId', 'name role');
  return Promise.all(msgs.map(messageView));
}

export async function postMessage(user, id, { text, fileId }) {
  const c = await Consultation.findById(id);
  if (!c) throw notFound('Consultation not found');
  await assertParticipant(user, c);
  if (!text?.trim() && !fileId) throw badRequest('Message is empty');
  if (fileId) {
    const f = await FileObject.findOne({ _id: fileId, deletedAt: null });
    if (!f || !f.patientId?.equals(c.patientId) || (f.consultationId && !f.consultationId.equals(c._id))) throw badRequest('File does not belong to this consultation');
    if (!f.consultationId) await FileObject.updateOne({ _id: f._id }, { consultationId: c._id });
  }
  const m = await ConsultMessage.create({ consultationId: c._id, senderId: user._id, kind: fileId ? 'FILE' : 'TEXT', text: text?.trim().slice(0, 2000), fileId });
  await m.populate('senderId', 'name role');
  const out = await messageView(m);
  for (const uid of new Set(c.participantIds())) emitToUser(uid, 'chat:message', { consultationId: String(c._id), message: out });
  return out;
}

/* ----------------------------------------------------------------------------- recording consent */

export async function startRecording(c, requesterId, consenterId) {
  const updated = await Consultation.findOneAndUpdate(
    { _id: c._id, status: { $in: [S.ACCEPTED, S.IN_CALL] } },
    { $push: { recordings: { requestedBy: requesterId, consentedBy: consenterId, startedAt: new Date() } } },
    { returnDocument: 'after' },
  );
  if (!updated) throw conflict('The call is not active');
  const rec = updated.recordings.at(-1);
  await ConsultMessage.create({ consultationId: c._id, kind: 'SYSTEM', text: 'Recording started with consent of both participants.' });
  return rec;
}

export async function stopRecording(consultationId) {
  const c = await Consultation.findById(consultationId);
  const rec = c?.recordings?.filter((r) => !r.stoppedAt).at(-1);
  if (!rec) return null;
  rec.stoppedAt = new Date();
  await c.save();
  await ConsultMessage.create({ consultationId: c._id, kind: 'SYSTEM', text: 'Recording stopped.' });
  return rec;
}

/* ----------------------------------------------------------------------------- dashboard */

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Mongo filter for the consultations this user may list. */
export async function scopeFilter(user) {
  const uid = user._id;
  switch (user.role) {
    case ROLES.ADMIN:
      return {};
    case ROLES.NURSE:
      return { $or: [{ nurseId: uid }, { callerId: uid }] };
    case ROLES.DOCTOR:
      return { $or: [{ doctorId: uid }, { 'routing.doctorId': uid }] };
    case ROLES.PATIENT: {
      const ids = await accessiblePatientIds(user);
      return { $or: [{ patientId: { $in: ids } }, { callerId: uid }] };
    }
    default:
      throw forbidden();
  }
}

/** Search / filter / sort on top of the user's scope. */
export async function buildListQuery(user, { group, status, q, mode, from, to, patientId, doctorId }) {
  const and = [await scopeFilter(user)];
  if (group && CONSULT_GROUPS[group]) and.push({ status: { $in: CONSULT_GROUPS[group] } });
  if (status) and.push({ status: { $in: status.split(',') } });
  if (mode) and.push({ mode });
  if (patientId) and.push({ patientId });
  if (doctorId) and.push({ doctorId });
  if (from || to) and.push({ when: { ...(from && { $gte: from }), ...(to && { $lte: to }) } });
  if (q?.trim()) {
    const re = new RegExp(escapeRe(q.trim()), 'i');
    const pids = await Patient.distinct('_id', { $or: [{ 'name.first': re }, { 'name.last': re }, { patientCode: re }] });
    const dids = await User.distinct('_id', { role: ROLES.DOCTOR, $or: [{ 'name.first': re }, { 'name.last': re }] });
    and.push({ $or: [{ consultationNo: re }, { bookingRef: re }, { reason: re }, { patientId: { $in: pids } }, { doctorId: { $in: dids } }] });
  }
  return and.length === 1 ? and[0] : { $and: and };
}

export const SORTS = {
  newest: { when: -1 },
  oldest: { when: 1 },
  soonest: { when: 1 },
  status: { status: 1, when: -1 },
};

export async function dashboardStats(user) {
  const scope = await scopeFilter(user);
  const today = clinicToday();
  const dayStart = clinicTime(today, '00:00');
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600_000);
  const [byStatus, todayList, durations, next] = await Promise.all([
    Consultation.aggregate([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Consultation.find({ $and: [scope, { when: { $gte: dayStart, $lt: dayEnd } }] }).select('status'),
    Consultation.aggregate([{ $match: { $and: [scope, { status: S.COMPLETED, durationSeconds: { $gt: 0 } }] } }, { $group: { _id: null, avg: { $avg: '$durationSeconds' }, total: { $sum: '$durationSeconds' } } }]),
    Consultation.findOne({ $and: [scope, { status: S.SCHEDULED, scheduledStart: { $gte: new Date(Date.now() - JOIN_LATE_MINUTES * 60_000) } }] })
      .sort({ scheduledStart: 1 })
      .populate('patientId', 'patientCode name')
      .populate('doctorId', 'name'),
  ]);
  const count = (statuses) => statuses.reduce((t, s) => t + (byStatus.find((b) => b._id === s)?.n || 0), 0);
  const groups = Object.fromEntries(Object.entries(CONSULT_GROUPS).map(([k, v]) => [k, count(v)]));
  return {
    total: byStatus.reduce((t, b) => t + b.n, 0),
    groups,
    today: {
      total: todayList.length,
      upcoming: todayList.filter((c) => c.status === S.SCHEDULED).length,
      completed: todayList.filter((c) => c.status === S.COMPLETED).length,
      ongoing: todayList.filter((c) => CONSULT_GROUPS.ongoing.includes(c.status)).length,
    },
    averageMinutes: durations[0] ? Math.round(durations[0].avg / 6) / 10 : 0,
    totalHours: durations[0] ? Math.round(durations[0].total / 360) / 10 : 0,
    completionRate: groups.completed + groups.cancelled ? Math.round((groups.completed / (groups.completed + groups.cancelled)) * 100) : null,
    next: next ? publicView(next) : null,
    timeZone: env.CLINIC_TIMEZONE,
  };
}

/* ----------------------------------------------------------------------------- jobs */

export async function sendReminders() {
  const soon = new Date(Date.now() + 15 * 60_000);
  const due = await Consultation.find({ status: S.SCHEDULED, reminderSentAt: null, scheduledStart: { $gt: new Date(), $lte: soon } }).populate('patientId', 'name userId');
  for (const c of due) {
    const claimed = await Consultation.findOneAndUpdate({ _id: c._id, reminderSentAt: null }, { reminderSentAt: new Date() });
    if (!claimed) continue;
    const ids = new Set([...c.participantIds(), c.patientId?.userId && String(c.patientId.userId)].filter(Boolean));
    for (const uid of ids) {
      notify(uid, { type: 'CONSULT_REMINDER', title: 'Video consultation starting soon', body: `${c.bookingRef} at ${fmtWhen(c.scheduledStart)}. You can join from ${JOIN_EARLY_MINUTES} minutes before.`, data: { consultationId: String(c._id) }, highPriority: true }).catch(() => {});
      emitToUser(uid, 'consultation:reminder', { consultationId: String(c._id), scheduledStart: c.scheduledStart });
    }
  }
  return due.length;
}

/** Appointments whose window has passed without a connected call. */
export async function markNoShows() {
  const cutoff = new Date(Date.now() - JOIN_LATE_MINUTES * 60_000);
  const r = await Consultation.updateMany(
    { mode: CONSULT_MODE.SCHEDULED, status: { $in: [S.SCHEDULED, S.ACCEPTED] }, scheduledEnd: { $lt: cutoff } },
    { status: S.NO_SHOW, failureReason: 'NO_SHOW', endedAt: new Date() },
  );
  if (r.modifiedCount) logger.info({ count: r.modifiedCount }, 'Scheduled consultations marked no-show');
  return r.modifiedCount;
}

/** Existing documents get the `when` sort key (scheduled start, or request time). */
export async function backfillWhen() {
  await Consultation.updateMany({ when: { $exists: false } }, [{ $set: { when: { $ifNull: ['$scheduledStart', '$requestedAt'] } } }], { updatePipeline: true });
}
