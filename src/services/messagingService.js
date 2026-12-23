/**
 * Outbound SMS / email for one-time codes. Providers are chosen by environment:
 *   OTP_SMS_PROVIDER   = none | twilio | msg91 | webhook
 *   OTP_EMAIL_PROVIDER = none | sendgrid | webhook
 * "webhook" POSTs JSON to OTP_WEBHOOK_URL with an X-HomeCare-Signature header
 * (HMAC-SHA256 of the body with OTP_WEBHOOK_SECRET), so any in-house gateway can deliver.
 * Message text never includes patient information.
 */
import { env } from '../config/env.js';
import { hmac } from '../utils/crypto.js';
import { unavailable } from '../utils/errors.js';

const PURPOSE_TEXT = {
  LOGIN: 'sign in',
  PASSWORD_RESET: 'reset your password',
  MOBILE_VERIFY: 'verify your mobile number',
};

export function otpMessage(code, purpose) {
  const action = PURPOSE_TEXT[purpose] || 'continue';
  return `${code} is your Clinician India code to ${action}. It expires in ${Math.round(env.OTP_TTL_SECONDS / 60)} minutes. Do not share it with anyone.`;
}

async function post(url, { headers = {}, json, form }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? new URLSearchParams(form).toString() : JSON.stringify(json),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Provider responded ${res.status}`);
  return res;
}

async function webhook(payload) {
  if (!env.OTP_WEBHOOK_URL) throw new Error('OTP_WEBHOOK_URL is not set');
  const body = JSON.stringify(payload);
  const res = await fetch(env.OTP_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-homecare-signature': hmac(env.OTP_WEBHOOK_SECRET || 'unsigned', body) },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook responded ${res.status}`);
}

const SMS = {
  twilio: ({ to, text }) => post(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    headers: { authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}` },
    form: { To: to, From: env.TWILIO_FROM, Body: text },
  }),
  // MSG91 OTP API (DLT template must contain the ##OTP## variable).
  msg91: ({ to, code }) => post('https://control.msg91.com/api/v5/otp', {
    headers: { authkey: env.MSG91_AUTH_KEY },
    json: { template_id: env.MSG91_TEMPLATE_ID, mobile: to.replace(/^\+/, ''), otp: code },
  }),
  webhook: ({ to, text, code, purpose }) => webhook({ channel: 'SMS', to, text, code, purpose }),
};

const EMAIL = {
  sendgrid: ({ to, text }) => post('https://api.sendgrid.com/v3/mail/send', {
    headers: { authorization: `Bearer ${env.SENDGRID_API_KEY}` },
    json: { personalizations: [{ to: [{ email: to }] }], from: { email: env.OTP_EMAIL_FROM }, subject: 'Your Clinician India verification code', content: [{ type: 'text/plain', value: text }] },
  }),
  webhook: ({ to, text, code, purpose }) => webhook({ channel: 'EMAIL', to, text, code, purpose }),
};

export const deliveryConfigured = (channel) => (channel === 'SMS' ? env.OTP_SMS_PROVIDER : env.OTP_EMAIL_PROVIDER) !== 'none';

/** Send a code. Throws a 503 the client can show if the channel is not set up or the provider fails. */
export async function sendOtp({ channel, target, code, purpose }) {
  const provider = channel === 'SMS' ? SMS[env.OTP_SMS_PROVIDER] : EMAIL[env.OTP_EMAIL_PROVIDER];
  if (!provider) throw unavailable(`${channel === 'SMS' ? 'SMS' : 'Email'} codes are not available. Contact your administrator.`, 'OTP_DELIVERY_UNAVAILABLE');
  try {
    await provider({ to: target, code, purpose, text: otpMessage(code, purpose) });
  } catch {
    throw unavailable('We could not send your code. Please try again shortly.', 'OTP_DELIVERY_FAILED');
  }
}

/* ------------------------------------------------------------------ website customer messages */

const WEB_SMS = {
  twilio: ({ to, text }) => post(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    headers: { authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}` },
    form: { To: to, From: env.TWILIO_FROM, Body: text },
  }),
};
const WEB_EMAIL = {
  sendgrid: ({ to, subject, text }) => post('https://api.sendgrid.com/v3/mail/send', {
    headers: { authorization: `Bearer ${env.SENDGRID_API_KEY}` },
    json: { personalizations: [{ to: [{ email: to }] }], from: { email: env.WEBSITE_EMAIL_FROM || env.OTP_EMAIL_FROM }, subject, content: [{ type: 'text/plain', value: text }] },
  }),
};

async function messageWebhook(payload) {
  if (!env.MESSAGE_WEBHOOK_URL) throw new Error('MESSAGE_WEBHOOK_URL is not set');
  const body = JSON.stringify(payload);
  const res = await fetch(env.MESSAGE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-homecare-signature': hmac(env.MESSAGE_WEBHOOK_SECRET || 'unsigned', body) },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook responded ${res.status}`);
}

const providerFor = (channel) => ({ SMS: env.WEBSITE_SMS_PROVIDER, EMAIL: env.WEBSITE_EMAIL_PROVIDER, WHATSAPP: env.WEBSITE_WHATSAPP_PROVIDER })[channel] || 'none';
export const websiteChannelConfigured = (channel) => providerFor(channel) !== 'none';

/**
 * Send a website notification. Returns 'SENT' | 'SKIPPED' (channel not configured).
 * Throws when the provider fails. `to` is an E.164 phone (+91…) or an email address.
 */
export async function sendWebsiteMessage({ channel, to, subject, text, template }) {
  const provider = providerFor(channel);
  if (provider === 'none') return 'SKIPPED';
  if (provider === 'webhook') {
    await messageWebhook({ channel, to, subject, text, template });
    return 'SENT';
  }
  const fn = channel === 'SMS' ? WEB_SMS[provider] : WEB_EMAIL[provider];
  await fn({ to, subject, text });
  return 'SENT';
}
