/**
 * Online payments for website bookings.
 *
 *   razorpay – orders created through the Razorpay Orders API; a payment counts only after the
 *              checkout signature (HMAC of order_id|payment_id with the key secret) or a signed
 *              webhook has been verified here. Card/UPI details never touch our servers.
 *   test     – development only (refused in staging/production): a simulated checkout so the whole
 *              flow can be built and tested without a Razorpay account.
 *   none     – online payment is switched off; families pay the coordinator directly.
 */
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { User, WebsitePayment, WebsiteRequest, nextSequence } from '../models/index.js';
import { notify } from './notificationService.js';
import { notifyCustomer } from './websiteNotifications.js';
import { badRequest, unavailable } from '../utils/errors.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';

export const paymentsEnabled = () => env.PAYMENT_PROVIDER !== 'none';
export const publicPaymentConfig = () => ({
  provider: env.PAYMENT_PROVIDER,
  keyId: env.PAYMENT_PROVIDER === 'razorpay' ? env.RAZORPAY_KEY_ID : undefined, // the key id is public by design
});

const hmacHex = (secret, value) => crypto.createHmac('sha256', secret).update(value).digest('hex');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Amount still payable online for a request (whole rupees), or 0. */
export function outstanding(r) {
  if (!r.payment || r.payment.status !== 'DUE') return 0;
  return Math.max(0, Math.round((r.payment.amountDue || 0) - (r.payment.amountPaid || 0)));
}

async function razorpayOrder({ amount, receipt, notes }) {
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
    },
    body: JSON.stringify({ amount: amount * 100, currency: 'INR', receipt, notes }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    logger.error({ status: res.status }, 'Razorpay order creation failed');
    throw unavailable('Online payment is not available right now. Please try again shortly or pay your coordinator.', 'PAYMENT_UNAVAILABLE');
  }
  return (await res.json()).id;
}

/** Create a provider order for everything still due on the request. */
export async function createOrder(r) {
  if (!paymentsEnabled()) throw unavailable('Online payment is not switched on. Please pay your coordinator.', 'PAYMENT_UNAVAILABLE');
  const amount = outstanding(r);
  if (!amount) throw badRequest('There is nothing to pay for this booking right now.');
  // Reuse an unpaid order for the same amount so a double click does not create two orders.
  const open = await WebsitePayment.findOne({ websiteRequestId: r._id, status: 'CREATED', amount, createdAt: { $gt: new Date(Date.now() - 30 * 60_000) } });
  if (open) return open;
  const orderId =
    env.PAYMENT_PROVIDER === 'razorpay'
      ? await razorpayOrder({ amount, receipt: r.reference, notes: { reference: r.reference } })
      : `test_order_${crypto.randomBytes(9).toString('base64url')}`;
  return WebsitePayment.create({ websiteRequestId: r._id, reference: r.reference, amount, provider: env.PAYMENT_PROVIDER, orderId });
}

/** Mark a payment paid (idempotent) and update the booking. */
export async function markPaid(payment, { paymentId, method } = {}) {
  const claimed = await WebsitePayment.findOneAndUpdate(
    { _id: payment._id, status: { $ne: 'PAID' } },
    { status: 'PAID', paymentId, method, paidAt: new Date() },
    { returnDocument: 'after' },
  );
  if (!claimed) return WebsitePayment.findById(payment._id); // already recorded (webhook and checkout both arrived)
  // Numbered only once actually paid, so receipt numbers have no gaps from abandoned orders.
  claimed.receiptNo = await nextSequence('website_receipt', `CN-${new Date().getFullYear()}-`, 6);
  await claimed.save();

  const r = await WebsiteRequest.findById(claimed.websiteRequestId);
  const paid = (r.payment?.amountPaid || 0) + claimed.amount;
  const fullyPaid = paid >= (r.payment?.amountDue || 0);
  r.payment.amountPaid = paid;
  if (fullyPaid) {
    r.payment.status = 'PAID';
    r.payment.paidAt = new Date();
  }
  r.history.push({ status: r.status, note: `Online payment received: ₹${claimed.amount.toLocaleString('en-IN')} (receipt ${claimed.receiptNo})` });
  await r.save();

  const amount = `₹${claimed.amount.toLocaleString('en-IN')}`;
  notifyCustomer(r, 'payment_received', { amount, receiptNo: claimed.receiptNo });
  const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, adminRole: { $nin: ['CONTENT_MANAGER', 'NURSE_MANAGER'] } }).select('_id');
  await Promise.all(
    admins.map((a) => notify(a._id, { type: 'WEBSITE_REQUEST', title: 'Payment received', body: `${r.reference} · ${amount} · ${claimed.receiptNo}`, data: { websiteRequestId: String(r._id) } })),
  ).catch((err) => logger.error({ err }, 'Payment admin alert failed'));
  return claimed;
}

/** Razorpay checkout callback: verify the signature before trusting anything the browser sends. */
export async function verifyCheckout({ orderId, paymentId, signature }) {
  const payment = await WebsitePayment.findOne({ orderId, provider: 'razorpay' });
  if (!payment) throw badRequest('Unknown payment order');
  if (!safeEqual(hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), signature)) {
    logger.warn({ orderId }, 'Razorpay checkout signature mismatch');
    throw badRequest('We could not verify this payment. If money was taken, it will be confirmed automatically or refunded.');
  }
  return markPaid(payment, { paymentId });
}

/** Razorpay webhook (payment.captured / order.paid / payment.failed). */
export async function handleWebhook(rawBody, signature) {
  if (!rawBody || !env.RAZORPAY_WEBHOOK_SECRET || !safeEqual(hmacHex(env.RAZORPAY_WEBHOOK_SECRET, rawBody), signature || '')) {
    throw badRequest('Invalid signature');
  }
  const event = JSON.parse(rawBody.toString('utf8'));
  const p = event.payload?.payment?.entity;
  const orderId = p?.order_id || event.payload?.order?.entity?.id;
  const payment = orderId && (await WebsitePayment.findOne({ orderId }));
  if (!payment) return { ignored: true };
  if (['payment.captured', 'order.paid'].includes(event.event)) await markPaid(payment, { paymentId: p?.id, method: p?.method });
  else if (event.event === 'payment.failed' && payment.status === 'CREATED') {
    await WebsitePayment.updateOne({ _id: payment._id }, { status: 'FAILED', failureReason: String(p?.error_description || 'Payment failed').slice(0, 200) });
  }
  return { ok: true };
}

/** Development-only simulated checkout. */
export async function completeTestPayment(orderId, outcome) {
  if (env.PAYMENT_PROVIDER !== 'test') throw badRequest('Test payments are switched off.');
  const payment = await WebsitePayment.findOne({ orderId, provider: 'test' });
  if (!payment) throw badRequest('Unknown payment order');
  if (outcome === 'fail') {
    if (payment.status === 'CREATED') await WebsitePayment.updateOne({ _id: payment._id }, { status: 'FAILED', failureReason: 'Simulated failure' });
    return WebsitePayment.findById(payment._id);
  }
  return markPaid(payment, { paymentId: `test_pay_${crypto.randomBytes(6).toString('hex')}`, method: 'upi' });
}
