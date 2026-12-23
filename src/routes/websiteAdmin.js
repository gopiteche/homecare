/**
 * Admin API for the public website: cities & localities, pricing packages & rules, testimonials,
 * images, nurse public profiles, service pages, blog, the admin team and website statistics.
 * Mounted at /api/v1/admin/website behind requireAuth; each route checks an admin permission
 * (see middleware/adminAccess.js).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  Assignment,
  BlogPost,
  CareService,
  City,
  Locality,
  MediaAsset,
  PricingPackage,
  PricingRule,
  Testimonial,
  User,
  WebsiteRequest,
} from '../models/index.js';
import { DURATION_TYPES, QUALIFICATIONS, RULE_TYPES, SHIFT_TYPES } from '../models/website.js';
import { ADMIN_ROLES, adminRoleOf, anyAdmin, permissionsOf, requirePermission } from '../middleware/adminAccess.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit, diff } from '../services/auditService.js';
import { revokeAllSessions } from '../services/tokenService.js';
import { BOOKING_STATUS } from '../services/bookingStatus.js';
import { estimateFor, slugify } from '../services/websiteCatalog.js';
import { VIDEO_DIR, sniffVideo, streamVideo, videoPath } from '../services/testimonialVideo.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { hashPassword, passwordSchema } from './auth.js';

const router = Router();
router.use(anyAdmin);

/* ------------------------------------------------------------------ shared validation */

// eslint-disable-next-line no-control-regex
const clean = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim();
const str = (max, min = 0) => z.string().max(max * 2).transform(clean).pipe(z.string().min(min).max(max));
const optStr = (max) => str(max).optional();
const slugStr = z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and hyphens').max(80);
const strList = (max, n = 30) => z.array(str(max, 1)).max(n);
const ids = z.array(objectId).max(200);
const optId = z.union([objectId, z.literal(''), z.null()]).optional().transform((v) => v || null);
const money = z.number().min(0).max(10_000_000);
const section = z.object({ heading: str(120, 2), body: str(4000, 2) });
const faq = z.object({ q: str(200, 3), a: str(1500, 3) });
const seo = z.object({ title: optStr(70), description: optStr(170) }).partial();
const pincode = z.string().trim().regex(/^[1-9]\d{5}$/, 'Pincodes are 6 digits');
const phone = z.string().trim().regex(/^\+?[\d\s-]{8,16}$/, 'Enter a valid phone number').or(z.literal(''));

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dupKey = (err, msg) => {
  if (err?.code === 11000) throw conflict(msg);
  throw err;
};

/** Generic list/create/update/delete for a simple collection. */
function crud(base, Model, { perm, body, entity, sort = { order: 1, name: 1 }, filter = () => ({}), populate, beforeSave, beforeDelete, dupMessage }) {
  router.get(base, async (req, res) => {
    let q = Model.find(filter(req)).sort(sort);
    if (populate) q = q.populate(populate);
    res.json({ data: await q });
  });
  router.post(base, requirePermission(perm), validate({ body }), async (req, res) => {
    const data = beforeSave ? await beforeSave(req.body, null, req) : req.body;
    const doc = await Model.create(data).catch((e) => dupKey(e, dupMessage));
    await audit(req, `${entity}_CREATE`, entity, doc._id, { name: { to: doc.name || doc.title } });
    res.status(201).json({ data: doc });
  });
  router.patch(`${base}/:id`, requirePermission(perm), validate({ params: idParam, body: body.partial() }), async (req, res) => {
    const doc = await Model.findById(req.params.id);
    if (!doc) throw notFound();
    const before = doc.toObject();
    const data = beforeSave ? await beforeSave(req.body, doc, req) : req.body;
    doc.set(data);
    await doc.save().catch((e) => dupKey(e, dupMessage));
    await audit(req, `${entity}_UPDATE`, entity, doc._id, diff(before, data));
    res.json({ data: doc });
  });
  router.delete(`${base}/:id`, requirePermission(perm), validate({ params: idParam }), async (req, res) => {
    const doc = await Model.findById(req.params.id);
    if (!doc) throw notFound();
    if (beforeDelete) await beforeDelete(doc);
    await doc.deleteOne();
    await audit(req, `${entity}_DELETE`, entity, doc._id, { name: { from: doc.name || doc.title, to: null } });
    res.json({ ok: true });
  });
}

/* ------------------------------------------------------------------ me (permissions for the UI) */

router.get('/me', (req, res) => res.json({ adminRole: adminRoleOf(req.user), permissions: permissionsOf(req.user) }));

/* ------------------------------------------------------------------ cities & localities */

