/**
 * Family accounts on the CareNest website: a family signs in with the mobile number they booked
 * with (one-time code by SMS) and sees every request made with that number.
 *
 *   POST   /public/account/otp                          { phone }            → { challengeId }
 *   POST   /public/account/session                      { challengeId, code } → httpOnly session cookie
 *   DELETE /public/account/session
 *   GET    /public/account/me                           { signedIn: false } without a session
 *   GET    /public/account/requests                     list
 *   GET    /public/account/requests/:reference          detail, timeline, payments
 *   POST   /public/account/requests/:reference/cancel        { reason }
 *   POST   /public/account/requests/:reference/reschedule    { startDate, preferredTime?, note? }
 *   POST   /public/account/requests/:reference/payments      → provider order
 *   POST   /public/account/payments/verify              Razorpay checkout signature
 *   POST   /public/account/payments/:orderId/test       development-only simulated checkout
 *   POST   /public/payments/razorpay/webhook            signed provider webhook
 *
 * The session is a short-lived JWT in an httpOnly, SameSite=Strict cookie scoped to
 * /api/v1/public/account (the website proxies that path on its own origin). Mutations require a
 * JSON body, which a cross-site form cannot send without a CORS preflight.
 *
 * The mobile app sends { client: "app" } when verifying the code and gets the same JWT in the
 * response body instead of a cookie; it keeps it in the device keychain and sends it as
 * "Authorization: Bearer". Only tokens with the family audience are accepted here, so a staff
 * access token cannot open a family account (or the other way round).
 */
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env, isProd, isTest } from '../config/env.js';
import { logger } from '../config/logger.js';
import { User, WebsitePayment, WebsiteRequest } from '../models/index.js';
import { validate } from '../middleware/common.js';
import { issueOtp, verifyOtp } from '../services/otpService.js';
import { notify } from '../services/notificationService.js';
import { emitToRole } from '../services/realtime.js';
import { label, STATUS_PUBLIC_MESSAGE, transitionError } from '../services/bookingStatus.js';
import { alertStaff, notifyCustomer } from '../services/websiteNotifications.js';
import { completeTestPayment, createOrder, handleWebhook, outstanding, publicPaymentConfig, verifyCheckout } from '../services/paymentService.js';
import { istToday, mobile, publicNurseName } from './public.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { AppError, badRequest, notFound } from '../utils/errors.js';

const router = Router();
const COOKIE = 'cn_family';
const COOKIE_PATH = '/api/v1/public/account';
const AUDIENCE = 'carenest-family';

const limit = (windowMs, max, message) =>
  rateLimit({ windowMs, limit: isTest ? 10_000 : max, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: { code: 'TOO_MANY_REQUESTS', message } } });
const otpLimiter = limit(15 * 60 * 1000, 6, 'Too many code requests from this network. Please try again later.');
const verifyLimiter = limit(15 * 60 * 1000, 20, 'Too many attempts. Please try again later.');

const maskPhone = (p) => `${p.slice(0, 2)}••••••${p.slice(-2)}`;

function readBearer(req) {
  const h = req.get('authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() || undefined : undefined;
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/** Requires a valid family session; sets req.familyPhone (10 digits). */
function requireFamily(req, _res, next) {
  const token = readCookie(req) || readBearer(req);
  if (!token) return next(new AppError(401, 'UNAUTHORIZED', 'Please sign in with your mobile number.'));
  try {
    const claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { audience: AUDIENCE, issuer: env.JWT_ISSUER, algorithms: ['HS256'] });
    req.familyPhone = claims.sub;
    return next();
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Your session has ended. Please sign in again.'));
  }
}

async function ownRequest(req) {
  const r = await WebsiteRequest.findOne({ reference: String(req.params.reference).toUpperCase(), 'contact.phone': req.familyPhone });
  if (!r) throw notFound('We could not find this request in your account.');
  return r;
}

async function alertCoordinators(r, title, body) {
  try {
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, adminRole: { $nin: ['CONTENT_MANAGER'] } }).select('_id');
    await Promise.all(admins.map((a) => notify(a._id, { type: 'WEBSITE_REQUEST', title, body, data: { websiteRequestId: String(r._id) } })));
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: r._id, reference: r.reference, type: r.type, title, body });
  } catch (err) {
    logger.error({ err }, 'Coordinator alert failed');
  }
  await alertStaff(r, title); // the family's free-text reason stays in the portal
}

