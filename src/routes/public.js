/**
 * Public (no-login) endpoints used by the CareNest website. Mounted before requireAuth at
 * /api/v1/public. Nothing here returns patient data or private staff data.
 *
 *   GET  /public/site · /public/content · /public/services · /public/services/:slug
 *   GET  /public/cities · /public/cities/:slug · /public/localities · /public/serviceability · /public/coverage
 *   GET  /public/pricing · POST /public/pricing/estimate
 *   GET  /public/nurses · /public/testimonials · /public/faqs · /public/blog · /public/blog/:slug
 *   GET  /public/media/:id
 *   POST /public/requests (booking / callback / contact) · POST /public/requests/track
 */
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { BlogPost, CareService, City, Locality, MediaAsset, Setting, Testimonial, User, WebsiteRequest } from '../models/index.js';
import { QUALIFICATIONS, SHIFT_TYPES } from '../models/website.js';
import { env, isTest } from '../config/env.js';
import { objectId, validate } from '../middleware/common.js';
import { notify } from '../services/notificationService.js';
import { emitToRole } from '../services/realtime.js';
import { logger } from '../config/logger.js';
import { websiteContent } from './websiteContent.js';
import { label, STATUS_PUBLIC_MESSAGE } from '../services/bookingStatus.js';
import { alertStaff, notifyCustomer } from '../services/websiteNotifications.js';
import { streamVideo } from '../services/testimonialVideo.js';
import {
  PUBLIC_NURSE_FILTER,
  activePackages,
  checkServiceability,
  estimateFor,
  mediaUrl,
  packagesFor,
  publicAddons,
  publicCity,
  publicNurse,
  publicService,
  serviceInCity,
  websiteServices,
} from '../services/websiteCatalog.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, notFound } from '../utils/errors.js';

const router = Router();

const limit = (windowMs, max, message) =>
  rateLimit({ windowMs, limit: isTest ? 10_000 : max, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: { code: 'TOO_MANY_REQUESTS', message } } });
const submitLimiter = limit(10 * 60 * 1000, 8, 'Too many requests from this network. Please call us instead.');
const trackLimiter = limit(15 * 60 * 1000, 30, 'Too many tracking attempts. Please try again later.');
const estimateLimiter = limit(5 * 60 * 1000, 120, 'Too many price checks. Please wait a moment and try again.');

const cache = (res, seconds = 60) => res.set('Cache-Control', `public, max-age=${seconds}`);
const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);

/* ------------------------------------------------------------------ shared validation */

/** Indian mobile: accepts +91 / 0 prefixes, spaces and dashes; stores 10 digits. */
export const mobile = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s-]/g, '').replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number'));
// eslint-disable-next-line no-control-regex
const cleanText = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
const text = (max, min = 0) => z.string().transform(cleanText).pipe(z.string().min(min).max(max));
const opt = (max) => z.string().optional().transform((v) => (v ? cleanText(v) || undefined : undefined)).pipe(z.string().max(max).optional());
const list = (max, n) => z.array(text(max, 1)).max(n).default([]);
const email = z.string().trim().toLowerCase().max(120).pipe(z.email('Enter a valid email'));
const optEmail = z.string().trim().toLowerCase().max(120).optional().transform((v) => v || undefined).pipe(z.email('Enter a valid email').optional());
const pincode = z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid date');
const consent = z.literal(true, { error: 'Please agree to be contacted about this request' });
const honeypot = z.string().max(0).optional(); // bots fill hidden fields

const contactBlock = z.object({
  name: text(100, 2),
  phone: mobile,
  alternatePhone: mobile.optional().or(z.literal('').transform(() => undefined)),
  email: optEmail,
  relationship: opt(40),
  preferredContact: z.enum(['CALL', 'WHATSAPP', 'EMAIL']).default('CALL'),
  whatsappUpdates: z.boolean().optional(),
});

const selection = {
  cityId: objectId,
  localityId: objectId,
  serviceId: objectId,
  packageId: objectId,
  units: z.coerce.number().int().min(1).max(365),
  startDate: isoDate.optional(),
  shiftType: z.enum(SHIFT_TYPES).optional(),
  qualification: z.enum(QUALIFICATIONS).optional(),
  minExperienceYears: z.coerce.number().int().min(0).max(40).optional(),
  addonCodes: z.array(z.string().trim().toUpperCase().max(30)).max(20).default([]),
  promoCode: z.string().trim().toUpperCase().max(30).optional().transform((v) => v || undefined),
};

