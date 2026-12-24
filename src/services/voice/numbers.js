/**
 * Spoken numbers to digits, for English and Tamil speech-to-text output.
 * Phone recognisers usually return digits already ("130 over 80"); this handles the cases
 * where they return words: "one thirty", "ninety eight point six", "நூற்று முப்பது".
 */

const EN_UNITS = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const EN_TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const EN_TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const EN_WORD = new Set([...Object.keys(EN_UNITS), ...Object.keys(EN_TEENS), ...Object.keys(EN_TENS), 'hundred', 'and', 'point']);

/** "one hundred and thirty" → 130, "one thirty" → 130, "ninety eight point six" → 98.6. */
function englishRun(words) {
  // Split on "point" for decimals.
  const p = words.indexOf('point');
  if (p >= 0) {
    const whole = englishRun(words.slice(0, p));
    const digits = words.slice(p + 1).map((w) => EN_UNITS[w]).filter((d) => d !== undefined);
    if (whole === null || !digits.length) return whole;
    return Number(`${whole}.${digits.join('')}`);
  }
  const w = words.filter((x) => x !== 'and');
  if (!w.length) return null;
  // Colloquial hundreds: "one thirty" (130), "one twenty five" (125), "two ten" (210).
  if (w.length >= 2 && EN_UNITS[w[0]] !== undefined && w[1] !== 'hundred' && (EN_TENS[w[1]] !== undefined || EN_TEENS[w[1]] !== undefined)) {
    const rest = englishRun(w.slice(1));
    if (rest !== null && rest < 100) return EN_UNITS[w[0]] * 100 + rest;
  }
  let total = 0;
  let current = 0;
  for (const x of w) {
    if (EN_UNITS[x] !== undefined) current += EN_UNITS[x];
    else if (EN_TEENS[x] !== undefined) current += EN_TEENS[x];
    else if (EN_TENS[x] !== undefined) current += EN_TENS[x];
    else if (x === 'hundred') current = (current || 1) * 100;
    else return null;
  }
  total += current;
  return total;
}

// Tamil: units, tens (standalone and joining forms), hundreds. Spoken and written forms.
const TA_UNITS = [
  [['ஒன்று', 'ஒன்னு', 'ஒண்ணு', 'ஒரு'], 1], [['இரண்டு', 'ரெண்டு', 'இரெண்டு'], 2], [['மூன்று', 'மூணு'], 3], [['நான்கு', 'நாலு'], 4],
  [['ஐந்து', 'அஞ்சு', 'அஞ்சி'], 5], [['ஆறு'], 6], [['ஏழு'], 7], [['எட்டு'], 8], [['ஒன்பது'], 9],
];
const TA_TEENS = [
  [['பத்து'], 10], [['பதினொன்று', 'பதினொண்ணு'], 11], [['பன்னிரண்டு', 'பன்னெண்டு'], 12], [['பதிமூன்று', 'பதிமூணு'], 13],
  [['பதினான்கு', 'பதினாலு'], 14], [['பதினைந்து', 'பதினஞ்சு'], 15], [['பதினாறு'], 16], [['பதினேழு'], 17], [['பதினெட்டு'], 18], [['பத்தொன்பது'], 19],
];
// [standalone forms, joining forms], value
const TA_TENS = [
  [['இருபது'], ['இருபத்தி', 'இருபத்து'], 20], [['முப்பது'], ['முப்பத்தி', 'முப்பத்து'], 30], [['நாற்பது', 'நாப்பது'], ['நாற்பத்தி', 'நாற்பத்து', 'நாப்பத்தி'], 40],
  [['ஐம்பது', 'அம்பது'], ['ஐம்பத்தி', 'ஐம்பத்து', 'அம்பத்தி'], 50], [['அறுபது'], ['அறுபத்தி', 'அறுபத்து'], 60], [['எழுபது'], ['எழுபத்தி', 'எழுபத்து'], 70],
  [['எண்பது'], ['எண்பத்தி', 'எண்பத்து'], 80], [['தொண்ணூறு'], ['தொண்ணூற்றி', 'தொண்ணூற்று'], 90],
];
const TA_HUNDREDS = [
  [['நூறு'], ['நூற்றி', 'நூற்று'], 100], [['இருநூறு', 'எரநூறு'], ['இருநூற்றி', 'இருநூற்று', 'எரநூத்தி'], 200], [['முன்னூறு'], ['முன்னூற்றி', 'முன்னூற்று'], 300],
  [['நானூறு'], ['நானூற்றி', 'நானூற்று'], 400], [['ஐநூறு'], ['ஐநூற்றி', 'ஐநூற்று'], 500],
];
const TA_POINT = ['புள்ளி', 'பாயிண்ட்'];

