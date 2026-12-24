/**
 * Duty and location sharing, SOS and the live map.
 *
 * Location is accepted only while the nurse has duty switched on (and Rules → Location
 * sharing is on); pings outside a duty session are dropped, never stored. Each ping is deleted
 * automatically after Rules → Location sharing → keep days. The app shows "Location sharing
 * ON" for as long as duty is on.
 */
import { DutySession, LocationPing, SosEvent, User, Visit } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES, VISIT_STATUS } from '../utils/constants.js';
import { AppError, notFound } from '../utils/errors.js';
import { raiseFlag } from './integrityService.js';
import { notify } from './notificationService.js';
import { emitToRole } from './realtime.js';

const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const adminIds = async () => (await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean()).map((u) => u._id);

export const openDuty = (nurseId) => DutySession.findOne({ nurseId, endedAt: null });

export async function dutyStatus(nurseId) {
  const [duty, tracking, sos] = await Promise.all([openDuty(nurseId).lean(), getRules('tracking'), SosEvent.findOne({ nurseId, status: { $in: ['OPEN', 'ACKNOWLEDGED'] } }).sort({ at: -1 }).lean()]);
  return {
    onDuty: !!duty,
    since: duty?.startedAt || null,
    sharingLocation: !!duty && tracking.enabled,
    pingMinutes: tracking.pingMinutes,
    autoEndHours: tracking.autoEndHours,
    sos: sos ? { _id: sos._id, status: sos.status, at: sos.at } : null,
  };
}

export async function startDuty(user, { deviceId, at = new Date() } = {}) {
  const existing = await openDuty(user._id);
  if (existing) return existing;
  try {
    return await DutySession.create({ nurseId: user._id, deviceId, startedAt: at });
  } catch (err) {
    if (err?.code === 11000) return openDuty(user._id); // two taps at once
    throw err;
  }
}

export async function endDuty(nurseId, { by = 'NURSE', at = new Date() } = {}) {
  const duty = await openDuty(nurseId);
  if (!duty) return null;
  duty.endedAt = at < duty.startedAt ? duty.startedAt : at;
  duty.endedBy = by;
  await duty.save();
  return duty;
}

/**
 * A batch of location points from the phone. Returns { accepted, ignored }.
 * Points from before duty started (more than 2 minutes) or in the future are dropped.
 */
export async function addPings(user, pings, { now = new Date(), deviceId, clockOffsetMs = 0 } = {}) {
  const [duty, tracking] = await Promise.all([openDuty(user._id), getRules('tracking')]);
  if (!duty || !tracking.enabled) return { accepted: 0, ignored: pings.length, onDuty: !!duty };
  const rows = pings
    .map((p) => ({ ...p, at: new Date(new Date(p.at).getTime() + clockOffsetMs) }))
    .filter((p) => p.at >= new Date(duty.startedAt.getTime() - 2 * 60_000) && p.at <= new Date(now.getTime() + 2 * 60_000)) // 2 min margin for the phone clock
    .sort((a, b) => a.at - b.at);
  if (!rows.length) return { accepted: 0, ignored: pings.length, onDuty: true };
  const expires = (at) => new Date(at.getTime() + tracking.keepDays * 86400_000);
  await LocationPing.insertMany(rows.map((p) => ({ nurseId: user._id, dutyId: duty._id, at: p.at, lat: p.lat, lng: p.lng, accuracy: p.accuracy, battery: p.battery, mocked: p.mocked || undefined, expiresAt: expires(p.at) })));
  const last = rows[rows.length - 1];
  if (!duty.lastPingAt || last.at > duty.lastPingAt) {
    duty.lastPingAt = last.at;
    duty.last = { lat: last.lat, lng: last.lng, accuracy: last.accuracy };
    if (Number.isFinite(last.battery)) duty.battery = last.battery;
    await duty.save();
  }
  if (rows.some((p) => p.mocked)) await raiseFlag('MOCK_GPS', { userId: user._id, deviceId, stage: 'DUTY', evidence: {} });
  // An open SOS follows the nurse.
  await SosEvent.updateOne(
    { nurseId: user._id, status: { $in: ['OPEN', 'ACKNOWLEDGED'] } },
    { $push: { trail: { $each: rows.map((p) => ({ at: p.at, lat: p.lat, lng: p.lng, accuracy: p.accuracy })), $slice: -300 } }, $set: { geo: { lat: last.lat, lng: last.lng, accuracy: last.accuracy } } },
  );
  return { accepted: rows.length, ignored: pings.length - rows.length, onDuty: true };
}

