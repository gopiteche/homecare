/**
 * Phase 5 readers without a database: spoken numbers (English, Tamil), vitals, the whole case
 * sheet draft, nurse and admin commands, and patient fields from OCR text. Fake text only.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { wordsToDigits } from '../src/services/voice/numbers.js';
import { parseVitals } from '../src/services/voice/parseVitals.js';
import { assessmentDraft } from '../src/services/voice/assessmentDraft.js';
import { parseAdminCommand, parseDates, parseNurseCommand } from '../src/services/voice/parseCommand.js';
import { extractPatientFields } from '../src/services/ocr/fieldExtract.js';

const today = '2026-12-24'; // a Thursday

describe('numbers', () => {
  test('English words, colloquial hundreds and decimals', () => {
    assert.equal(wordsToDigits('one thirty over eighty'), '130 over 80');
    assert.equal(wordsToDigits('one hundred and twenty'), '120');
    assert.equal(wordsToDigits('ninety eight point six'), '98.6');
    assert.equal(wordsToDigits('pulse seventy two and spo2 ninety six'), 'pulse 72 and spo2 96');
  });
  test('Tamil words', () => {
    assert.equal(wordsToDigits('நூற்று முப்பது'), '130');
    assert.equal(wordsToDigits('எண்பத்தி இரண்டு'), '82');
    assert.equal(wordsToDigits('தொண்ணூற்றி எட்டு புள்ளி ஆறு'), '98.6');
  });
});

describe('vitals', () => {
  test('all the usual readings', () => {
    const { vitals } = parseVitals('BP 130/80 pulse 82 temp 37.5 spo2 97% RR 18 sugar 160 after food pain 3 out of 10 weight 61 kg');
    assert.deepEqual(vitals, { systolic: 130, diastolic: 80, pulse: 82, temperatureC: 37.5, spo2: 97, respiratoryRate: 18, bloodGlucose: 160, glucoseContext: 'POST_PRANDIAL', painScore: 3, weightKg: 61 });
  });
  test('Fahrenheit is changed to Celsius and said so', () => {
    const r = parseVitals('temperature 100.4');
    assert.equal(r.vitals.temperatureC, 38);
    assert.match(r.notes[0], /°F changed/);
  });
  test('doubtful values are left for the nurse', () => {
    const r = parseVitals('BP 80 over 120, pulse 400, BP');
    assert.equal(r.vitals.systolic, undefined);
    assert.equal(r.vitals.pulse, undefined);
    assert.deepEqual(r.uncertain.map((u) => u.key).sort(), ['pulse', 'systolic']);
  });
  test('Tamil', () => {
    const { vitals } = parseVitals('இரத்த அழுத்தம் 150 ஓவர் 95 நாடி 88 சுகர் 110 வெறும் வயிறு');
    assert.deepEqual(vitals, { systolic: 150, diastolic: 95, pulse: 88, bloodGlucose: 110, glucoseContext: 'FASTING' });
  });
  test('numbers without a name are not guessed', () => {
    assert.deepEqual(parseVitals('120 80 72').vitals, {});
  });
});

describe('case sheet draft', () => {
  test('symptoms said, symptoms denied, activities done', () => {
    const d = assessmentDraft('Alert and oriented. No fever, no vomiting. Mild cough and swelling of feet. Wound dressing done, pulse 78', { activities: ['Wound dressing', 'Catheter care'] });
    assert.deepEqual(d.symptoms.sort(), ['Cough', 'Swelling']);
    assert.equal(d.consciousness, 'ALERT');
    assert.deepEqual(d.activitiesDone, ['Wound dressing']);
    assert.equal(d.vitals.pulse, 78);
    assert.doesNotMatch(d.observations, /pulse 78/);
  });
  test('chest pain does not also tick pain', () => {
    assert.deepEqual(assessmentDraft('complains of chest pain').symptoms, ['Chest pain']);
  });
});

describe('commands', () => {
  test('dates', () => {
    assert.deepEqual(parseDates('tomorrow', today), { start: '2026-12-25', end: '2026-12-25' });
    assert.deepEqual(parseDates('monday', today), { start: '2026-12-28', end: '2026-12-28' });
    assert.deepEqual(parseDates('5 to 7 january', today), { start: '2027-01-05', end: '2027-01-07' });
    assert.deepEqual(parseDates('from 30 december for 3 days', today), { start: '2026-12-30', end: '2027-01-01' });
    assert.equal(parseDates('soon', today), null);
  });
  test('nurse leave and screens, English and Tamil', () => {
    assert.deepEqual(parseNurseCommand('sick leave tomorrow', { today }), { intent: 'LEAVE', type: 'SICK', startDate: '2026-12-25', endDate: '2026-12-25', halfDay: undefined, missing: [], heard: 'sick leave tomorrow' });
    const ta = parseNurseCommand('நாளை மறுநாள் அவசர விடுப்பு', { today });
    assert.equal(ta.type, 'EMERGENCY');
    assert.equal(ta.startDate, '2026-12-26');
    assert.equal(parseNurseCommand('half day leave tomorrow afternoon', { today }).halfDay, 'PM');
    assert.deepEqual(parseNurseCommand('leave please', { today }).missing, ['dates']);
    assert.equal(parseNurseCommand('open my payslips', { today }).screen, 'Payslips');
    assert.equal(parseNurseCommand('what is the weather', { today }).intent, 'UNKNOWN');
  });
  test('admin', () => {
    assert.equal(parseAdminCommand('reject leave for Priya', { today }).intent, 'REJECT_LEAVE');
    const c = parseAdminCommand('Joseph is absent on monday', { today });
    assert.equal(c.intent, 'COVER_NURSE');
    assert.equal(c.name, 'joseph');
    assert.equal(c.startDate, '2026-12-28');
    const f = parseAdminCommand('find a nurse for HC 000003 tomorrow at 3 pm', { today });
    assert.deepEqual([f.intent, f.patientCode, f.day, f.time], ['FIND_NURSE', 'HC-000003', '2026-12-25', '15:00']);
    assert.equal(parseAdminCommand('open payroll', { today }).page, '/payroll');
  });
});

describe('OCR fields', () => {
  test('English referral letter', () => {
    const r = extractPatientFields('Name of Patient: Thiru. Test Murugan\nD.O.B: 12/03/1950\nGender: Male\nPh: 9876543210\nAddress: 4, Test Road\nCoimbatore 641001', 92);
    assert.deepEqual(r.fields.name, { first: 'Test', last: 'Murugan' });
    assert.equal(r.fields.dateOfBirth, '1950-03-12');
    assert.equal(r.fields.gender, 'Male');
    assert.equal(r.fields.address.city, 'Coimbatore');
    assert.deepEqual(r.uncertain, []);
  });
  test('low OCR confidence marks everything for checking; ID numbers never copied', () => {
    const r = extractPatientFields('Name: Test Person\nAadhaar No: 2345 6789 0123', 50);
    assert.ok(r.uncertain.includes('name'));
    assert.equal(r.idNumbersRemoved, true);
    assert.doesNotMatch(JSON.stringify(r), /2345 6789 0123/);
  });
});
