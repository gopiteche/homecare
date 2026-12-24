import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { Consultation, ConsultMessage, FileObject, User } from '../models/index.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { isClinical, isPatientSide, requirePatientSidePermission, resolvePatientAccess } from '../services/accessService.js';
import { audit } from '../services/auditService.js';
import { ROLES } from '../utils/constants.js';
import { emitToUser } from '../services/realtime.js';
import { attachSelfie, loadNurseVisit } from '../services/visitFlow.js';
import { badRequest, forbidden, notFound } from '../utils/errors.js';

/**
 * Files are stored on local disk, encrypted with AES-256-GCM (FILE_ENCRYPTION_KEY).
 * Layout: "HCE1" | 12-byte IV | 16-byte auth tag | ciphertext. Files written before
 * encryption was introduced (no "HCE1" header) are still served as-is.
 * To move to object storage, replace writeBlob/readBlob; encryption stays the same.
 */
const UPLOAD_ROOT = path.resolve(env.UPLOAD_DIR);
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

const ALLOWED = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/heic', '.heic'],
  ['application/pdf', '.pdf'],
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (ALLOWED.has(file.mimetype) ? cb(null, true) : cb(badRequest('Only JPEG, PNG, HEIC or PDF files are allowed'))),
});

/** Check magic bytes rather than trusting the client-supplied MIME type. */
function sniff(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString() === '%PDF') return 'application/pdf';
  if (buf.subarray(4, 12).toString().startsWith('ftyphei') || buf.subarray(4, 12).toString().startsWith('ftypmif1')) return 'image/heic';
  return null;
}

const MAGIC = Buffer.from('HCE1');
// Development falls back to a key derived from the JWT secret; staging/production refuse to start without FILE_ENCRYPTION_KEY.
const FILE_KEY = env.FILE_ENCRYPTION_KEY
  ? Buffer.from(env.FILE_ENCRYPTION_KEY, 'base64')
  : crypto.createHash('sha256').update(`file-key:${env.JWT_ACCESS_SECRET}`).digest();
if (FILE_KEY.length !== 32) throw new Error('FILE_ENCRYPTION_KEY must be 32 bytes, base64 encoded');

export function encryptBlob(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', FILE_KEY, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

export function decryptBlob(stored) {
  if (!stored.subarray(0, 4).equals(MAGIC)) return stored; // legacy plaintext file
  const decipher = crypto.createDecipheriv('aes-256-gcm', FILE_KEY, stored.subarray(4, 16));
  decipher.setAuthTag(stored.subarray(16, 32));
  return Buffer.concat([decipher.update(stored.subarray(32)), decipher.final()]);
}

async function storeFile(buffer, mime) {
  const key = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}${ALLOWED.get(mime)}.enc`;
  const full = path.join(UPLOAD_ROOT, key);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, encryptBlob(buffer), { mode: 0o600 });
  return key;
}

const RECORDING_TYPES = new Map([['video/webm', '.webm'], ['audio/webm', '.webm'], ['video/mp4', '.mp4']]);
const recordingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.RECORDING_MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (RECORDING_TYPES.has(file.mimetype.split(';')[0]) ? cb(null, true) : cb(badRequest('Recordings must be WebM or MP4'))),
});
/** WebM (EBML header) or MP4 (ftyp box) — checked from content, not the client's type. */
const isRecording = (buf) => buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) || buf.subarray(4, 8).toString() === 'ftyp';

const router = Router();

/**
 * Upload a consultation recording made in the browser. Only participants may upload, and only
 * against a recording that both participants consented to during the call.
 */
router.post('/consultations/:id/recordings/:recordingId', recordingUpload.single('file'), validate({ params: z.object({ id: objectId, recordingId: objectId }) }), async (req, res) => {
  if (!req.file) throw badRequest('file is required');
  const c = await Consultation.findById(req.params.id);
  if (!c) throw notFound('Consultation not found');
  if (!c.participantIds().includes(String(req.user._id))) throw forbidden('Only participants can upload a recording');
  const rec = c.recordings.id(req.params.recordingId);
  if (!rec || !rec.consentedBy) throw forbidden('No consented recording found');
  if (rec.fileId) throw badRequest('This recording was already uploaded');
  if (!isRecording(req.file.buffer)) throw badRequest('File content is not a recording');
  const mime = req.file.mimetype.split(';')[0];
  const key = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}${RECORDING_TYPES.get(mime)}.enc`;
  const full = path.join(UPLOAD_ROOT, key);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, encryptBlob(req.file.buffer), { mode: 0o600 });
  const doc = await FileObject.create({
    ownerType: 'PATIENT', patientId: c.patientId, consultationId: c._id, category: 'CONSULT_RECORDING',
    title: `Recording ${c.consultationNo} ${new Date(rec.startedAt).toISOString().slice(0, 16).replace('T', ' ')}`,
    storageKey: key, mimeType: mime, sizeBytes: req.file.size,
    sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
    consentConfirmed: true, visibility: 'CLINICAL_TEAM', uploadedBy: req.user._id,
  });
  rec.fileId = doc._id;
  await c.save();
  const m = await ConsultMessage.create({ consultationId: c._id, kind: 'SYSTEM', text: `Recording saved to the clinical record (${Math.round(req.file.size / 1024)} KB).` });
  for (const uid of new Set(c.participantIds())) emitToUser(uid, 'chat:message', { consultationId: String(c._id), message: m.toObject() });
  await audit(req, 'CONSULT_RECORDING_UPLOAD', 'FileObject', doc._id, undefined, { consultationId: String(c._id), sizeBytes: req.file.size });
  const out = doc.toObject();
  delete out.storageKey;
  res.status(201).json({ file: out });
});

