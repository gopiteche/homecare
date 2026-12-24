/**
 * Phone and check-in checks. Every check only raises a flag for the office to look at:
 * nothing here blocks a nurse (Rules: "flag for review; do not reject automatically").
 *
 * What the phone reports (all optional, sent by the app):
 *   { deviceId, mocked, rooted, emulator, deviceTime }
 * `mocked` comes from Android's location (isFromMockProvider), `rooted`/`emulator` from the
 * app's own native check, `deviceTime` is the phone clock when the request was made.
 */
import { Device, IntegrityFlag, User } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { notify } from './notificationService.js';

/** Flags about the phone itself: one OPEN row per nurse, phone and type, counted. */
const PHONE_LEVEL = new Set(['MOCK_GPS', 'ROOTED', 'EMULATOR', 'CLOCK_CHANGED', 'UNKNOWN_DEVICE', 'LATE_SYNC']);

export const FLAG_TEXT = {
  MOCK_GPS: 'Fake GPS app detected',
  ROOTED: 'Phone is rooted (security changed)',
  EMULATOR: 'Running on an emulator, not a phone',
  CLOCK_CHANGED: 'Phone clock is wrong',
  UNKNOWN_DEVICE: 'Phone not registered',
  OUTSIDE_GEOFENCE: 'Outside the check-in distance',
  LOW_ACCURACY: 'Location was not accurate',
  LATE_SYNC: 'Offline record sent late',
};

/** Record one flag (or count it on the open one). Returns the flag row. */
export async function raiseFlag(type, { userId, deviceId, visitId, stage, evidence = {}, now = new Date() }) {
  const phone = PHONE_LEVEL.has(type);
  const key = phone ? { userId, deviceId: deviceId || null, type, status: 'OPEN' } : { userId, visitId, stage, type };
  const row = await IntegrityFlag.findOneAndUpdate(
    key,
    {
      $setOnInsert: phone ? { firstAt: now, stage, ...(visitId ? { visitId } : {}) } : { firstAt: now, status: 'OPEN', deviceId },
      $set: { lastAt: now, evidence },
      $inc: { count: 1 },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: false },
  );
  // First time only: tell the office (counts and names only, no patient details).
  if (row.count === 1) {
    const [nurse, admins] = await Promise.all([
      User.findById(userId).select('name').lean(),
      User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE }).select('_id').lean(),
    ]);
    const who = [nurse?.name?.first, nurse?.name?.last].filter(Boolean).join(' ') || 'A nurse';
    for (const a of admins) notify(a._id, { type: 'INTEGRITY_FLAG', title: 'Check needed', body: `${who}: ${FLAG_TEXT[type]}. Open Attendance → Phone checks.`, data: { flagId: String(row._id) } }).catch(() => {});
  }
  return row;
}

/**
 * Run the phone checks for one action. `clockOffsetMs` (server − phone) can be given instead
 * of `report.deviceTime` (offline sync measures it once per batch).
 * Returns the list of flag types raised.
 */
export async function checkPhone(user, report = {}, { visitId, stage, geo, clockOffsetMs, now = new Date() } = {}) {
  const raised = [];
  const deviceId = report.deviceId;
  const base = { userId: user._id, deviceId, visitId, stage, now };
  const visits = await getRules('visits');
  if (report.mocked || geo?.mocked) raised.push(['MOCK_GPS', {}]);
  if (report.rooted) raised.push(['ROOTED', {}]);
  if (report.emulator) raised.push(['EMULATOR', {}]);
  const offset = Number.isFinite(clockOffsetMs) ? clockOffsetMs : report.deviceTime ? now - new Date(report.deviceTime) : null;
  if (Number.isFinite(offset) && Math.abs(offset) > visits.clockDriftMinutes * 60_000) {
    raised.push(['CLOCK_CHANGED', { minutesOff: Math.round(offset / 60_000) }]);
  }
  if (deviceId) {
    const { newDeviceMode } = await getRules('security');
    if (newDeviceMode !== 'OFF' && !(await Device.exists({ userId: user._id, deviceId }))) raised.push(['UNKNOWN_DEVICE', {}]);
  }
  for (const [type, evidence] of raised) await raiseFlag(type, { ...base, evidence });
  return raised.map(([t]) => t);
}

/** Office decision on a flag. */
export async function decideFlag(id, status, { userId, note }) {
  return IntegrityFlag.findOneAndUpdate(
    { _id: id },
    { $set: { status, decidedBy: userId, decidedAt: new Date(), ...(note !== undefined ? { note } : {}) } },
    { returnDocument: 'after' },
  );
}
