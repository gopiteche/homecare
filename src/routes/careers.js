/**
 * Careers: public vacancies and job applications (with resume upload), and the admin side
 * (vacancies, applications, resume download, status, notes, CSV export).
 *
 *   Public  GET  /public/careers · GET /public/careers/:slug · POST /public/careers/apply (multipart)
 *   Admin   /admin/website/careers/*  (permission "careers")
 *
 * Resumes: PDF, DOC or DOCX up to 5 MB, checked by content (not the browser's type), stored
 * encrypted (AES-256-GCM) outside the web root and served only to signed-in admins.
 * Messages to the candidate and the HR team never include the resume or the candidate's message.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env, isTest } from '../config/env.js';
import { logger } from '../config/logger.js';
import { MessageLog, Setting, User } from '../models/index.js';
import { APPLICATION_STATUS, EMPLOYMENT_TYPES, JOB_CATEGORIES, JobApplication, JobOpening } from '../models/Careers.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { PERMISSIONS, requirePermission } from '../middleware/adminAccess.js';
import { audit } from '../services/auditService.js';
import { sendWebsiteMessage } from '../services/messagingService.js';
import { notify } from '../services/notificationService.js';
import { emitToRole } from '../services/realtime.js';
import { slugify } from '../services/websiteCatalog.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { decryptBlob, encryptBlob } from './files.js';

const UPLOAD_ROOT = path.resolve(env.UPLOAD_DIR);
const RESUME_MAX_MB = 5;
const RESUME_TYPES = new Map([
  ['application/pdf', '.pdf'],
  ['application/msword', '.doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
]);
const istToday = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** PDF, Word 97–2003 (OLE container) or DOCX (zip holding word/…) – from the bytes. */
export function sniffResume(buf) {
  if (buf.subarray(0, 4).toString() === '%PDF') return 'application/pdf';
  if (buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'application/msword';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04 && buf.includes(Buffer.from('word/'))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: RESUME_MAX_MB * 1024 * 1024, files: 1, fields: 20, fieldSize: 8 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    return ['.pdf', '.doc', '.docx'].includes(ext) ? cb(null, true) : cb(badRequest('Upload your resume as a PDF, DOC or DOCX file', [{ path: 'resume', message: 'Use a PDF, DOC or DOCX file' }]));
  },
});
/** Multer errors (too large, wrong field) → the same 400 shape as validation errors. */
const resumeUpload = (req, res, next) =>
  upload.single('resume')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? `The resume must be ${RESUME_MAX_MB} MB or smaller` : 'Could not read the upload';
      return next(badRequest(message, [{ path: 'resume', message }]));
    }
    return next(err);
  });

const applyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: isTest ? 10_000 : 6,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'TOO_MANY_REQUESTS', message: 'Too many applications from this network. Please try again later or email us.' } },
});

// eslint-disable-next-line no-control-regex
const clean = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim();
const str = (max, min = 0, msg) => z.string().max(max * 2).transform(clean).pipe(z.string().min(min, msg).max(max));
const strList = (max, n = 20) => z.array(str(max, 1)).max(n);

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newReference = () => `JA-${[...randomBytes(8)].map((b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('')}`;
const mask = (to) => (to.includes('@') ? to.replace(/^(.).*(@.*)$/, '$1***$2') : `******${to.slice(-4)}`);

/* ------------------------------------------------------------------ public */

const visible = () => ({ show: true, $or: [{ closingDate: { $exists: false } }, { closingDate: null }, { closingDate: '' }, { closingDate: { $gte: istToday() } }] });

const publicOpening = (o) => ({
  _id: o._id,
  title: o.title,
  slug: o.slug,
  category: o.category,
  summary: o.summary,
  description: o.description,
  responsibilities: o.responsibilities,
  qualifications: o.qualifications,
  experience: o.experience,
  location: o.location,
  employmentType: o.employmentType,
  salary: o.salary || null,
  openings: o.openings ?? null,
  closingDate: o.closingDate || null,
  postedAt: o.createdAt,
  isSample: !!o.isSample,
});

export const publicCareers = Router();

publicCareers.get('/public/careers', async (_req, res) => {
  const data = await JobOpening.find(visible()).sort({ order: 1, createdAt: -1 });
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ data: data.map(publicOpening) });
});