const bookingBody = z.object({
  type: z.literal('BOOKING'),
  ...selection,
  startDate: isoDate,
  location: z.object({ pincode, address: text(400, 8), landmark: opt(120) }),
  patient: z.object({
    name: text(100, 2),
    age: z.coerce.number().int().min(0).max(120),
    gender: z.enum(['FEMALE', 'MALE', 'OTHER']),
    condition: text(800, 3),
    mobility: opt(60),
    medicalNeeds: list(80, 15),
    hospitalDischarge: z.boolean().optional(),
    doctorInstructions: opt(1200),
    languages: list(40, 6),
  }),
  requirements: z
    .object({
      nurseGender: z.enum(['ANY', 'FEMALE', 'MALE']).default('ANY'),
      languages: list(40, 6),
      liveIn: z.boolean().optional(),
      specialSkills: list(80, 10),
      notes: opt(800),
    })
    .default({ nurseGender: 'ANY', languages: [], specialSkills: [] }),
  schedule: z.object({ preferredTime: text(40, 1), endDate: isoDate.optional(), notes: opt(800) }),
  contact: contactBlock,
  consent: z.object({ terms: consent, privacy: consent, contact: consent }),
  sourcePage: opt(200),
  website: honeypot,
});

const callbackBody = z.object({
  type: z.literal('CALLBACK'),
  // QUICK_BOOK: short booking sheet · WHATSAPP: booking sent on WhatsApp · CALL_ME: "call me back"
  channel: z.enum(['QUICK_BOOK', 'WHATSAPP', 'CALL_ME']).optional(),
  contact: contactBlock,
  serviceId: objectId.optional(),
  cityId: objectId.optional(),
  localityId: objectId.optional(),
  location: z.object({ city: opt(60), area: opt(80), pincode: pincode.optional() }).optional(),
  schedule: z.object({ preferredTime: opt(30), startDate: isoDate.optional() }).optional(),
  message: opt(1200),
  sourcePage: opt(200),
  consent,
  website: honeypot,
});

const contactBody = z.object({
  type: z.literal('CONTACT'),
  contact: contactBlock.extend({ email }),
  subject: text(150, 2),
  message: text(2000, 10),
  sourcePage: opt(200),
  consent,
  website: honeypot,
});

const requestBody = z.discriminatedUnion('type', [bookingBody, callbackBody, contactBody]);

/* ------------------------------------------------------------------ helpers */

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O/1/I/L – easy to read over the phone
function newReference() {
  const bytes = randomBytes(8);
  return `WR-${[...bytes].map((b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('')}`;
}
export const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const addDays = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

async function websiteSettings() {
  const rows = await Setting.find({ key: { $in: ['organizationName', 'supportPhone', 'website'] } });
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { organizationName: s.organizationName || null, supportPhone: s.supportPhone || null, ...(s.website || {}) };
}

/** Tell every active admin (in-app + push + live), then the team's alert email/phones. Body names the service and city only – no patient details. */
export async function alertAdmins(reqDoc) {
  try {
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, adminRole: { $nin: ['CONTENT_MANAGER'] } }).select('_id');
    const kind =
      { QUICK_BOOK: 'quick booking', WHATSAPP: 'WhatsApp booking', CALL_ME: 'call-me-back request' }[reqDoc.channel] ??
      { BOOKING: 'booking request', CALLBACK: 'callback request', CONTACT: 'contact message' }[reqDoc.type];
    const where = reqDoc.location?.city ? ` · ${reqDoc.location.city}` : '';
    const est = reqDoc.pricing?.total ? ` · est. ₹${reqDoc.pricing.total.toLocaleString('en-IN')}` : reqDoc.pricing?.isCustomQuote ? ' · custom quote' : '';
    const title = `New website ${kind}`;
    const body = `${reqDoc.reference}${reqDoc.serviceName ? ` · ${reqDoc.serviceName}` : ''}${where}${reqDoc.schedule?.startDate ? ` · from ${reqDoc.schedule.startDate}` : ''}${est}`;
    await Promise.all(admins.map((a) => notify(a._id, { type: 'WEBSITE_REQUEST', title, body, data: { websiteRequestId: String(reqDoc._id) } })));
    emitToRole(ROLES.ADMIN, 'admin:website-request', { _id: reqDoc._id, reference: reqDoc.reference, type: reqDoc.type, title, body });
    await alertStaff(reqDoc, title); // never throws
  } catch (err) {
    logger.error({ err }, 'Website request admin alert failed');
  }
}

