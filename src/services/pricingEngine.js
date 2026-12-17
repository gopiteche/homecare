/**
 * Website pricing engine – pure and deterministic.
 *
 * The website never calculates prices. It posts the customer's selections to
 * POST /public/pricing/estimate, which loads packages and rules from MongoDB and calls
 * `calculateEstimate`. The same calculation runs again when the booking is submitted
 * and the result is stored on the booking, so later price changes never alter it.
 *
 * Packages and rules are plain objects with string ids (see toEnginePackage/toEngineRule).
 */

export const DAILY_TYPES = ['VISIT', 'HOURS_8', 'HOURS_10', 'HOURS_12_DAY', 'HOURS_12_NIGHT', 'HOURS_24'];

export class PricingError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'PricingError';
    this.code = code; // PACKAGE_INACTIVE | PACKAGE_NOT_AVAILABLE | INVALID_UNITS | INVALID_DATE
  }
}

export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const ids = (list) => (list || []).map(String);

function listMatches(list, value) {
  if (!list || list.length === 0) return true;
  if (!value) return false;
  return list.includes(String(value));
}

export function isValidISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Calendar dates covered by a daily-type booking (one per unit, consecutive). */
export function serviceDates(startDate, units) {
  const [y, m, d] = startDate.split('-').map(Number);
  return Array.from({ length: units }, (_, i) => new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10));
}

function isWeekend(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 || dow === 6;
}

/** Mongo documents → engine objects (string ids). */
export function toEnginePackage(p) {
  return {
    id: String(p._id ?? p.id),
    name: p.name,
    durationType: p.durationType,
    basePrice: p.basePrice ?? null,
    cityPrices: (p.cityPrices || []).map((c) => ({ city: String(c.cityId), price: c.price ?? null, isAvailable: c.isAvailable !== false })),
    cities: ids(p.cityIds),
    services: ids(p.serviceIds),
    minUnits: p.minUnits ?? 1,
    maxUnits: p.maxUnits ?? 60,
    customQuoteRequired: !!p.customQuoteRequired,
    isActive: p.isActive !== false,
  };
}
export function toEngineRule(r) {
  return {
    id: String(r._id ?? r.id),
    name: r.name,
    code: r.code || null,
    type: r.type,
    calc: r.calc,
    per: r.per || 'BOOKING',
    value: r.value,
    cities: ids(r.cityIds),
    localities: ids(r.localityIds),
    services: ids(r.serviceIds),
    packages: ids(r.packageIds),
    durationTypes: r.durationTypes || [],
    qualification: r.qualification ?? null,
    minExperienceYears: r.minExperienceYears ?? null,
    shiftType: r.shiftType ?? null,
    holidays: r.holidays || [],
    isOptional: !!r.isOptional,
    forcesCustomQuote: !!r.forcesCustomQuote,
    validFrom: r.validFrom ?? null,
    validTo: r.validTo ?? null,
    priority: r.priority ?? 0,
    isActive: r.isActive !== false,
  };
}

/** Per-unit price for a city; null means custom quote. */
export function resolveUnitPrice(pkg, cityId) {
  const override = pkg.cityPrices?.find((cp) => cp.city === String(cityId));
  if (override) return { price: override.price ?? null, available: override.isAvailable !== false };
  return { price: pkg.basePrice ?? null, available: true };
}

export function isPackageAvailable(pkg, cityId, serviceId) {
  if (pkg.isActive === false) return false;
  if (!listMatches(pkg.cities, cityId)) return false;
  if (!listMatches(pkg.services, serviceId)) return false;
  return resolveUnitPrice(pkg, cityId).available;
}

export function ruleIsCurrent(rule, now) {
  if (rule.isActive === false) return false;
  if (rule.validFrom && new Date(rule.validFrom) > now) return false;
  if (rule.validTo && new Date(rule.validTo) < now) return false;
  return true;
}

function ruleMatchesContext(rule, pkg, input) {
  return (
    listMatches(rule.cities, input.cityId) &&
    listMatches(rule.localities, input.localityId ?? null) &&
    listMatches(rule.services, input.serviceId) &&
    listMatches(rule.packages, pkg.id) &&
    listMatches(rule.durationTypes, pkg.durationType)
  );
}