const taMap = new Map();
const add = (forms, value, joining) => forms.forEach((f) => taMap.set(f, { value, joining }));
TA_UNITS.forEach(([f, v]) => add(f, v, false));
TA_TEENS.forEach(([f, v]) => add(f, v, false));
TA_TENS.forEach(([s, j, v]) => { add(s, v, false); add(j, v, true); });
TA_HUNDREDS.forEach(([s, j, v]) => { add(s, v, false); add(j, v, true); });

function tamilRun(words) {
  const p = words.findIndex((w) => TA_POINT.includes(w));
  if (p >= 0) {
    const whole = tamilRun(words.slice(0, p));
    const digits = words.slice(p + 1).map((w) => taMap.get(w)?.value).filter((d) => d !== undefined && d < 10);
    if (whole === null || !digits.length) return whole;
    return Number(`${whole}.${digits.join('')}`);
  }
  let total = 0;
  for (const w of words) {
    const t = taMap.get(w);
    if (!t) return null;
    total += t.value;
  }
  return words.length ? total : null;
}

/**
 * Replace runs of number words with digits. Keeps everything else as it was.
 * "bp one thirty over eighty" → "bp 130 over 80"; "நாடி எண்பத்தி இரண்டு" → "நாடி 82".
 */
export function wordsToDigits(text) {
  const tokens = String(text || '').split(/(\s+)/);
  const out = [];
  let run = [];
  let kind = null;
  const flush = () => {
    if (!run.length) return;
    let tail = '';
    while (run.length && /^\s+$/.test(run[run.length - 1])) tail = run.pop() + tail;
    const words = run.filter((x) => !/^\s+$/.test(x));
    // Trailing "and"/"point" without a number after it is not part of the number.
    while (words.length && ['and', 'point', ...TA_POINT].includes(words[words.length - 1])) words.pop();
    const value = kind === 'en' ? englishRun(words) : tamilRun(words);
    if (value === null || !words.length) out.push(...run);
    else {
      out.push(String(value));
      const used = words.length;
      // put back anything popped (and / point) as text
      const rest = run.filter((x) => !/^\s+$/.test(x)).slice(used);
      if (rest.length) out.push(' ', rest.join(' '));
    }
    if (tail) out.push(tail);
    run = [];
    kind = null;
  };
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) { if (run.length) run.push(tok); else out.push(tok); continue; }
    const low = tok.toLowerCase().replace(/[.,;:!?]+$/, '');
    const isEn = EN_WORD.has(low) && !(low === 'and' && !run.length) && !(low === 'point' && !run.length) && !(low === 'oh' && !run.length);
    const isTa = taMap.has(low) || (TA_POINT.includes(low) && run.length && kind === 'ta');
    const k = isEn ? 'en' : isTa ? 'ta' : null;
    if (k && (kind === null || kind === k)) { kind = k; run.push(low); continue; }
    flush();
    if (k) { kind = k; run.push(low); continue; }
    out.push(tok);
  }
  flush();
  return out.join('').replace(/\s+/g, ' ').trim();
}

/** Tamil digits (௦-௯) to ASCII. */
export const asciiDigits = (s) => String(s || '').replace(/[௦-௯]/g, (d) => String(d.charCodeAt(0) - 0x0BE6));