async function cityOrThrow(cityId, pathName = 'cityId') {
  const city = await City.findOne({ _id: cityId, isActive: true });
  if (!city) throw badRequest('Validation failed', [{ path: pathName, message: 'We do not serve this city yet' }]);
  return city;
}

/* ------------------------------------------------------------------ site, content, FAQs */

router.get('/public/site', async (_req, res) => {
  const [site, cities] = await Promise.all([websiteSettings(), City.find({ isActive: true }).sort({ order: 1, name: 1 }).select('name slug')]);
  cache(res);
  // cities: managed cities take precedence over the free-text list in Settings
  res.json({ site: { ...site, cities: cities.length ? cities.map((c) => c.name) : site.cities || [], cityLinks: cities.map((c) => ({ name: c.name, slug: c.slug })) } });
});

router.get('/public/content', validate({ query: z.object({ locale: z.enum(['en', 'ta']).default('en') }) }), async (req, res) => {
  cache(res);
  const { content, fallback } = await websiteContent(req.query.locale);
  if (fallback) res.set('x-content-fallback', fallback.join(','));
  if (content.hero?.imageId) content.hero.image = { url: mediaUrl(content.hero.imageId), alt: content.hero.imageAlt || '' };
  // Statistics are only published when switched on with real figures
  if (!content.stats?.enabled) content.stats = { enabled: false, items: [] };
  res.json({ content });
});

router.get('/public/faqs', async (_req, res) => {
  cache(res);
  res.json({ data: (await websiteContent()).content.faqs });
});

/* ------------------------------------------------------------------ services */

router.get('/public/services', validate({ query: z.object({ cityId: objectId.optional() }) }), async (req, res) => {
  const [services, packages] = await Promise.all([websiteServices(), activePackages()]);
  const inCity = req.query.cityId ? services.filter((s) => serviceInCity(s, req.query.cityId)) : services;
  cache(res);
  res.json({ data: inCity.map((s) => publicService(s, packages, req.query.cityId)) });
});

router.get('/public/services/:slug', async (req, res) => {
  const [services, packages] = await Promise.all([websiteServices(), activePackages()]);
  const svc = services.find((s) => publicService(s).slug === String(req.params.slug).toLowerCase());
  if (!svc) throw notFound('Service not found');
  const cities = await City.find({ isActive: true }).sort({ order: 1, name: 1 });
  cache(res);
  res.json({
    service: publicService(svc, packages),
    packages: packagesFor(packages, { serviceId: svc._id }),
    cities: cities.filter((c) => serviceInCity(svc, c._id)).map((c) => ({ _id: c._id, name: c.name, slug: c.slug })),
  });
});

/* ------------------------------------------------------------------ cities & localities */

router.get('/public/cities', async (_req, res) => {
  const cities = await City.find({ isActive: true }).sort({ order: 1, name: 1 });
  const counts = await Locality.aggregate([{ $match: { isServiceable: true, cityId: { $in: cities.map((c) => c._id) } } }, { $group: { _id: '$cityId', n: { $sum: 1 } } }]);
  const n = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  cache(res);
  res.json({ data: cities.map((c) => publicCity(c, { serviceableAreas: n[String(c._id)] || 0 })) });
});

router.get('/public/cities/:slug', async (req, res) => {
  const city = await City.findOne({ slug: String(req.params.slug).toLowerCase(), isActive: true });
  if (!city) throw notFound('City not found');
  const [localities, services, packages, testimonials] = await Promise.all([
    Locality.find({ cityId: city._id, isServiceable: true }).sort({ order: 1, name: 1 }).select('name slug pincodes serviceIds'),
    websiteServices(),
    activePackages(),
    Testimonial.find({ isApproved: true, consentOnFile: true, cityId: city._id }).sort({ order: 1, createdAt: -1 }).limit(6),
  ]);
  const here = services.filter((s) => serviceInCity(s, city._id));
  cache(res);
  res.json({
    city: publicCity(city),
    localities: localities.map((l) => ({ _id: l._id, name: l.name, slug: l.slug, pincodes: l.pincodes })),
    services: here.map((s) => publicService(s, packages, city._id)),
    packages: packagesFor(packages, { cityId: city._id }),
    testimonials: testimonials.map(publicTestimonial),
  });
});

