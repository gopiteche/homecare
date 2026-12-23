/**
 * Website (CareNest) development seed – idempotent, never drops data.
 *
 *   npm run seed:website                     # cities, localities (NOT serviceable), service pages, sample pricing
 *   npm run seed:website -- --demo-coverage  # also marks the seeded localities serviceable (demo/testing only)
 *   npm run seed:website -- --hide-others    # hide services not in the seeded catalogue from the website
 *   npm run seed:website -- --base-only      # PRODUCTION start: cities, localities (NOT serviceable) and the service
 *                                            # list only – no sample prices, no city text that names areas as covered
 *
 * Everything created here is DEVELOPMENT DATA:
 *  - packages and pricing rules are flagged isSample and show an "example price" label on the site;
 *  - pincodes and coverage must be confirmed by the business before launch;
 *  - no testimonials, statistics or nurse profiles are created (those must be real).
 */
import mongoose from 'mongoose';
import { isProd } from '../config/env.js';
import { connectDb, disconnectDb } from '../config/db.js';
import { CareService, City, JobOpening, Locality, PricingPackage, PricingRule, ServiceCategory } from '../models/index.js';
import { slugify } from '../services/websiteCatalog.js';

const baseOnlyFlag = process.argv.includes('--base-only');
if (isProd && (!baseOnlyFlag || process.argv.includes('--demo-coverage'))) {
  console.error('Outside development, seed:website only runs with --base-only (and never with --demo-coverage): it then creates cities, localities that are NOT serviceable and the service list, without sample prices.');
  process.exit(1);
}

const DEV_NOTE = 'DEV SEED – confirm pincodes and coverage before launch';