const cityBody = z.object({
  name: str(60, 2),
  slug: slugStr.optional(),
  state: optStr(60),
  isActive: z.boolean().optional(),
  order: z.number().int().min(0).max(1000).optional(),
  heroTitle: optStr(120),
  heroSubtitle: optStr(300),
  heroImageId: optId,
  heroImageAlt: optStr(200),
  intro: optStr(2000),
  sections: z.array(section).max(10).optional(),
  faqs: z.array(faq).max(15).optional(),
  phone: phone.optional(),
  whatsapp: phone.optional(),
  email: z.union([z.email(), z.literal('')]).optional(),
  address: optStr(300),
  seo: seo.optional(),
});
crud('/cities', City, {
  perm: 'locations',
  body: cityBody,
  entity: 'CITY',
  dupMessage: 'A city with this web address already exists',
  beforeSave: (b, doc) => (!doc && !b.slug ? { ...b, slug: slugify(b.name) } : b),
  beforeDelete: async (c) => {
    if (await Locality.exists({ cityId: c._id })) throw conflict('Remove or move this city’s localities first, or switch the city off instead.');
    if (await WebsiteRequest.exists({ cityId: c._id })) throw conflict('This city has bookings. Switch it off instead of deleting it.');
  },
});

const localityBody = z.object({
  cityId: objectId,
  name: str(80, 2),
  slug: slugStr.optional(),
  pincodes: z.array(pincode).max(30).optional(),
  isServiceable: z.boolean().optional(),
  serviceIds: ids.optional(),
  note: optStr(300),
  order: z.number().int().min(0).max(1000).optional(),
  // India's bounding box; null clears the map position
  geo: z.object({ lat: z.number().min(6).max(37), lng: z.number().min(68).max(98) }).nullable().optional(),
});
crud('/localities', Locality, {
  perm: 'locations',
  body: localityBody,
  entity: 'LOCALITY',
  dupMessage: 'This city already has a locality with that name',
  filter: (req) => (req.query.cityId && /^[a-f\d]{24}$/i.test(req.query.cityId) ? { cityId: req.query.cityId } : {}),
  sort: { order: 1, name: 1 },
  beforeSave: async (b, doc) => {
    const out = { ...b };
    if (b.cityId && !(await City.exists({ _id: b.cityId }))) throw badRequest('City not found');
    if (!doc && !b.slug) out.slug = slugify(b.name);
    if (b.name && doc && !b.slug) out.slug = slugify(b.name);
    return out;
  },
});

/** Add many localities at once (one name per line, optional pincodes after a colon). */
router.post(
  '/localities/bulk',
  requirePermission('locations'),
  validate({ body: z.object({ cityId: objectId, lines: z.array(z.string().max(300)).min(1).max(200), isServiceable: z.boolean().default(false) }) }),
  async (req, res) => {
    const city = await City.findById(req.body.cityId);
    if (!city) throw notFound('City not found');
    const created = [];
    const skipped = [];
    for (const raw of req.body.lines) {
      const [namePart, pinPart = ''] = raw.split(':');
      const name = clean(namePart);
      if (name.length < 2) continue;
      const pincodes = pinPart.split(/[\s,]+/).filter((p) => /^[1-9]\d{5}$/.test(p));
      try {
        created.push(await Locality.create({ cityId: city._id, name, slug: slugify(name), pincodes, isServiceable: req.body.isServiceable }));
      } catch (e) {
        if (e?.code === 11000) skipped.push(name);
        else throw e;
      }
    }
    await audit(req, 'LOCALITY_BULK_CREATE', 'City', city._id, { localities: { to: created.length } });
    res.status(201).json({ created: created.length, skipped });
  },
);

/* ------------------------------------------------------------------ pricing */

const packageBody = z.object({
  name: str(80, 2),
  slug: slugStr.optional(),
  description: optStr(500),
  durationType: z.enum(DURATION_TYPES),
  hoursPerUnit: z.number().min(0).max(744).nullable().optional(),
  serviceIds: ids.optional(),
  cityIds: ids.optional(),
  basePrice: money.nullable().optional(),
  cityPrices: z.array(z.object({ cityId: objectId, price: money.nullable(), isAvailable: z.boolean().default(true) })).max(50).optional(),
  minUnits: z.number().int().min(1).max(365).optional(),
  maxUnits: z.number().int().min(1).max(365).optional(),
  includes: strList(160).optional(),
  excludes: strList(160).optional(),
  additionalChargesNote: optStr(500),
  customQuoteRequired: z.boolean().optional(),
  isPopular: z.boolean().optional(),
  isActive: z.boolean().optional(),
  isSample: z.boolean().optional(),
  order: z.number().int().min(0).max(1000).optional(),
});
crud('/packages', PricingPackage, {
  perm: 'pricing',
  body: packageBody,
  entity: 'PRICING_PACKAGE',
  sort: { order: 1, createdAt: 1 },
  dupMessage: 'A package with this web address already exists',
  beforeSave: (b, doc) => {
    const out = !doc && !b.slug ? { ...b, slug: slugify(b.name) } : { ...b };
    const min = out.minUnits ?? doc?.minUnits ?? 1;
    const max = out.maxUnits ?? doc?.maxUnits ?? 60;
    if (min > max) throw badRequest('Validation failed', [{ path: 'minUnits', message: 'Minimum cannot be more than maximum' }]);
    if (out.cityPrices && new Set(out.cityPrices.map((c) => c.cityId)).size !== out.cityPrices.length)
      throw badRequest('Validation failed', [{ path: 'cityPrices', message: 'Each city can have only one price' }]);
    // Anything edited by an admin is no longer sample data
    if (doc?.isSample && out.isSample === undefined && (out.basePrice !== undefined || out.cityPrices)) out.isSample = false;
    return out;
  },
});

