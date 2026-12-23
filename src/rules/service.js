/**
 * Read and change operational rules. Every service reads rules through getRules(group); the
 * value always has every field (stored values merged over registry defaults), plus `_version`
 * and `_isDefault` so screens can say "standard value, not set by the office yet".
 */
import { RuleSet, RuleVersion } from '../models/index.js';
import { RULE_GROUPS, groupDefaults, groupSchema } from './registry.js';
import { AppError, badRequest } from '../utils/errors.js';

const stale = () => new AppError(409, 'RULES_CHANGED', 'Someone else changed these rules a moment ago. Reload and try again.');

const CACHE_MS = 30_000;
const cache = new Map(); // group -> { at, rules }

export const clearRulesCache = () => cache.clear();

function assertGroup(group) {
  if (!RULE_GROUPS[group]) throw badRequest(`Unknown rule group: ${group}`);
}

export async function getRules(group) {
  assertGroup(group);
  const hit = cache.get(group);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rules;
  const doc = await RuleSet.findOne({ group }).lean();
  const rules = { ...groupDefaults(group), ...(doc?.value || {}), _version: doc?.version || 0, _isDefault: !doc, _updatedAt: doc?.updatedAt, _updatedBy: doc?.updatedBy };
  cache.set(group, { at: Date.now(), rules });
  return rules;
}

/** Plain values only (no _meta), for snapshots. */
export const ruleValues = (rules) => Object.fromEntries(Object.entries(rules).filter(([k]) => !k.startsWith('_')));

/**
 * Change some fields of a group. Validates against the registry, writes a new version and keeps
 * the old ones. Returns { rules, changed } where changed lists { field, from, to }.
 */
export async function updateRules(group, patch, { userId, note, expectedVersion } = {}) {
  assertGroup(group);
  const parsed = groupSchema(group).safeParse(patch);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.') || group}: ${i.message}`).join('; '));
  cache.delete(group);
  const fresh = await getRules(group);
  const version = fresh._version;
  if (expectedVersion !== undefined && expectedVersion !== version) throw stale();
  const current = ruleValues(fresh);
  const next = { ...current, ...parsed.data };
  const problem = RULE_GROUPS[group].check?.(next);
  if (problem) throw badRequest(problem);
  const changed = Object.keys(parsed.data)
    .filter((k) => JSON.stringify(current[k]) !== JSON.stringify(next[k]))
    .map((field) => ({ field, from: current[field], to: next[field] }));
  if (!changed.length) return { rules: await getRules(group), changed };

  // Optimistic lock: the write only succeeds against the version that was read.
  let doc;
  if (version === 0) {
    try {
      doc = await RuleSet.create({ group, value: next, version: 1, updatedBy: userId });
    } catch (err) {
      if (err?.code === 11000) throw stale();
      throw err;
    }
  } else {
    doc = await RuleSet.findOneAndUpdate({ group, version }, { $set: { value: next, updatedBy: userId }, $inc: { version: 1 } }, { returnDocument: 'after' });
    if (!doc) throw stale();
  }
  await RuleVersion.create({ group, version: doc.version, value: next, changedBy: userId, note });
  cache.delete(group);
  return { rules: await getRules(group), changed };
}

/** All groups, for the settings screen. */
export async function getAllRules() {
  const out = {};
  for (const g of Object.keys(RULE_GROUPS)) out[g] = await getRules(g);
  return out;
}

/** Snapshot of the given groups with their versions (stored on payroll runs and exports). */
export async function snapshotRules(groups = Object.keys(RULE_GROUPS)) {
  const snap = {};
  for (const g of groups) {
    const r = await getRules(g);
    snap[g] = { version: r._version, value: ruleValues(r) };
  }
  return snap;
}
