/**
 * Customer notifications for website bookings and enquiries.
 *
 * Templates use {{variable}} placeholders filled ONLY from the whitelist below, which holds
 * no medical information. Even if an admin edits a template to mention {{condition}}, it stays
 * blank. Admins can override template text under Website content › Messages (Setting
 * "websiteMessageTemplates"); every send is recorded in MessageLog with a masked recipient.
 */
import { MessageLog, Setting } from '../models/index.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { sendWebsiteMessage } from './messagingService.js';
import { label, STATUS_PUBLIC_MESSAGE } from './bookingStatus.js';

export const TEMPLATE_VARIABLES = [
  'brandName',
  'bookingRef',
  'customerName',
  'serviceName',
  'packageName',
  'cityName',
  'startDate',
  'preferredTime',
  'estimatedTotal',
  'statusLabel',
  'statusMessage',
  'supportPhone',
  'supportWhatsApp',
  'trackUrl',
  'nurseDisplayName',
  'amount',
  'receiptNo',
  'accountUrl',
];

export const TEMPLATE_KEYS = ['booking_received', 'enquiry_received', 'booking_status', 'nurse_assigned', 'payment_requested', 'payment_received'];

export const DEFAULT_TEMPLATES = {
  booking_received: {
    subject: 'We have received your home care request – {{bookingRef}}',
    sms: '{{brandName}}: we received your home care request {{bookingRef}}. A care coordinator will call you shortly. This is a request, not a confirmed booking. Track: {{trackUrl}}',
    email: `Dear {{customerName}},

Thank you for contacting {{brandName}}. We have received your home care request.

Reference: {{bookingRef}}
Service: {{serviceName}} – {{packageName}}
City: {{cityName}}
Preferred start: {{startDate}} {{preferredTime}}
Estimated amount: {{estimatedTotal}}

What happens next
1. A care coordinator reviews your request and calls you, usually within a few working hours.
2. We confirm the patient's needs and the right care professional.
3. Once you confirm, we schedule the first visit.

This is a booking request, not a confirmed nurse deployment. We confirm availability before care begins.

Track your request: {{trackUrl}}
Need help? Call {{supportPhone}} or WhatsApp {{supportWhatsApp}}.

Warm regards,
{{brandName}} Care Team`,
  },
  enquiry_received: {
    subject: 'Thank you for contacting {{brandName}}',
    sms: '{{brandName}}: thank you, we received your message ({{bookingRef}}). Our team will contact you shortly.',
    email: `Dear {{customerName}},

Thank you for contacting {{brandName}}. We have received your message (reference {{bookingRef}}) and our team will get back to you shortly.

For anything urgent, call {{supportPhone}}.

{{brandName}} Care Team`,
  },
  booking_status: {
    subject: 'Update on your request {{bookingRef}}: {{statusLabel}}',
    sms: '{{brandName}}: your request {{bookingRef}} is now "{{statusLabel}}". {{statusMessage}} Track: {{trackUrl}}',
    email: `Dear {{customerName}},

Your request {{bookingRef}} is now: {{statusLabel}}.
{{statusMessage}}

Track your request: {{trackUrl}}
Questions? Call {{supportPhone}} or WhatsApp {{supportWhatsApp}}.

{{brandName}} Care Team`,
  },
  nurse_assigned: {
    subject: 'Care professional assigned – {{bookingRef}}',
    sms: '{{brandName}}: {{nurseDisplayName}} has been assigned for your request {{bookingRef}}. Our coordinator will call to confirm the first visit.',
    email: `Dear {{customerName}},

{{nurseDisplayName}} has been assigned for your request {{bookingRef}}, starting {{startDate}}.
Our coordinator will call you to confirm the first visit.

{{brandName}} Care Team · {{supportPhone}}`,
  },
  payment_requested: {
    subject: 'Payment for your home care booking {{bookingRef}}',
    sms: '{{brandName}}: {{amount}} is due for your booking {{bookingRef}}. Pay securely after signing in with this mobile number: {{accountUrl}}',
    email: `Dear {{customerName}},

As agreed with your care coordinator, {{amount}} is due for your booking {{bookingRef}} ({{serviceName}}).

Pay securely online after signing in with your mobile number: {{accountUrl}}
You can also pay your coordinator directly. Questions? Call {{supportPhone}}.

{{brandName}} Care Team`,
  },
  payment_received: {
    subject: 'Payment received – {{bookingRef}}',
    sms: '{{brandName}}: we received {{amount}} for booking {{bookingRef}}. Receipt {{receiptNo}}. Thank you.',
    email: `Dear {{customerName}},

We received your payment of {{amount}} for booking {{bookingRef}}.
Receipt number: {{receiptNo}}

Your receipt is in your account: {{accountUrl}}

{{brandName}} Care Team · {{supportPhone}}`,
  },
};

/** Fill placeholders from whitelisted variables only; unknown placeholders become blank. */
export function render(text, vars) {
  return String(text || '')
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => (TEMPLATE_VARIABLES.includes(k) && vars[k] != null ? String(vars[k]) : ''))
    .replace(/[ \t]+\n/g, '\n');
}

export async function messageTemplates() {
  const row = await Setting.findOne({ key: 'websiteMessageTemplates' });
  const saved = row?.value || {};
  return Object.fromEntries(TEMPLATE_KEYS.map((k) => [k, { ...DEFAULT_TEMPLATES[k], ...(saved[k] || {}) }]));
}

const mask = (to) => (to.includes('@') ? to.replace(/^(.).*(@.*)$/, '$1***$2') : `******${to.slice(-4)}`);
const inr = (n) => (n == null ? 'To be confirmed' : `₹${Number(n).toLocaleString('en-IN')}`);