router.post(
  '/patients/:id/files',
  upload.single('file'),
  validate({
    params: idParam,
    body: z.object({
      category: z.enum(['CLINICAL_PHOTO', 'LAB_REPORT', 'PRESCRIPTION', 'DISCHARGE_SUMMARY', 'ID_PROOF', 'OTHER']),
      title: z.string().max(200).optional(),
      visitId: objectId.optional(),
      consultationId: objectId.optional(),
      consentConfirmed: z.enum(['true', 'false']).optional(),
      visibility: z.enum(['CLINICAL_TEAM', 'PATIENT_AND_FAMILY', 'ADMIN_ONLY']).optional(),
    }),
  }),
  async (req, res) => {
    if (!req.file) throw badRequest('file is required');
    const ctx = await resolvePatientAccess(req.user, req.params.id);
    if (!['ADMIN', 'ASSIGNED_NURSE', 'ASSIGNED_DOCTOR', 'CONSULTING_DOCTOR', 'SELF'].includes(ctx.relation)) throw forbidden('You cannot upload documents for this patient');
    const mime = sniff(req.file.buffer);
    if (!mime || mime !== req.file.mimetype) throw badRequest('File content does not match its type');

    const consent = req.body.consentConfirmed === 'true';
    if (req.body.category === 'CLINICAL_PHOTO') {
      if (!(ctx.patient.hasConsent('CLINICAL_PHOTOS') || consent)) throw badRequest('Patient consent is required for clinical photographs');
      if (!ctx.patient.hasConsent('CLINICAL_PHOTOS')) {
        ctx.patient.consents.push({ type: 'CLINICAL_PHOTOS', granted: true, method: 'VERBAL', recordedBy: req.user._id });
        await ctx.patient.save();
      }
    }
    let visibility = req.body.visibility || (ctx.relation === 'SELF' ? 'PATIENT_AND_FAMILY' : 'CLINICAL_TEAM');
    if (visibility === 'ADMIN_ONLY' && ctx.relation !== 'ADMIN') visibility = 'CLINICAL_TEAM';

    const storageKey = await storeFile(req.file.buffer, mime);
    const doc = await FileObject.create({
      ownerType: 'PATIENT',
      patientId: ctx.patient._id,
      visitId: req.body.visitId,
      consultationId: req.body.consultationId,
      category: req.body.category,
      title: req.body.title || req.file.originalname?.slice(0, 200),
      storageKey,
      mimeType: mime,
      sizeBytes: req.file.size,
      sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
      consentConfirmed: consent || undefined,
      visibility,
      uploadedBy: req.user._id,
    });
    await audit(req, 'FILE_UPLOAD', 'FileObject', doc._id, undefined, { patientId: String(ctx.patient._id), category: doc.category });
    const out = doc.toObject();
    delete out.storageKey;
    res.status(201).json({ file: out });
  },
);

/** Staff credential uploads (registration certificate etc.) by admin or the staff member. */
router.post(
  '/users/:id/credentials',
  upload.single('file'),
  validate({ params: idParam, body: z.object({ kind: z.string().min(2).max(60) }) }),
  async (req, res) => {
    if (!req.file) throw badRequest('file is required');
    if (req.user.role !== ROLES.ADMIN && String(req.user._id) !== req.params.id) throw forbidden();
    const user = await User.findById(req.params.id);
    if (!user || ![ROLES.NURSE, ROLES.DOCTOR].includes(user.role)) throw notFound('Staff member not found');
    const mime = sniff(req.file.buffer);
    if (!mime || mime !== req.file.mimetype) throw badRequest('File content does not match its type');
    const storageKey = await storeFile(req.file.buffer, mime);
    const doc = await FileObject.create({ ownerType: 'USER', userId: user._id, category: 'CREDENTIAL', title: req.body.kind, storageKey, mimeType: mime, sizeBytes: req.file.size, visibility: 'ADMIN_ONLY', uploadedBy: req.user._id });
    user.professional ??= {};
    user.professional.documents.push({ kind: req.body.kind, fileId: doc._id, status: 'PENDING' });
    if (user.professional.verificationStatus === 'UNVERIFIED') user.professional.verificationStatus = 'PENDING';
    await user.save();
    await audit(req, 'CREDENTIAL_UPLOAD', 'User', user._id, undefined, { kind: req.body.kind });
    res.status(201).json({ documents: user.professional.documents });
  },
);