export const CITIES = [
  {
    name: 'Chennai',
    intro:
      'Home nursing and patient care across Chennai – from Anna Nagar and T Nagar to Velachery, Tambaram and the OMR corridor. Our coordinators plan visits around Chennai traffic so care starts on time.',
    sections: [
      { heading: 'Care after hospital discharge in Chennai', body: 'Many families in Chennai call us when a parent is discharged after surgery or a long hospital stay. We help plan the first weeks at home – dressings, medicines, mobility and follow-up appointments.' },
      { heading: 'Long-term elderly care', body: 'For seniors living alone or with working children, we arrange day, night or 24-hour support, with a coordinator who checks in with the family regularly.' },
    ],
    faqs: [{ q: 'Which areas of Chennai do you cover?', a: 'The areas listed on this page are those where we currently accept bookings. If your area is not listed, send an enquiry and our team will check.' }],
    localities: [['Anna Nagar', '600040', 13.085, 80.21], ['Adyar', '600020', 13.006, 80.257], ['Velachery', '600042', 12.976, 80.221], ['Tambaram', '600045', 12.925, 80.127], ['Porur', '600116', 13.035, 80.157], ['OMR', '600097', 12.962, 80.243], ['T Nagar', '600017', 13.042, 80.234], ['Chromepet', '600044', 12.952, 80.142], ['Sholinganallur', '600119', 12.901, 80.228]],
  },
  {
    name: 'Coimbatore',
    intro:
      'Nursing care at home in Coimbatore, including Gandhipuram, RS Puram, Peelamedu and Saravanampatti. Suitable for post-surgery recovery, elderly care and patients who need regular clinical procedures at home.',
    sections: [{ heading: 'Recovery at home in Coimbatore', body: 'After orthopaedic or cardiac procedures, many patients recover better at home. We coordinate nursing and physiotherapy so families do not have to arrange each visit separately.' }],
    faqs: [{ q: 'Can I book physiotherapy along with nursing in Coimbatore?', a: 'Yes. Choose the services you need while booking and your coordinator will plan them together.' }],
    localities: [['Gandhipuram', '641012', 11.018, 76.967], ['RS Puram', '641002', 11.008, 76.951], ['Peelamedu', '641004', 11.027, 77.016], ['Saravanampatti', '641035', 11.078, 77.0], ['Saibaba Colony', '641011', 11.025, 76.944], ['Singanallur', '641005', 10.999, 77.032]],
  },
  {
    name: 'Trichy',
    intro:
      'Home nursing in Tiruchirappalli (Trichy) – Thillai Nagar, Srirangam, Cantonment, KK Nagar and Woraiyur. We support families caring for elderly and bedridden relatives at home.',
    sections: [{ heading: 'Support for families in Trichy', body: 'Whether your family lives in Trichy or you are arranging care for parents from another city, our coordinator keeps you updated on every stage of care.' }],
    faqs: [{ q: 'Can I arrange care in Trichy while living in another city?', a: 'Yes. You can book online, and our coordinator will keep you updated by phone or WhatsApp.' }],
    localities: [['Thillai Nagar', '620018', 10.826, 78.684], ['Srirangam', '620006', 10.862, 78.69], ['Cantonment', '620001', 10.8, 78.684], ['KK Nagar', '620021', 10.773, 78.701], ['Woraiyur', '620003', 10.829, 78.676]],
  },
  {
    name: 'Madurai',
    intro:
      'Patient care and home nursing in Madurai, covering Anna Nagar, KK Nagar, Tallakulam, Thirunagar and Teppakulam. Day, night and 24-hour care can be arranged after a coordinator understands the patient’s needs.',
    sections: [{ heading: 'Elderly and bedridden care in Madurai', body: 'For bedridden patients we focus on positioning, hygiene, skin care and feeding support, and we teach family members simple routines that keep the patient comfortable.' }],
    faqs: [{ q: 'Do you offer night care in Madurai?', a: 'Night shifts can be arranged where a suitable professional is available. Choose a night plan while booking and we will confirm.' }],
    localities: [['Anna Nagar', '625020', 9.928, 78.146], ['KK Nagar', '625020', 9.934, 78.148], ['Tallakulam', '625002', 9.937, 78.133], ['Thirunagar', '625006', 9.881, 78.064], ['Teppakulam', '625009', 9.913, 78.138]],
  },
  {
    name: 'Tirunelveli',
    intro:
      'Home nursing and patient care in Tirunelveli – Palayamkottai, Tirunelveli Town, the Junction area, Vannarpettai and Perumalpuram. Elderly care, post-surgery recovery and nursing procedures can be arranged at home after a coordinator understands the patient’s needs.',
    sections: [{ heading: 'Care at home in Tirunelveli', body: 'Families in Tirunelveli often look after elderly parents at home while children work in other cities. Our coordinator plans the care with you and keeps the whole family updated by phone or WhatsApp.' }],
    faqs: [{ q: 'Which areas of Tirunelveli do you cover?', a: 'The areas listed on this page are those where we currently accept bookings. If your area is not listed, send an enquiry and our team will check.' }],
    localities: [['Palayamkottai', '627002', 8.716, 77.734], ['Tirunelveli Junction', '627001', 8.729, 77.709], ['Tirunelveli Town', '627006', 8.733, 77.692], ['Vannarpettai', '627003', 8.724, 77.722], ['Perumalpuram', '627007', 8.745, 77.735], ['Maharaja Nagar', '627011', 8.708, 77.752]],
  },
  {
    name: 'Nagercoil',
    intro:
      'Home nursing in Nagercoil and nearby areas of Kanyakumari district – Vadasery, Kottar, Parvathipuram, Meenakshipuram and Ramanputhur. We support families caring for elderly, bedridden and recovering patients at home.',
    sections: [{ heading: 'Support for families in Nagercoil', body: 'Whether you live in Nagercoil or are arranging care for parents from another city or abroad, you can book online and our coordinator will keep you informed at every stage.' }],
    faqs: [{ q: 'Can I arrange care in Nagercoil while living abroad?', a: 'Yes. You can book online, and our coordinator will keep you updated by phone or WhatsApp.' }],
    localities: [['Vadasery', '629001', 8.191, 77.418], ['Kottar', '629002', 8.172, 77.434], ['Parvathipuram', '629003', 8.196, 77.404], ['Meenakshipuram', '629001', 8.180, 77.428], ['Ramanputhur', '629002', 8.166, 77.418]],
  },
];