publicCareers.get('/public/careers/:slug', validate({ params: z.object({ slug: z.string().max(100) }) }), async (req, res) => {
  const o = await JobOpening.findOne({ ...visible(), slug: req.params.slug.toLowerCase() });
  if (!o) throw notFound('This vacancy is no longer open');
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ opening: publicOpening(o) });
});

const applyBody = z.object({
  openingId: z.union([objectId, z.literal('GENERAL')]),
  name: str(100, 2, 'Enter your full name'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address').max(120),
  phone: z
    .string()
    .transform((s) => s.replace(/[\s-]/g, '').replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, ''))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number')),
  qualification: str(120, 2, 'Enter your qualification'),
  experienceYears: z.coerce.number({ invalid_type_error: 'Enter years of experience' }).min(0, 'Enter 0 or more').max(60),
  currentLocation: str(120, 2, 'Enter your current city or area'),
  message: str(2000).optional(),
  consent: z.literal('true', { errorMap: () => ({ message: 'Please agree so we can contact you about this application' }) }),
  sourcePage: z.string().max(200).optional(),
  website: z.string().max(200).optional(), // honeypot
});

async function hrRecipients() {
  const rows = await Setting.find({ key: { $in: ['careersAlerts', 'bookingAlerts'] } });
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return s.careersAlerts?.emails?.length ? s.careersAlerts.emails : s.bookingAlerts?.emails || [];
}

async function brandName() {
  return (await Setting.findOne({ key: 'organizationName' }))?.value || 'Clinician India';
}

async function send(appDoc, m, template) {
  let status;
  let error;
  try {
    status = await sendWebsiteMessage({ ...m, template });
  } catch (err) {
    status = 'FAILED';
    error = String(err.message || err).slice(0, 200);
  }
  await MessageLog.create({ channel: m.channel, to: mask(m.to), template: `${template}:${appDoc.reference}`, status, error });
  return status;
}

/** Candidate confirmation + HR alerts (in-app, live, email). Never throws; true when the confirmation email was sent. */
async function announce(appDoc) {
  let emailed = false;
  try {
    const brand = await brandName();
    emailed = (await send(appDoc, {
      channel: 'EMAIL',
      to: appDoc.email,
      subject: `We received your application – ${appDoc.position}`,
      text: `Dear ${appDoc.name},\n\nThank you for applying for ${appDoc.position} at ${brand}. Your reference is ${appDoc.reference}.\n\nOur team reviews every application. If your profile matches the role, we will contact you by phone or email to arrange the next step.\n\nPlease do not reply with documents – if we need anything else, we will ask.\n\n${brand}`,
    }, 'job_application_received')) === 'SENT';

    const careersRoles = Object.entries(PERMISSIONS).filter(([, p]) => p.includes('careers')).map(([r]) => r);
    const admins = await User.find({ role: ROLES.ADMIN, status: ACCOUNT_STATUS.ACTIVE, $or: [{ adminRole: { $in: careersRoles } }, { adminRole: { $exists: false } }, { adminRole: null }] }).select('_id');
    const title = 'New job application';
    const body = `${appDoc.reference} · ${appDoc.position} · ${appDoc.experienceYears} yr${appDoc.experienceYears === 1 ? '' : 's'} experience`;
    await Promise.all(admins.map((a) => notify(a._id, { type: 'JOB_APPLICATION', title, body, data: { jobApplicationId: String(appDoc._id) } })));
    emitToRole(ROLES.ADMIN, 'admin:job-application', { _id: appDoc._id, reference: appDoc.reference, title, body });

    const link = `${env.ADMIN_PORTAL_URL.replace(/\/$/, '')}/careers?open=${appDoc._id}`;
    for (const to of await hrRecipients()) {
      await send(appDoc, {
        channel: 'EMAIL',
        to,
        subject: `${title} – ${appDoc.position} (${appDoc.reference})`,
        text: `${title}\n\nReference: ${appDoc.reference}\nPosition: ${appDoc.position}\nExperience: ${appDoc.experienceYears} years\nLocation: ${appDoc.currentLocation}\n\nOpen it in the admin portal to see the candidate's details and resume:\n${link}\n\nFor privacy, contact details and the resume are available only in the admin portal.`,
      }, 'job_application_hr');
    }
  } catch (err) {
    logger.error({ err }, 'Job application notifications failed');
  }
  return emailed;
}

