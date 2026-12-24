/**
 * Phase 5: voice, OCR, replacements and health alerts.
 *
 * Voice and OCR only read: every endpoint here that takes speech or a photo returns a draft or a
 * proposal and changes nothing. The app shows it on a confirmation card; the change is made by
 * the normal endpoint afterwards, with the user's own permissions (and its own audit entry).
 *
 *   nurse   POST /voice/vitals, /voice/assessment, /voice/command
 *   doctor  GET  /health-alerts (own patients)
 *   admin   POST /admin/voice/command, /admin/ocr/patient
 *           GET  /admin/replacements · POST /admin/replacements/cover, /admin/replacements/apply
 *           GET  /admin/health-alerts · POST /admin/health-alerts/:id/acknowledge
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { HealthAlert, LeaveRequest, Patient, Visit, VisitNeed } from '../models/index.js';
import { requireRole } from '../middleware/auth.js';
import { idParam, objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { extractPatientFields } from '../services/ocr/fieldExtract.js';
import { ocrReady, readImage } from '../services/ocr/engine.js';
import { applySuggestions, bestNurseFor, coverNurse, nursesByName } from '../services/replacementService.js';
import { suggestNurses, atIst } from '../services/scheduleService.js';
import { loadNurseVisit } from '../services/visitFlow.js';
import { assessmentDraft } from '../services/voice/assessmentDraft.js';
import { parseAdminCommand, parseNurseCommand } from '../services/voice/parseCommand.js';
import { parseVitals } from '../services/voice/parseVitals.js';
import { istDay } from '../services/workforceService.js';
import { ROLES } from '../utils/constants.js';
import { badRequest, notFound } from '../utils/errors.js';

const speech = z.object({ text: z.string().trim().min(1).max(2000) });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const fullName = (n) => [n?.first, n?.last].filter(Boolean).join(' ');
const hhmm = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/* ================================================================== nurse */

export const nurseAssist = Router();
nurseAssist.use('/voice', requireRole(ROLES.NURSE));

/** "BP 130 over 80, pulse 82" → values for the vitals form (not saved). */
nurseAssist.post('/voice/vitals', validate({ body: speech }), async (req, res) => {
  res.json(parseVitals(req.body.text));
});

/** One voice note → a draft of the whole case sheet (not saved). */
nurseAssist.post('/voice/assessment', validate({ body: speech.extend({ visitId: objectId.optional() }) }), async (req, res) => {
  let activities = [];
  if (req.body.visitId) {
    const visit = await loadNurseVisit(req.user, req.body.visitId);
    activities = (visit.assessment?.activities || []).map((a) => a.name).filter(Boolean);
  }
  res.json(assessmentDraft(req.body.text, { activities }));
});

/** Spoken command → a proposal for the confirmation card. */
nurseAssist.post('/voice/command', validate({ body: speech }), async (req, res) => {
  const today = istDay(new Date());
  const cmd = parseNurseCommand(req.body.text, { today });
  if (cmd.intent === 'LEAVE' && !cmd.missing.length) {
    cmd.action = {
      method: 'POST', path: '/leaves',
      body: { startDate: cmd.startDate, endDate: cmd.endDate, type: cmd.type, ...(cmd.halfDay && { halfDay: cmd.halfDay }), reason: `Requested by voice: ${req.body.text.trim()}`.slice(0, 1000) },
    };
  }
  res.json(cmd);
});

/* ================================================================= doctor */

export const doctorAssist = Router();
doctorAssist.get('/health-alerts', requireRole(ROLES.DOCTOR), async (req, res) => {
  const mine = await Patient.find({ assignedDoctorId: req.user._id }).select('_id').lean();
  const data = await HealthAlert.find({ patientId: { $in: mine.map((p) => p._id) }, createdAt: { $gte: new Date(Date.now() - 30 * 86400_000) } })
    .populate('patientId', 'patientCode name').populate('nurseId', 'name').sort({ updatedAt: -1 }).limit(100).lean();
  res.json({ data });
});

/* ================================================================== admin */

export const adminAssist = Router();
adminAssist.use(['/voice', '/ocr', '/replacements', '/health-alerts'], requireRole(ROLES.ADMIN));