/**
 * Check-in selfie. Staff personal data: stored encrypted, visible to admins and the nurse only
 * (ADMIN_ONLY), looked at by a person (no face matching). Uploaded before check-in (the app
 * then sends selfieFileId), or after an offline check-in (attached to it here).
 */
router.post('/visits/:id/selfie', upload.single('file'), validate({ params: idParam }), async (req, res) => {
  if (!req.file) throw badRequest('file is required');
  const visit = await loadNurseVisit(req.user, req.params.id);
  if (!['SCHEDULED', 'STARTED', 'COMPLETED'].includes(visit.status)) throw badRequest('This visit cannot take a selfie');
  const mime = sniff(req.file.buffer);
  if (mime !== 'image/jpeg' && mime !== 'image/png') throw badRequest('Selfie must be a JPEG or PNG photo');
  const storageKey = await storeFile(req.file.buffer, mime);
  const doc = await FileObject.create({
    ownerType: 'USER', userId: req.user._id, visitId: visit._id, category: 'SELFIE', title: 'Check-in selfie', storageKey,
    mimeType: mime, sizeBytes: req.file.size, sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'), visibility: 'ADMIN_ONLY', uploadedBy: req.user._id,
  });
  if (visit.checkIn?.at) await attachSelfie(visit._id, doc._id);
  await audit(req, 'SELFIE_UPLOAD', 'FileObject', doc._id, undefined, { visitId: String(visit._id) });
  res.status(201).json({ file: { _id: doc._id, attached: !!visit.checkIn?.at } });
});

async function authorizeFileAccess(user, fileId) {
  const doc = await FileObject.findOne({ _id: fileId, deletedAt: null }).select('+storageKey');
  if (!doc) throw notFound('File not found');
  if (doc.ownerType === 'USER') {
    if (user.role !== ROLES.ADMIN && !doc.userId.equals(user._id)) throw forbidden();
  } else {
    const ctx = await resolvePatientAccess(user, doc.patientId);
    if (isPatientSide(ctx)) {
      requirePatientSidePermission(ctx, 'VIEW_DOCUMENTS');
      if (doc.visibility !== 'PATIENT_AND_FAMILY') throw forbidden();
    } else if (isClinical(ctx) && ctx.relation !== 'ADMIN' && doc.visibility === 'ADMIN_ONLY') throw forbidden();
  }
  return doc;
}

async function streamFile(res, doc) {
  const full = path.join(UPLOAD_ROOT, doc.storageKey);
  if (!full.startsWith(UPLOAD_ROOT) || !fs.existsSync(full)) throw notFound('File content missing');
  let content;
  try {
    content = decryptBlob(await fs.promises.readFile(full));
  } catch {
    throw notFound('File content could not be read');
  }
  res.set({
    'Content-Type': doc.mimeType,
    'Content-Disposition': `inline; filename="${encodeURIComponent(doc.title || 'document')}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(content);
}

router.get('/files/:id', validate({ params: idParam }), async (req, res) => {
  const doc = await authorizeFileAccess(req.user, req.params.id);
  await audit(req, 'FILE_DOWNLOAD', 'FileObject', doc._id);
  await streamFile(res, doc);
});

/**
 * Short-lived (60 s) signed link so a phone can open a document in the system viewer
 * without putting the access token in a URL.
 */
router.post('/files/:id/link', validate({ params: idParam }), async (req, res) => {
  const doc = await authorizeFileAccess(req.user, req.params.id);
  const token = jwt.sign({ fid: String(doc._id), sub: String(req.user._id), purpose: 'file' }, env.JWT_ACCESS_SECRET, { expiresIn: 60, audience: 'file-download', algorithm: 'HS256' });
  await audit(req, 'FILE_LINK_ISSUED', 'FileObject', doc._id);
  res.json({ url: `/api/v1/files/download/${token}`, expiresIn: 60 });
});

export default router;

/** Public router (mounted before auth) that redeems signed download links. */
export const publicFileRouter = Router();
publicFileRouter.get('/files/download/:token', async (req, res) => {
  let claims;
  try {
    claims = jwt.verify(req.params.token, env.JWT_ACCESS_SECRET, { audience: 'file-download', algorithms: ['HS256'] });
  } catch {
    throw forbidden('Link expired');
  }
  if (claims.purpose !== 'file') throw forbidden();
  const doc = await FileObject.findOne({ _id: claims.fid, deletedAt: null }).select('+storageKey');
  if (!doc) throw notFound('File not found');
  await audit({ ip: req.ip, id: req.id, get: (h) => req.get(h), user: { _id: claims.sub } }, 'FILE_DOWNLOAD', 'FileObject', doc._id, undefined, { via: 'signed-link' });
  await streamFile(res, doc);
});