/**
 * The website service catalogue (the 15 services from the website specification, plus Fertility Care).
 * Prices are NOT set here (0 = no published price). An optional 6th item adds detail-page lists.
 */
export const SERVICES = [
  ['Elderly Care', 'Elder care', 'Day-to-day support for seniors: hygiene, mobility, meals, medicines and companionship.', ['Help with daily activities', 'Medication reminders', 'Regular updates for family'], true],
  ['ICU Patient Care at Home', 'Critical care', 'Nursing for patients who need close monitoring at home after an ICU stay, as advised by their doctor.', ['Close monitoring of vital signs', 'Support with equipment advised by the doctor', 'Shift-based nursing cover'], true],
  ['Patient Attendant Services', 'Attendant care', 'Trained attendants to help patients with personal care, mobility and daily routines.', ['Personal hygiene support', 'Safe transfers and walking help', 'Day, night or 24-hour shifts'], true],
  ['Post-Surgical Care', 'Nursing care', 'Recovery support after surgery: dressings, pain and medicine schedules, mobility and warning-sign checks.', ['Dressing and wound checks', 'Medicine schedules followed', 'Mobility support during recovery'], true],
  ['Injection & IV Nursing', 'Nursing care', 'Injections and IV infusions at home as prescribed by the patient’s doctor.', ['Prescribed injections at home', 'IV infusions monitored by a nurse', 'Saves trips to the clinic'], true],
  ['Wound Dressing', 'Nursing care', 'Clean, careful dressing of surgical and chronic wounds at home.', ['Sterile dressing technique', 'Wound progress noted at each visit', 'Single visits or regular schedule'], true],
  ['Bedridden Patient Care', 'Elder care', 'Careful support for bedridden patients – positioning, skin care, hygiene and feeding.', ['Bedsore prevention routines', 'Hygiene and feeding support', 'Family taught simple care steps'], true],
  ['Baby Care Services', 'Mother & baby', 'Support for newborns and new mothers at home – feeding, bathing and baby care routines.', ['Help with newborn routines', 'Support for new mothers', 'Day or night shifts'], true],
  ['Fertility Care', 'Mother & baby', 'Nursing support at home during fertility treatment – prescribed injections given on time, medicine reminders and calm, private care, following your fertility specialist’s plan.', ['Prescribed fertility injections at home', 'Doses timed to your specialist’s schedule', 'Private care, with the nurse preference you choose'], false, {
    longDescription: 'Fertility treatment often means injections at fixed times, a careful medicine schedule and many clinic visits. Our nurses can give the injections your fertility specialist has prescribed at home, at the times they set, so you can avoid extra trips and keep to the plan.\n\nYour specialist and clinic stay in charge of the treatment. We follow their written prescription and schedule, and the coordinator keeps everything private.',
    inclusions: ['Prescribed injections given at home, at the times on your schedule', 'Medicine and appointment reminders', 'Simple checks such as temperature and blood pressure', 'Support after procedures, as advised by your clinic'],
    idealFor: ['Couples having IVF, IUI or other fertility treatment', 'Anyone who finds self-injecting difficult', 'Families who want care at home rather than daily clinic trips'],
    exclusions: ['Medical advice, prescriptions or changes to the treatment plan – these stay with your fertility specialist', 'Scans, blood tests or clinic procedures', 'Fertility medicines (bought on your specialist’s prescription)'],
  }],
  ['Physiotherapy at Home', 'Physiotherapy', 'Home physiotherapy sessions for recovery after surgery, stroke or injury, and for mobility in older adults.', ['Exercises planned for the patient', 'No travel for the patient', 'Progress reviewed regularly'], true],
  ['Home Nursing Care', 'Nursing care', 'Qualified nurses for clinical care at home – medicines, vital signs, procedures and recovery support.', ['Care from qualified nurses', 'Avoid repeated hospital trips', 'Care plan agreed with your family'], false],
  ['Critical Care Nursing', 'Critical care', 'Experienced nurses for medically complex patients at home, following the treating doctor’s plan.', ['Experienced nursing staff', 'Care follows the doctor’s plan', 'Regular updates to family'], false],
  ['Palliative Care', 'Elder care', 'Comfort-focused care for patients with serious illness, supporting dignity and the family.', ['Focus on comfort and dignity', 'Support for the family', 'Coordinated with the treating doctor'], false],
  ['Catheter Care', 'Nursing care', 'Urinary catheter care and changes at home as advised by the doctor.', ['Hygienic catheter care', 'Changes as prescribed', 'Guidance for family members'], false],
  ['24-Hour Nursing Assistance', 'Nursing care', 'Round-the-clock nursing or attendant support for patients who need someone with them at all times.', ['Cover day and night', 'Shift handovers planned', 'One coordinator for the family'], false],
  ['Hospital Attendant Services', 'Attendant care', 'Attendants to stay with patients during hospital admissions and help with their needs.', ['Company and help in hospital', 'Updates to family', 'Day or night shifts'], false],
];

