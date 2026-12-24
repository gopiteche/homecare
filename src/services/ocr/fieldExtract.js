/**
 * Patient form fields from OCR text of a referral letter, discharge summary, prescription or
 * hospital card (English and Tamil labels). Only fills the form: the office checks every field
 * and saves it. Fields that may be wrong are listed in `uncertain` and shown highlighted.
 * ID numbers (Aadhaar and similar 12-digit numbers) are never copied into the form.
 */

const TN_CITIES = [
  ['Chennai', ['chennai', 'madras', 'சென்னை']], ['Coimbatore', ['coimbatore', 'kovai', 'கோயம்புத்தூர்', 'கோவை']],
  ['Madurai', ['madurai', 'மதுரை']], ['Tiruchirappalli', ['tiruchirappalli', 'trichy', 'tiruchi', 'திருச்சி', 'திருச்சிராப்பள்ளி']],
  ['Salem', ['salem', 'சேலம்']], ['Tirunelveli', ['tirunelveli', 'nellai', 'திருநெல்வேலி', 'நெல்லை']],
  ['Nagercoil', ['nagercoil', 'nagarcoil', 'நாகர்கோவில்']], ['Erode', ['erode', 'ஈரோடு']], ['Vellore', ['vellore', 'வேலூர்']],
  ['Thoothukudi', ['thoothukudi', 'tuticorin', 'தூத்துக்குடி']], ['Thanjavur', ['thanjavur', 'tanjore', 'தஞ்சாவூர்']],
  ['Dindigul', ['dindigul', 'திண்டுக்கல்']], ['Kanchipuram', ['kanchipuram', 'காஞ்சிபுரம்']], ['Hosur', ['hosur', 'ஓசூர்']],
  ['Karur', ['karur', 'கரூர்']], ['Kumbakonam', ['kumbakonam', 'கும்பகோணம்']], ['Tiruppur', ['tiruppur', 'திருப்பூர்']],
  ['Cuddalore', ['cuddalore', 'கடலூர்']], ['Puducherry', ['puducherry', 'pondicherry', 'புதுச்சேரி']],
];

const LABEL = {
  name: '(?:patient(?:\'s)?\\s+name|name\\s+of\\s+(?:the\\s+)?patient|name|pt\\.?\\s*name|பெயர்|நோயாளி\\s*பெயர்)',
  dob: '(?:d\\.?\\s?o\\.?\\s?b\\.?|date\\s+of\\s+birth|birth\\s+date|பிறந்த\\s*தேதி|பிறந்த\\s*நாள்)',
  age: '(?:age|வயது)',
  sex: '(?:sex|gender|பாலினம்)',
  phone: '(?:phone|mobile|mob|contact|ph|cell|தொலைபேசி|கைபேசி|அலைபேசி)',
  address: '(?:address|addr|முகவரி)',
};
const SEP = '\\s*[:\\-.]?\\s*';

const clean = (s) => String(s || '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/[|_~`]+/g, ' ').replace(/[ \t]+/g, ' ').trim();
const titleCase = (s) => s.toLowerCase().replace(/(^|\s)([a-z])/g, (m, a, b) => a + b.toUpperCase());

function lineAfter(lines, label) {
  const re = new RegExp(`^\\s*${label}${SEP}(.+)$`, 'i');
  for (const l of lines) {
    const m = re.exec(l);
    if (m && m[1].trim().length > 1) return m[1].trim();
  }
  return null;
}

function parseDob(s) {
  const m = /(\d{1,2})[/.\-\s](\d{1,2})[/.\-\s](\d{2,4})/.exec(s);
  if (!m) return null;
  let [, d, mo, y] = m.map(Number);
  if (y < 100) y += y > 30 ? 1900 : 2000;
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.getUTCDate() !== d || y < 1900 || dt > new Date()) return null;
  return iso;
}

/** Medicine lines ("Tab. Metformin 500 mg 1-0-1", "Cap Omez 20mg BD"). */
export function medicineLines(lines) {
  const out = [];
  const re = /^\s*(?:\d+[.)]\s*)?(tab(?:let)?|cap(?:sule)?|syp|syrup|inj(?:ection)?|oint(?:ment)?|drops?|t\.|c\.)\.?\s+([A-Za-z][A-Za-z0-9\- ]{1,40}?)\s*(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|units?))?\s*(od|bd|tds|tid|qid|hs|sos|stat|\d-\d-\d(?:-\d)?)?\b/i;
  for (const l of lines) {
    const m = re.exec(l);
    if (!m) continue;
    const route = /inj/i.test(m[1]) ? 'Injection' : /oint/i.test(m[1]) ? 'Topical' : /drop/i.test(m[1]) ? 'Drops' : 'Oral';
    out.push({ name: titleCase(m[2].trim()), dose: m[3]?.replace(/\s+/g, ' ').trim(), route, frequency: m[4]?.toUpperCase() });
  }
  return out.slice(0, 30);
}