/**
 * Coverage map: only localities an admin has marked serviceable, in active cities. Visitors' own
 * location is never sent here – the website finds the nearest covered area in the browser.
 */
router.get('/public/coverage', async (_req, res) => {
  const cities = await City.find({ isActive: true }).sort({ order: 1, name: 1 }).select('name slug');
  const areas = await Locality.find({ isServiceable: true, cityId: { $in: cities.map((c) => c._id) } }).sort({ order: 1, name: 1 }).select('cityId name slug pincodes geo');
  const byId = Object.fromEntries(cities.map((c) => [String(c._id), c]));
  const rank = Object.fromEntries(cities.map((c, i) => [String(c._id), i]));
  areas.sort((a, b) => rank[String(a.cityId)] - rank[String(b.cityId)]); // stable: keeps order/name within a city
  cache(res);
  res.json({
    cities: cities.map((c) => ({ _id: c._id, name: c.name, slug: c.slug, areas: areas.filter((a) => String(a.cityId) === String(c._id)).length })).filter((c) => c.areas),
    areas: areas.map((a) => ({
      _id: a._id,
      name: a.name,
      slug: a.slug,
      pincodes: a.pincodes,
      city: byId[String(a.cityId)].name,
      citySlug: byId[String(a.cityId)].slug,
      lat: a.geo?.lat ?? null,
      lng: a.geo?.lng ?? null,
    })),
  });
});

/** Localities in a city for the booking form; includes not-yet-serviceable ones so visitors can enquire. */
router.get('/public/localities', validate({ query: z.object({ cityId: objectId }) }), async (req, res) => {
  const data = await Locality.find({ cityId: req.query.cityId }).sort({ order: 1, name: 1 }).select('name slug pincodes isServiceable');
  cache(res);
  res.json({ data });
});

router.get(
  '/public/serviceability',
  validate({ query: z.object({ cityId: objectId.optional(), citySlug: z.string().max(80).optional(), localityId: objectId.optional(), pincode: pincode.optional(), serviceId: objectId.optional() }) }),
  async (req, res) => {
    if (!req.query.cityId && !req.query.citySlug) throw badRequest('Validation failed', [{ path: 'cityId', message: 'Choose a city' }]);
    if (!req.query.localityId && !req.query.pincode) throw badRequest('Validation failed', [{ path: 'localityId', message: 'Choose your area or enter a pincode' }]);
    res.json({ result: await checkServiceability(req.query) });
  },
);

/* ------------------------------------------------------------------ pricing */

router.get('/public/pricing', validate({ query: z.object({ cityId: objectId.optional(), serviceId: objectId.optional() }) }), async (req, res) => {
  const packages = await activePackages();
  cache(res);
  res.json({ packages: packagesFor(packages, req.query), addons: await publicAddons(req.query) });
});

router.post('/public/pricing/estimate', estimateLimiter, validate({ body: z.object(selection) }), async (req, res) => {
  const b = req.body;
  await cityOrThrow(b.cityId);
  const { result } = await estimateFor(b);
  res.json({ estimate: result });
});

/* ------------------------------------------------------------------ nurses, testimonials, blog, media */

router.get('/public/nurses', validate({ query: z.object({ cityId: objectId.optional(), serviceId: objectId.optional() }) }), async (req, res) => {
  const f = { ...PUBLIC_NURSE_FILTER };
  if (req.query.cityId) f['publicProfile.cityIds'] = req.query.cityId;
  if (req.query.serviceId) f['publicProfile.serviceIds'] = req.query.serviceId;
  const nurses = await User.find(f).select('name.first name.last professional.yearsOfExperience professional.languages professional.specializations professional.verificationStatus publicProfile').limit(60);
  cache(res);
  res.json({ data: nurses.map(publicNurse) });
});