async function brandVars() {
  const rows = await Setting.find({ key: { $in: ['organizationName', 'supportPhone', 'website'] } });
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    brandName: s.organizationName || 'Clinician India',
    supportPhone: s.website?.phone || s.supportPhone || '',
    supportWhatsApp: s.website?.whatsapp || s.website?.phone || s.supportPhone || '',
  };
}

/** Variables for a request – deliberately no patient name, condition or address. */
export function requestVars(r, extra = {}) {
  return {
    bookingRef: r.reference,
    customerName: r.contact?.name,
    serviceName: r.serviceName || 'Home care',
    packageName: r.packageName || '',
    cityName: r.location?.city || '',
    startDate: r.schedule?.startDate || '',
    preferredTime: r.schedule?.preferredTime || '',
    estimatedTotal: r.pricing?.isCustomQuote ? 'Custom quote – our team will call you' : inr(r.pricing?.total),
    statusLabel: label(r.status),
    statusMessage: STATUS_PUBLIC_MESSAGE[r.status] || '',
    trackUrl: `${env.PUBLIC_SITE_URL.replace(/\/$/, '')}/track?ref=${encodeURIComponent(r.reference)}`,
    accountUrl: `${env.PUBLIC_SITE_URL.replace(/\/$/, '')}/account`,
    ...extra,
  };
}

/**
 * Send one template to the customer by SMS, WhatsApp (if they opted in) and email (if given).
 * Never throws: failures are logged in MessageLog.
 */
export async function notifyCustomer(r, templateKey, extra = {}) {
  try {
    const [tpls, brand] = await Promise.all([messageTemplates(), brandVars()]);
    const t = tpls[templateKey];
    const vars = { ...brand, ...requestVars(r, extra) };
    const sends = [{ channel: 'SMS', to: `+91${r.contact.phone}`, text: render(t.sms, vars) }];
    if (r.contact.whatsappUpdates) sends.push({ channel: 'WHATSAPP', to: `+91${r.contact.phone}`, text: render(t.sms, vars) });
    if (r.contact.email) sends.push({ channel: 'EMAIL', to: r.contact.email, subject: render(t.subject, vars), text: render(t.email, vars) });
    for (const m of sends) {
      let status;
      let error;
      try {
        status = await sendWebsiteMessage({ ...m, template: templateKey });
      } catch (err) {
        status = 'FAILED';
        error = String(err.message || err).slice(0, 200);
      }
      await MessageLog.create({ websiteRequestId: r._id, channel: m.channel, to: mask(m.to), template: templateKey, status, error });
    }
  } catch (err) {
    logger.error({ err }, 'Website customer notification failed');
  }
}

/* ------------------------------------------------------------------ staff alerts */

/**
 * Tell the business's own team about a new or changed request by email and SMS/WhatsApp, to the
 * addresses in the private Setting "bookingAlerts" ({ emails, phones, phoneChannel }). Not part of
 * the public "website" setting, so the addresses are never served to the site.
 *
 * The message is built here from safe fields only – reference, kind, service, city, start date and
 * a link to the admin portal. No patient name, contact details, condition or free text: email and
 * SMS are not a secure channel, and the full request stays behind the admin sign-in.
 * Never throws; every send is recorded in MessageLog.
 */
export async function alertStaff(r, title) {
  try {
    const cfg = (await Setting.findOne({ key: 'bookingAlerts' }))?.value || {};
    const emails = cfg.emails || [];
    const phones = cfg.phones || [];
    if (!emails.length && !phones.length) return;
    const page = r.type === 'BOOKING' ? 'website-requests' : 'enquiries';
    const link = `${env.ADMIN_PORTAL_URL.replace(/\/$/, '')}/${page}?open=${r._id}`;
    const facts = [
      r.serviceName && `Service: ${r.serviceName}`,
      r.location?.city && `City: ${[r.location.area, r.location.city].filter(Boolean).join(', ')}`,
      r.schedule?.startDate && `Start: ${r.schedule.startDate}${r.schedule.preferredTime ? ` · ${r.schedule.preferredTime}` : ''}`,
      r.pricing?.total ? `Estimate: ${inr(r.pricing.total)}` : r.pricing?.isCustomQuote ? 'Estimate: custom quote' : null,
    ].filter(Boolean);
    const short = [r.reference, r.serviceName, r.location?.city].filter(Boolean).join(' · ');
    const sends = [
      ...emails.map((to) => ({
        channel: 'EMAIL',
        to,
        subject: `${title} – ${r.reference}`,
        text: `${title}\n\nReference: ${r.reference}\n${facts.join('\n')}\n\nOpen it in the admin portal to see the family's details and respond:\n${link}\n\nFor privacy, contact and patient details are shown only in the admin portal.`,
      })),
      ...phones.map((p) => ({ channel: cfg.phoneChannel === 'WHATSAPP' ? 'WHATSAPP' : 'SMS', to: `+91${p}`, text: `${title}: ${short}. Open: ${link}` })),
    ];
    for (const m of sends) {
      let status;
      let error;
      try {
        status = await sendWebsiteMessage({ ...m, template: 'staff_alert' });
      } catch (err) {
        status = 'FAILED';
        error = String(err.message || err).slice(0, 200);
      }
      await MessageLog.create({ websiteRequestId: r._id, channel: m.channel, to: mask(m.to), template: 'staff_alert', status, error });
    }
  } catch (err) {
    logger.error({ err }, 'Staff alert failed');
  }
}