publicCareers.post('/public/careers/apply', applyLimiter, resumeUpload, validate({ body: applyBody }), async (req, res) => {
  const b = req.body;
  // Bots fill the hidden field: pretend success, store nothing.
  if (b.website) return res.status(201).json({ application: { reference: newReference(), position: 'Application' } });
  if (!req.file) throw badRequest('Please attach your resume', [{ path: 'resume', message: 'Attach your resume (PDF, DOC or DOCX)' }]);
  const mime = sniffResume(req.file.buffer);
  if (!mime) throw badRequest('The resume must be a real PDF, DOC or DOCX file', [{ path: 'resume', message: 'This file is not a PDF, DOC or DOCX' }]);

  let position = 'General application';
  let openingId;
  if (b.openingId !== 'GENERAL') {
    const o = await JobOpening.findOne({ ...visible(), _id: b.openingId });
    if (!o) throw badRequest('This vacancy has closed. Please choose another position.', [{ path: 'openingId', message: 'This vacancy has closed' }]);
    position = o.title;
    openingId = o._id;
  }

  // One application per person per vacancy within 30 days.
  const dup = await JobApplication.findOne({ openingId: openingId ?? null, $or: [{ email: b.email }, { phone: b.phone }], createdAt: { $gte: new Date(Date.now() - 30 * 86_400_000) } });
  if (dup) throw conflict(`You have already applied for this position (reference ${dup.reference}). We will contact you if your profile matches.`);

  const key = `careers/${new Date().toISOString().slice(0, 7)}/${randomUUID()}${RESUME_TYPES.get(mime)}.enc`;
  const full = path.join(UPLOAD_ROOT, key);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, encryptBlob(req.file.buffer), { mode: 0o600 });

  const safeName = `${b.name.replace(/[^\p{L}\p{N} ]+/gu, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'candidate'}-resume${RESUME_TYPES.get(mime)}`;
  let doc;
  for (let i = 0; i < 3 && !doc; i += 1) {
    try {
      doc = await JobApplication.create({
        reference: newReference(),
        openingId,
        position,
        name: b.name,
        email: b.email,
        phone: b.phone,
        qualification: b.qualification,
        experienceYears: b.experienceYears,
        currentLocation: b.currentLocation,
        message: b.message || '',
        resume: { storageKey: key, fileName: safeName, mimeType: mime, sizeBytes: req.file.size, sha256: createHash('sha256').update(req.file.buffer).digest('hex') },
        consent: true,
        sourcePage: b.sourcePage,
        history: [{ to: 'PENDING', byName: 'Website' }],
      });
    } catch (err) {
      if (err?.code !== 11000) {
        await fs.promises.unlink(full).catch(() => {});
        throw err;
      }
    }
  }
  const emailed = await announce(doc);
  res.status(201).json({ application: { reference: doc.reference, position: doc.position, emailed } });
});

/* ------------------------------------------------------------------ admin */

export const adminCareers = Router();
adminCareers.use(requirePermission('careers'));

const openingBody = z.object({
  title: str(120, 2),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and hyphens').max(80).optional(),
  category: z.enum(JOB_CATEGORIES).optional(),
  summary: str(300).optional(),
  description: str(6000).optional(),
  responsibilities: strList(300).optional(),
  qualifications: strList(300).optional(),
  experience: str(160).optional(),
  location: str(160).optional(),
  employmentType: z.enum(EMPLOYMENT_TYPES).optional(),
  salary: str(120).optional(),
  openings: z.union([z.number().int().min(1).max(999), z.null()]).optional(),
  closingDate: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date'), z.literal(''), z.null()]).optional(),
  show: z.boolean().optional(),
  order: z.number().int().min(0).max(9999).optional(),
});

adminCareers.get('/openings', async (_req, res) => {
  const [data, counts] = await Promise.all([
    JobOpening.find().sort({ order: 1, createdAt: -1 }),
    JobApplication.aggregate([{ $group: { _id: '$openingId', n: { $sum: 1 } } }]),
  ]);
  const byId = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  res.json({ data: data.map((o) => ({ ...o.toObject(), applications: byId[String(o._id)] || 0 })) });
});