function publicTestimonial(t) {
  return {
    _id: t._id,
    name: t.name,
    relation: t.relation || '',
    city: t.cityId?.name || null,
    cityId: t.cityId?._id ?? t.cityId ?? null,
    careCategory: t.careCategory || '',
    content: t.content,
    rating: t.ratingVerified ? t.rating ?? null : null,
    photo: t.photoId ? { url: mediaUrl(t.photoId), alt: `Photo of ${t.name}` } : null,
    video: t.video?.filename && t.videoPrivacyChecked ? { url: `/api/v1/public/testimonials/${t._id}/video?v=${(t.video.sha256 || '').slice(0, 10)}`, type: t.video.mimeType, language: t.videoLanguage || 'ta' } : null,
    transcript: t.video?.filename && t.videoPrivacyChecked ? t.transcript || '' : '',
  };
}

router.get('/public/testimonials/:id/video', async (req, res) => {
  if (!isId(req.params.id)) throw notFound();
  const t = await Testimonial.findOne({ _id: req.params.id, isApproved: true, consentOnFile: true, videoPrivacyChecked: true });
  if (!t?.video?.filename || !(await streamVideo(req, res, t.video, { cacheSeconds: 86400 }))) throw notFound();
});

router.get('/public/testimonials', validate({ query: z.object({ cityId: objectId.optional() }) }), async (req, res) => {
  const f = { isApproved: true, consentOnFile: true };
  if (req.query.cityId) f.cityId = req.query.cityId;
  const data = await Testimonial.find(f).populate('cityId', 'name').sort({ order: 1, createdAt: -1 }).limit(50);
  cache(res);
  res.json({ data: data.map(publicTestimonial) });
});

const publicPost = (p, full = false) => ({
  _id: p._id,
  title: p.title,
  slug: p.slug,
  excerpt: p.excerpt || '',
  author: p.author || null,
  language: p.language || 'en',
  reviewedBy: p.reviewedBy || null,
  reviewedAt: p.reviewedBy ? p.reviewedAt || null : null,
  tags: p.tags || [],
  publishedAt: p.publishedAt,
  updatedAt: p.updatedAt,
  cover: p.coverImageId ? { url: mediaUrl(p.coverImageId), alt: p.coverImageAlt || '' } : null,
  seo: p.seo || {},
  ...(full
    ? {
        body: p.body,
        // Only services that are live on the website
        services: (p.serviceIds || []).filter((s) => s?.website?.slug && s.website.show !== false && s.active !== false).map((s) => ({ name: s.name, slug: s.website.slug })),
      }
    : {}),
});

router.get('/public/blog', async (_req, res) => {
  const data = await BlogPost.find({ status: 'PUBLISHED' }).sort({ publishedAt: -1 }).limit(100);
  cache(res);
  res.json({ data: data.map((p) => publicPost(p)) });
});

router.get('/public/blog/:slug', async (req, res) => {
  const p = await BlogPost.findOne({ slug: String(req.params.slug).toLowerCase(), status: 'PUBLISHED' }).populate('serviceIds', 'name active website.slug website.show');
  if (!p) throw notFound('Article not found');
  // "More care guides": others sharing a tag first, then the newest
  const others = await BlogPost.find({ status: 'PUBLISHED', _id: { $ne: p._id } }).sort({ publishedAt: -1 }).limit(30);
  const shared = (o) => (o.tags || []).filter((t) => (p.tags || []).includes(t)).length;
  const related = others.map((o, i) => ({ o, score: shared(o) * 100 - i })).sort((a, b) => b.score - a.score).slice(0, 3).map(({ o }) => publicPost(o));
  cache(res);
  res.json({ post: publicPost(p, true), related });
});

router.get('/public/media/:id', async (req, res) => {
  if (!isId(req.params.id)) throw notFound();
  const m = await MediaAsset.findById(req.params.id);
  if (!m) throw notFound();
  const file = path.join(path.resolve(env.UPLOAD_DIR, 'public-media'), path.basename(m.filename));
  const st = await stat(file).catch(() => null);
  if (!st) throw notFound();
  res.set({
    'Content-Type': m.mimeType,
    'Content-Length': String(st.size),
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cross-Origin-Resource-Policy': 'cross-origin',
    ETag: `"${m.sha256 || m._id}"`,
  });
  if (req.get('if-none-match') === `"${m.sha256 || m._id}"`) return res.status(304).end();
  createReadStream(file).pipe(res);
});