/** Duty left on too long is switched off (the nurse is told). */
export async function autoEndDuties(now = new Date()) {
  const { autoEndHours } = await getRules('tracking');
  const old = await DutySession.find({ endedAt: null, startedAt: { $lt: new Date(now.getTime() - autoEndHours * 3600_000) } }).select('nurseId startedAt lastPingAt');
  for (const d of old) {
    d.endedAt = d.lastPingAt && d.lastPingAt > d.startedAt ? d.lastPingAt : new Date(d.startedAt.getTime() + autoEndHours * 3600_000);
    d.endedBy = 'AUTO';
    await d.save();
    notify(d.nurseId, { type: 'DUTY_AUTO_OFF', title: 'Duty switched off', body: `Duty was on for more than ${autoEndHours} hours, so it was switched off and location sharing stopped.` }).catch(() => {});
  }
  return { ended: old.length };
}

/** Minutes on duty for one nurse between two instants. */
export async function dutyMinutes(nurseId, from, to) {
  const rows = await DutySession.find({ nurseId, startedAt: { $lt: to }, $or: [{ endedAt: null }, { endedAt: { $gt: from } }] }).select('startedAt endedAt').lean();
  return rows.reduce((s, d) => s + Math.max(0, (Math.min(+(d.endedAt || new Date()), +to) - Math.max(+d.startedAt, +from)) / 60000), 0);
}

/* ------------------------------------------------------------------ SOS */

export async function raiseSos(user, { geo, visitId, now = new Date() }) {
  // Pressing again within 10 minutes updates the same alert.
  const recent = await SosEvent.findOne({ nurseId: user._id, status: { $in: ['OPEN', 'ACKNOWLEDGED'] }, at: { $gte: new Date(now.getTime() - 10 * 60_000) } });
  if (recent) {
    if (geo) {
      recent.geo = geo;
      recent.trail.push({ at: now, ...geo });
      await recent.save();
    }
    return { sos: recent, repeated: true };
  }
  let visit = null;
  if (visitId) visit = await Visit.findOne({ _id: visitId, nurseId: user._id }).select('_id');
  if (!visit) visit = await Visit.findOne({ nurseId: user._id, status: VISIT_STATUS.STARTED }).sort({ 'checkIn.at': -1 }).select('_id');
  const sos = await SosEvent.create({ nurseId: user._id, visitId: visit?._id, at: now, geo, trail: geo ? [{ at: now, ...geo }] : [] });
  const who = fullName(user.name) || 'A nurse';
  // Push says who and to open the app: no patient details.
  for (const a of await adminIds()) {
    notify(a, { type: 'SOS', title: 'SOS: nurse needs help', body: `${who} pressed SOS. Open the app now.`, data: { sosId: String(sos._id) }, highPriority: true }).catch(() => {});
  }
  emitToRole(ROLES.ADMIN, 'sos', { sosId: String(sos._id), nurse: who, at: now });
  return { sos, repeated: false };
}

export async function sosLocation(user, id, geo, now = new Date()) {
  const r = await SosEvent.findOneAndUpdate(
    { _id: id, nurseId: user._id, status: { $in: ['OPEN', 'ACKNOWLEDGED'] } },
    { $set: { geo }, $push: { trail: { $each: [{ at: now, ...geo }], $slice: -300 } } },
    { returnDocument: 'after' },
  );
  if (!r) throw notFound('No open SOS');
  return r;
}