const dupSlug = (err) => {
  if (err?.code === 11000) throw conflict('Another vacancy already uses this web address (slug)');
  throw err;
};

adminCareers.post('/openings', validate({ body: openingBody }), async (req, res) => {
  const doc = await JobOpening.create({ ...req.body, slug: req.body.slug || slugify(req.body.title), isSample: false }).catch(dupSlug);
  await audit(req, 'JOB_OPENING_CREATE', 'JobOpening', doc._id, { title: { to: doc.title } });
  res.status(201).json({ data: doc });
});

adminCareers.patch('/openings/:id', validate({ params: idParam, body: openingBody.partial() }), async (req, res) => {
  const doc = await JobOpening.findById(req.params.id);
  if (!doc) throw notFound();
  doc.set({ ...req.body, isSample: false }); // an edited vacancy is the business's own
  await doc.save().catch(dupSlug);
  await audit(req, 'JOB_OPENING_UPDATE', 'JobOpening', doc._id, Object.fromEntries(Object.keys(req.body).map((k) => [k, { to: req.body[k] }])));
  res.json({ data: doc });
});

adminCareers.delete('/openings/:id', validate({ params: idParam }), async (req, res) => {
  const doc = await JobOpening.findById(req.params.id);
  if (!doc) throw notFound();
  await doc.deleteOne(); // applications keep their position title
  await audit(req, 'JOB_OPENING_DELETE', 'JobOpening', doc._id, { title: { from: doc.title, to: null } });
  res.json({ ok: true });
});

