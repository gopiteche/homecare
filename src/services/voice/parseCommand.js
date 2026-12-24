/**
 * Voice commands, English and Tamil, worked out with plain rules (no outside AI service, so no
 * words leave our server). A command never acts by itself: it becomes a proposal that the app
 * shows on a confirmation card, and only the normal API call made after "Confirm" changes
 * anything, with the user's own permissions.
 *
 * Nurse:  leave ("sick leave tomorrow", "நாளை மருத்துவ விடுப்பு", "annual leave 5 to 7 January",
 *         "half day leave Friday afternoon"), open a screen ("open payslips", "கிட் பை").
 * Admin:  approve / reject a nurse's leave, cover a nurse's visits ("Joseph is sick today"),
 *         find a nurse for a patient, open a page.
 */
import { asciiDigits, wordsToDigits } from './numbers.js';

const DAY_MS = 86400_000;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();

const MONTHS = [
  ['january', 'jan', 'ஜனவரி'], ['february', 'feb', 'பிப்ரவரி'], ['march', 'mar', 'மார்ச்'], ['april', 'apr', 'ஏப்ரல்'],
  ['may', 'மே'], ['june', 'jun', 'ஜூன்'], ['july', 'jul', 'ஜூலை'], ['august', 'aug', 'ஆகஸ்ட்'],
  ['september', 'sep', 'sept', 'செப்டம்பர்'], ['october', 'oct', 'அக்டோபர்'], ['november', 'nov', 'நவம்பர்'], ['december', 'dec', 'டிசம்பர்'],
];
const WEEKDAYS = [
  ['sunday', 'ஞாயிறு', 'ஞாயிற்றுக்கிழமை'], ['monday', 'திங்கள்', 'திங்கட்கிழமை'], ['tuesday', 'செவ்வாய்', 'செவ்வாய்க்கிழமை'], ['wednesday', 'புதன்', 'புதன்கிழமை'],
  ['thursday', 'வியாழன்', 'வியாழக்கிழமை'], ['friday', 'வெள்ளி', 'வெள்ளிக்கிழமை'], ['saturday', 'சனி', 'சனிக்கிழமை'],
];
const B = '(?<![a-z\\u0B80-\\u0BFF])';
const E = '(?![a-z\\u0B80-\\u0BFF])';
const alt = (words) => words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|');
const monthRe = alt(MONTHS.flat());
const monthIndex = (w) => MONTHS.findIndex((m) => m.includes(w));