/**
 * @param text        OCR text
 * @param confidence  OCR's own confidence 0–100 (below 70: every field marked uncertain)
 */
export function extractPatientFields(text, confidence = 100) {
  const raw = String(text || '');
  // Never carry ID numbers: Aadhaar style 12 digits (with or without spaces).
  const scrubbed = raw.replace(/\b\d{4}\s?\d{4}\s?\d{4}\b/g, '[ID number not copied]');
  const lines = scrubbed.split(/\r?\n/).map(clean).filter(Boolean);
  const all = lines.join('\n');
  const fields = {};
  const uncertain = new Set();

  const name = lineAfter(lines, LABEL.name);
  if (name) {
    const n = name.replace(/\b(mr|mrs|ms|miss|dr|thiru|tmt|selvi|திரு|திருமதி|செல்வி)\.?\s+/gi, '').replace(/\s+(age|sex|வயது|பாலினம்).*$/i, '').replace(/[^A-Za-z\u0B80-\u0BFF .]/g, '').trim();
    const parts = n.split(/\s+/).filter(Boolean);
    if (parts.length) {
      fields.name = { first: titleCase(parts[0]), last: parts.slice(1).map(titleCase).join(' ') || undefined };
      if (parts.length > 4 || n.length < 2) uncertain.add('name');
    }
  }

  const dobText = lineAfter(lines, LABEL.dob);
  const dob = dobText && parseDob(dobText);
  if (dob) fields.dateOfBirth = dob;
  else {
    const age = new RegExp(`${LABEL.age}${SEP}(\\d{1,3})\\s*(?:y(?:ea)?rs?|y|வயது)?`, 'i').exec(all);
    if (age && Number(age[1]) > 0 && Number(age[1]) < 120) {
      fields.approximateAge = Number(age[1]);
      uncertain.add('dateOfBirth'); // only the age is known: the office enters the date
    }
  }

  const sex = new RegExp(`${LABEL.sex}${SEP}(male|female|m|f|ஆண்|பெண்)\\b`, 'i').exec(all) || /(?:^|\s|\/)(male|female|ஆண்|பெண்)(?:\s|$|\/)/i.exec(all);
  if (sex) fields.gender = /^(f|female|பெண்)$/i.test(sex[1]) ? 'Female' : 'Male';

  const phones = [...all.matchAll(/(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})\b/g)].map((m) => m[1].replace(/\D/g, ''));
  if (phones.length) {
    fields.phone = `+91${phones[0]}`;
    if (new Set(phones).size > 1) {
      uncertain.add('phone');
      fields.otherPhones = [...new Set(phones.slice(1))].map((p) => `+91${p}`);
    }
  }

  const pin = /\b([1-9]\d{2})\s?(\d{3})\b/.exec(all.replace(/\+?91[\s-]?[6-9]\d{4}[\s-]?\d{5}/g, ''));
  const address = {};
  const addrIdx = lines.findIndex((l) => new RegExp(`^\\s*${LABEL.address}`, 'i').test(l));
  if (addrIdx >= 0) {
    // The address line plus following lines until the PIN code (at most 4 lines).
    const chunk = [lines[addrIdx].replace(new RegExp(`^\\s*${LABEL.address}${SEP}`, 'i'), '')];
    for (let i = addrIdx + 1; i < Math.min(lines.length, addrIdx + 4); i += 1) {
      if (new RegExp(`^\\s*(?:${LABEL.phone}|${LABEL.name}|${LABEL.age}|${LABEL.sex}|${LABEL.dob})\\b`, 'i').test(lines[i])) break;
      chunk.push(lines[i]);
      if (/\b[1-9]\d{2}\s?\d{3}\b/.test(lines[i])) break;
    }
    const joined = chunk.join(', ').replace(/\s*,\s*,/g, ',').replace(/\b[1-9]\d{2}\s?\d{3}\b/, '').replace(/[,\s-]+$/, '').trim();
    if (joined) address.line1 = joined.slice(0, 200);
  }
  if (pin) address.postalCode = `${pin[1]}${pin[2]}`;
  const lower = all.toLowerCase();
  const city = TN_CITIES.find(([, words]) => words.some((w) => lower.includes(w)));
  if (city) address.city = city[0];
  if (pin && /^6/.test(address.postalCode)) address.state = 'Tamil Nadu';
  if (Object.keys(address).length) {
    fields.address = address;
    if (!address.line1 || !address.postalCode) uncertain.add('address');
  }

  const medicines = medicineLines(lines);
  if (medicines.length) {
    fields.currentMedications = medicines;
    uncertain.add('currentMedications'); // always checked by a person: medicine names misread easily
  }

  if (confidence < 70) for (const k of Object.keys(fields)) uncertain.add(k);
  return {
    fields,
    uncertain: [...uncertain],
    confidence,
    idNumbersRemoved: scrubbed !== raw,
    text: scrubbed.slice(0, 4000),
  };
}