const PACKAGES = [
  ['Single nursing visit', 'VISIT', 1, 800, 1, 30, ['One visit by a qualified professional', 'Vital signs checked']],
  ['8-hour care', 'HOURS_8', 8, 1400, 1, 60, ['8-hour shift at home', 'Personal care and medicines as planned']],
  ['10-hour care', 'HOURS_10', 10, 1600, 1, 60, ['10-hour shift at home']],
  ['12-hour day care', 'HOURS_12_DAY', 12, 1800, 1, 60, ['Day shift (approx. 8 am–8 pm)'], true],
  ['12-hour night care', 'HOURS_12_NIGHT', 12, 2000, 1, 60, ['Night shift (approx. 8 pm–8 am)']],
  ['24-hour care', 'HOURS_24', 24, 3200, 1, 60, ['Round-the-clock support', 'Live-in or two shifts as agreed']],
  ['Weekly care plan', 'WEEKLY', null, 11000, 1, 12, ['7 days of day-shift care', 'Weekly review with coordinator']],
  ['Monthly care plan', 'MONTHLY', null, 42000, 1, 6, ['30 days of day-shift care', 'Monthly review with coordinator']],
];

const RULES = [
  { name: 'Night shift allowance', type: 'SHIFT', calc: 'PERCENT', value: 10, shiftType: 'NIGHT', description: 'Night shifts cost a little more.' },
  { name: 'GNM nurse requested', type: 'QUALIFICATION', calc: 'PERCENT', value: 15, qualification: 'GNM' },
  { name: 'ICU-trained nurse requested', type: 'QUALIFICATION', calc: 'PERCENT', value: 30, qualification: 'ICU_TRAINED_NURSE' },
  { name: 'Weekend surcharge', type: 'WEEKEND', calc: 'PERCENT', value: 5, durationTypes: ['VISIT', 'HOURS_8', 'HOURS_10', 'HOURS_12_DAY', 'HOURS_12_NIGHT', 'HOURS_24'] },
  { name: 'Medical equipment handling', code: 'EQUIPMENT', type: 'ADDON', calc: 'FLAT', per: 'UNIT', value: 200, isOptional: true, description: 'Oxygen concentrator, suction or monitor handling.' },
  { name: 'Welcome discount', code: 'WELCOME5', type: 'DISCOUNT', calc: 'PERCENT', value: 5, description: 'Example promo code.' },
];

