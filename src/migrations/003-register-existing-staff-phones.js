import { Device, Session, User } from '../models/index.js';
import { ROLES } from '../utils/constants.js';

/**
 * Phones staff already use (from current sign-in sessions) are registered as APPROVED, so
 * turning on phone approval does not flag every existing nurse at once.
 */
export default {
  id: '003-register-existing-staff-phones',
  description: 'Register phones that staff already sign in on as approved',
  async up() {
    const staff = await User.find({ role: { $in: [ROLES.NURSE, ROLES.ADMIN, ROLES.DOCTOR] } }).select('_id').lean();
    const ids = staff.map((u) => u._id);
    const sessions = await Session.find({ userId: { $in: ids }, deviceId: { $nin: [null, ''] }, revokedAt: null }).select('userId deviceId deviceName platform createdAt lastUsedAt').lean();
    let added = 0;
    for (const s of sessions) {
      const r = await Device.updateOne(
        { userId: s.userId, deviceId: s.deviceId },
        { $setOnInsert: { deviceName: s.deviceName, platform: ['ios', 'android', 'web'].includes(s.platform) ? s.platform : undefined, status: 'APPROVED', firstSeenAt: s.createdAt, lastSeenAt: s.lastUsedAt || s.createdAt, decidedAt: new Date(), note: 'In use before phone approval started' } },
        { upsert: true },
      );
      added += r.upsertedCount;
    }
    return { added };
  },
};