export function effectiveShift(durationType, shiftType) {
  if (durationType === 'HOURS_12_NIGHT') return 'NIGHT';
  if (durationType === 'HOURS_12_DAY') return 'DAY';
  if (durationType === 'HOURS_24') return 'FULL_DAY';
  return shiftType ?? null;
}

/**
 * @param pkg   engine package
 * @param rulesIn engine rules (all active rules; the engine filters them)
 * @param input { cityId, localityId, serviceId, units, startDate, shiftType, qualification,
 *               minExperienceYears, addonCodes[], promoCode, now }
 */
export function calculateEstimate(pkg, rulesIn, input) {
  const now = input.now ?? new Date();
  if (pkg.isActive === false) throw new PricingError('This package is not currently offered.', 'PACKAGE_INACTIVE');
  if (!isPackageAvailable(pkg, input.cityId, input.serviceId))
    throw new PricingError('This package is not available for the selected service and city.', 'PACKAGE_NOT_AVAILABLE');

  const minU = pkg.minUnits ?? 1;
  const maxU = pkg.maxUnits ?? 60;
  if (!Number.isInteger(input.units) || input.units < minU || input.units > maxU)
    throw new PricingError(`Please choose between ${minU} and ${maxU} for this package.`, 'INVALID_UNITS');
  if (input.startDate && !isValidISODate(input.startDate)) throw new PricingError('Start date is not a valid date.', 'INVALID_DATE');

  const conditions = [
    'This is an estimate. Final charges are confirmed by our care coordinator after reviewing the patient’s needs.',
    'A booking request is not a confirmed nurse deployment until our team confirms availability.',
  ];
  const customQuoteReasons = [];

  const { price: unitPrice } = resolveUnitPrice(pkg, input.cityId);
  if (pkg.customQuoteRequired) customQuoteReasons.push('Pricing for this package depends on the patient’s condition and staffing.');
  if (unitPrice === null) customQuoteReasons.push('A price has not been published for this package in your city.');

  const rules = rulesIn
    .filter((r) => ruleIsCurrent(r, now) && ruleMatchesContext(r, pkg, input))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  const shift = effectiveShift(pkg.durationType, input.shiftType);
  const addonCodes = new Set((input.addonCodes ?? []).map((c) => String(c).toUpperCase()));
  const promo = input.promoCode?.trim().toUpperCase() || null;

  const triggered = rules.filter((r) => {
    switch (r.type) {
      case 'QUALIFICATION':
        return !!r.qualification && r.qualification === input.qualification;
      case 'EXPERIENCE':
        return r.minExperienceYears != null && (input.minExperienceYears ?? 0) >= r.minExperienceYears;
      case 'SHIFT':
        return !!r.shiftType && r.shiftType === shift;
      case 'ADDON':
        return r.isOptional ? !!r.code && addonCodes.has(r.code.toUpperCase()) : true;
      case 'DISCOUNT':
        return r.code ? !!promo && r.code.toUpperCase() === promo : true;
      default:
        return true; // LOCATION, WEEKEND, HOLIDAY, TRAVEL, TAX apply when the context matches
    }
  });
  for (const r of triggered) if (r.forcesCustomQuote) customQuoteReasons.push(`${r.name} requires a custom quote.`);

  const isCustomQuote = customQuoteReasons.length > 0;
  const empty = {
    currency: 'INR',
    packageId: pkg.id,
    packageName: pkg.name,
    durationType: pkg.durationType,
    units: input.units,
    unitPrice: isCustomQuote ? null : unitPrice,
    isCustomQuote,
    customQuoteReasons,
    lines: [],
    baseServicePrice: 0,
    durationPrice: 0,
    locationAdjustment: 0,
    additionalCharges: 0,
    discount: 0,
    taxableAmount: 0,
    taxes: 0,
    total: 0,
    appliedPromoCode: null,
    conditions: [...conditions, 'Our team will call you with a personalised quote.'],
    computedAt: now.toISOString(),
  };
  if (isCustomQuote || unitPrice === null) return empty;

  const units = input.units;
  const durationPrice = round2(unitPrice * units);
  const lines = [
    { code: 'BASE', label: `${pkg.name} (${units} × ${inr(unitPrice)})`, group: 'BASE', amount: durationPrice, detail: `${inr(unitPrice)} per unit` },
  ];

  const isDaily = DAILY_TYPES.includes(pkg.durationType);
  const dates = isDaily && input.startDate ? serviceDates(input.startDate, units) : [];
  const amountFor = (r, count) =>
    r.calc === 'PERCENT' ? round2((unitPrice * count * r.value) / 100) : round2(r.per === 'UNIT' ? r.value * count : r.value);

  let location = 0;
  let additional = 0;
  for (const r of triggered) {
    if (r.type === 'DISCOUNT' || r.type === 'TAX') continue;
    let amount;
    let detail;
    if (r.type === 'WEEKEND' || r.type === 'HOLIDAY') {
      if (!dates.length) continue;
      const hits = r.type === 'WEEKEND' ? dates.filter(isWeekend).length : dates.filter((d) => r.holidays.includes(d)).length;
      if (!hits) continue;
      amount = r.calc === 'PERCENT' ? round2((unitPrice * hits * r.value) / 100) : round2(r.value * hits);
      detail = `${hits} ${r.type === 'WEEKEND' ? 'weekend' : 'holiday'} ${hits === 1 ? 'day' : 'days'}`;
    } else {
      amount = amountFor(r, units);
    }
    if (!amount) continue;
    const group = r.type === 'LOCATION' ? 'LOCATION' : 'ADDITIONAL';
    if (group === 'LOCATION') location = round2(location + amount);
    else additional = round2(additional + amount);
    lines.push({
      ruleId: r.id,
      code: r.code || r.type,
      label: r.name,
      group,
      amount,
      detail: detail ?? (r.calc === 'PERCENT' ? `${r.value}%` : r.per === 'UNIT' ? `${inr(r.value)} × ${units}` : undefined),
    });
  }

  const subtotal = round2(durationPrice + location + additional);

  let discount = 0;
  let appliedPromoCode = null;
  for (const r of triggered.filter((x) => x.type === 'DISCOUNT')) {
    const raw = r.calc === 'PERCENT' ? round2((subtotal * r.value) / 100) : round2(r.per === 'UNIT' ? r.value * units : r.value);
    const amount = Math.min(raw, round2(subtotal - discount));
    if (amount <= 0) continue;
    discount = round2(discount + amount);
    if (r.code) appliedPromoCode = r.code.toUpperCase();
    lines.push({ ruleId: r.id, code: r.code || 'DISCOUNT', label: r.name, group: 'DISCOUNT', amount: -amount });
  }

  const taxableAmount = round2(subtotal - discount);
  let taxes = 0;
  for (const r of triggered.filter((x) => x.type === 'TAX')) {
    const amount = r.calc === 'PERCENT' ? round2((taxableAmount * r.value) / 100) : round2(r.value);
    if (amount <= 0) continue;
    taxes = round2(taxes + amount);
    lines.push({ ruleId: r.id, code: r.code || 'TAX', label: r.name, group: 'TAX', amount, detail: r.calc === 'PERCENT' ? `${r.value}%` : undefined });
  }

  if (promo && !appliedPromoCode) conditions.push(`Promo code “${promo}” is not valid for this selection.`);
  if (isDaily && !input.startDate && rules.some((r) => r.type === 'WEEKEND' || r.type === 'HOLIDAY'))
    conditions.push('Weekend or holiday surcharges may apply once your start date is chosen.');

  return {
    ...empty,
    unitPrice,
    lines,
    baseServicePrice: unitPrice,
    durationPrice,
    locationAdjustment: location,
    additionalCharges: additional,
    discount,
    taxableAmount,
    taxes,
    total: Math.round(taxableAmount + taxes),
    appliedPromoCode,
    conditions,
  };
}

/** Lowest published per-unit price for a service in any (or one) city – "starting from". */
export function startingPrice(packages, { serviceId, cityId } = {}) {
  let best = null;
  for (const pkg of packages) {
    if (pkg.isActive === false || pkg.customQuoteRequired) continue;
    if (serviceId && !listMatches(pkg.services, serviceId)) continue;
    const candidates = cityId
      ? listMatches(pkg.cities, cityId) ? [resolveUnitPrice(pkg, cityId)] : []
      : [{ price: pkg.basePrice, available: true }, ...(pkg.cityPrices || []).map((c) => ({ price: c.price, available: c.isAvailable }))];
    for (const c of candidates) {
      if (c.available && c.price != null && (best === null || c.price < best.price)) best = { price: c.price, durationType: pkg.durationType, packageId: pkg.id };
    }
  }
  return best;
}