/* ------------------------------------------------------------------ requests */

/**
 * Privacy request from the website (see, correct or erase data, withdraw consent, complain).
 * The office checks who the person is before acting. The answer never says whether an enquiry
 * reference or phone number is known.
 */
const privacyBody = z.object({
  type: z.enum(['ACCESS', 'CORRECTION', 'ERASURE', 'WITHDRAW_CONSENT', 'GRIEVANCE']),
  name: text(100, 2),
  phone: mobile,
  email: optEmail,
  enquiryReference: z.string().trim().toUpperCase().regex(/^WR-[A-Z0-9]{8}$/).optional().or(z.literal('').transform(() => undefined)),
  details: opt(1500),
  consent,
  website: honeypot,
});
router.post('/public/privacy-requests', submitLimiter, validate({ body: privacyBody }), async (req, res) => {
  const { type, name, phone, email, enquiryReference, details } = req.body;
  const linked = enquiryReference ? await WebsiteRequest.findOne({ reference: enquiryReference, 'contact.phone': phone }).select('_id').lean() : null;
  const { createRequest } = await import('../services/privacyService.js');
  const r = await createRequest({ type, subject: 'WEBSITE_VISITOR', websiteRequestId: linked?._id, channel: 'WEBSITE', details, requester: { name, phone, email } });
  res.status(201).json({ reference: r.reference, dueAt: r.dueAt, message: 'We have your request. We will call you to confirm who you are before we act on it.' });
});

router.post('/public/requests', submitLimiter, validate({ body: requestBody }), async (req, res) => {
  const b = req.body;
  if (b.website) throw badRequest('Request rejected'); // honeypot (schema already limits it to empty)

  let service = null;
  if (b.serviceId) {
    service = await CareService.findOne({ _id: b.serviceId, active: true, 'website.show': { $ne: false } });
    if (!service) throw badRequest('Validation failed', [{ path: 'serviceId', message: 'This service is not currently offered' }]);
  }

  const doc = {
    type: b.type,
    status: b.type === 'BOOKING' ? 'PENDING_REVIEW' : 'NEW',
    contact: b.contact,
    sourcePage: b.sourcePage,
    consent: { at: new Date(), ip: req.ip, terms: b.consent?.terms === true || undefined, privacy: b.consent?.privacy === true || undefined, contact: true },
    history: [{ status: b.type === 'BOOKING' ? 'PENDING_REVIEW' : 'NEW', note: 'Submitted on the website' }],
  };
  if (service) Object.assign(doc, { serviceId: service._id, serviceName: service.name });

  if (b.type === 'BOOKING') {
    const errs = [];
    if (b.startDate < istToday()) errs.push({ path: 'startDate', message: 'Choose today or a later date' });
    if (b.startDate > addDays(istToday(), 180)) errs.push({ path: 'startDate', message: 'Choose a date within the next 6 months' });
    if (b.schedule.endDate && b.schedule.endDate < b.startDate) errs.push({ path: 'schedule.endDate', message: 'End date must be on or after the start date' });
    if (errs.length) throw badRequest('Validation failed', errs);

    const city = await cityOrThrow(b.cityId);
    const svc = await checkServiceability({ cityId: b.cityId, localityId: b.localityId, pincode: b.location.pincode, serviceId: b.serviceId });
    if (!svc.serviceable) throw badRequest(svc.message, [{ path: 'localityId', message: svc.message }], 'NOT_SERVICEABLE');
    const { pkg, result } = await estimateFor({ ...b, localityId: svc.locality._id });

    Object.assign(doc, {
      cityId: city._id,
      localityId: svc.locality._id,
      location: { city: city.name, area: svc.locality.name, pincode: b.location.pincode, address: b.location.address, landmark: b.location.landmark },
      patient: b.patient,
      requirements: {
        nurseGender: b.requirements.nurseGender,
        qualification: b.qualification,
        minExperienceYears: b.minExperienceYears,
        languages: b.requirements.languages,
        liveIn: b.requirements.liveIn,
        specialSkills: b.requirements.specialSkills,
      },
      packageId: pkg._id,
      packageName: pkg.name,
      durationType: pkg.durationType,
      units: b.units,
      addonCodes: b.addonCodes,
      promoCode: b.promoCode,
      schedule: { startDate: b.startDate, endDate: b.schedule.endDate, preferredTime: b.schedule.preferredTime, shiftType: b.shiftType },
      preferences: { notes: [b.requirements.notes, b.schedule.notes].filter(Boolean).join('\n\n') || undefined },
      pricing: { ...result, computedAt: new Date(result.computedAt) },
    });
  } else if (b.type === 'CALLBACK') {
    let location = b.location;
    if (b.cityId) {
      const city = await City.findById(b.cityId).select('name _id');
      if (city) {
        doc.cityId = city._id;
        location = { ...(location || {}), city: city.name };
        // An area picked from the list (quick booking): keep the link and its name
        if (b.localityId) {
          const loc = await Locality.findOne({ _id: b.localityId, cityId: city._id }).select('name _id');
          if (loc) {
            doc.localityId = loc._id;
            location = { ...location, area: loc.name };
          }
        }
      }
    }
    if (b.schedule?.startDate && (b.schedule.startDate < istToday() || b.schedule.startDate > addDays(istToday(), 180))) {
      throw badRequest('Validation failed', [{ path: 'schedule.startDate', message: 'Choose a date from today up to 6 months ahead' }]);
    }
    Object.assign(doc, { channel: b.channel ?? 'WEB_FORM', location, schedule: b.schedule, message: b.message });
  } else {
    Object.assign(doc, { subject: b.subject, message: b.message });
  }

  let created = null;
  for (let i = 0; i < 4 && !created; i++) {
    try {
      created = await WebsiteRequest.create({ ...doc, reference: newReference() });
    } catch (err) {
      if (err?.code !== 11000 || i === 3) throw err; // reference collision → retry
    }
  }
  await alertAdmins(created);
  notifyCustomer(created, created.type === 'BOOKING' ? 'booking_received' : 'enquiry_received'); // async; logged

  res.status(201).json({
    request: {
      reference: created.reference,
      type: created.type,
      status: created.status,
      statusLabel: label(created.status),
      serviceName: created.serviceName,
      packageName: created.packageName,
      city: created.location?.city,
      area: created.location?.area,
      startDate: created.schedule?.startDate,
      pricing: created.pricing?.computedAt ? { isCustomQuote: created.pricing.isCustomQuote, total: created.pricing.total, currency: 'INR' } : undefined,
    },
  });
});

