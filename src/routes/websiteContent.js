/**
 * Editable text for the public website (home hero, announcement bar, FAQ, About, Privacy, Terms).
 * Stored as one Setting document ("websiteContent"); every section falls back to
 * WEBSITE_CONTENT_DEFAULTS until an admin saves it.
 *
 * Admin: GET/PUT /api/v1/admin/website-content, POST …/reset     Public: GET /api/v1/public/content
 */
import { Router } from 'express';
import { z } from 'zod';
import { Setting } from '../models/index.js';
import { WEBSITE_CONTENT_DEFAULTS } from '../content/websiteDefaults.js';
import { requirePermission } from '../middleware/adminAccess.js';
import { objectId, validate } from '../middleware/common.js';
import { audit } from '../services/auditService.js';
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, TEMPLATE_VARIABLES, messageTemplates } from '../services/websiteNotifications.js';

const KEY = 'websiteContent';
export const SECTIONS = ['hero', 'announcement', 'stats', 'why', 'steps', 'finalCta', 'footer', 'faqs', 'about', 'privacy', 'terms'];

// Plain text only. Control characters are stripped; the website never renders it as HTML.
// eslint-disable-next-line no-control-regex
const clean = (s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim();
const str = (max, min = 0) => z.string().max(max * 2).transform(clean).pipe(z.string().min(min).max(max));
const section = z.object({ heading: str(120, 2), body: str(4000, 2) });
// Relative path on the website ("/book") or an https link
const link = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === '' || /^\/(?!\/)[\w\-./?=&#%]*$/.test(v) || /^https:\/\/[^\s<>"']+$/.test(v), 'Use a website path such as /book or an https:// link');

export const contentSchema = z
  .object({
    hero: z.object({
      title: str(120, 2),
      highlight: str(120),
      subtitle: str(400, 10),
      badge: str(80).default(''),
      imageId: z.union([objectId, z.literal('')]).default(''),
      imageAlt: str(200).default(''),
    }),
    // Real, verified figures only – the section stays hidden until enabled
    stats: z
      .object({ enabled: z.boolean(), items: z.array(z.object({ value: str(20), label: str(60, 2) })).max(6) })
      .refine((st) => !st.enabled || (st.items.length > 0 && st.items.every((i) => i.value.length > 0)), { message: 'Enter a verified figure for every statistic before showing the section', path: ['items'] }),
    why: z.array(z.object({ title: str(80, 2), body: str(300, 5) })).min(1).max(12),
    steps: z.array(z.object({ title: str(80, 2), body: str(300, 5) })).min(2).max(6),
    finalCta: z.object({ title: str(160, 5), subtitle: str(300) }),
    footer: z.object({ about: str(400) }),
    announcement: z
      .object({ enabled: z.boolean(), text: str(200), link })
      .refine((a) => !a.enabled || a.text.length >= 3, { message: 'Write the announcement text before switching it on', path: ['text'] }),
    faqs: z.array(z.object({ q: str(200, 3), a: str(1500, 3) })).max(30),
    about: z.object({ intro: str(800, 10), sections: z.array(section).max(12), values: z.array(str(120, 2)).max(10) }),
    privacy: z.array(section).min(1, 'Keep at least one privacy section').max(20),
    terms: z.array(section).min(1, 'Keep at least one terms section').max(20),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to save');

/** Saved sections merged over the defaults, plus which sections were edited and when. */
export async function websiteContent() {
  const row = await Setting.findOne({ key: KEY }).populate('updatedBy', 'name');
  const saved = row?.value || {};
  const content = {};
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  for (const k of SECTIONS) {
    const def = structuredClone(WEBSITE_CONTENT_DEFAULTS[k]);
    // Objects merge over the defaults so fields added later (e.g. hero.badge) still have a value
    content[k] = saved[k] === undefined ? def : isObj(saved[k]) && isObj(def) ? { ...def, ...saved[k] } : saved[k];
  }
  return {
    content,
    customised: SECTIONS.filter((k) => saved[k] !== undefined),
    updatedAt: row?.updatedAt || null,
    updatedBy: row?.updatedBy?.name || null,
  };
}

const router = Router();
router.use(requirePermission('content'));

router.get('/', async (_req, res) => {
  res.json({ ...(await websiteContent()), defaults: WEBSITE_CONTENT_DEFAULTS });
});

async function save(req, value, changed, action) {
  await Setting.findOneAndUpdate({ key: KEY }, { value, updatedBy: req.user._id }, { upsert: true });
  await audit(req, action, 'Setting', KEY, Object.fromEntries(changed.map((k) => [k, { to: '[updated]' }])));
}

/** Save one or more sections (only the sections sent are changed). */
router.put('/', validate({ body: contentSchema }), async (req, res) => {
  const row = await Setting.findOne({ key: KEY });
  await save(req, { ...(row?.value || {}), ...req.body }, Object.keys(req.body), 'WEBSITE_CONTENT_UPDATE');
  res.json(await websiteContent());
});

/** Restore sections to the defaults. */
router.post('/reset', validate({ body: z.object({ sections: z.array(z.enum(SECTIONS)).min(1) }) }), async (req, res) => {
  const row = await Setting.findOne({ key: KEY });
  const value = { ...(row?.value || {}) };
  for (const k of req.body.sections) delete value[k];
  await save(req, value, req.body.sections, 'WEBSITE_CONTENT_RESET');
  res.json(await websiteContent());
});

/* ---------------- customer message templates (Website content › Messages) ---------------- */

const tplText = (max) => str(max, 3).refine((t) => !/<[a-z!/]/i.test(t), 'Plain text only');
const templatesBody = z
  .object(Object.fromEntries(TEMPLATE_KEYS.map((k) => [k, z.object({ subject: tplText(200), sms: tplText(480), email: tplText(4000) }).partial()])))
  .partial();

router.get('/messages', async (_req, res) => {
  res.json({ templates: await messageTemplates(), defaults: DEFAULT_TEMPLATES, variables: TEMPLATE_VARIABLES });
});

router.put('/messages', validate({ body: templatesBody }), async (req, res) => {
  const row = await Setting.findOne({ key: 'websiteMessageTemplates' });
  const value = { ...(row?.value || {}) };
  for (const [k, v] of Object.entries(req.body)) value[k] = { ...(value[k] || {}), ...v };
  await Setting.findOneAndUpdate({ key: 'websiteMessageTemplates' }, { value, updatedBy: req.user._id }, { upsert: true });
  await audit(req, 'WEBSITE_TEMPLATES_UPDATE', 'Setting', 'websiteMessageTemplates', Object.fromEntries(Object.keys(req.body).map((k) => [k, { to: '[updated]' }])));
  res.json({ templates: await messageTemplates() });
});

router.post('/messages/reset', validate({ body: z.object({ keys: z.array(z.enum(TEMPLATE_KEYS)).min(1) }) }), async (req, res) => {
  const row = await Setting.findOne({ key: 'websiteMessageTemplates' });
  const value = { ...(row?.value || {}) };
  for (const k of req.body.keys) delete value[k];
  await Setting.findOneAndUpdate({ key: 'websiteMessageTemplates' }, { value, updatedBy: req.user._id }, { upsert: true });
  await audit(req, 'WEBSITE_TEMPLATES_RESET', 'Setting', 'websiteMessageTemplates', Object.fromEntries(req.body.keys.map((k) => [k, { to: '[default]' }])));
  res.json({ templates: await messageTemplates() });
});

export default router;