/* Sample vacancies for development – shown on /careers with a "Sample vacancy" label until an admin edits or replaces them. No salaries. */
const VACANCIES = [
  {
    title: 'Home Care Nurse', category: 'NURSING', employmentType: 'FULL_TIME', location: 'Chennai',
    summary: 'Give planned nursing care to patients in their own homes – vital signs, medicines, wound care and family guidance.',
    description: 'You will visit or stay with patients at home and follow the care plan agreed with the family and the patient\'s doctor. A care coordinator supports you on every assignment.',
    responsibilities: ['Check and record vital signs', 'Give medicines and injections as prescribed', 'Wound care and dressings', 'Keep the daily care record and update the coordinator'],
    qualifications: ['GNM or B.Sc Nursing', 'Registration with the Tamil Nadu Nurses and Midwives Council'],
    experience: '1+ years in a hospital or home care',
  },
  {
    title: 'Staff Nurse (ICU / Critical Care at Home)', category: 'NURSING', employmentType: 'FULL_TIME', location: 'Chennai, Coimbatore',
    summary: 'Care for patients who need close monitoring at home after an ICU stay, working in shifts.',
    description: 'Look after patients who need close monitoring at home – for example after an ICU stay – following the treating doctor\'s instructions, in day or night shifts.',
    responsibilities: ['Monitor patients and equipment as instructed by the doctor', 'Tracheostomy, suction and feeding-tube care', 'Hand over clearly between shifts'],
    qualifications: ['B.Sc Nursing or GNM', 'Valid nursing council registration', 'ICU or critical care experience'],
    experience: '2+ years in ICU or critical care',
  },
  {
    title: 'Healthcare Assistant', category: 'CARE', employmentType: 'FULL_TIME', location: 'Madurai, Trichy',
    summary: 'Help patients with daily activities – bathing, mobility, meals and companionship – under a nurse\'s guidance.',
    description: 'Support elderly and recovering patients with personal care and daily routines at home, working with the nursing team.',
    responsibilities: ['Personal care and hygiene', 'Help with walking, transfers and positioning', 'Meals and medicine reminders', 'Report changes to the nurse or coordinator'],
    qualifications: ['ANM, nursing assistant or caregiver certificate preferred', 'Kind, patient and reliable'],
    experience: 'Freshers with training welcome',
  },
  {
    title: 'Care Coordinator (Administrative Staff)', category: 'ADMIN', employmentType: 'FULL_TIME', location: 'Chennai',
    summary: 'Be the family\'s point of contact – take bookings, plan schedules and match nurses to patients.',
    description: 'Handle calls and website bookings, plan nurse schedules and keep families informed from the first call to the last visit.',
    responsibilities: ['Answer calls, WhatsApp and website enquiries', 'Plan schedules and assign nurses', 'Keep records up to date in the admin portal'],
    qualifications: ['Any degree', 'Good spoken Tamil and English', 'Comfortable with computers'],
    experience: '1+ years in customer service or healthcare administration',
  },
  {
    title: 'Part-time Physiotherapist', category: 'OTHER', employmentType: 'PART_TIME', location: 'Coimbatore',
    summary: 'Home physiotherapy visits for patients recovering from surgery, stroke or injury.',
    description: 'Visit patients at home for physiotherapy sessions planned with their doctor, and teach families simple exercises between visits.',
    responsibilities: ['Assess and treat patients at home', 'Plan and record sessions', 'Teach safe exercises to families'],
    qualifications: ['BPT or MPT', 'Registration as required in Tamil Nadu'],
    experience: '1+ years',
  },
];