/** Spoken command → proposal. Names are looked up; nothing is changed here. */
adminAssist.post('/voice/command', validate({ body: speech }), async (req, res) => {
  const today = istDay(new Date());
  const cmd = parseAdminCommand(req.body.text, { today });

  if (cmd.intent === 'APPROVE_LEAVE' || cmd.intent === 'REJECT_LEAVE') {
    const nurses = cmd.name ? await nursesByName(cmd.name) : [];
    const leaves = nurses.length ? await LeaveRequest.find({ nurseId: { $in: nurses.map((n) => n._id) }, status: 'PENDING' }).populate('nurseId', 'name').sort({ startDate: 1 }).limit(5).lean() : [];
    const status = cmd.intent === 'APPROVE_LEAVE' ? 'APPROVED' : 'REJECTED';
    cmd.choices = leaves.map((l) => ({
      label: `${fullName(l.nurseId?.name)} · ${l.type.toLowerCase()} · ${istDay(l.startDate)}${istDay(l.startDate) === istDay(l.endDate) ? '' : ` to ${istDay(l.endDate)}`}`,
      action: { method: 'PATCH', path: `/admin/leaves/${l._id}`, body: { status, note: 'Decided by voice command' } },
    }));
    if (!nurses.length) cmd.problem = `No nurse found for “${cmd.name || ''}”.`;
    else if (!leaves.length) cmd.problem = `${nurses.map((n) => fullName(n.name)).join(', ')} has no leave waiting for a decision.`;
  } else if (cmd.intent === 'COVER_NURSE') {
    const nurses = await nursesByName(cmd.name);
    if (!nurses.length) cmd.problem = `No nurse found for “${cmd.name}”.`;
    cmd.choices = [];
    for (const n of nurses.slice(0, 5)) {
      const visits = await Visit.countDocuments({ nurseId: n._id, status: 'SCHEDULED', scheduledStart: { $gte: new Date(Math.max(Date.now(), atIst(cmd.startDate, '00:00'))), $lt: new Date(atIst(cmd.endDate, '00:00').getTime() + 86400_000) } });
      cmd.choices.push({
        label: `${fullName(n.name)} · ${cmd.startDate}${cmd.startDate === cmd.endDate ? '' : ` to ${cmd.endDate}`} · ${visits} visit${visits === 1 ? '' : 's'} to cover`,
        action: { method: 'POST', path: '/admin/replacements/cover', body: { nurseId: String(n._id), startDay: cmd.startDate, endDay: cmd.endDate, note: 'Away (voice command)' } },
        visits,
      });
    }
  } else if (cmd.intent === 'FIND_NURSE') {
    const patient = await Patient.findOne({ patientCode: cmd.patientCode }).select('_id patientCode').lean();
    if (!patient) cmd.problem = `No patient with code ${cmd.patientCode}.`;
    else {
      const start = atIst(cmd.day, cmd.time);
      cmd.suggestions = await suggestNurses({ patientId: patient._id, start, end: new Date(start.getTime() + 60 * 60_000), limit: 5 });
    }
  }
  res.json(cmd);
});

const ocrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)),
});

/** Photo of a referral, discharge summary or prescription → patient form draft (not saved, image not kept). */
adminAssist.get('/ocr/status', (req, res) => res.json({ ready: ocrReady() }));
adminAssist.post('/ocr/patient', ocrUpload.single('image'), async (req, res) => {
  if (!req.file) throw badRequest('Choose a photo (JPEG or PNG, up to 8 MB)');
  const { text, confidence } = await readImage(req.file.buffer);
  const result = extractPatientFields(text, confidence);
  // Record that a document was read, never its content.
  await audit(req, 'OCR_PATIENT_READ', 'Patient', null, undefined, { confidence, fields: Object.keys(result.fields) });
  res.json(result);
});

/** Open replacement needs (visits of nurses who are away), with the suggested nurse for each. */
adminAssist.get('/replacements', async (req, res) => {
  const needs = await VisitNeed.find({ status: 'OPEN', replacesVisitId: { $ne: null }, scheduledStart: { $gt: new Date() } })
    .populate('patientId', 'patientCode').populate('awayNurseId', 'name').sort({ scheduledStart: 1 }).limit(60).lean();
  const data = [];
  for (const n of needs) {
    const { pick, reason } = await bestNurseFor(n);
    data.push({
      _id: n._id, patientCode: n.patientId?.patientCode, awayNurse: { _id: n.awayNurseId?._id, name: n.awayNurseId?.name }, reason: n.reason,
      scheduledStart: n.scheduledStart, scheduledEnd: n.scheduledEnd, when: `${istDay(n.scheduledStart)} ${hhmm(n.scheduledStart)}`,
      suggestion: pick ? { nurseId: pick.nurse._id, name: pick.nurse.name, reasons: pick.reasons } : null, noSuggestion: pick ? undefined : reason,
    });
  }
  res.json({ data });
});

adminAssist.post('/replacements/cover', validate({ body: z.object({ nurseId: objectId, startDay: day, endDay: day, note: z.string().trim().max(200).optional() }) }), async (req, res) => {
  const r = await coverNurse({ ...req.body, reason: 'NURSE_ABSENT', userId: req.user._id });
  await audit(req, 'REPLACEMENTS_OPENED', 'User', req.body.nurseId, undefined, { startDay: req.body.startDay, endDay: req.body.endDay, needs: r.needs, autoFilled: r.autoFilled });
  res.status(201).json(r);
});

adminAssist.post('/replacements/apply', validate({ body: z.object({ needIds: z.array(objectId).min(1).max(100) }) }), async (req, res) => {
  const r = await applySuggestions(req.body.needIds, { userId: req.user._id });
  await audit(req, 'REPLACEMENTS_APPLIED', 'VisitNeed', null, undefined, { asked: req.body.needIds.length, filled: r.filled });
  res.json(r);
});

adminAssist.get('/health-alerts', validate({ query: z.object({ status: z.enum(['OPEN', 'ACKNOWLEDGED', 'ALL']).default('OPEN') }) }), async (req, res) => {
  const q = req.query.status === 'ALL' ? {} : { status: req.query.status };
  const data = await HealthAlert.find(q).populate('patientId', 'patientCode name').populate('nurseId', 'name').populate('acknowledgedBy', 'name').sort({ updatedAt: -1 }).limit(100).lean();
  res.json({ data });
});

adminAssist.post('/health-alerts/:id/acknowledge', validate({ params: idParam, body: z.object({ note: z.string().trim().max(500).optional() }) }), async (req, res) => {
  const alert = await HealthAlert.findOneAndUpdate({ _id: req.params.id, status: 'OPEN' }, { $set: { status: 'ACKNOWLEDGED', acknowledgedBy: req.user._id, acknowledgedAt: new Date(), note: req.body.note } }, { returnDocument: 'after' });
  if (!alert) throw notFound('Open health alert not found');
  await audit(req, 'HEALTH_ALERT_ACK', 'HealthAlert', alert._id, undefined, { visitId: String(alert.visitId) });
  res.json({ alert });
});