const ruleBody = z.object({
  name: str(100, 2),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,30}$/, 'Codes use letters, numbers, - and _').optional().or(z.literal('').transform(() => undefined)),
  type: z.enum(RULE_TYPES),
  calc: z.enum(['PERCENT', 'FLAT']),
  per: z.enum(['BOOKING', 'UNIT']).optional(),
  value: z.number().min(0).max(1_000_000),
  cityIds: ids.optional(),
  localityIds: ids.optional(),
  serviceIds: ids.optional(),
  packageIds: ids.optional(),
  durationTypes: z.array(z.enum(DURATION_TYPES)).optional(),
  qualification: z.enum(QUALIFICATIONS).nullable().optional(),
  minExperienceYears: z.number().int().min(0).max(60).nullable().optional(),
  shiftType: z.enum(SHIFT_TYPES).nullable().optional(),
  holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(100).optional(),
  isOptional: z.boolean().optional(),
  description: optStr(300),
  forcesCustomQuote: z.boolean().optional(),
  validFrom: z.coerce.date().nullable().optional(),
  validTo: z.coerce.date().nullable().optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  isActive: z.boolean().optional(),
  isSample: z.boolean().optional(),
});
crud('/rules', PricingRule, {
  perm: 'pricing',
  body: ruleBody,
  entity: 'PRICING_RULE',
  sort: { type: 1, priority: -1, name: 1 },
  beforeSave: (b, doc) => {
    const t = b.type ?? doc?.type;
    const calc = b.calc ?? doc?.calc;
    const value = b.value ?? doc?.value;
    const errs = [];
    if (t === 'QUALIFICATION' && !(b.qualification ?? doc?.qualification)) errs.push({ path: 'qualification', message: 'Choose the qualification this rule applies to' });
    if (t === 'EXPERIENCE' && (b.minExperienceYears ?? doc?.minExperienceYears) == null) errs.push({ path: 'minExperienceYears', message: 'Enter the minimum years of experience' });
    if (t === 'SHIFT' && !(b.shiftType ?? doc?.shiftType)) errs.push({ path: 'shiftType', message: 'Choose the shift' });
    if (t === 'HOLIDAY' && !(b.holidays ?? doc?.holidays)?.length) errs.push({ path: 'holidays', message: 'Add at least one holiday date' });
    if (t === 'ADDON' && (b.isOptional ?? doc?.isOptional) && !(b.code ?? doc?.code)) errs.push({ path: 'code', message: 'Optional add-ons need a code' });
    if (calc === 'PERCENT' && value > 100 && ['DISCOUNT', 'TAX'].includes(t)) errs.push({ path: 'value', message: 'Percentage cannot exceed 100' });
    const from = b.validFrom ?? doc?.validFrom;
    const to = b.validTo ?? doc?.validTo;
    if (from && to && new Date(from) > new Date(to)) errs.push({ path: 'validTo', message: 'End date must be after start date' });
    if (errs.length) throw badRequest('Validation failed', errs);
    return b;
  },
});

/** Preview what a customer would see for a selection (same engine as the website). */
router.post(
  '/pricing/preview',
  validate({
    body: z.object({
      cityId: objectId,
      localityId: objectId.optional(),
      serviceId: objectId,
      packageId: objectId,
      units: z.number().int().min(1).max(365),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      shiftType: z.enum(SHIFT_TYPES).optional(),
      qualification: z.enum(QUALIFICATIONS).optional(),
      minExperienceYears: z.number().int().min(0).max(60).optional(),
      addonCodes: z.array(z.string().max(30)).max(20).optional(),
      promoCode: z.string().max(30).optional(),
    }),
  }),
  async (req, res) => res.json({ estimate: (await estimateFor(req.body)).result }),
);

/* ------------------------------------------------------------------ testimonials */

