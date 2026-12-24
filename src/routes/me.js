import { Router } from 'express';
import { z } from 'zod';
import { applyAvailability, availabilityBody } from '../services/availabilityService.js';
import { Device, Setting, User } from '../models/index.js';
import { getRules } from '../rules/service.js';
import { requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/common.js';
import { audit, diff } from '../services/auditService.js';
import { isOnline } from '../services/realtime.js';
import { ROLES } from '../utils/constants.js';
import { buildIceServers } from '../services/turnService.js';

const router = Router();

router.get('/', async (req, res) => {
  res.json({ user: req.user.toSafeJSON() });
});

/**
 * Settings the staff app needs: app-lock rules and this phone's approval status.
 * The phone sends its deviceId as a query parameter.
 */
router.get('/app-config', validate({ query: z.object({ deviceId: z.string().max(128).optional() }) }), async (req, res) => {
  const [security, visits, phone] = await Promise.all([getRules('security'), getRules('visits'), Setting.findOne({ key: 'supportPhone' }).lean()]);
  const device = req.query.deviceId ? await Device.findOne({ userId: req.user._id, deviceId: req.query.deviceId }).select('status').lean() : null;
  res.json({
    appLockMinutes: security.appLockMinutes,
    pinRequired: security.pinRequired,
    checkInRadiusMeters: visits.checkInRadiusMeters,
    selfieAtCheckIn: visits.selfieAtCheckIn,
    outsideRadiusMode: visits.outsideRadiusMode,
    officePhone: typeof phone?.value === 'string' && phone.value.trim() ? phone.value.trim() : null, // Settings → support phone (for SOS)
    device: device ? { status: device.status } : null,
    language: req.user.preferredLanguage || 'en',
  });
});

/**
 * Self-service profile edits are limited to non-identity fields.
 * Role, status, email/mobile, registration numbers and verification are admin-only.
 */
router.patch(
  '/',
  validate({
    body: z
      .object({
        name: z.object({ first: z.string().min(1).max(80), last: z.string().max(80).optional() }).optional(),
        gender: z.string().max(30).optional(),
        languages: z.array(z.string().max(40)).max(10).optional(),
        mfaEnabled: z.boolean().optional(),
        preferredLanguage: z.enum(['en', 'ta']).optional(),
      })
      .strict(),
  }),
  async (req, res) => {
    const before = { name: req.user.name, gender: req.user.gender, mfaEnabled: req.user.mfaEnabled, preferredLanguage: req.user.preferredLanguage };
    const { languages, ...rest } = req.body;
    Object.assign(req.user, rest);
    if (languages && req.user.professional) req.user.professional.languages = languages;
    await req.user.save();
    await audit(req, 'PROFILE_UPDATE', 'User', req.user._id, diff(before, rest));
    res.json({ user: req.user.toSafeJSON() });
  },
);

router.put(
  '/push-token',
  validate({ body: z.object({ token: z.string().min(10).max(4096), platform: z.enum(['ios', 'android']), deviceId: z.string().max(128) }) }),
  async (req, res) => {
    const { token, platform, deviceId } = req.body;
    // A device token belongs to exactly one user: remove it from anyone else (shared tablets).
    await User.updateMany({ 'pushTokens.token': token }, { $pull: { pushTokens: { token } } });
    await User.updateOne({ _id: req.user._id }, { $pull: { pushTokens: { deviceId } } });
    await User.updateOne({ _id: req.user._id }, { $push: { pushTokens: { token, platform, deviceId, updatedAt: new Date() } } });
    res.status(204).end();
  },
);

router.put(
  '/availability',
  requireRole(ROLES.DOCTOR),
  validate({ body: availabilityBody }),
  async (req, res) => {
    const out = await applyAvailability(req.user, req.body);
    await audit(req, 'AVAILABILITY_UPDATE', 'User', req.user._id, req.body.acceptingConsultations !== undefined ? { acceptingConsultations: { to: req.body.acceptingConsultations } } : undefined, { weekly: req.body.weekly?.length, timeOff: req.body.timeOff?.length });
    res.json({ ...out, online: isOnline(req.user._id) });
  },
);

/** Doctor's public consultation profile (fee is set by the clinic). */
router.put(
  '/consult-profile',
  requireRole(ROLES.DOCTOR),
  validate({ body: z.object({ bio: z.string().max(600).optional(), languages: z.array(z.string().trim().min(1).max(40)).max(10).optional() }).strict() }),
  async (req, res) => {
    req.user.professional = { ...(req.user.professional?.toObject?.() || {}), ...req.body };
    await req.user.save();
    await audit(req, 'CONSULT_PROFILE_UPDATE', 'User', req.user._id);
    res.json({ user: req.user.toSafeJSON() });
  },
);

/** Short-lived ICE servers (STUN + TURN credentials) for clinical users only. */
router.get('/ice-servers', requireRole(ROLES.NURSE, ROLES.DOCTOR), (req, res) => {
  res.json(buildIceServers(req.user._id));
});

export default router;
