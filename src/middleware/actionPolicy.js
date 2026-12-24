/**
 * Admin action policy: one table that says which action each admin request needs.
 *
 * Super Admin passes everything. An Admin (adminRole ADMIN) needs the action to be in
 * Settings → Admin permissions. Website-only admin roles never get this far for clinical routes
 * (limitedAdminGuard) and keep their own website permissions.
 *
 * Any /admin route that is not in this table is refused (deny by default), and a test checks that
 * every /admin route is listed, so a new route cannot skip the check by accident.
 * Non-admin users are not affected here; their own role and patient-access checks apply.
 */
import { getRules } from '../rules/service.js';
import { adminRoleOf } from './adminAccess.js';
import { AppError, forbidden } from '../utils/errors.js';
import { ROLES } from '../utils/constants.js';

const ANY_ADMIN = null; // allowed for every admin
const WRITE = /^(POST|PUT|PATCH|DELETE)$/;
const READ = /^(GET|HEAD)$/;
const ALL = /.*/;

/** [method, path (inside /api/v1), action]. First match wins. */
export const POLICY = [
  // Patients, care plans and assignments
  [WRITE, /^\/patients\/?$/, 'patients.manage'],
  [WRITE, /^\/patients\/[^/]+(\/(consents|privacy|caregivers)(\/.*)?)?$/, 'patients.manage'],
  [WRITE, /^\/care\/(assignments|care-plans)(\/.*)?$/, 'patients.manage'],
  [WRITE, /^\/care\/(categories|services)(\/.*)?$/, 'settings.edit'],
  // Staff accounts (creating administrators also needs Super Admin, checked in the route)
  [WRITE, /^\/users(\/.*)?$/, 'staff.manage'],
  [WRITE, /^\/notifications\/broadcast$/, 'staff.manage'],
  // Scheduling
  [WRITE, /^\/visits\/?$/, 'schedule.manage'],
  [WRITE, /^\/visits\/[^/]+(\/cancel)?$/, 'schedule.manage'],
  [WRITE, /^\/consultations\/[^/]+\/payment$/, 'billing.manage'],

  // /admin: every route must match a row below
  [ALL, /^\/admin\/invoices(\/.*)?$/, 'billing.manage'],
  [READ, /^\/admin\/services\/pricing$/, 'billing.manage'],
  [READ, /^\/admin\/reports\/export$/, 'reports.export'],
  [READ, /^\/admin\/reports\/run\/[^/]+\/export$/, 'reports.export'],
  [READ, /^\/admin\/reports\/files\/[^/]+\/download$/, 'reports.export'],
  [WRITE, /^\/admin\/reports\/schedules(\/.*)?$/, 'reports.export'],
  [READ, /^\/admin\/reports(\/.*)?$/, 'reports.view'],
  [READ, /^\/admin\/attendance\/export$/, 'reports.export'],
  [READ, /^\/admin\/attendance(\/.*)?$/, 'attendance.review'],
  [READ, /^\/admin\/leaves$/, 'attendance.review'],
  [WRITE, /^\/admin\/leaves\/[^/]+$/, 'leave.approve'],
  [READ, /^\/admin\/attention$/, ANY_ADMIN],
  [READ, /^\/admin\/access$/, ANY_ADMIN],
  [READ, /^\/admin\/audit$/, 'audit.view'],
  [ALL, /^\/admin\/privacy(\/.*)?$/, 'privacy.manage'],
  [ALL, /^\/admin\/backups(\/.*)?$/, 'privacy.manage'], // running one is Super Admin only (route)
  [READ, /^\/admin\/settings$/, ANY_ADMIN],
  [WRITE, /^\/admin\/settings(\/.*)?$/, 'settings.edit'],
  [READ, /^\/admin\/rules(\/.*)?$/, ANY_ADMIN],
  [WRITE, /^\/admin\/rules\/[^/]+$/, 'rules.edit'], // restricted groups also need Super Admin (route)
  [READ, /^\/admin\/devices$/, ANY_ADMIN],
  // Scheduling setup and calendar
  [READ, /^\/admin\/(holidays|shifts)$/, ANY_ADMIN],
  [WRITE, /^\/admin\/(holidays|shifts)(\/[^/]+)?$/, 'settings.edit'],
  [READ, /^\/admin\/schedule(\/suggest)?$/, ANY_ADMIN],
  [READ, /^\/admin\/visit-needs(\/[^/]+\/suggestions)?$/, ANY_ADMIN],
  [WRITE, /^\/admin\/schedule\/generate$/, 'schedule.manage'],
  [WRITE, /^\/admin\/visit-needs\/[^/]+\/(fill|cancel)$/, 'schedule.manage'],
  // Phase 5: voice commands only propose (the confirmed call is checked on its own route)
  [WRITE, /^\/admin\/voice\/command$/, ANY_ADMIN],
  [READ, /^\/admin\/ocr\/status$/, ANY_ADMIN],
  [WRITE, /^\/admin\/ocr\/patient$/, 'patients.manage'],
  [READ, /^\/admin\/replacements$/, ANY_ADMIN],
  [WRITE, /^\/admin\/replacements\/(cover|apply)$/, 'schedule.manage'],
  [READ, /^\/admin\/health-alerts$/, ANY_ADMIN],
  [WRITE, /^\/admin\/health-alerts\/[^/]+\/acknowledge$/, ANY_ADMIN],
  [WRITE, /^\/admin\/nurses\/[^/]+\/(work|documents\/[^/]+)$/, 'staff.manage'],
  [READ, /^\/admin\/documents\/expiring$/, ANY_ADMIN],
  [WRITE, /^\/admin\/patients\/[^/]+\/(location|vital-limits)$/, 'patients.manage'],
  [WRITE, /^\/admin\/devices\/[^/]+$/, 'devices.approve'],
  // Phase 3: field work
  [READ, /^\/admin\/live-map$/, 'attendance.review'],
  [READ, /^\/admin\/nurses\/[^/]+\/trail$/, 'attendance.review'],
  [READ, /^\/admin\/sos$/, ANY_ADMIN], // safety: every admin sees and can answer an SOS
  [WRITE, /^\/admin\/sos\/[^/]+\/(acknowledge|resolve)$/, ANY_ADMIN],
  [READ, /^\/admin\/integrity-flags$/, 'attendance.review'],
  [WRITE, /^\/admin\/integrity-flags\/[^/]+$/, 'attendance.approve'],
  [WRITE, /^\/admin\/attendance\/(corrections\/[^/]+|day\/review|close)$/, 'attendance.approve'],
  [READ, /^\/admin\/kits(\/.*)?$/, ANY_ADMIN],
  [WRITE, /^\/admin\/kits(\/.*)?$/, 'kits.manage'],
  // Phase 4: leave and payroll
  [READ, /^\/admin\/leave-types$/, ANY_ADMIN],
  [WRITE, /^\/admin\/leave-types(\/[^/]+)?$/, 'rules.edit'],
  [READ, /^\/admin\/leave-balances$/, 'attendance.review'],
  [WRITE, /^\/admin\/leave-balances\/adjust$/, 'leave.approve'],
  [WRITE, /^\/admin\/payroll\/runs\/[^/]+\/(approve|reopen|lock)$/, 'payroll.approve'], // Super Admin only
  [READ, /^\/admin\/payroll(\/.*)?$/, 'payroll.view'],
  [WRITE, /^\/admin\/payroll(\/.*)?$/, 'payroll.manage'],
];

