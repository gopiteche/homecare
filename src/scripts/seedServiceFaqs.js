/**
 * Starter "Questions families ask" for each service page.
 *
 *   npm run seed:service-faqs
 *
 * Only fills services that have NO FAQs yet – anything edited in Admin › Service pages is kept.
 * The answers are general and process-neutral: no prices, response times, statistics or
 * accreditation claims. Edit them in the admin portal so they describe how your team actually
 * works (for example who supervises the nurses, and how replacements are arranged).
 * They also use the words families search with (caretaker, home nurse, near me, at home).
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { CareService } from '../models/index.js';

const book = 'You can request a booking online, on WhatsApp or by phone. A care coordinator calls to understand the patient’s needs and confirms the plan before care starts.';

export const SERVICE_FAQS = {
  'home-nursing-care': [
    { q: 'What does a home nurse do?', a: 'A home nurse provides clinical care at home as advised by the patient’s doctor – for example injections, wound dressing, catheter care, checking vital signs, managing medicines and spotting early warning signs. For help only with bathing, feeding and moving, a patient attendant (caretaker) may be enough.' },
    { q: 'How do I find a home nurse near me?', a: `Check the Locations page to see the cities and areas we currently cover. ${book}` },
    { q: 'Can I book a nurse for a single visit?', a: 'Yes. Single visits suit tasks such as an injection or a dressing. Day, night and 24-hour shifts, and weekly or monthly plans, are also available – see the plans on this page.' },
    { q: 'Do you work with the patient’s own doctor?', a: 'Yes. The nurse follows the treating doctor’s prescription and advice. Please share the discharge summary and prescriptions when you book.' },
  ],
  'elderly-care': [
    { q: 'What is included in elderly care at home?', a: 'Support with daily living – bathing, grooming, toileting, meals, walking safely, medicine reminders and companionship – plus regular updates to the family. If clinical care is needed, a nurse can be added.' },
    { q: 'Is an elderly caretaker the same as a nurse?', a: 'No. A caretaker or attendant helps with daily activities; a nurse is trained for clinical tasks such as injections and dressings. Many families start with a caretaker and add nurse visits when needed.' },
    { q: 'Can a caretaker stay overnight with my parent?', a: 'Yes. Night shifts and 24-hour care are available. For round-the-clock care, carers usually work in shifts so that someone rested is always with your parent.' },
    { q: 'How do I start elderly care for my parents?', a: book },
  ],
  'patient-attendant-services': [
    { q: 'What does a patient attendant do?', a: 'A patient attendant (also called a caretaker or caregiver) helps with personal care – bathing, toileting, feeding, changing position, walking and transfers – and keeps the patient company and safe. Attendants do not give injections or other clinical treatment.' },
    { q: 'When do I need a nurse instead of an attendant?', a: 'Choose a nurse when the patient needs clinical procedures such as injections, IV lines, wound dressing, catheter or tube-feeding care, or close monitoring. Read our guide “Home nurse or patient attendant?” on the Care guides page.' },
    { q: 'Can I book a male or female attendant?', a: 'You can tell us your preference when you book and the coordinator will try to arrange it, depending on who is available in your area.' },
  ],
  'bedridden-patient-care': [
    { q: 'How do you care for a bedridden patient at home?', a: 'Care focuses on regular change of position, skin and pressure-area care to prevent bedsores, hygiene, feeding support and keeping the patient comfortable. The family is also shown simple care steps.' },
    { q: 'Can you help prevent bedsores?', a: 'Preventing pressure sores is a core part of bedridden care: regular turning, keeping skin clean and dry and checking pressure points daily. Existing wounds need assessment and dressing by a nurse.' },
    { q: 'Is a nurse or a caretaker needed for a bedridden patient?', a: 'It depends on medical needs. A caretaker can manage personal care and turning; a nurse is needed for tube feeding, catheter care, wound dressing or monitoring. The coordinator helps you decide.' },
  ],
  'post-surgical-care': [
    { q: 'What care is needed after surgery at home?', a: 'Typically wound and dressing care, giving medicines on schedule, help with moving safely, and watching for warning signs such as fever, bleeding or wound redness – all as advised by the surgeon.' },
    { q: 'How soon after discharge can care start?', a: 'Tell us your discharge date when you book. Booking a little before discharge gives the coordinator time to plan the right nurse or attendant.' },
    { q: 'Can a nurse remove stitches at home?', a: 'Only when the surgeon has advised it can be done at home. Otherwise the nurse will help you plan the follow-up visit.' },
  ],
  'icu-patient-care-at-home': [
    { q: 'Is ICU care at home safe?', a: 'It may be suitable for patients whose condition is stable and whose treating doctor agrees. It needs the right equipment, nurses trained in critical care, a doctor overseeing care and a clear emergency plan. It does not replace a hospital ICU in an emergency.' },
    { q: 'What equipment is needed for ICU setup at home?', a: 'It depends on the patient and the doctor’s advice – for example a hospital bed, air mattress, oxygen, patient monitor, suction machine or ventilator/BiPAP. Back-up power is important.' },
    { q: 'Who supervises ICU care at home?', a: 'The patient’s treating doctor remains in charge. Our nurses follow the doctor’s plan and report changes promptly.' },
  ],
  'critical-care-nursing': [
    { q: 'What is critical care nursing at home?', a: 'Close nursing and monitoring for patients with complex needs – for example tracheostomy care, oxygen or ventilator support, or frequent observations – carried out as directed by the treating doctor.' },
    { q: 'How many nurses are needed for 24-hour critical care?', a: 'Round-the-clock critical care is usually covered by nurses working in shifts, so someone alert is always with the patient. The coordinator plans this with you.' },
  ],
  'injection-and-iv-nursing': [
    { q: 'Can a nurse give an injection at home?', a: 'Yes – a qualified nurse can give injections prescribed by the patient’s doctor at home. Please keep the prescription and the medicine ready for the visit.' },
    { q: 'Can I get an IV drip at home?', a: 'IV infusions can be given at home when the treating doctor has prescribed them and considers it safe. The nurse sets up and monitors the infusion.' },
    { q: 'Do you bring the medicines?', a: 'Medicines are bought by the family as prescribed by the doctor. Ask the coordinator which supplies to keep ready for the visit.' },
  ],
  'wound-dressing': [
    { q: 'Can a nurse do wound dressing at home?', a: 'Yes. A nurse can dress surgical wounds, pressure sores, diabetic foot wounds and other wounds at home, following the doctor’s advice, and note how the wound is healing.' },
    { q: 'How often should a wound be dressed?', a: 'It depends on the wound and the doctor’s instructions – some need daily dressing, others less often. The nurse follows that schedule.' },
    { q: 'When should I worry about a wound?', a: 'Contact the doctor if there is spreading redness, swelling, warmth, pus, a bad smell, fever, or the wound is opening or getting bigger. See our guide on wound care at home.' },
  ],
  'catheter-care': [
    { q: 'Can a nurse change a urinary catheter at home?', a: 'Yes, when the patient’s doctor has advised it. A trained nurse can insert, change and care for urinary catheters at home using a clean technique.' },
    { q: 'How is a catheter cared for day to day?', a: 'Keeping the area clean, keeping the bag below bladder level, ensuring the tube is not kinked and emptying the bag regularly. The nurse can show the family how.' },
    { q: 'What are signs of a catheter problem?', a: 'Tell the doctor or nurse about fever, pain, cloudy or bloody urine, a bad smell, leakage, or no urine draining.' },
  ],
  'physiotherapy-at-home': [
    { q: 'Can physiotherapy be done at home?', a: 'Yes. Home physiotherapy suits recovery after surgery, stroke or injury, and improving strength and balance in older adults, with exercises planned around the patient’s needs.' },
    { q: 'How many physiotherapy sessions will be needed?', a: 'It depends on the condition and progress. The physiotherapist assesses the patient at the first session and suggests a plan.' },
  ],
  'palliative-care': [
    { q: 'What is palliative care at home?', a: 'Care that focuses on comfort and quality of life for people with serious illness – help with symptoms as prescribed by the doctor, personal and skin care, and emotional support for the patient and family.' },
    { q: 'Is palliative care only for the last days of life?', a: 'No. Palliative care can be given at any stage of a serious illness, alongside other treatment.' },
    { q: 'Who leads palliative care at home?', a: 'The patient’s doctor or palliative care specialist leads the plan; our nurses and attendants provide the care at home and keep the doctor informed.' },
  ],
  'baby-care-services': [
    { q: 'What does a baby care nurse or nanny do at home?', a: 'Help with newborn routines such as feeding support, bathing, burping, changing and settling, and support for the mother’s rest and recovery. Medical concerns are always referred to the paediatrician.' },
    { q: 'Can I book baby care for nights only?', a: 'Yes. Day, night and 24-hour shifts are available so new parents can rest.' },
  ],
  'fertility-care': [
    { q: 'Can a nurse give fertility injections at home?', a: 'Yes. A nurse can give the injections your fertility specialist has prescribed, at the times on your schedule. Your clinic remains in charge of the treatment.' },
    { q: 'Is fertility care at home private?', a: 'Your details are shared only with the people involved in your care. You can also tell us if you prefer a female nurse.' },
  ],
  '24-hour-nursing-assistance': [
    { q: 'How does 24-hour home nursing work?', a: 'Round-the-clock care is usually covered by two or more nurses or attendants working in shifts, so each person is rested and the patient is never left alone.' },
    { q: 'Can a 24-hour nurse stay at our home?', a: 'Live-in arrangements may be possible depending on the case and the area. Discuss it with the coordinator when you book.' },
  ],
  'hospital-attendant-services': [
    { q: 'What does a hospital attendant do?', a: 'Stays with the patient during a hospital admission – helping with personal care, meals and moving, keeping them company and updating the family – while the hospital staff provide medical care.' },
    { q: 'Can the same attendant continue at home after discharge?', a: 'Often yes, depending on availability. Tell the coordinator when you book so the change from hospital to home can be planned.' },
  ],
};

/** Fill FAQs for services that have none. Returns the number of services updated. */
export async function seedServiceFaqs() {
  let updated = 0;
  for (const [slug, faqs] of Object.entries(SERVICE_FAQS)) {
    const r = await CareService.updateOne({ 'website.slug': slug, $or: [{ 'website.faqs': { $exists: false } }, { 'website.faqs': { $size: 0 } }] }, { $set: { 'website.faqs': faqs } });
    updated += r.modifiedCount;
  }
  return updated;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await connectDb();
  const n = await seedServiceFaqs();
  console.log(`Service FAQs: added to ${n} service page(s). Edit them in Admin › Service pages.`);
  await disconnectDb();
}