// Only system-written notes meant for the family appear in their timeline; coordinators' notes stay internal.
const FAMILY_NOTE = /^(Online payment|Payment requested|Payment request withdrawn|You |Your |Schedule updated)/;
const NURSE_VISIBLE = ['NURSE_ASSIGNED', 'SERVICE_STARTED', 'COMPLETED'];
// The family may cancel directly until a coordinator has confirmed; after that a coordinator handles it.
const SELF_CANCEL = ['PENDING_REVIEW', 'CONTACTED', 'ASSESSMENT_REQUIRED', 'AWAITING_CONFIRMATION', 'NEW'];
const CHANGEABLE = ['PENDING_REVIEW', 'CONTACTED', 'ASSESSMENT_REQUIRED', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'NURSE_ASSIGNED'];

function summary(r) {
  return {
    reference: r.reference,
    type: r.type,
    status: r.status,
    statusLabel: label(r.status),
    serviceName: r.serviceName,
    packageName: r.packageName,
    city: r.location?.city,
    area: r.location?.area,
    startDate: r.schedule?.startDate,
    estimateTotal: r.pricing?.isCustomQuote ? null : r.pricing?.total,
    isCustomQuote: !!r.pricing?.isCustomQuote,
    amountDue: outstanding(r),
    createdAt: r.createdAt,
  };
}

/* ------------------------------------------------------------------ sign in */

router.post('/public/account/otp', otpLimiter, validate({ body: z.object({ phone: mobile }) }), async (req, res) => {
  // Same answer whether or not the number has bookings, so the endpoint cannot be used to learn who booked.
  const { challengeId, expiresIn, devCode } = await issueOtp({ target: `+91${req.body.phone}`, channel: 'SMS', purpose: 'WEBSITE_ACCOUNT', meta: { phone: req.body.phone } });
  res.json({ challengeId, expiresIn, devCode, phone: maskPhone(req.body.phone) });
});

