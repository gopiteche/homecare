/**
 * Vitals from speech ("BP 130 over 80, pulse 82, sugar 140 fasting", or Tamil
 * "பிபி 130 ஓவர் 80 நாடி 82"). Only fills the form: nothing is saved until the nurse checks the
 * values and taps Save. Values that look wrong are left out and listed as `uncertain`, so the
 * nurse sees them highlighted instead of a silent guess. Never interprets the readings.
 */
import { asciiDigits, wordsToDigits } from './numbers.js';

// Allowed ranges match the visit record (models/care.js), so anything accepted here also saves.
export const RANGES = {
  systolic: [40, 300], diastolic: [20, 200], pulse: [20, 250], temperatureC: [30, 45],
  respiratoryRate: [4, 80], spo2: [50, 100], bloodGlucose: [10, 900], painScore: [0, 10], weightKg: [1, 300],
};

const NUM = '(\\d{1,3}(?:\\.\\d{1,2})?)';
const SEP = '\\s*(?:is|was|of|at|=|:|-|ஆக|ஆகும்|இருக்கு|இருக்கிறது)?\\s*';
const OVER = '\\s*(?:/|over|by|upon|ஓவர்|பை|மேல்)\\s*';

// Each: key, keyword pattern (English + Tamil, as recognisers spell them).
const KEYWORDS = {
  bp: '(?:b\\.?\\s?p|blood\\s+pressure|pressure|பி\\s?பி|பிபி|ரத்த\\s+அழுத்தம்|இரத்த\\s+அழுத்தம்|பிரஷர்|பிரசர்)',
  pulse: '(?:pulse(?:\\s+rate)?|heart\\s+rate|hr|நாடி(?:த்\\s?துடிப்பு)?|பல்ஸ்|துடிப்பு|இதயத்\\s?துடிப்பு)',
  temperature: '(?:temp(?:erature)?|fever|body\\s+temp|வெப்பநிலை|டெம்பரேச்சர்|டெம்ப்|காய்ச்சல்|ஜுரம்)',
  spo2: '(?:sp\\s?o\\s?2|spo2|oxygen(?:\\s+saturation)?|saturation|sats?|ஆக்சிஜன்|ஆக்ஸிஜன்|ஸ்பிஓ2|எஸ்பிஓ2)',
  glucose: '(?:sugar|glucose|blood\\s+sugar|grbs|rbs|fbs|ppbs|cbg|சர்க்கரை|சுகர்|குளுக்கோஸ்)',
  respiratory: '(?:resp(?:iratory)?(?:\\s+rate)?|respiration|breathing(?:\\s+rate)?|rr|மூச்சு(?:\\s?விகிதம்)?|சுவாசம்)',
  pain: '(?:pain(?:\\s+score)?|வலி)',
  weight: '(?:weight|wt|எடை)',
};

