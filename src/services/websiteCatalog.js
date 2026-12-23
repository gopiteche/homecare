/**
 * Shared website catalogue logic: public shapes for services / cities / nurses, serviceability,
 * server-side price estimates and nurse suggestions. Used by the public API and the admin API.
 */
import mongoose from 'mongoose';
import { CareService, City, Locality, PricingPackage, PricingRule, User } from '../models/index.js';
import { ACCOUNT_STATUS, ROLES } from '../utils/constants.js';
import { calculateEstimate, PricingError, startingPrice, toEnginePackage, toEngineRule } from './pricingEngine.js';
import { badRequest } from '../utils/errors.js';

export const slugify = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

export const mediaUrl = (id) => (id ? `/api/v1/public/media/${id}` : null);
const idStr = (v) => (v ? String(v._id ?? v) : null);
const isId = (v) => !!v && mongoose.isValidObjectId(v);

/* ------------------------------------------------------------------ services */

/** Services shown on the website: active, in an active category, not hidden by website.show === false. */
export async function websiteServices() {
  const list = await CareService.find({ active: true, 'website.show': { $ne: false } }).populate({ path: 'categoryId', select: 'name active' });
  return list.filter((s) => s.categoryId?.active !== false).sort((a, b) => (a.website?.order ?? 0) - (b.website?.order ?? 0) || a.name.localeCompare(b.name));
}

export async function activePackages() {
  return (await PricingPackage.find({ isActive: true }).sort({ order: 1, createdAt: 1 }).lean()).map((p) => ({ ...p, engine: toEnginePackage(p) }));
}

export function publicService(s, packages = [], cityId = null) {
  const w = s.website || {};
  const fromPackages = startingPrice(packages.map((p) => p.engine), { serviceId: String(s._id), cityId: cityId ? String(cityId) : undefined });
  const from = fromPackages || (s.price > 0 ? { price: s.price, durationType: 'VISIT', packageId: null } : null);
  return {
    _id: s._id,
    slug: w.slug || slugify(s.name),
    name: s.name,
    category: s.categoryId ? { _id: s.categoryId._id, name: s.categoryId.name } : null,
    description: s.description || '',
    shortDescription: w.shortDescription || s.description || '',
    longDescription: w.longDescription || '',
    image: w.imageId ? { url: mediaUrl(w.imageId), alt: w.imageAlt || s.name } : null,
    icon: w.icon || null,
    benefits: w.benefits || [],
    inclusions: w.inclusions || [],
    exclusions: w.exclusions || [],
    idealFor: w.idealFor || [],
    faqs: (w.faqs || []).filter((f) => f.q && f.a).map((f) => ({ q: f.q, a: f.a })),
    cityIds: (w.cityIds || []).map(String),
    featured: !!w.featured,
    order: w.order ?? 0,
    seoTitle: w.seoTitle || null,
    seoDescription: w.seoDescription || null,
    durationMinutes: s.defaultDurationMinutes,
    currency: s.currency || 'INR',
    startingPrice: from ? { price: from.price, durationType: from.durationType } : null,
  };
}

export const serviceInCity = (svc, cityId) => !svc.website?.cityIds?.length || svc.website.cityIds.some((c) => String(c) === String(cityId));

/* ------------------------------------------------------------------ cities */

export function publicCity(c, extra = {}) {
  return {
    _id: c._id,
    name: c.name,
    slug: c.slug,
    state: c.state,
    heroTitle: c.heroTitle || null,
    heroSubtitle: c.heroSubtitle || null,
    heroImage: c.heroImageId ? { url: mediaUrl(c.heroImageId), alt: c.heroImageAlt || `Home nursing care in ${c.name}` } : null,
    intro: c.intro || '',
    sections: c.sections || [],
    faqs: c.faqs || [],
    phone: c.phone || null,
    whatsapp: c.whatsapp || null,
    email: c.email || null,
    address: c.address || null,
    seo: c.seo || {},
    ...extra,
  };
}

/* ------------------------------------------------------------------ serviceability */

/**
 * Decide whether we can accept a booking for this city / locality / pincode / service.
 * We never promise availability unless an admin marked the locality serviceable.
 */
