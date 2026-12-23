/**
 * Admin sub-roles for the website operations team.
 *
 * Every admin account has role ADMIN. `adminRole` narrows what it may do:
 *   SUPER_ADMIN (or unset)  everything, including the admin team
 *   ADMIN                   everything except managing the admin team
 *   BOOKING_COORDINATOR     website bookings & enquiries, nurse assignment
 *   NURSE_MANAGER           nurse website profiles, nurse assignment, read bookings, job applications
 *   CONTENT_MANAGER         website content, testimonials, images, cities & localities, service pages
 *
 * Limited roles are kept out of the clinical system: `limitedAdminGuard` (mounted right after
 * requireAuth) only lets them reach their own profile, notifications and the website modules.
 * This matters because many clinical routes trust `role === ADMIN` directly.
 */
import { ROLES } from '../utils/constants.js';
import { forbidden, unauthorized } from '../utils/errors.js';

export const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'BOOKING_COORDINATOR', 'NURSE_MANAGER', 'CONTENT_MANAGER'];
export const LIMITED_ADMIN_ROLES = ['BOOKING_COORDINATOR', 'NURSE_MANAGER', 'CONTENT_MANAGER'];

export const PERMISSIONS = {
  SUPER_ADMIN: ['dashboard', 'bookings', 'bookings.view', 'bookings.assign', 'nurses', 'locations', 'pricing', 'content', 'careers', 'team'],
  ADMIN: ['dashboard', 'bookings', 'bookings.view', 'bookings.assign', 'nurses', 'locations', 'pricing', 'content', 'careers'],
  BOOKING_COORDINATOR: ['dashboard', 'bookings', 'bookings.view', 'bookings.assign'],
  NURSE_MANAGER: ['dashboard', 'bookings.view', 'bookings.assign', 'nurses', 'careers'],
  CONTENT_MANAGER: ['dashboard', 'content', 'locations'],
};

export const adminRoleOf = (user) => (user?.role === ROLES.ADMIN ? user.adminRole || 'SUPER_ADMIN' : null);
export const isLimitedAdmin = (user) => LIMITED_ADMIN_ROLES.includes(adminRoleOf(user));
export const can = (user, perm) => !!adminRoleOf(user) && PERMISSIONS[adminRoleOf(user)].includes(perm);
export const permissionsOf = (user) => PERMISSIONS[adminRoleOf(user)] || [];

/** Passes when the admin holds any of the permissions. */
export const requirePermission = (...perms) => (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  if (!perms.some((p) => can(req.user, p))) return next(forbidden('Your admin role does not include this action'));
  next();
};

/** Any admin account (used for read-only lookups every website role needs, e.g. city list). */
export const anyAdmin = (req, _res, next) => (adminRoleOf(req.user) ? next() : next(req.user ? forbidden() : unauthorized()));

const LIMITED_ALLOWED = [/^\/me(\/|$)/, /^\/notifications(\/|$)/, /^\/admin\/website(-requests|-content)?(\/|$)/];

export function limitedAdminGuard(req, _res, next) {
  if (!isLimitedAdmin(req.user)) return next();
  if (LIMITED_ALLOWED.some((rx) => rx.test(req.path))) return next();
  next(forbidden('Your admin role does not include this area'));
}
