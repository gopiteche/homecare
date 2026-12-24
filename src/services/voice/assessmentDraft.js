/**
 * Whole case sheet from one voice note: vitals, symptoms, care activities done, and the rest as
 * observations. A draft for the form only; the nurse checks every field and saves it herself.
 * Symptom words are matched, never inferred: "no fever" does not tick Fever.
 */
import { parseVitals } from './parseVitals.js';

// Labels match the nurse app's symptom chips.
export const SYMPTOM_WORDS = {
  Fever: ['fever', 'feverish', 'காய்ச்சல்', 'ஜுரம்'],
  Pain: ['pain', 'painful', 'aching', 'வலி'],
  Breathlessness: ['breathless', 'breathlessness', 'short of breath', 'shortness of breath', 'difficulty breathing', 'மூச்சு திணறல்', 'மூச்சுத் திணறல்', 'மூச்சிரைப்பு'],
  Cough: ['cough', 'coughing', 'இருமல்'],
  'Chest pain': ['chest pain', 'நெஞ்சு வலி', 'மார்பு வலி'],
  Dizziness: ['dizzy', 'dizziness', 'giddy', 'giddiness', 'தலைசுற்றல்', 'மயக்கம்'],
  'Nausea/vomiting': ['nausea', 'vomit', 'vomiting', 'vomited', 'வாந்தி', 'குமட்டல்'],
  Confusion: ['confused', 'confusion', 'disoriented', 'குழப்பம்'],
  'Wound discharge': ['discharge', 'pus', 'oozing', 'சீழ்'],
  Swelling: ['swelling', 'swollen', 'oedema', 'edema', 'வீக்கம்'],
  Fall: ['fall', 'fell', 'fallen', 'கீழே விழுந்தார்', 'விழுந்தார்', 'விழுந்துவிட்டார்'],
  'Poor intake': ['poor intake', 'not eating', 'not taking food', 'poor appetite', 'சாப்பிடவில்லை', 'சாப்பாடு குறைவு'],
  'Reduced urine': ['reduced urine', 'less urine', 'low urine', 'சிறுநீர் குறைவு'],
};
const NEGATIONS = ['no', 'not', 'without', 'denies', 'nil', 'இல்லை', 'இல்ல'];

const AVPU_WORDS = [
  ['UNRESPONSIVE', ['unresponsive', 'not responding', 'பதில் இல்லை', 'சுயநினைவு இல்லை']],
  ['PAIN', ['responds to pain', 'response to pain']],
  ['VOICE', ['responds to voice', 'response to voice', 'drowsy']],
  ['ALERT', ['alert', 'conscious', 'oriented', 'சுயநினைவுடன்', 'நல்ல நினைவு']],
];

const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (w) => new RegExp(`(?<![a-z\\u0B80-\\u0BFF])${esc(w)}(?![a-z\\u0B80-\\u0BFF])`, 'i');

/** True if the word appears and is not negated just before it ("no fever") or just after (Tamil "காய்ச்சல் இல்லை"). */
function mentioned(text, word) {
  const re = wordRe(word);
  const m = re.exec(text);
  if (!m) return false;
  // Only the same phrase counts: "no fever, mild cough" still ticks Cough.
  const clause = text.slice(Math.max(0, m.index - 24), m.index).split(/[,.;]/).pop();
  const before = clause.toLowerCase().split(/\s+/).filter(Boolean).slice(-3);
  const after = text.slice(m.index + m[0].length, m.index + m[0].length + 14).toLowerCase().split(/[\s,.]+/).filter(Boolean).slice(0, 1);
  if (before.some((w) => NEGATIONS.includes(w))) return false;
  if (after.some((w) => ['இல்லை', 'இல்ல'].includes(w))) return false;
  return true;
}

/**
 * @param text     the nurse's words
 * @param activities  names of the care-plan activities for this visit (to tick the ones said)
 */
export function assessmentDraft(text, { activities = [] } = {}) {
  const v = parseVitals(text);
  const lower = v.heard;
  const symptoms = Object.entries(SYMPTOM_WORDS).filter(([, words]) => words.some((w) => mentioned(lower, w))).map(([label]) => label);
  // "Chest pain" already covers the word "pain" in it; do not also tick Pain for it alone.
  if (symptoms.includes('Chest pain') && symptoms.includes('Pain') && !SYMPTOM_WORDS.Pain.some((w) => mentioned(lower.replace(/chest pain|நெஞ்சு வலி|மார்பு வலி/g, ''), w))) symptoms.splice(symptoms.indexOf('Pain'), 1);
  let consciousness;
  for (const [code, words] of AVPU_WORDS) if (!consciousness && words.some((w) => mentioned(lower, w))) consciousness = code;
  const done = activities.filter((name) => {
    const n = String(name || '').toLowerCase().trim();
    if (n.length < 3) return false;
    // all main words of the activity name appear
    const words = n.split(/[\s/,-]+/).filter((w) => w.length > 2);
    return words.length && words.every((w) => lower.includes(w));
  });
  // Observations: what the nurse said, minus the number phrases already taken into vitals.
  let obs = lower; // numbers already as digits, so the phrases below match
  for (const f of [...v.found, ...v.uncertain]) obs = obs.replace(new RegExp(esc(f.heard.trim()), 'i'), '');
  obs = obs.replace(/\s*([,.;])(\s*[,.;])+/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[\s,.;]+|[\s,;]+$/g, '').trim();
  return {
    vitals: v.vitals,
    found: v.found,
    uncertain: v.uncertain,
    notes: v.notes,
    symptoms,
    consciousness,
    activitiesDone: done,
    observations: obs.length >= 3 ? obs.charAt(0).toUpperCase() + obs.slice(1) : '',
  };
}