const testimonialBody = z.object({
  name: str(80, 2),
  relation: optStr(80),
  cityId: optId,
  careCategory: optStr(80),
  content: str(1200, 10),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  ratingVerified: z.boolean().optional(),
  photoId: optId,
  videoLanguage: z.enum(['ta', 'en', 'other']).optional(),
  transcript: optStr(4000),
  videoPrivacyChecked: z.boolean().optional(),
  consentOnFile: z.boolean().optional(),
  isApproved: z.boolean().optional(),
  order: z.number().int().min(0).max(1000).optional(),
});
crud('/testimonials', Testimonial, {
  perm: 'content',
  body: testimonialBody,
  entity: 'TESTIMONIAL',
  sort: { order: 1, createdAt: -1 },
  populate: { path: 'cityId', select: 'name' },
  beforeSave: (b, doc, req) => {
    const approved = b.isApproved ?? doc?.isApproved;
    const consent = b.consentOnFile ?? doc?.consentOnFile;
    if (approved && !consent) throw badRequest('Validation failed', [{ path: 'consentOnFile', message: 'Record the customer’s written permission before publishing' }]);
    const privacy = b.videoPrivacyChecked ?? doc?.videoPrivacyChecked;
    if (approved && doc?.video?.filename && !privacy)
      throw badRequest('Validation failed', [{ path: 'videoPrivacyChecked', message: 'Watch the video and confirm it shows no medical reports, prescriptions or other patients before publishing' }]);
    return doc ? b : { ...b, createdBy: req.user._id };
  },
  beforeDelete: async (doc) => {
    if (doc.video?.filename) await unlink(videoPath(doc.video.filename)).catch(() => {});
  },
});

/* Customer video for a testimonial: written to disk (not memory), type checked from its bytes. */
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(VIDEO_DIR(), 'incoming');
      mkdir(dir, { recursive: true }).then(() => cb(null, dir), cb);
    },
    filename: (_req, _file, cb) => cb(null, `${randomUUID()}.part`),
  }),
  limits: { fileSize: env.TESTIMONIAL_VIDEO_MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(mp4|m4v|mov|webm)$/i.test(file.originalname || '') ? cb(null, true) : cb(badRequest('Upload an MP4, MOV or WebM video'))),
});

const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });

router.post('/testimonials/:id/video', requirePermission('content'), validate({ params: idParam }), (req, res, next) => {
  videoUpload.single('file')(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return next(badRequest(`Videos can be at most ${env.TESTIMONIAL_VIDEO_MAX_MB} MB. Trim it or record at 720p.`));
    return next(err);
  });
}, async (req, res) => {
  const tmp = req.file?.path;
  try {
    if (!tmp) throw badRequest('Choose a video to upload');
    const doc = await Testimonial.findById(req.params.id);
    if (!doc) throw notFound();
    const info = await sniffVideo(tmp);
    if (!info) throw badRequest('The file is not a valid MP4, MOV or WebM video');
    const sha256 = await sha256File(tmp);
    const filename = `${doc._id}-${randomUUID().slice(0, 8)}.${info.ext}`;
    await rename(tmp, videoPath(filename));
    const old = doc.video?.filename;
    const wasPublished = doc.isApproved;
    doc.video = { filename, originalName: clean(path.basename(req.file.originalname || '')).slice(0, 120), mimeType: info.type, sizeBytes: req.file.size, sha256, uploadedAt: new Date() };
    // A new video has to be watched and approved again before it goes live
    doc.videoPrivacyChecked = false;
    doc.isApproved = false;
    await doc.save();
    if (old && old !== filename) await unlink(videoPath(old)).catch(() => {});
    await audit(req, 'TESTIMONIAL_VIDEO_UPLOAD', 'TESTIMONIAL', doc._id, { video: { from: old || null, to: doc.video.originalName } });
    res.status(201).json({ data: doc, unpublished: wasPublished });
  } finally {
    if (tmp) await unlink(tmp).catch(() => {});
  }
});

router.get('/testimonials/:id/video', requirePermission('content'), validate({ params: idParam }), async (req, res) => {
  const doc = await Testimonial.findById(req.params.id);
  if (!doc?.video?.filename || !(await streamVideo(req, res, doc.video, { isPublic: false }))) throw notFound('No video uploaded');
});

router.delete('/testimonials/:id/video', requirePermission('content'), validate({ params: idParam }), async (req, res) => {
  const doc = await Testimonial.findById(req.params.id);
  if (!doc) throw notFound();
  const old = doc.video?.filename;
  doc.video = undefined;
  doc.videoPrivacyChecked = false;
  await doc.save();
  if (old) await unlink(videoPath(old)).catch(() => {});
  await audit(req, 'TESTIMONIAL_VIDEO_DELETE', 'TESTIMONIAL', doc._id, { video: { from: old, to: null } });
  res.json({ data: doc });
});

/* ------------------------------------------------------------------ images */

const MEDIA_DIR = () => path.resolve(env.UPLOAD_DIR, 'public-media');
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.PUBLIC_MEDIA_MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (EXT[file.mimetype] ? cb(null, true) : cb(badRequest('Upload a JPEG, PNG or WebP image'))),
});