/** Website admin modules have their own permission system (adminAccess.js). */
const WEBSITE_ADMIN = /^\/admin\/website(-requests|-content)?(\/|$)/;

export function matchPolicy(method, path) {
  for (const [m, rx, action] of POLICY) if (m.test(method) && rx.test(path)) return { action };
  return null;
}

/** Actions the user holds: every action for Super Admin, Settings → permissions for Admin. */
export async function actionsOf(user) {
  const role = adminRoleOf(user);
  if (role === 'SUPER_ADMIN') return '*';
  if (role !== 'ADMIN') return [];
  const { ADMIN } = await getRules('permissions');
  return ADMIN;
}

export async function hasAction(user, action) {
  const actions = await actionsOf(user);
  return actions === '*' || actions.includes(action);
}

export async function actionGuard(req, _res, next) {
  try {
    if (req.user?.role !== ROLES.ADMIN || WEBSITE_ADMIN.test(req.path)) return next();
    const role = adminRoleOf(req.user);
    if (role !== 'SUPER_ADMIN' && role !== 'ADMIN') return next(); // limited roles: limitedAdminGuard
    const hit = matchPolicy(req.method, req.path);
    if (!hit) {
      if (req.path.startsWith('/admin')) return next(forbidden('This admin action is not configured'));
      return next();
    }
    if (hit.action === ANY_ADMIN || role === 'SUPER_ADMIN') return next();
    if (await hasAction(req.user, hit.action)) return next();
    return next(new AppError(403, 'ACTION_NOT_ALLOWED', 'Your admin permissions do not include this action. Ask the Super Admin.'));
  } catch (err) {
    return next(err);
  }
}