export function normaliseCommand(text) {
  return wordsToDigits(asciiDigits(String(text || '')).toLowerCase().replace(/[“”"'’]/g, ' ').replace(/(\d)(st|nd|rd|th)\b/g, '$1')).replace(/\s+/g, ' ').trim();
}

/** A day of the month spoken without a year: this year, or next year if it has passed. */
function dayOf(today, d, m) {
  const y = Number(today.slice(0, 4));
  const pad = (n) => String(n).padStart(2, '0');
  let day = `${y}-${pad(m + 1)}-${pad(d)}`;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).getUTCDate() !== d) return null;
  if (day < addDays(today, -7)) day = `${y + 1}-${pad(m + 1)}-${pad(d)}`;
  return day;
}

/**
 * Dates in a sentence: { start, end } (IST days) or null.
 * today / tomorrow / day after tomorrow, a weekday (next one), "5 january", "5 to 7 january",
 * "january 5", "for 3 days" (from the start day).
 */
export function parseDates(s, today) {
  let start = null;
  let end = null;
  // Ranges first: "5 to 7 january", "from 5 january to 7 january", "5-7 jan", "5 முதல் 7 ஜனவரி வரை"
  const range = new RegExp(`${B}(\\d{1,2})\\s*(${monthRe})?\\s*(?:to|till|until|-|–|முதல்|லிருந்து)\\s*(\\d{1,2})\\s*(${monthRe})${E}`).exec(s);
  if (range) {
    const m2 = monthIndex(range[4]);
    const m1 = range[2] ? monthIndex(range[2]) : m2;
    start = dayOf(today, Number(range[1]), m1);
    end = dayOf(today, Number(range[3]), m2);
    if (start && end && end < start) end = dayOf(String(Number(today.slice(0, 4)) + 1), Number(range[3]), m2);
  }
  if (!start) {
    const one = new RegExp(`${B}(\\d{1,2})\\s*(${monthRe})${E}|${B}(${monthRe})\\s*(\\d{1,2})${E}`).exec(s);
    if (one) start = one[1] ? dayOf(today, Number(one[1]), monthIndex(one[2])) : dayOf(today, Number(one[4]), monthIndex(one[3]));
  }
  if (!start) {
    if (new RegExp(`${B}(?:day after tomorrow|நாளை\\s?மறுநாள்|நாளன்னைக்கு)${E}`).test(s)) start = addDays(today, 2);
    else if (new RegExp(`${B}(?:tomorrow|நாளை|நாளைக்கு)${E}`).test(s)) start = addDays(today, 1);
    else if (new RegExp(`${B}(?:today|இன்று|இன்னைக்கு|இன்றைக்கு)${E}`).test(s)) start = today;
  }
  if (!start) {
    for (let i = 0; i < 7; i += 1) {
      if (new RegExp(`${B}(?:${alt(WEEKDAYS[i])})${E}`).test(s)) {
        let n = (i - weekday(today) + 7) % 7;
        if (n === 0 && /next/.test(s)) n = 7;
        start = addDays(today, n);
        break;
      }
    }
  }
  if (!start) return null;
  if (!end) {
    const days = new RegExp(`${B}(?:for\\s+)?(\\d{1,2})\\s*(?:days?|நாட்கள்|நாள்)${E}`).exec(s);
    end = days && Number(days[1]) > 1 && Number(days[1]) <= 60 ? addDays(start, Number(days[1]) - 1) : start;
  }
  return { start, end };
}

const LEAVE_WORDS = `${B}(?:leave|off|holiday|lieve|லீவு|லீவ்|விடுப்பு|விடுமுறை)${E}`;
const LEAVE_TYPES = [
  ['SICK', ['sick', 'medical', 'unwell', 'not well', 'fever', 'உடம்பு சரியில்லை', 'மருத்துவ', 'உடல்நலம் சரியில்லை']],
  ['EMERGENCY', ['emergency', 'urgent', 'அவசர', 'அவசரம்']],
  ['UNPAID', ['unpaid', 'loss of pay', 'lop', 'சம்பளமில்லா', 'சம்பளம் இல்லாத']],
  ['ANNUAL', ['annual', 'casual', 'earned', 'ஆண்டு', 'வருடாந்திர']],
];

const NURSE_SCREENS = [
  ['Payslips', ['payslip', 'payslips', 'salary slip', 'pay slip', 'சம்பளச் சீட்டு', 'சம்பள சீட்டு', 'பேஸ்லிப்']],
  ['KitBag', ['kit bag', 'my kit', 'kit', 'கிட் பை', 'கிட்', 'மருத்துவப் பை']],
  ['SyncStatus', ['sync', 'pending upload', 'ஒத்திசைவு', 'சிங்க்']],
  ['Corrections', ['forgot to check out', 'forgot check out', 'correction', 'திருத்தம்', 'செக் அவுட் மறந்து']],
  ['Attendance', ['my work', 'attendance', 'leave balance', 'salary', 'வருகை', 'என் வேலை', 'சம்பளம்']],
  ['Calendar', ['calendar', 'schedule', 'நாள்காட்டி', 'அட்டவணை']],
  ['Patients', ['patients', 'my patients', 'நோயாளிகள்']],
  ['Notifications', ['alerts', 'notifications', 'அறிவிப்புகள்']],
  ['Today', ['today', 'home', 'இன்றைய', 'முகப்பு']],
];
const ADMIN_PAGES = [
  ['/', ['attention', 'inbox', 'to do', 'கவனிக்க']],
  ['/live-map', ['live map', 'map', 'where are', 'வரைபடம்']],
  ['/schedule', ['schedule', 'roster', 'அட்டவணை']],
  ['/attendance', ['attendance', 'late', 'absent', 'வருகை']],
  ['/leave', ['leave', 'leaves', 'விடுப்பு']],
  ['/payroll', ['payroll', 'salary', 'salaries', 'சம்பளம்']],
  ['/kits', ['kit', 'kits', 'stock', 'கிட்']],
  ['/patients', ['patients', 'நோயாளிகள்']],
  ['/nurses', ['nurses', 'staff', 'செவிலியர்கள்']],
  ['/rules', ['rules', 'settings', 'விதிகள்']],
];
const has = (s, words) => words.some((w) => new RegExp(`${B}${alt([w])}${E}`).test(s));
const pick = (s, table) => table.find(([, words]) => has(s, words))?.[0];

/** Nurse commands → { intent, ... } or { intent: 'UNKNOWN' }. */
export function parseNurseCommand(text, { today }) {
  const s = normaliseCommand(text);
  if (!s) return { intent: 'UNKNOWN', heard: s };
  if (new RegExp(LEAVE_WORDS).test(s) || has(s, ['sick', 'உடம்பு சரியில்லை'])) {
    const dates = parseDates(s, today);
    const type = pick(s, LEAVE_TYPES) || 'ANNUAL';
    let halfDay;
    if (has(s, ['half day', 'half-day', 'அரை நாள்', 'அரைநாள்'])) halfDay = has(s, ['afternoon', 'evening', 'pm', 'மதியம்', 'மாலை']) ? 'PM' : 'AM';
    if (halfDay && dates && dates.start !== dates.end) halfDay = undefined;
    return { intent: 'LEAVE', type, startDate: dates?.start, endDate: dates?.end, halfDay, missing: dates ? [] : ['dates'], heard: s };
  }
  if (/^(?:open|show|go to|திற|காட்டு)?\s*/.test(s)) {
    const screen = pick(s, NURSE_SCREENS);
    if (screen) return { intent: 'OPEN', screen, heard: s };
  }
  return { intent: 'UNKNOWN', heard: s };
}

/** Admin commands. Names are returned as heard; the route finds the nurse or patient. */
export function parseAdminCommand(text, { today }) {
  const s = normaliseCommand(text);
  if (!s) return { intent: 'UNKNOWN', heard: s };
  const approve = new RegExp(`${B}(approve|accept|ok|ஒப்புதல்|அனுமதி|ஏற்று)`).test(s);
  const reject = new RegExp(`${B}(reject|decline|refuse|deny|நிராகரி|மறு)`).test(s);
  if ((approve || reject) && new RegExp(LEAVE_WORDS).test(s)) {
    const who = s.replace(new RegExp(`${B}(?:approve|accept|ok|reject|decline|refuse|deny|ஒப்புதல்|அனுமதி|ஏற்று|நிராகரி\\S*|மறு\\S*|leave|request|the|for|of|s|please|லீவு|விடுப்பு|கோரிக்கை|க்கு|கு|செய்)${E}`, 'g'), ' ').replace(/\s+/g, ' ').trim();
    return { intent: reject ? 'REJECT_LEAVE' : 'APPROVE_LEAVE', name: who, heard: s };
  }
  // "Joseph is sick today", "cover Joseph's visits tomorrow", "replace Joseph on friday"
  const cover = /(?:cover|replace|reassign|find (?:a )?replacement for)\s+(.+?)(?:'s|s)?\s*(?:visits?)?\s*(?:today|tomorrow|on |from |for |$)/.exec(s)
    || /^(.+?)\s+(?:is|will be)\s+(?:sick|absent|not coming|on leave|off)/.exec(s)
    || /^(.+?)\s+(?:வரமாட்டார்|வரவில்லை|லீவு|உடம்பு சரியில்லை)/.exec(s);
  if (cover) {
    const dates = parseDates(s, today) || { start: today, end: today };
    return { intent: 'COVER_NURSE', name: cover[1].replace(/^(?:nurse|sister|staff)\s+/, '').trim(), startDate: dates.start, endDate: dates.end, heard: s };
  }
  // "find a nurse for HC-000123 tomorrow at 10"
  const find = /(?:find|suggest|who can|best)\s+(?:a\s+)?nurse.*?(hc[\s-]?\d{3,6})/.exec(s);
  if (find) {
    const dates = parseDates(s, today) || { start: today };
    const t = /(?:at|@)\s*(\d{1,2})(?::|\.|\s)?(\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?/.exec(s);
    let hour = t ? Number(t[1]) : 9;
    if (t?.[3]?.startsWith('p') && hour < 12) hour += 12;
    const time = `${String(hour).padStart(2, '0')}:${t?.[2] || '00'}`;
    return { intent: 'FIND_NURSE', patientCode: find[1].replace(/\s/g, '').replace(/^hc-?/, 'HC-').toUpperCase(), day: dates.start, time, heard: s };
  }
  const page = pick(s, ADMIN_PAGES);
  if (page) return { intent: 'OPEN', page, heard: s };
  return { intent: 'UNKNOWN', heard: s };
}