async function upsert(Model, filter, values) {
  return Model.findOneAndUpdate(filter, { $setOnInsert: values }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
}

export async function seedWebsite({ demoCoverage = false, hideOthers = false, baseOnly = false, log = console.log } = {}) {
  const out = { cities: 0, localities: 0, services: 0, packages: 0, rules: 0 };
  const cityIds = {};
  for (const [i, c] of CITIES.entries()) {
    const slug = slugify(c.name);
    // The sample city text names areas as covered, so a production start leaves it for the admin to write.
    const text = baseOnly ? {} : { intro: c.intro, sections: c.sections, faqs: c.faqs };
    const doc = await upsert(City, { slug }, { name: c.name, slug, order: i, ...text, heroTitle: `Home Nursing Services in ${c.name}` });
    cityIds[c.name] = doc._id;
    out.cities++;
    for (const [j, [name, pin, lat, lng]] of c.localities.entries()) {
      const lslug = slugify(name);
      const loc = await upsert(Locality, { cityId: doc._id, slug: lslug }, { cityId: doc._id, name, slug: lslug, pincodes: [pin], order: j, note: DEV_NOTE, isServiceable: demoCoverage, geo: { lat, lng } });
      if (demoCoverage && !loc.isServiceable) await Locality.updateOne({ _id: loc._id }, { isServiceable: true });
      // Approximate neighbourhood centre for the coverage map; never overwrites a position an admin has set.
      await Locality.updateOne({ _id: loc._id, 'geo.lat': null }, { geo: { lat, lng } });
      out.localities++;
    }
  }

  const catIds = {};
  const catalogue = [];
  for (const [i, [name, cat, short, benefits, featured, extra = {}]] of SERVICES.entries()) {
    catIds[cat] ??= (await upsert(ServiceCategory, { name: cat }, { name: cat }))._id;
    const existing = await CareService.findOne({ name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\&]/g, '\\$&')}$`, 'i') });
    const website = { show: true, slug: slugify(name), shortDescription: short, benefits, order: i, featured, ...extra };
    if (existing) {
      // Fill only empty website fields – never overwrite what an admin has written.
      const w = existing.website?.toObject?.() ?? existing.website ?? {};
      const patch = {};
      for (const [k, v] of Object.entries(website)) if (w[k] === undefined || w[k] === '' || (Array.isArray(w[k]) && !w[k].length)) patch[`website.${k}`] = v;
      if (Object.keys(patch).length) await CareService.updateOne({ _id: existing._id }, { $set: patch });
      catalogue.push(existing._id);
    } else {
      const s = await CareService.create({ categoryId: catIds[cat], name, price: 0, defaultDurationMinutes: 60, website });
      catalogue.push(s._id);
    }
    out.services++;
  }
  if (hideOthers) await CareService.updateMany({ _id: { $nin: catalogue } }, { $set: { 'website.show': false } });

  for (const [i, [name, durationType, hours, price, minUnits, maxUnits, includes, popular]] of baseOnly ? [] : PACKAGES.entries()) {
    const slug = slugify(name);
    await upsert(PricingPackage, { slug }, {
      name, slug, durationType, hoursPerUnit: hours, basePrice: price, minUnits, maxUnits, includes, order: i, isPopular: !!popular, isSample: true,
      description: 'Example plan for development – replace with your actual prices.',
      additionalChargesNote: 'Consumables, medicines and equipment are not included.',
    });
    out.packages++;
  }
  for (const r of baseOnly ? [] : RULES) {
    await upsert(PricingRule, { name: r.name, isSample: true }, { ...r, isSample: true });
    out.rules++;
  }
  out.vacancies = 0;
  for (const [i, v] of baseOnly ? [] : VACANCIES.entries()) {
    const slug = slugify(v.title);
    // Only create: never overwrite a vacancy the admin has edited (an edit clears isSample).
    if (!(await JobOpening.exists({ slug }))) await JobOpening.create({ ...v, slug, order: i, show: true, isSample: true });
    out.vacancies++;
  }
  log(`seed:website → ${JSON.stringify(out)}${demoCoverage ? ' (demo coverage ON)' : ' (localities NOT serviceable – confirm coverage in Admin › Locations)'}`);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await connectDb();
  console.log(`Database: ${mongoose.connection.name}`);
  if (process.argv.includes('--print-db')) {
    await disconnectDb();
    process.exit(0);
  }
  await seedWebsite({ demoCoverage: process.argv.includes('--demo-coverage'), hideOthers: process.argv.includes('--hide-others'), baseOnly: baseOnlyFlag });
  await disconnectDb();
}