router.post(
  '/public/account/session',
  verifyLimiter,
  validate({ body: z.object({ challengeId: z.string().min(10).max(64), code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'), client: z.enum(['app']).optional() }) }),
  async (req, res) => {
    const otp = await verifyOtp({ challengeId: req.body.challengeId, code: req.body.code, purpose: 'WEBSITE_ACCOUNT' });
    const phone = otp.meta?.phone;
    if (!phone) throw badRequest('Invalid or expired code');
    const hours = env.FAMILY_SESSION_HOURS;
    const token = jwt.sign({ typ: 'family' }, env.JWT_ACCESS_SECRET, { subject: phone, audience: AUDIENCE, issuer: env.JWT_ISSUER, expiresIn: `${hours}h`, algorithm: 'HS256' });
    const expiresAt = new Date(Date.now() + hours * 3600_000);
    // Mobile app: token in the body (kept in the keychain), no cookie
    if (req.body.client === 'app') return res.json({ phone: maskPhone(phone), expiresAt, token });
    res.cookie(COOKIE, token, { httpOnly: true, secure: isProd, sameSite: 'strict', path: COOKIE_PATH, maxAge: hours * 3600_000 });
    res.json({ phone: maskPhone(phone), expiresAt });
  },
);

router.delete('/public/account/session', (_req, res) => {
  res.clearCookie(COOKIE, { path: COOKIE_PATH });
  res.status(204).end();
});

/* ------------------------------------------------------------------ account */

// Answers 200 either way so the website can check for a session without a console error.
router.get('/public/account/me', (req, res, next) => requireFamily(req, res, (err) => (err ? res.json({ signedIn: false }) : next())), async (req, res) => {
  const latest = await WebsiteRequest.findOne({ 'contact.phone': req.familyPhone }).sort({ createdAt: -1 }).select('contact.name');
  res.json({ signedIn: true, phone: maskPhone(req.familyPhone), name: latest?.contact?.name || null, payments: publicPaymentConfig() });
});

router.get('/public/account/requests', requireFamily, async (req, res) => {
  const list = await WebsiteRequest.find({ 'contact.phone': req.familyPhone }).sort({ createdAt: -1 }).limit(100);
  res.json({ data: list.map(summary) });
});

router.get('/public/account/requests/:reference', requireFamily, async (req, res) => {
  const r = await ownRequest(req);
  await r.populate([{ path: 'nurseId', select: 'name.first name.last publicProfile.displayName publicProfile.qualification publicProfile.languages' }, { path: 'cityId', select: 'slug' }]);
  const payments = await WebsitePayment.find({ websiteRequestId: r._id, status: 'PAID' }).sort({ paidAt: -1 }).select('amount receiptNo paidAt method');
  const open = (kind) => r.customerRequests?.find((c) => c.kind === kind && c.status === 'OPEN');
  res.json({
    request: {
      ...summary(r),
      statusMessage: STATUS_PUBLIC_MESSAGE[r.status],
      units: r.units,
      durationType: r.durationType,
      endDate: r.schedule?.endDate,
      preferredTime: r.schedule?.preferredTime,
      address: r.location?.address,
      pincode: r.location?.pincode,
      // The family's own entries – shown back to them only after they have proved they own the number
      patient: r.type === 'BOOKING' ? { name: r.patient?.name, age: r.patient?.age, gender: r.patient?.gender } : undefined,
      contact: { name: r.contact?.name, email: r.contact?.email, preferredContact: r.contact?.preferredContact },
      pricing: r.pricing?.computedAt ? { isCustomQuote: r.pricing.isCustomQuote, lines: r.pricing.lines, total: r.pricing.total, conditions: r.pricing.conditions } : undefined,
      nurse: r.nurseId && NURSE_VISIBLE.includes(r.status)
        ? { name: publicNurseName(r.nurseId), qualification: r.nurseId.publicProfile?.qualification, languages: r.nurseId.publicProfile?.languages || [] }
        : null,
      timeline: r.history.map((h) => ({ status: h.status, label: label(h.status), at: h.at, ...(FAMILY_NOTE.test(h.note || '') ? { note: h.note } : {}) })),
      payment: r.payment?.status && r.payment.status !== 'NONE'
        ? { status: r.payment.status, amountDue: r.payment.amountDue || 0, amountPaid: r.payment.amountPaid || 0, purpose: r.payment.purpose, note: r.payment.note }
        : null,
      receipts: payments.map((p) => ({ amount: p.amount, receiptNo: p.receiptNo, paidAt: p.paidAt, method: p.method })),
      can: {
        cancel: r.type === 'BOOKING' ? CHANGEABLE.includes(r.status) && !open('CANCEL') : r.status === 'NEW',
        cancelDirect: SELF_CANCEL.includes(r.status) && !(r.payment?.amountPaid > 0),
        reschedule: r.type === 'BOOKING' && CHANGEABLE.includes(r.status) && !open('RESCHEDULE'),
        pay: outstanding(r) > 0 && publicPaymentConfig().provider !== 'none',
        rebook: r.type === 'BOOKING',
      },
      openRequests: (r.customerRequests || []).filter((c) => c.status === 'OPEN').map((c) => ({ kind: c.kind, startDate: c.startDate, preferredTime: c.preferredTime, at: c.at })),
      rebook: r.type === 'BOOKING' ? { service: r.serviceId ? String(r.serviceId) : undefined, package: r.packageId ? String(r.packageId) : undefined, city: r.cityId?.slug } : undefined,
    },
  });
});

const text = (max) => z.string().trim().max(max);

router.post('/public/account/requests/:reference/cancel', requireFamily, validate({ body: z.object({ reason: text(300).min(3, 'Tell us briefly why') }) }), async (req, res) => {
  const r = await ownRequest(req);
  const reason = req.body.reason;
  const direct = SELF_CANCEL.includes(r.status) && !(r.payment?.amountPaid > 0);
  if (r.type !== 'BOOKING') {
    if (r.status !== 'NEW') throw badRequest('This enquiry is already being handled.');
    r.status = 'CLOSED';
    r.history.push({ status: 'CLOSED', from: 'NEW', note: 'You withdrew this enquiry', reason });
  } else if (direct) {
    const err = transitionError('BOOKING', r.status, 'CANCELLED', { reason });
    if (err) throw badRequest(err);
    r.history.push({ status: 'CANCELLED', from: r.status, note: 'You cancelled this request', reason });
    r.status = 'CANCELLED';
    r.cancelReason = `Cancelled by the family: ${reason}`;
    if (r.payment?.status === 'DUE') r.payment.status = 'NONE';
  } else {
    if (!CHANGEABLE.includes(r.status)) throw badRequest('This booking can no longer be cancelled online. Please call us.');
    if (r.customerRequests.some((c) => c.kind === 'CANCEL' && c.status === 'OPEN')) throw badRequest('You have already asked to cancel. Your coordinator will call you.');
    r.customerRequests.push({ kind: 'CANCEL', note: reason });
    r.history.push({ status: r.status, note: 'You asked to cancel – a coordinator will call you', reason });
  }
  await r.save();
  await alertCoordinators(r, direct ? 'Booking cancelled by the family' : 'Family asked to cancel', `${r.reference} · ${reason}`);
  if (direct && r.type === 'BOOKING') notifyCustomer(r, 'booking_status');
  res.json({ status: r.status, statusLabel: label(r.status), requested: !direct });
});

router.post(
  '/public/account/requests/:reference/reschedule',
  requireFamily,
  validate({ body: z.object({ startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date'), preferredTime: text(40).optional(), note: text(300).optional() }) }),
  async (req, res) => {
    const r = await ownRequest(req);
    if (r.type !== 'BOOKING' || !CHANGEABLE.includes(r.status)) throw badRequest('This booking can no longer be changed online. Please call us.');
    if (r.customerRequests.some((c) => c.kind === 'RESCHEDULE' && c.status === 'OPEN')) throw badRequest('You already have a date change waiting for your coordinator.');
    const { startDate, preferredTime, note } = req.body;
    const today = istToday();
    const max = new Date(Date.now() + 180 * 86400_000).toISOString().slice(0, 10);
    if (startDate < today || startDate > max) throw badRequest('Validation failed', [{ path: 'startDate', message: 'Choose a date between today and 6 months from now' }]);
    r.customerRequests.push({ kind: 'RESCHEDULE', startDate, preferredTime, note });
    r.history.push({ status: r.status, note: `You asked to change the start to ${startDate}${preferredTime ? ` (${preferredTime})` : ''}` });
    await r.save();
    await alertCoordinators(r, 'Family asked to change the date', `${r.reference} · new start ${startDate}${preferredTime ? ` ${preferredTime}` : ''}`);
    res.json({ requested: true });
  },
);

/* ------------------------------------------------------------------ payments */

router.post('/public/account/requests/:reference/payments', requireFamily, async (req, res) => {
  const r = await ownRequest(req);
  const p = await createOrder(r);
  res.status(201).json({ order: { orderId: p.orderId, amount: p.amount, currency: 'INR', reference: r.reference, name: r.contact?.name }, config: publicPaymentConfig() });
});

router.post(
  '/public/account/payments/verify',
  requireFamily,
  validate({ body: z.object({ orderId: z.string().max(64), paymentId: z.string().max(64), signature: z.string().max(256) }) }),
  async (req, res) => {
    const own = await WebsitePayment.findOne({ orderId: req.body.orderId }).populate('websiteRequestId', 'contact.phone');
    if (!own || own.websiteRequestId?.contact?.phone !== req.familyPhone) throw notFound('Unknown payment');
    const p = await verifyCheckout(req.body);
    res.json({ status: p.status, receiptNo: p.receiptNo, amount: p.amount });
  },
);

router.post('/public/account/payments/:orderId/test', requireFamily, validate({ body: z.object({ outcome: z.enum(['success', 'fail']) }) }), async (req, res) => {
  const own = await WebsitePayment.findOne({ orderId: req.params.orderId }).populate('websiteRequestId', 'contact.phone');
  if (!own || own.websiteRequestId?.contact?.phone !== req.familyPhone) throw notFound('Unknown payment');
  const p = await completeTestPayment(req.params.orderId, req.body.outcome);
  res.json({ status: p.status, receiptNo: p.receiptNo, amount: p.amount });
});

router.post('/public/payments/razorpay/webhook', async (req, res) => {
  res.json(await handleWebhook(req.rawBody, req.get('x-razorpay-signature')));
});

export default router;
