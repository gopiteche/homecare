/** Pure unit tests: website pricing engine + booking status machine. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calculateEstimate, PricingError, startingPrice, serviceDates, effectiveShift } from '../src/services/pricingEngine.js';
import { transitionError, allowedNext, BOOKING_STATUS } from '../src/services/bookingStatus.js';

const now = new Date('2026-12-01T00:00:00Z');
const pkg = (o = {}) => ({ id: 'p1', name: '12-hour day', durationType: 'HOURS_12_DAY', basePrice: 1000, cityPrices: [], cities: [], services: [], minUnits: 1, maxUnits: 30, isActive: true, ...o });
const rule = (o) => ({ id: o.id || o.type, name: o.name || o.type, cities: [], localities: [], services: [], packages: [], durationTypes: [], holidays: [], priority: 0, isActive: true, per: 'BOOKING', ...o });
const input = (o = {}) => ({ cityId: 'chennai', serviceId: 's1', units: 2, now, ...o });

describe('pricing engine', () => {
  test('base price × units', () => {
    const r = calculateEstimate(pkg(), [], input());
    assert.equal(r.durationPrice, 2000);
    assert.equal(r.total, 2000);
    assert.equal(r.isCustomQuote, false);
  });

  test('city override price and availability', () => {
    const p = pkg({ cityPrices: [{ city: 'madurai', price: 800, isAvailable: true }, { city: 'trichy', price: 900, isAvailable: false }] });
    assert.equal(calculateEstimate(p, [], input({ cityId: 'madurai' })).total, 1600);
    assert.throws(() => calculateEstimate(p, [], input({ cityId: 'trichy' })), (e) => e instanceof PricingError && e.code === 'PACKAGE_NOT_AVAILABLE');
  });

  test('no published price → custom quote with zero totals', () => {
    const r = calculateEstimate(pkg({ basePrice: null }), [], input());
    assert.equal(r.isCustomQuote, true);
    assert.equal(r.total, 0);
    assert.equal(r.unitPrice, null);
  });

  test('min / max units and invalid date', () => {
    assert.throws(() => calculateEstimate(pkg({ minUnits: 3 }), [], input()), /between 3 and 30/);
    assert.throws(() => calculateEstimate(pkg(), [], input({ units: 1.5 })), /between/);
    assert.throws(() => calculateEstimate(pkg(), [], input({ startDate: '2026-02-30' })), /valid date/);
  });

  test('location, qualification, experience, shift, travel, add-on, weekend, holiday, promo and tax', () => {
    const rules = [
      rule({ type: 'LOCATION', calc: 'PERCENT', value: 10, cities: ['chennai'] }),
      rule({ type: 'LOCATION', id: 'loc-other', calc: 'PERCENT', value: 50, cities: ['coimbatore'] }),
      rule({ type: 'QUALIFICATION', calc: 'FLAT', per: 'UNIT', value: 100, qualification: 'GNM' }),
      rule({ type: 'EXPERIENCE', calc: 'FLAT', value: 50, minExperienceYears: 5 }),
      rule({ type: 'SHIFT', calc: 'FLAT', per: 'UNIT', value: 200, shiftType: 'NIGHT' }), // not triggered (day package)
      rule({ type: 'TRAVEL', calc: 'FLAT', value: 150 }),
      rule({ type: 'ADDON', code: 'BP', calc: 'FLAT', value: 75, isOptional: true }),
      rule({ type: 'ADDON', code: 'XX', calc: 'FLAT', value: 999, isOptional: true }), // not chosen
      rule({ type: 'WEEKEND', calc: 'PERCENT', value: 20 }),
      rule({ type: 'HOLIDAY', calc: 'FLAT', value: 300, holidays: ['2026-12-25'] }),
      rule({ type: 'DISCOUNT', code: 'CARE10', calc: 'PERCENT', value: 10 }),
      rule({ type: 'TAX', calc: 'PERCENT', value: 5 }),
    ];
    // 2026-12-25 (Fri, holiday), 2026-12-26 (Sat, weekend)
    const r = calculateEstimate(pkg(), rules, input({ qualification: 'GNM', minExperienceYears: 6, addonCodes: ['bp'], promoCode: 'care10', startDate: '2026-12-25' }));
    assert.equal(r.durationPrice, 2000);
    assert.equal(r.locationAdjustment, 200);
    // qualification 200 + experience 50 + travel 150 + addon 75 + weekend 200 + holiday 300
    assert.equal(r.additionalCharges, 975);
    assert.equal(r.discount, 317.5); // 10% of 3175
    assert.equal(r.taxableAmount, 2857.5);
    assert.equal(r.taxes, 142.88);
    assert.equal(r.total, 3000);
    assert.equal(r.appliedPromoCode, 'CARE10');
    assert.ok(!r.lines.some((l) => l.code === 'XX' || l.code === 'SHIFT'));
  });

  test('invalid promo adds a condition; expired and inactive rules ignored', () => {
    const rules = [
      rule({ type: 'TRAVEL', calc: 'FLAT', value: 100, validTo: '2026-01-01' }),
      rule({ type: 'TRAVEL', id: 't2', calc: 'FLAT', value: 100, isActive: false }),
      rule({ type: 'DISCOUNT', code: 'REAL', calc: 'FLAT', value: 100 }),
    ];
    const r = calculateEstimate(pkg(), rules, input({ promoCode: 'FAKE' }));
    assert.equal(r.total, 2000);
    assert.ok(r.conditions.some((c) => c.includes('FAKE')));
  });

  test('discount never exceeds subtotal; forced custom quote', () => {
    const r = calculateEstimate(pkg(), [rule({ type: 'DISCOUNT', calc: 'FLAT', value: 99999 })], input());
    assert.equal(r.total, 0);
    const q = calculateEstimate(pkg(), [rule({ type: 'QUALIFICATION', qualification: 'ICU_TRAINED_NURSE', calc: 'FLAT', value: 1, forcesCustomQuote: true })], input({ qualification: 'ICU_TRAINED_NURSE' }));
    assert.equal(q.isCustomQuote, true);
  });

  test('night package triggers the night shift rule', () => {
    assert.equal(effectiveShift('HOURS_12_NIGHT', 'DAY'), 'NIGHT');
    const r = calculateEstimate(pkg({ durationType: 'HOURS_12_NIGHT' }), [rule({ type: 'SHIFT', calc: 'FLAT', per: 'UNIT', value: 200, shiftType: 'NIGHT' })], input());
    assert.equal(r.additionalCharges, 400);
  });

  test('service and city scoping of packages', () => {
    assert.throws(() => calculateEstimate(pkg({ services: ['s2'] }), [], input()), /not available/);
    assert.throws(() => calculateEstimate(pkg({ cities: ['madurai'] }), [], input()), /not available/);
  });

  test('starting price ignores custom-quote and unavailable packages', () => {
    const list = [
      pkg({ id: 'a', basePrice: 1200 }),
      pkg({ id: 'b', basePrice: 500, customQuoteRequired: true }),
      pkg({ id: 'c', basePrice: null, cityPrices: [{ city: 'madurai', price: 700, isAvailable: true }, { city: 'trichy', price: 100, isAvailable: false }] }),
      pkg({ id: 'd', basePrice: 50, services: ['other'] }),
    ];
    assert.deepEqual(startingPrice(list, { serviceId: 's1' }).price, 700);
    assert.deepEqual(startingPrice(list, { serviceId: 's1', cityId: 'chennai' }).price, 1200);
    assert.equal(startingPrice([pkg({ basePrice: null })], {}), null);
  });

  test('serviceDates spans month end', () => {
    assert.deepEqual(serviceDates('2026-12-31', 2), ['2026-12-31', '2027-01-01']);
  });
});

describe('booking status machine', () => {
  test('ten statuses', () => assert.equal(BOOKING_STATUS.length, 10));
  test('allowed path', () => {
    for (const [a, b] of [['PENDING_REVIEW', 'CONTACTED'], ['CONTACTED', 'ASSESSMENT_REQUIRED'], ['ASSESSMENT_REQUIRED', 'AWAITING_CONFIRMATION'], ['AWAITING_CONFIRMATION', 'CONFIRMED'], ['NURSE_ASSIGNED', 'SERVICE_STARTED'], ['SERVICE_STARTED', 'COMPLETED']])
      assert.equal(transitionError('BOOKING', a, b), null, `${a}→${b}`);
    assert.equal(transitionError('BOOKING', 'CONFIRMED', 'NURSE_ASSIGNED', { viaAssign: true }), null);
  });
  test('blocked transitions', () => {
    assert.match(transitionError('BOOKING', 'COMPLETED', 'CONTACTED'), /cannot move/);
    assert.match(transitionError('BOOKING', 'PENDING_REVIEW', 'COMPLETED'), /cannot move/);
    assert.match(transitionError('BOOKING', 'CONFIRMED', 'NURSE_ASSIGNED'), /Assign a nurse/);
    assert.match(transitionError('BOOKING', 'CONFIRMED', 'CONFIRMED'), /already/);
    assert.match(transitionError('BOOKING', 'CONFIRMED', 'REJECTED'), /cannot move/);
  });
  test('cancel / reject need a reason', () => {
    assert.match(transitionError('BOOKING', 'PENDING_REVIEW', 'CANCELLED'), /reason is required/);
    assert.equal(transitionError('BOOKING', 'PENDING_REVIEW', 'REJECTED', { reason: 'Outside coverage' }), null);
  });
  test('enquiry workflow', () => {
    assert.deepEqual(allowedNext('CALLBACK', 'NEW'), ['CONTACTED', 'CLOSED']);
    assert.match(transitionError('CONTACT', 'NEW', 'CONFIRMED'), /cannot move/);
  });
});