/** Detect the real type and pixel size from the file's bytes (never trust the client). */
export function imageInfo(buf) {
  if (buf.length > 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return { type: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 30 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') {
    const kind = buf.subarray(12, 16).toString();
    if (kind === 'VP8 ') return { type: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { type: 'image/webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { type: 'image/webp', width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf))
        return { type: 'image/jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
    return { type: 'image/jpeg', width: null, height: null };
  }
  return null;
}

router.get('/media', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const [data, total] = await Promise.all([MediaAsset.find().sort({ createdAt: -1 }).skip((page - 1) * 60).limit(60), MediaAsset.countDocuments()]);
  res.json({ data: data.map((m) => ({ ...m.toObject(), url: `/api/v1/public/media/${m._id}` })), total, page });
});

router.post('/media', requirePermission('content', 'nurses', 'locations'), upload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Choose an image to upload');
  const info = imageInfo(req.file.buffer);
  if (!info) throw badRequest('The file is not a valid JPEG, PNG or WebP image');
  if (info.width && (info.width > 8000 || info.height > 8000)) throw badRequest('Images must be at most 8000 × 8000 pixels');
  const sha256 = createHash('sha256').update(req.file.buffer).digest('hex');
  const existing = await MediaAsset.findOne({ sha256 });
  if (existing) return res.status(200).json({ data: { ...existing.toObject(), url: `/api/v1/public/media/${existing._id}` }, duplicate: true });
  const alt = clean(String(req.body.alt || '')).slice(0, 200);
  const doc = new MediaAsset({
    mimeType: info.type,
    sizeBytes: req.file.size,
    width: info.width,
    height: info.height,
    sha256,
    alt,
    credit: clean(String(req.body.credit || '')).slice(0, 200) || undefined,
    originalName: clean(path.basename(req.file.originalname || '')).slice(0, 120),
    uploadedBy: req.user._id,
    filename: 'pending',
  });
  doc.filename = `${doc._id}.${EXT[info.type]}`;
  await mkdir(MEDIA_DIR(), { recursive: true });
  await writeFile(path.join(MEDIA_DIR(), doc.filename), req.file.buffer, { mode: 0o640 });
  await doc.save();
  await audit(req, 'MEDIA_UPLOAD', 'MediaAsset', doc._id, { file: { to: doc.originalName } });
  res.status(201).json({ data: { ...doc.toObject(), url: `/api/v1/public/media/${doc._id}` } });
});

router.patch('/media/:id', requirePermission('content', 'nurses', 'locations'), validate({ params: idParam, body: z.object({ alt: optStr(200), credit: optStr(200) }) }), async (req, res) => {
  const doc = await MediaAsset.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after' });
  if (!doc) throw notFound();
  res.json({ data: { ...doc.toObject(), url: `/api/v1/public/media/${doc._id}` } });
});

router.delete('/media/:id', requirePermission('content'), validate({ params: idParam }), async (req, res) => {
  const doc = await MediaAsset.findById(req.params.id);
  if (!doc) throw notFound();
  const id = doc._id;
  const used =
    (await CareService.exists({ 'website.imageId': id })) ||
    (await City.exists({ heroImageId: id })) ||
    (await Testimonial.exists({ photoId: id })) ||
    (await User.exists({ 'publicProfile.photoId': id })) ||
    (await BlogPost.exists({ coverImageId: id }));
  if (used) throw conflict('This image is in use on the website. Replace it there first.');
  await doc.deleteOne();
  await unlink(path.join(MEDIA_DIR(), doc.filename)).catch(() => {});
  await audit(req, 'MEDIA_DELETE', 'MediaAsset', id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ services (website presentation) */

router.get('/services', async (_req, res) => {
  res.json({ data: await CareService.find().populate('categoryId', 'name').sort({ 'website.order': 1, name: 1 }) });
});

const serviceWebsiteBody = z
  .object({
    show: z.boolean(),
    slug: slugStr.or(z.literal('')),
    shortDescription: optStr(300),
    longDescription: optStr(6000),
    imageId: optId,
    imageAlt: optStr(200),
    icon: optStr(40),
    benefits: strList(160, 12),
    inclusions: strList(160, 20),
    exclusions: strList(160, 20),
    idealFor: strList(160, 12),
    faqs: z.array(faq).max(12),
    cityIds: ids,
    order: z.number().int().min(0).max(1000),
    featured: z.boolean(),
    seoTitle: optStr(70),
    seoDescription: optStr(170),
  })
  .partial();

router.patch('/services/:id', requirePermission('content'), validate({ params: idParam, body: serviceWebsiteBody }), async (req, res) => {
  const svc = await CareService.findById(req.params.id);
  if (!svc) throw notFound();
  const before = svc.website?.toObject?.() || {};
  const next = { ...before, ...req.body };
  if (next.slug === '') next.slug = undefined;
  svc.website = next;
  await svc.save().catch((e) => dupKey(e, 'Another service already uses this web address'));
  await audit(req, 'SERVICE_WEBSITE_UPDATE', 'CareService', svc._id, diff(before, req.body));
  res.json({ data: svc });
});

/* ------------------------------------------------------------------ blog */

const blogBody = z.object({
  title: str(140, 3),
  slug: slugStr.optional(),
  excerpt: optStr(300),
  body: str(30000, 20),
  coverImageId: optId,
  coverImageAlt: optStr(200),
  author: optStr(80),
  language: z.enum(['en', 'ta']).optional(),
  reviewedBy: optStr(120),
  reviewedAt: z.union([z.coerce.date(), z.literal(''), z.null()]).optional().transform((v) => v || null),
  serviceIds: ids.optional(),
  tags: strList(40, 10).optional(),
  status: z.enum(['DRAFT', 'PUBLISHED']).optional(),
  seo: seo.optional(),
});
crud('/blog', BlogPost, {
  perm: 'content',
  body: blogBody,
  entity: 'BLOG_POST',
  sort: { createdAt: -1 },
  dupMessage: 'An article with this web address already exists',
  beforeSave: (b, doc, req) => {
    const out = !doc && !b.slug ? { ...b, slug: slugify(b.title) } : { ...b };
    if (!doc) out.createdBy = req.user._id;
    if (out.status === 'PUBLISHED' && !doc?.publishedAt) out.publishedAt = new Date();
    return out;
  },
});

/* ------------------------------------------------------------------ nurses */

const NURSE_FIELDS = 'name gender email mobile status employeeId professional.yearsOfExperience professional.languages professional.specializations professional.verificationStatus professional.qualifications publicProfile createdAt';

router.get('/nurses', requirePermission('nurses', 'bookings.assign'), async (_req, res) => {
  const [nurses, loads] = await Promise.all([
    User.find({ role: ROLES.NURSE }).select(NURSE_FIELDS).sort({ 'name.first': 1 }),
    Assignment.aggregate([{ $match: { active: true } }, { $group: { _id: '$nurseId', n: { $sum: 1 } } }]),
  ]);
  const load = Object.fromEntries(loads.map((l) => [String(l._id), l.n]));
  res.json({ data: nurses.map((n) => ({ ...n.toObject(), activePatients: load[String(n._id)] || 0 })) });
});

const nurseCreate = z.object({
  email: z.email().optional(),
  mobile: z.string().regex(/^\+?\d{8,15}$/, 'Mobile must be 8-15 digits').optional(),
  password: passwordSchema,
  name: z.object({ first: str(80, 1), last: optStr(80) }),
  gender: z.enum(['FEMALE', 'MALE', 'OTHER']).optional(),
  employeeId: optStr(40),
});
router.post('/nurses', requirePermission('nurses'), validate({ body: nurseCreate }), async (req, res) => {
  const { password, ...rest } = req.body;
  if (!rest.email && !rest.mobile) throw badRequest('Email or mobile is required');
  const user = await User.create({ ...rest, role: ROLES.NURSE, passwordHash: await hashPassword(password), createdBy: req.user._id }).catch((e) =>
    dupKey(e, 'An account with this email or mobile already exists'),
  );
  await audit(req, 'USER_CREATE', 'User', user._id, { role: { to: ROLES.NURSE } });
  res.status(201).json({ data: await User.findById(user._id).select(NURSE_FIELDS) });
});

const nurseProfileBody = z.object({
  gender: z.enum(['FEMALE', 'MALE', 'OTHER']).optional(),
  professional: z
    .object({
      yearsOfExperience: z.number().int().min(0).max(60),
      languages: strList(40, 10),
      specializations: strList(80, 20),
      qualifications: z.array(z.object({ title: str(120, 1), institution: optStr(160), year: z.number().int().min(1950).max(2100).optional() })).max(20),
    })
    .partial()
    .optional(),
  publicProfile: z
    .object({
      show: z.boolean(),
      displayName: optStr(60),
      headline: optStr(120),
      bio: optStr(800),
      qualification: z.enum(QUALIFICATIONS).nullable(),
      experienceYears: z.number().int().min(0).max(60).nullable(),
      languages: strList(40, 10),
      skills: strList(80, 20),
      cityIds: ids,
      serviceIds: ids,
      photoId: optId,
      availability: z.enum(['AVAILABLE', 'LIMITED', 'UNAVAILABLE']),
    })
    .partial()
    .optional(),
});
router.patch('/nurses/:id', requirePermission('nurses'), validate({ params: idParam, body: nurseProfileBody }), async (req, res) => {
  const user = await User.findOne({ _id: req.params.id, role: ROLES.NURSE });
  if (!user) throw notFound('Nurse not found');
  const before = { gender: user.gender, professional: user.professional?.toObject?.(), publicProfile: user.publicProfile?.toObject?.() };
  if (req.body.gender) user.gender = req.body.gender;
  if (req.body.professional) user.professional = { ...(user.professional?.toObject?.() || {}), ...req.body.professional };
  if (req.body.publicProfile) {
    const pp = { ...(user.publicProfile?.toObject?.() || {}), ...req.body.publicProfile };
    // Text a reviewer approved must be re-approved after it changes
    const reviewed = ['displayName', 'headline', 'bio', 'photoId', 'qualification', 'experienceYears'];
    if (pp.approved && reviewed.some((k) => k in req.body.publicProfile && String(req.body.publicProfile[k] ?? '') !== String(before.publicProfile?.[k] ?? ''))) {
      pp.approved = false;
      pp.approvedBy = undefined;
      pp.approvedAt = undefined;
    }
    user.publicProfile = pp;
  }
  await user.save();
  await audit(req, 'NURSE_PROFILE_UPDATE', 'User', user._id, diff(before, req.body));
  res.json({ data: await User.findById(user._id).select(NURSE_FIELDS) });
});

router.post('/nurses/:id/approval', requirePermission('nurses'), validate({ params: idParam, body: z.object({ approved: z.boolean(), note: optStr(300) }) }), async (req, res) => {
  const user = await User.findOne({ _id: req.params.id, role: ROLES.NURSE });
  if (!user) throw notFound('Nurse not found');
  const pp = user.publicProfile?.toObject?.() || {};
  if (req.body.approved && !(pp.displayName || user.name?.first)) throw badRequest('Add a display name before approving');
  user.publicProfile = { ...pp, approved: req.body.approved, approvedBy: req.body.approved ? req.user._id : undefined, approvedAt: req.body.approved ? new Date() : undefined };
  await user.save();
  await audit(req, req.body.approved ? 'NURSE_PROFILE_APPROVE' : 'NURSE_PROFILE_REJECT', 'User', user._id, { approved: { from: !!pp.approved, to: req.body.approved } }, { note: req.body.note });
  res.json({ data: await User.findById(user._id).select(NURSE_FIELDS) });
});

router.post(
  '/nurses/:id/status',
  requirePermission('nurses'),
  validate({ params: idParam, body: z.object({ status: z.enum([ACCOUNT_STATUS.ACTIVE, ACCOUNT_STATUS.SUSPENDED, ACCOUNT_STATUS.DEACTIVATED]), reason: optStr(300) }) }),
  async (req, res) => {
    const user = await User.findOne({ _id: req.params.id, role: ROLES.NURSE });
    if (!user) throw notFound('Nurse not found');
    const from = user.status;
    user.status = req.body.status;
    user.statusReason = req.body.reason;
    if (req.body.status !== ACCOUNT_STATUS.ACTIVE) user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    if (req.body.status !== ACCOUNT_STATUS.ACTIVE) await revokeAllSessions(user._id, `ACCOUNT_${req.body.status}`);
    if (req.body.status === ACCOUNT_STATUS.DEACTIVATED)
      await Assignment.updateMany({ nurseId: user._id, active: true }, { active: false, endDate: new Date(), endedBy: req.user._id, reason: 'NURSE_DEACTIVATED' });
    await audit(req, 'USER_STATUS_CHANGE', 'User', user._id, { status: { from, to: user.status } }, { reason: req.body.reason });
    res.json({ data: await User.findById(user._id).select(NURSE_FIELDS) });
  },
);

/** Assignment history: patient codes and dates only. */
router.get('/nurses/:id/assignments', requirePermission('nurses', 'bookings.assign'), validate({ params: idParam }), async (req, res) => {
  const data = await Assignment.find({ nurseId: req.params.id }).populate('patientId', 'patientCode').sort({ createdAt: -1 }).limit(200);
  const bookings = await WebsiteRequest.find({ nurseId: req.params.id }).select('reference status serviceName location.city schedule.startDate').sort({ createdAt: -1 }).limit(200);
  res.json({ data, bookings });
});

/* ------------------------------------------------------------------ admin team (Super Admin) */

router.get('/team', requirePermission('team'), async (_req, res) => {
  const data = await User.find({ role: ROLES.ADMIN }).select('name email mobile status adminRole lastLoginAt createdAt').sort({ 'name.first': 1 });
  res.json({ data: data.map((u) => ({ ...u.toObject(), adminRole: adminRoleOf(u) })), roles: ADMIN_ROLES });
});

router.post(
  '/team',
  requirePermission('team'),
  validate({ body: nurseCreate.omit({ gender: true }).extend({ adminRole: z.enum(ADMIN_ROLES) }) }),
  async (req, res) => {
    const { password, ...rest } = req.body;
    if (!rest.email && !rest.mobile) throw badRequest('Email or mobile is required');
    const user = await User.create({ ...rest, role: ROLES.ADMIN, passwordHash: await hashPassword(password), createdBy: req.user._id }).catch((e) =>
      dupKey(e, 'An account with this email or mobile already exists'),
    );
    await audit(req, 'USER_CREATE', 'User', user._id, { role: { to: ROLES.ADMIN }, adminRole: { to: user.adminRole } });
    res.status(201).json({ data: { _id: user._id, name: user.name, email: user.email, adminRole: user.adminRole, status: user.status } });
  },
);

router.patch('/team/:id', requirePermission('team'), validate({ params: idParam, body: z.object({ adminRole: z.enum(ADMIN_ROLES) }) }), async (req, res) => {
  const user = await User.findOne({ _id: req.params.id, role: ROLES.ADMIN });
  if (!user) throw notFound('Admin not found');
  const from = adminRoleOf(user);
  if (String(user._id) === String(req.user._id) && req.body.adminRole !== 'SUPER_ADMIN') throw badRequest('You cannot remove your own Super Admin role');
  if (from === 'SUPER_ADMIN' && req.body.adminRole !== 'SUPER_ADMIN') {
    const supers = await User.countDocuments({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, $or: [{ adminRole: 'SUPER_ADMIN' }, { adminRole: { $exists: false } }, { adminRole: null }] });
    if (supers <= 1) throw badRequest('Keep at least one active Super Admin');
  }
  user.adminRole = req.body.adminRole;
  user.tokenVersion = (user.tokenVersion || 0) + 1; // new permissions apply at next sign-in
  await user.save();
  await revokeAllSessions(user._id, 'ROLE_CHANGED');
  await audit(req, 'ADMIN_ROLE_CHANGE', 'User', user._id, { adminRole: { from, to: req.body.adminRole } });
  res.json({ data: { _id: user._id, name: user.name, adminRole: user.adminRole } });
});

/* ------------------------------------------------------------------ statistics (dashboard) */

router.get('/stats', requirePermission('dashboard'), async (_req, res) => {
  const since = new Date(Date.now() - 29 * 86400_000);
  since.setUTCHours(0, 0, 0, 0);
  const [byStatus, byCity, byService, daily, enquiries, activeNurses, pricedTotals] = await Promise.all([
    WebsiteRequest.aggregate([{ $match: { type: 'BOOKING' } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    WebsiteRequest.aggregate([{ $match: { type: 'BOOKING' } }, { $group: { _id: { $ifNull: ['$location.city', 'Unknown'] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 12 }]),
    WebsiteRequest.aggregate([{ $match: { type: 'BOOKING' } }, { $group: { _id: { $ifNull: ['$serviceName', 'Unknown'] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]),
    WebsiteRequest.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } }, t: '$type' }, n: { $sum: 1 } } },
    ]),
    WebsiteRequest.aggregate([{ $match: { type: { $in: ['CALLBACK', 'CONTACT'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    User.countDocuments({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }),
    WebsiteRequest.aggregate([
      { $match: { type: 'BOOKING', status: { $in: ['CONFIRMED', 'NURSE_ASSIGNED', 'SERVICE_STARTED', 'COMPLETED'] }, 'pricing.isCustomQuote': { $ne: true } } },
      { $group: { _id: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 'completed', 'confirmed'] }, total: { $sum: '$pricing.total' }, n: { $sum: 1 } } },
    ]),
  ]);
  const status = Object.fromEntries(BOOKING_STATUS.map((s) => [s, 0]));
  for (const r of byStatus) status[r._id] = r.n;
  const days = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(since.getTime() + i * 86400_000 + 5.5 * 3600_000).toISOString().slice(0, 10);
    const pick = (t) => daily.find((x) => x._id.d === d && x._id.t === t)?.n || 0;
    days.push({ date: d, bookings: pick('BOOKING'), enquiries: pick('CALLBACK') + pick('CONTACT') });
  }
  const enq = Object.fromEntries(enquiries.map((e) => [e._id, e.n]));
  const est = Object.fromEntries(pricedTotals.map((p) => [p._id, { total: p.total, count: p.n }]));
  res.json({
    bookings: { total: Object.values(status).reduce((a, b) => a + b, 0), byStatus: status },
    enquiries: { new: enq.NEW || 0, contacted: enq.CONTACTED || 0, closed: enq.CLOSED || 0 },
    activeNurses,
    byCity: byCity.map((c) => ({ city: c._id, count: c.n })),
    byService: byService.map((c) => ({ service: c._id, count: c.n })),
    daily: days,
    // Estimated values from booking price summaries (no payment data is recorded)
    estimatedValue: { confirmed: est.confirmed || { total: 0, count: 0 }, completed: est.completed || { total: 0, count: 0 } },
  });
});

export default router;
