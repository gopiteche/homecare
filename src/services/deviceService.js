/**
 * Staff phone registration. The first sign-in on a phone registers it; a new phone is PENDING
 * (flagged in the admin inbox) but keeps working, as the rules say: flag, never block by
 * itself. Only an administrator's BLOCK stops sign-in on that phone.
 * Patients and families are not tracked here.
 */
import { Device, DEVICE_STATUS, Session, User } from '../models/index.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { AppError } from '../utils/errors.js';
import { getRules } from '../rules/service.js';
import { notify } from './notificationService.js';

const TRACKED_ROLES = [ROLES.NURSE, ROLES.ADMIN, ROLES.DOCTOR];

/**
 * Called on every sign-in (and OTP completion). Returns the device row (or null when not tracked).
 * Throws 403 DEVICE_BLOCKED for a blocked phone.
 */
export async function registerDevice(user, device, ip) {
  if (!device?.deviceId || !TRACKED_ROLES.includes(user.role)) return null;
  const { newDeviceMode } = await getRules('security');
  const existing = await Device.findOne({ userId: user._id, deviceId: device.deviceId });
  if (existing?.status === DEVICE_STATUS.BLOCKED) {
    throw new AppError(403, 'DEVICE_BLOCKED', 'This phone has been blocked by your administrator. Contact the office.');
  }
  if (newDeviceMode === 'OFF' && !existing) return null;
  if (existing) {
    existing.lastSeenAt = new Date();
    existing.lastIp = ip;
    if (device.deviceName) existing.deviceName = device.deviceName;
    await existing.save();
    return existing;
  }
  let created;
  try {
    created = await Device.create({ userId: user._id, deviceId: device.deviceId, deviceName: device.deviceName, platform: device.platform, lastIp: ip });
  } catch (err) {
    if (err?.code === 11000) return Device.findOne({ userId: user._id, deviceId: device.deviceId }); // two sign-ins at once
    throw err;
  }
  // Tell the office (no patient data involved).
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, _id: { $ne: user._id } }).select('_id').lean();
  await Promise.all(admins.map((a) => notify(a._id, {
    type: 'DEVICE_NEW', title: 'New staff phone', body: `${[user.name?.first, user.name?.last].filter(Boolean).join(' ')} signed in on a new phone. Check it in Staff phones.`,
    data: { deviceId: String(created._id) },
  }).catch(() => {})));
  return created;
}

/** Admin decision. Blocking also signs that phone out at once. */
export async function decideDevice(id, status, { userId, note }) {
  const device = await Device.findById(id);
  if (!device) return null;
  const before = device.status;
  device.status = status;
  device.decidedBy = userId;
  device.decidedAt = new Date();
  if (note !== undefined) device.note = note;
  await device.save();
  if (status === DEVICE_STATUS.BLOCKED) {
    await Session.updateMany({ userId: device.userId, deviceId: device.deviceId, revokedAt: null }, { revokedAt: new Date(), revokedReason: 'DEVICE_BLOCKED' });
  }
  return { device, before };
}