/** Track by reference + the phone used to submit. Returns status only (no patient details). */
router.post(
  '/public/requests/track',
  trackLimiter,
  validate({ body: z.object({ reference: z.string().trim().toUpperCase().regex(/^WR-[2-9A-HJKMNP-Z]{8}$/, 'Check the reference, e.g. WR-7KQ2M9XH'), phone: mobile }) }),
  async (req, res) => {
    const r = await WebsiteRequest.findOne({ reference: req.body.reference, 'contact.phone': req.body.phone })
      .select('reference type status serviceName packageName units durationType schedule location.city location.area pricing.total pricing.isCustomQuote history nurseId createdAt')
      .populate('nurseId', 'name.first name.last publicProfile.displayName');
    if (!r) throw notFound('We could not find a request with that reference and phone number.');
    const nurse = r.nurseId && ['NURSE_ASSIGNED', 'SERVICE_STARTED', 'COMPLETED'].includes(r.status) ? publicNurseName(r.nurseId) : null;
    res.json({
      request: {
        reference: r.reference,
        type: r.type,
        status: r.status,
        statusLabel: label(r.status),
        statusMessage: STATUS_PUBLIC_MESSAGE[r.status],
        serviceName: r.serviceName,
        packageName: r.packageName,
        units: r.units,
        city: r.location?.city,
        area: r.location?.area,
        startDate: r.schedule?.startDate,
        preferredTime: r.schedule?.preferredTime,
        estimateTotal: r.pricing?.isCustomQuote ? null : r.pricing?.total,
        isCustomQuote: !!r.pricing?.isCustomQuote,
        nurse,
        createdAt: r.createdAt,
        // Customer-facing steps only: internal notes and reasons are never returned
        timeline: r.history.map((h) => ({ status: h.status, label: label(h.status), at: h.at })),
      },
    });
  },
);

export const publicNurseName = (u) => u.publicProfile?.displayName || [u.name?.first, u.name?.last ? `${u.name.last[0]}.` : ''].filter(Boolean).join(' ');

export default router;