export async function checkServiceability({ cityId, citySlug, localityId, pincode, serviceId }) {
  const city = isId(cityId) ? await City.findById(cityId) : citySlug ? await City.findOne({ slug: String(citySlug).toLowerCase() }) : null;
  if (!city || !city.isActive) {
    return { status: 'CITY_NOT_SERVED', serviceable: false, message: 'We do not serve this city yet. Leave your details and we will let you know when we do.' };
  }
  const base = { city: { _id: city._id, name: city.name, slug: city.slug } };
  let loc = null;
  if (isId(localityId)) loc = await Locality.findOne({ _id: localityId, cityId: city._id });
  if (pincode && (!loc || (loc.pincodes.length && !loc.pincodes.includes(pincode)))) {
    const byPin = await Locality.findOne({ cityId: city._id, pincodes: pincode });
    if (byPin) loc = byPin;
    else if (loc && loc.pincodes.length) loc = null; // pincode doesn't belong to the chosen locality
  }
  if (!loc) {
    return {
      ...base,
      status: 'AREA_UNCONFIRMED',
      serviceable: false,
      message: `We have not confirmed coverage for this area in ${city.name} yet. Send an enquiry and our team will check for you.`,
    };
  }
  const locality = { _id: loc._id, name: loc.name, slug: loc.slug };
  if (!loc.isServiceable) {
    return { ...base, locality, status: 'AREA_NOT_SERVICEABLE', serviceable: false, message: `We are not yet taking bookings in ${loc.name}. Send an enquiry and our team will contact you about availability.` };
  }
  if (isId(serviceId)) {
    const svc = await CareService.findOne({ _id: serviceId, active: true, 'website.show': { $ne: false } });
    const allowedHere = svc && serviceInCity(svc, city._id) && (!loc.serviceIds.length || loc.serviceIds.some((s) => String(s) === String(serviceId)));
    if (!allowedHere) {
      return { ...base, locality, status: 'SERVICE_UNAVAILABLE', serviceable: false, message: `This service is not currently offered in ${loc.name}. Send an enquiry and our team will suggest an alternative.` };
    }
  }
  return { ...base, locality, status: 'SERVICEABLE', serviceable: true, message: `Good news – we provide home care in ${loc.name}, ${city.name}. Final availability is confirmed by our care coordinator.` };
}

/* ------------------------------------------------------------------ pricing */

export async function activeRules() {
  return (await PricingRule.find({ isActive: true }).lean()).map(toEngineRule);
}

/** Packages offered for a service in a city, with the resolved unit price (null = custom quote). */
export function packagesFor(packages, { cityId, serviceId }) {
  const out = [];
  for (const p of packages) {
    const e = p.engine;
    if (cityId && e.cities.length && !e.cities.includes(String(cityId))) continue;
    if (serviceId && e.services.length && !e.services.includes(String(serviceId))) continue;
    let price = e.basePrice;
    let available = true;
    if (cityId) {
      const o = e.cityPrices.find((c) => c.city === String(cityId));
      if (o) {
        price = o.price;
        available = o.isAvailable;
      }
    }
    if (!available) continue;
    out.push({
      _id: p._id,
      name: p.name,
      slug: p.slug,
      description: p.description || '',
      durationType: p.durationType,
      hoursPerUnit: p.hoursPerUnit ?? null,
      price: p.customQuoteRequired ? null : price ?? null,
      customQuote: !!p.customQuoteRequired || price == null,
      minUnits: p.minUnits,
      maxUnits: p.maxUnits,
      includes: p.includes || [],
      excludes: p.excludes || [],
      additionalChargesNote: p.additionalChargesNote || '',
      isPopular: !!p.isPopular,
      isSample: !!p.isSample,
      serviceIds: e.services,
      cityIds: e.cities,
    });
  }
  return out;
}

/** Optional add-ons the customer can choose (ADDON rules marked optional). */
export async function publicAddons({ cityId, serviceId } = {}) {
  const now = new Date();
  const rules = await PricingRule.find({ type: 'ADDON', isOptional: true, isActive: true }).lean();
  return rules
    .filter((r) => (!r.validFrom || r.validFrom <= now) && (!r.validTo || r.validTo >= now))
    .filter((r) => (!cityId || !r.cityIds?.length || r.cityIds.some((c) => String(c) === String(cityId))) && (!serviceId || !r.serviceIds?.length || r.serviceIds.some((s) => String(s) === String(serviceId))))
    .map((r) => ({ code: r.code, name: r.name, description: r.description || '', calc: r.calc, per: r.per, value: r.value, isSample: !!r.isSample }));
}