/** Clean up recogniser output so the patterns below are simple. */
export function normalise(text) {
  let s = asciiDigits(String(text || '')).toLowerCase();
  s = s.replace(/[“”"']/g, ' ').replace(/(\d)\s*[,]\s*(\d{3})\b/g, '$1$2');
  s = wordsToDigits(s);
  s = s.replace(/(\d)\s*(?:degrees?|டிகிரி|°)\s*(f|c|fahrenheit|celsius|பாரன்ஹீட்|செல்சியஸ்)?/g, (m, d, u) => `${d} deg${u ? (u.startsWith('f') || u === 'பாரன்ஹீட்' ? 'f' : 'c') : ''}`);
  return s.replace(/\s+/g, ' ').trim();
}

const inRange = (key, v) => v >= RANGES[key][0] && v <= RANGES[key][1];

/**
 * Parse spoken vitals. Returns:
 *  vitals    – values ready to put in the form
 *  found     – [{ key, value, heard }] for the confirmation card
 *  uncertain – [{ key, heard, reason }] values left out (the nurse types them)
 *  notes     – conversions made (e.g. °F → °C)
 */
export function parseVitals(text) {
  const s = normalise(text);
  const vitals = {};
  const found = [];
  const uncertain = [];
  const notes = [];
  const put = (key, value, heard) => {
    if (vitals[key] !== undefined) return; // first mention wins
    if (!Number.isFinite(value) || !inRange(key, value)) { uncertain.push({ key, heard, reason: 'outside the possible range' }); return; }
    vitals[key] = value;
    found.push({ key, value, heard });
  };
  const re = (kw, tail) => new RegExp(`(?<![a-z\u0B80-\u0BFF])${KEYWORDS[kw]}${SEP}${tail}`, 'g');

  for (const m of s.matchAll(re('bp', `${NUM}${OVER}${NUM}`))) {
    const sys = Number(m[1]);
    const dia = Number(m[2]);
    if (sys <= dia) { uncertain.push({ key: 'systolic', heard: m[0], reason: 'the first number should be the higher one' }); continue; }
    put('systolic', sys, m[0]);
    put('diastolic', dia, m[0]);
  }
  // "BP 130" without the lower number: unclear, ask the nurse.
  if (vitals.systolic === undefined) for (const m of s.matchAll(re('bp', `${NUM}(?!\\s*(?:/|over|by|ஓவர்|பை|\\d))`))) uncertain.push({ key: 'systolic', heard: m[0], reason: 'only one number heard for blood pressure' });

  for (const m of s.matchAll(re('pulse', NUM))) put('pulse', Math.round(Number(m[1])), m[0]);
  for (const m of s.matchAll(re('spo2', `${NUM}\\s*(?:%|percent|சதவீதம்)?`))) put('spo2', Math.round(Number(m[1])), m[0]);
  for (const m of s.matchAll(re('respiratory', NUM))) put('respiratoryRate', Math.round(Number(m[1])), m[0]);
  for (const m of s.matchAll(re('pain', `${NUM}(?:\\s*(?:/|out of|by)\\s*10)?`))) put('painScore', Math.round(Number(m[1])), m[0]);
  for (const m of s.matchAll(re('weight', `${NUM}\\s*(?:kg|kilo(?:s|grams?)?|கிலோ)?`))) put('weightKg', Number(m[1]), m[0]);

  for (const m of s.matchAll(re('temperature', `${NUM}(?:\\s*deg(f|c)?)?`))) {
    let v = Number(m[1]);
    const unit = m[2];
    // Above 45 can only be Fahrenheit (98.6 etc.); the record keeps °C.
    if (unit === 'f' || (!unit && v > 45 && v <= 113)) {
      const c = Math.round((((v - 32) * 5) / 9) * 10) / 10;
      notes.push(`${v} °F changed to ${c} °C`);
      v = c;
    }
    put('temperatureC', v, m[0]);
  }

  for (const m of s.matchAll(re('glucose', `${NUM}\\s*(?:mg(?:/dl)?|mg per dl)?\\s*(fasting|random|after food|post\\s?prandial|pp|சாப்பாட்டுக்கு\\s?முன்|சாப்பிட்ட\\s?பின்|வெறும்\\s?வயிறு)?`))) {
    const before = s.slice(Math.max(0, m.index - 12), m.index);
    put('bloodGlucose', Math.round(Number(m[1])), m[0]);
    const ctx = `${before} ${m[0]}`;
    if (vitals.bloodGlucose !== undefined && !vitals.glucoseContext) {
      if (/fasting|fbs|வெறும்\s?வயிறு|சாப்பாட்டுக்கு\s?முன்/.test(ctx)) vitals.glucoseContext = 'FASTING';
      else if (/after food|post\s?prandial|ppbs|\bpp\b|சாப்பிட்ட\s?பின்/.test(ctx)) vitals.glucoseContext = 'POST_PRANDIAL';
      else if (/random|rbs|grbs/.test(ctx)) vitals.glucoseContext = 'RANDOM';
    }
  }
  return { vitals, found, uncertain, notes, heard: s };
}
