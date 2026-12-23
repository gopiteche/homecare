/**
 * Vital sign limits for one patient: the patient's own limits where the care team set them,
 * otherwise Settings → Vital sign limits. Used to highlight readings; this never diagnoses.
 */
import { getRules } from '../rules/service.js';

export const VITAL_KEYS = [
  ['systolic', 'systolic', 'mmHg'],
  ['diastolic', 'diastolic', 'mmHg'],
  ['pulse', 'pulse', '/min'],
  ['temperatureC', 'temperature', '°C'],
  ['spo2', 'spo2', '%'],
  ['bloodGlucose', 'glucose', 'mg/dL'],
  ['respiratoryRate', 'respiratory', '/min'],
];

export async function effectiveVitalLimits(patient) {
  const d = await getRules('vitalLimits');
  const own = patient?.vitalLimits || {};
  const limits = {};
  for (const [key, rule, unit] of VITAL_KEYS) {
    const o = own[key] || {};
    const hasOwn = o.min != null || o.max != null;
    limits[key] = { min: o.min ?? d[`${rule}Min`], max: key === 'spo2' ? undefined : o.max ?? d[`${rule}Max`], unit, own: hasOwn };
  }
  return { limits, note: own.note, setAt: own.setAt, defaultsVersion: d._version, defaultsAreStandard: d._isDefault };
}

/** Readings outside the limits, e.g. [{ key: 'spo2', value: 89, min: 92 }]. */
export function outsideLimits(vitals, limits) {
  const out = [];
  for (const [key] of VITAL_KEYS) {
    const v = vitals?.[key];
    const l = limits[key];
    if (v == null || !l) continue;
    if ((l.min != null && v < l.min) || (l.max != null && v > l.max)) out.push({ key, value: v, min: l.min, max: l.max });
  }
  return out;
}
