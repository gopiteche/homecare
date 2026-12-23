/**
 * Admin: operational rules (Settings), the admin's own permissions, and staff phones.
 * Mounted at /admin before the main admin router. Access per request is decided by
 * middleware/actionPolicy.js; restricted rule groups also need Super Admin (checked here).
 */
import { Router } from 'express';
import { z } from 'zod';
import { Device, DEVICE_STATUS, RuleVersion } from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, validate } from '../middleware/common.js';
import { adminRoleOf } from '../middleware/adminAccess.js';
import { actionsOf } from '../middleware/actionPolicy.js';
import { RULE_GROUPS, describeGroups } from '../rules/registry.js';
import { getAllRules, getRules, updateRules } from '../rules/service.js';
import { decideDevice } from '../services/deviceService.js';
import { audit } from '../services/auditService.js';
import { ROLES } from '../utils/constants.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';

const router = Router();
router.use(requireRole(ROLES.ADMIN));

const groupParam = z.object({ group: z.enum(Object.keys(RULE_GROUPS)) });
const isSuper = (user) => adminRoleOf(user) === 'SUPER_ADMIN';

async function canEditGroup(user, group) {
  if (RULE_GROUPS[group].editBy === 'SUPER_ADMIN') return isSuper(user);
  const actions = await actionsOf(user);
  return actions === '*' || actions.includes('rules.edit');
}

/** What the signed-in admin may do (the admin panel hides what is not allowed). */
router.get('/access', async (req, res) => {
  const actions = await actionsOf(req.user);
  res.json({ adminRole: adminRoleOf(req.user), actions: actions === '*' ? ['*'] : actions });
});

/** Every rule group: field descriptions, current values and versions, and whether I may edit. */
router.get('/rules', async (req, res) => {
  const values = await getAllRules();
  const groups = describeGroups();
  const canEdit = {};
  for (const g of groups) canEdit[g.key] = await canEditGroup(req.user, g.key);
  res.json({ groups, values, canEdit });
});

router.get('/rules/:group/history', validate({ params: groupParam }), async (req, res) => {
  const data = await RuleVersion.find({ group: req.params.group }).sort({ version: -1 }).limit(50).populate('changedBy', 'name').lean();
  res.json({ data: data.map((v) => ({ version: v.version, value: v.value, changedBy: v.changedBy?.name, note: v.note, at: v.createdAt })) });
});

router.put(
  '/rules/:group',
  validate({ params: groupParam, body: z.object({ values: z.record(z.string(), z.unknown()), expectedVersion: z.number().int().min(0).optional(), note: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const { group } = req.params;
    if (!(await canEditGroup(req.user, group))) {
      throw forbidden(RULE_GROUPS[group].editBy === 'SUPER_ADMIN' ? 'Only the Super Admin can change these rules' : 'Your admin permissions do not include editing rules');
    }
    const { rules, changed } = await updateRules(group, req.body.values, { userId: req.user._id, note: req.body.note, expectedVersion: req.body.expectedVersion });
    if (changed.length) {
      await audit(req, 'RULES_UPDATE', 'RuleSet', undefined, Object.fromEntries(changed.map((c) => [`${group}.${c.field}`, { from: c.from, to: c.to }])), { group, version: rules._version });
    }
    res.json({ group, rules, changed: changed.map((c) => c.field) });
  },
);

/* ------------------------------------------------------------------ staff phones */

router.get('/devices', validate({ query: z.object({ status: z.enum(Object.values(DEVICE_STATUS)).optional() }) }), async (req, res) => {
  const filter = req.query.status ? { status: req.query.status } : {};
  const data = await Device.find(filter).sort({ status: 1, lastSeenAt: -1 }).limit(500).populate('userId', 'name role employeeId').populate('decidedBy', 'name').lean();
  const { newDeviceMode } = await getRules('security');
  res.json({
    mode: newDeviceMode,
    data: data.map((d) => ({
      _id: d._id, status: d.status, deviceName: d.deviceName, platform: d.platform, firstSeenAt: d.firstSeenAt, lastSeenAt: d.lastSeenAt,
      user: d.userId ? { _id: d.userId._id, name: d.userId.name, role: d.userId.role, employeeId: d.userId.employeeId } : null,
      decidedBy: d.decidedBy?.name, decidedAt: d.decidedAt, note: d.note,
    })),
  });
});

router.patch(
  '/devices/:id',
  validate({ params: idParam, body: z.object({ status: z.enum(Object.values(DEVICE_STATUS)), note: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const target = await Device.findById(req.params.id).select('userId');
    if (!target) throw notFound('Phone not found');
    if (String(target.userId) === String(req.user._id) && req.body.status === DEVICE_STATUS.BLOCKED) throw badRequest('You cannot block your own phone');
    const result = await decideDevice(req.params.id, req.body.status, { userId: req.user._id, note: req.body.note });
    await audit(req, 'DEVICE_DECISION', 'Device', result.device._id, { status: { from: result.before, to: result.device.status } });
    res.json({ device: result.device });
  },
);

export default router;