/** The nurse says they are safe. */
export async function cancelSos(user, id) {
  const r = await SosEvent.findOneAndUpdate({ _id: id, nurseId: user._id, status: { $in: ['OPEN', 'ACKNOWLEDGED'] } }, { $set: { status: 'CANCELLED', resolvedAt: new Date(), resolvedBy: user._id, note: 'Nurse marked safe' } }, { returnDocument: 'after' });
  if (!r) throw notFound('No open SOS');
  const who = fullName(user.name) || 'The nurse';
  for (const a of await adminIds()) notify(a, { type: 'SOS_SAFE', title: 'SOS cancelled', body: `${who} marked themselves safe.`, data: { sosId: String(r._id) } }).catch(() => {});
  emitToRole(ROLES.ADMIN, 'sos', { sosId: String(r._id), status: 'CANCELLED' });
  return r;
}

export async function decideSos(id, status, { userId, note }) {
  const now = new Date();
  const set = status === 'ACKNOWLEDGED'
    ? { status, acknowledgedBy: userId, acknowledgedAt: now }
    : { status, resolvedBy: userId, resolvedAt: now, ...(note ? { note } : {}) };
  const from = status === 'ACKNOWLEDGED' ? ['OPEN'] : ['OPEN', 'ACKNOWLEDGED'];
  const r = await SosEvent.findOneAndUpdate({ _id: id, status: { $in: from } }, { $set: set }, { returnDocument: 'after' }).populate('nurseId', 'name');
  if (!r) throw new AppError(409, 'SOS_CLOSED', 'This SOS is already closed');
  if (status === 'ACKNOWLEDGED') notify(r.nurseId._id, { type: 'SOS_ACK', title: 'Help is coming', body: 'The office has seen your SOS and is contacting you.', highPriority: true }).catch(() => {});
  emitToRole(ROLES.ADMIN, 'sos', { sosId: String(r._id), status });
  return r;
}

/* ------------------------------------------------------------------ live map */

/** Nurses on duty with their latest position, open SOS, and current visit (patient code only). */
export async function liveMap(now = new Date()) {
  const { staleMinutes } = await getRules('tracking');
  const [duties, sos] = await Promise.all([
    DutySession.find({ endedAt: null }).populate('nurseId', 'name mobile employeeId').lean(),
    SosEvent.find({ status: { $in: ['OPEN', 'ACKNOWLEDGED'] } }).populate('nurseId', 'name mobile').sort({ at: -1 }).lean(),
  ]);
  const ids = duties.map((d) => d.nurseId?._id).filter(Boolean);
  const current = await Visit.find({ nurseId: { $in: ids }, status: VISIT_STATUS.STARTED }).select('nurseId patientId checkIn.at').populate('patientId', 'patientCode').lean();
  const byNurse = new Map(current.map((v) => [String(v.nurseId), v]));
  return {
    staleMinutes,
    nurses: duties.filter((d) => d.nurseId).map((d) => {
      const v = byNurse.get(String(d.nurseId._id));
      return {
        nurse: { _id: d.nurseId._id, name: d.nurseId.name, mobile: d.nurseId.mobile, employeeId: d.nurseId.employeeId },
        since: d.startedAt,
        last: d.last?.lat ? { ...d.last, at: d.lastPingAt } : null,
        battery: d.battery,
        stale: !d.lastPingAt || now - d.lastPingAt > staleMinutes * 60_000,
        visit: v ? { _id: v._id, patientCode: v.patientId?.patientCode, since: v.checkIn?.at } : null,
      };
    }),
    sos: sos.map((s) => ({ _id: s._id, nurse: s.nurseId, at: s.at, status: s.status, geo: s.geo, trail: (s.trail || []).slice(-50), visitId: s.visitId })),
  };
}

/** A nurse's route for a day (admins), oldest first. */
export async function trail(nurseId, from, to) {
  return LocationPing.find({ nurseId, at: { $gte: from, $lt: to } }).sort({ at: 1 }).select('at lat lng accuracy -_id').limit(2000).lean();
}