/** Server-side estimate. Throws 400 with a field error when the selection is not valid. */
export async function estimateFor(sel) {
  const pkg = isId(sel.packageId) ? await PricingPackage.findById(sel.packageId).lean() : null;
  if (!pkg || !pkg.isActive) throw badRequest('Validation failed', [{ path: 'packageId', message: 'Choose an available care plan' }]);
  const rules = await activeRules();
  try {
    const result = calculateEstimate(toEnginePackage(pkg), rules, {
      cityId: String(sel.cityId),
      localityId: sel.localityId ? String(sel.localityId) : null,
      serviceId: String(sel.serviceId),
      units: sel.units,
      startDate: sel.startDate || null,
      shiftType: sel.shiftType || null,
      qualification: sel.qualification || null,
      minExperienceYears: sel.minExperienceYears ?? null,
      addonCodes: sel.addonCodes || [],
      promoCode: sel.promoCode || null,
    });
    return { pkg, result };
  } catch (err) {
    if (err instanceof PricingError) {
      const path = err.code === 'INVALID_UNITS' ? 'units' : err.code === 'INVALID_DATE' ? 'startDate' : 'packageId';
      throw badRequest('Validation failed', [{ path, message: err.message }]);
    }
    throw err;
  }
}

/* ------------------------------------------------------------------ nurses */

/** Public nurse card: no surname, phone, email, registration number, documents or patients. */
export function publicNurse(u) {
  const p = u.publicProfile || {};
  const fallbackName = [u.name?.first, u.name?.last ? `${u.name.last[0]}.` : ''].filter(Boolean).join(' ');
  return {
    _id: u._id,
    displayName: p.displayName || fallbackName,
    headline: p.headline || '',
    bio: p.bio || '',
    qualification: p.qualification || null,
    experienceYears: p.experienceYears ?? u.professional?.yearsOfExperience ?? null,
    languages: p.languages?.length ? p.languages : u.professional?.languages || [],
    skills: p.skills?.length ? p.skills : u.professional?.specializations || [],
    cityIds: (p.cityIds || []).map(String),
    serviceIds: (p.serviceIds || []).map(String),
    photo: p.photoId ? { url: mediaUrl(p.photoId), alt: `Photo of ${p.displayName || fallbackName}` } : null,
    availability: p.availability || 'AVAILABLE',
    verified: u.professional?.verificationStatus === 'VERIFIED',
  };
}
export const PUBLIC_NURSE_FILTER = { role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE, 'publicProfile.show': true, 'publicProfile.approved': true };

/** Rank active nurses for a booking: city, service, gender, languages, qualification, experience, workload. */
export async function suggestNurses(r, { Assignment }) {
  const nurses = await User.find({ role: ROLES.NURSE, status: ACCOUNT_STATUS.ACTIVE }).select('name gender professional publicProfile');
  const loads = await Assignment.aggregate([{ $match: { active: true } }, { $group: { _id: '$nurseId', n: { $sum: 1 } } }]);
  const load = Object.fromEntries(loads.map((l) => [String(l._id), l.n]));
  const req = r.requirements || {};
  const wantLang = new Set([...(req.languages || []), ...(r.patient?.languages || [])].map((l) => l.toLowerCase()));
  return nurses
    .map((n) => {
      const p = n.publicProfile || {};
      const reasons = [];
      const warnings = [];
      let score = 0;
      const langs = [...(p.languages || []), ...(n.professional?.languages || [])].map((l) => l.toLowerCase());
      const exp = p.experienceYears ?? n.professional?.yearsOfExperience ?? 0;
      if (r.cityId && p.cityIds?.some((c) => String(c) === String(r.cityId))) (score += 30), reasons.push('Works in this city');
      else if (p.cityIds?.length) warnings.push('Not listed for this city');
      if (r.serviceId && p.serviceIds?.some((s) => String(s) === String(r.serviceId))) (score += 20), reasons.push('Provides this service');
      if (req.nurseGender && req.nurseGender !== 'ANY') {
        if ((n.gender || '').toUpperCase() === req.nurseGender) (score += 15), reasons.push('Matches gender preference');
        else warnings.push('Gender preference not matched');
      }
      const langHits = [...wantLang].filter((l) => langs.includes(l));
      if (langHits.length) (score += 10 * langHits.length), reasons.push(`Speaks ${langHits.join(', ')}`);
      if (req.qualification && p.qualification === req.qualification) (score += 15), reasons.push('Requested qualification');
      if (req.minExperienceYears && exp >= req.minExperienceYears) (score += 10), reasons.push(`${exp} years experience`);
      else if (req.minExperienceYears) warnings.push('Less experience than requested');
      if (p.availability === 'UNAVAILABLE') (score -= 40), warnings.push('Marked unavailable');
      else if (p.availability === 'LIMITED') (score -= 10), warnings.push('Limited availability');
      const active = load[String(n._id)] || 0;
      score -= active * 3;
      if (n.professional?.verificationStatus !== 'VERIFIED') warnings.push('Credentials not verified');
      return { _id: n._id, name: n.name, gender: n.gender, qualification: p.qualification || null, experienceYears: exp, availability: p.availability || 'AVAILABLE', activeAssignments: active, score, reasons, warnings };
    })
    .sort((a, b) => b.score - a.score);
}

export { idStr };