const listQuery = z.object({
  status: z.enum(APPLICATION_STATUS).optional(),
  openingId: z.union([objectId, z.literal('GENERAL')]).optional(),
  q: z.string().max(100).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function filterFrom(q) {
  const f = {};
  if (q.status) f.status = q.status;
  if (q.openingId) f.openingId = q.openingId === 'GENERAL' ? null : q.openingId;
  if (q.q) {
    const rx = new RegExp(escapeRx(q.q.trim()), 'i');
    f.$or = [{ name: rx }, { email: rx }, { phone: rx }, { reference: rx }, { position: rx }, { qualification: rx }, { currentLocation: rx }];
  }
  if (q.from || q.to) {
    f.createdAt = {};
    if (q.from) f.createdAt.$gte = new Date(`${q.from}T00:00:00+05:30`);
    if (q.to) f.createdAt.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
  }
  return f;
}

const listFields = '-resume.storageKey -notes -history';

adminCareers.get('/applications', validate({ query: listQuery }), async (req, res) => {
  const q = req.query;
  const f = filterFrom(q);
  const { status: _s, ...noStatus } = f;
  const [data, total, counts] = await Promise.all([
    JobApplication.find(f).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).select(listFields),
    JobApplication.countDocuments(f),
    JobApplication.aggregate([{ $match: noStatus }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  res.json({ data, total, page: q.page, limit: q.limit, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) });
});

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheet formulas from running
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

adminCareers.get('/applications/export.csv', validate({ query: listQuery.omit({ page: true, limit: true }) }), async (req, res) => {
  const rows = await JobApplication.find(filterFrom(req.query)).sort({ createdAt: -1 }).limit(5000).select(listFields);
  const head = ['Reference', 'Received', 'Position', 'Name', 'Email', 'Mobile', 'Qualification', 'Experience (years)', 'Current location', 'Status', 'Interview'];
  const lines = rows.map((r) => [r.reference, r.createdAt.toISOString(), r.position, r.name, r.email, r.phone, r.qualification, r.experienceYears, r.currentLocation, r.status, r.interviewAt ? r.interviewAt.toISOString() : ''].map(csvCell).join(','));
  await audit(req, 'JOB_APPLICATIONS_EXPORT', 'JobApplication', undefined, { rows: { to: rows.length } });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="job-applications-${istToday()}.csv"`);
  res.send(`\uFEFF${[head.join(','), ...lines].join('\n')}`);
});

adminCareers.get('/applications/:id', validate({ params: idParam }), async (req, res) => {
  const doc = await JobApplication.findById(req.params.id).select('-resume.storageKey');
  if (!doc) throw notFound();
  res.json({ data: doc });
});

adminCareers.get('/applications/:id/resume', validate({ params: idParam }), async (req, res) => {
  const doc = await JobApplication.findById(req.params.id);
  if (!doc) throw notFound();
  const full = path.join(UPLOAD_ROOT, doc.resume.storageKey);
  if (!full.startsWith(UPLOAD_ROOT + path.sep)) throw notFound();
  const plain = decryptBlob(await fs.promises.readFile(full).catch(() => {
    throw notFound('The resume file is missing');
  }));
  await audit(req, 'JOB_RESUME_DOWNLOAD', 'JobApplication', doc._id);
  res.set('Content-Type', doc.resume.mimeType);
  res.set('Content-Disposition', `attachment; filename="${doc.resume.fileName.replace(/"/g, '')}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, no-store');
  res.send(plain);
});

const patchBody = z.object({
  status: z.enum(APPLICATION_STATUS).optional(),
  interviewAt: z.union([z.string().datetime({ offset: true }), z.null()]).optional(),
  interviewNote: str(300).optional(),
});

adminCareers.patch('/applications/:id', validate({ params: idParam, body: patchBody }), async (req, res) => {
  const doc = await JobApplication.findById(req.params.id);
  if (!doc) throw notFound();
  const b = req.body;
  if (b.interviewAt !== undefined) doc.interviewAt = b.interviewAt ? new Date(b.interviewAt) : undefined;
  if (b.interviewNote !== undefined) doc.interviewNote = b.interviewNote;
  if (b.status && b.status !== doc.status) {
    if (b.status === 'INTERVIEW_SCHEDULED' && !doc.interviewAt) throw badRequest('Set the interview date and time first', [{ path: 'interviewAt', message: 'Choose the interview date and time' }]);
    doc.history.push({ from: doc.status, to: b.status, by: req.user._id, byName: [req.user.name?.first, req.user.name?.last].filter(Boolean).join(' ') });
    await audit(req, 'JOB_APPLICATION_STATUS', 'JobApplication', doc._id, { status: { from: doc.status, to: b.status } });
    doc.status = b.status;
  }
  await doc.save();
  const out = doc.toObject();
  delete out.resume.storageKey;
  res.json({ data: out });
});

adminCareers.post('/applications/:id/notes', validate({ params: idParam, body: z.object({ text: str(1000, 1) }) }), async (req, res) => {
  const doc = await JobApplication.findById(req.params.id);
  if (!doc) throw notFound();
  doc.notes.push({ text: req.body.text, by: req.user._id, byName: [req.user.name?.first, req.user.name?.last].filter(Boolean).join(' ') });
  await doc.save();
  const out = doc.toObject();
  delete out.resume.storageKey;
  res.status(201).json({ data: out });
});

/** Delete an application and its resume (for example on the candidate's request). */
adminCareers.delete('/applications/:id', validate({ params: idParam }), async (req, res) => {
  const doc = await JobApplication.findById(req.params.id);
  if (!doc) throw notFound();
  await fs.promises.unlink(path.join(UPLOAD_ROOT, doc.resume.storageKey)).catch(() => {});
  await doc.deleteOne();
  await audit(req, 'JOB_APPLICATION_DELETE', 'JobApplication', doc._id, { reference: { from: doc.reference, to: null } });
  res.json({ ok: true });
});

/** HR alert addresses (private; falls back to the booking-alert emails when empty). */
adminCareers.get('/settings', async (_req, res) => {
  res.json({ settings: (await Setting.findOne({ key: 'careersAlerts' }))?.value || { emails: [] } });
});
adminCareers.put('/settings', validate({ body: z.object({ emails: z.array(z.string().trim().toLowerCase().email('Enter a valid email address').max(120)).max(5) }) }), async (req, res) => {
  await Setting.findOneAndUpdate({ key: 'careersAlerts' }, { value: req.body, updatedBy: req.user._id }, { upsert: true });
  await audit(req, 'CAREERS_SETTINGS_UPDATE', 'Setting', undefined, { emails: { to: req.body.emails.length } });
  res.json({ settings: req.body });
});
