/**
 * Editable text for the public website (home hero, announcement bar, FAQ, About, Privacy, Terms).
 * Stored as one Setting document ("websiteContent"); every section falls back to
 * WEBSITE_CONTENT_DEFAULTS until an admin saves it.
 *
 * Admin: GET/PUT /api/v1/admin/website-content, POST …/reset     Public: GET /api/v1/public/content
 *
 * Tamil: the same endpoints with ?locale=ta read and write a second document ("websiteContent.ta") for
 * the sections in TA_SECTIONS. Each Tamil section falls back to the built-in Tamil default while the
 * English section is still the default, and otherwise to the admin's English text.
 */
import { Router } from 'express';
import { z } from 'zod';
import { Setting } from '../models/index.js';
import { WEBSITE_CONTENT_DEFAULTS } from '../content/websiteDefaults.js';
import { TA_SECTIONS, WEBSITE_CONTENT_DEFAULTS_TA } from '../content/websiteDefaults.ta.js';
import { requirePermission } from '../middleware/adminAccess.js';
import { objectId, validate } from '../middleware/common.js';
import { badRequest } from '../utils/errors.js';
import { audit } from '../services/auditService.js';
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, TEMPLATE_VARIABLES, messageTemplates } from '../services/websiteNotifications.js';

const KEY = 'websiteContent';
const KEY_TA = 'websiteContent.ta';
const keyFor = (locale) => (locale === 'ta' ? KEY_TA : KEY);
export const localeQuery = z.object({ locale: z.enum(['en', 'ta']).default('en') });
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

/**
 * Tamil content: saved Tamil sections, else the Tamil default while the English section is untouched,
 * else the admin's English text (listed in `fallback`). The hero image is shared with English.
 */
async function tamilContent(en) {
  const row = await Setting.findOne({ key: KEY_TA }).populate('updatedBy', 'name');
  const saved = row?.value || {};
  const content = structuredClone(en.content);
  const fallback = [];
  const D = WEBSITE_CONTENT_DEFAULTS_TA;
  for (const k of TA_SECTIONS) {
    const enEdited = en.customised.includes(k);
    if (saved[k] !== undefined && k === 'stats') {
      // Only the labels are translated; figures and visibility always come from the English section
      content.stats = { ...en.content.stats, items: en.content.stats.items.map((it, i) => ({ ...it, label: saved.stats.items?.[i]?.label || it.label })) };
    } else if (saved[k] !== undefined) {
      content[k] = k === 'hero' ? { ...en.content.hero, ...saved.hero, imageId: en.content.hero.imageId, imageAlt: saved.hero.imageAlt || en.content.hero.imageAlt } : saved[k];
    } else if (k === 'stats') {
      // Figures come from English; default labels are swapped for their Tamil versions
      const defLabels = WEBSITE_CONTENT_DEFAULTS.stats.items.map((i) => i.label);
      content.stats = { ...en.content.stats, items: en.content.stats.items.map((it) => { const i = defLabels.indexOf(it.label); return i >= 0 && D.statLabels[i] ? { ...it, label: D.statLabels[i] } : it; }) };
      if (content.stats.items.some((it, i) => it.label === en.content.stats.items[i].label)) fallback.push(k);
    } else if (D[k] && !enEdited) {
      content[k] = k === 'hero' ? { ...en.content.hero, ...D.hero } : structuredClone(D[k]);
    } else if (k !== 'announcement' || en.content.announcement.enabled) {
      fallback.push(k);
    }
  }
  for (const k of SECTIONS) if (!TA_SECTIONS.includes(k)) fallback.push(k);
  return {
    content,
    customised: TA_SECTIONS.filter((k) => saved[k] !== undefined),
    fallback,
    updatedAt: row?.updatedAt || null,
    updatedBy: row?.updatedBy?.name || null,
  };
}

/** Saved sections merged over the defaults, plus which sections were edited and when. */
export async function websiteContent(locale = 'en') {
  if (locale === 'ta') return tamilContent(await websiteContent('en'));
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

router.get('/', validate({ query: localeQuery }), async (req, res) => {
  const { locale } = req.query;
  res.json({ ...(await websiteContent(locale)), locale, defaults: locale === 'ta' ? WEBSITE_CONTENT_DEFAULTS_TA : WEBSITE_CONTENT_DEFAULTS, ...(locale === 'ta' ? { sections: TA_SECTIONS } : {}) });
});

async function save(req, locale, value, changed, action) {
  const key = keyFor(locale);
  await Setting.findOneAndUpdate({ key }, { value, updatedBy: req.user._id }, { upsert: true });
  await audit(req, action, 'Setting', key, Object.fromEntries(changed.map((k) => [k, { to: '[updated]' }])));
}

const onlyTamilSections = (req, _res, next) => {
  if (req.query.locale !== 'ta') return next();
  const bad = Object.keys(req.body.sections ? Object.fromEntries(req.body.sections.map((k) => [k, 1])) : req.body).filter((k) => !TA_SECTIONS.includes(k));
  if (bad.length) return next(badRequest(`These sections are English only: ${bad.join(', ')}`));
  // The hero image is shared with the English page
  if (req.body.hero) delete req.body.hero.imageId;
  return next();
};

/** Save one or more sections (only the sections sent are changed). */
router.put('/', validate({ query: localeQuery, body: contentSchema }), onlyTamilSections, async (req, res) => {
  const { locale } = req.query;
  const row = await Setting.findOne({ key: keyFor(locale) });
  await save(req, locale, { ...(row?.value || {}), ...req.body }, Object.keys(req.body), locale === 'ta' ? 'WEBSITE_CONTENT_TA_UPDATE' : 'WEBSITE_CONTENT_UPDATE');
  res.json(await websiteContent(locale));
});

/** Restore sections to the defaults. */
router.post('/reset', validate({ query: localeQuery, body: z.object({ sections: z.array(z.enum(SECTIONS)).min(1) }) }), onlyTamilSections, async (req, res) => {
  const { locale } = req.query;
  const row = await Setting.findOne({ key: keyFor(locale) });
  const value = { ...(row?.value || {}) };
  for (const k of req.body.sections) delete value[k];
  await save(req, locale, value, req.body.sections, locale === 'ta' ? 'WEBSITE_CONTENT_TA_RESET' : 'WEBSITE_CONTENT_RESET');
  res.json(await websiteContent(locale));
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
