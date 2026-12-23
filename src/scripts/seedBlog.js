/**
 * Care-guide articles for the website blog – created as DRAFTS, never published by this script.
 *
 *   npm run seed:blog
 *
 * Idempotent: an article is only created when its web address (slug) does not exist yet, so
 * edits made in Admin › Blog are never overwritten.
 *
 * Before publishing each draft in the admin portal:
 *  1. Have a qualified nurse or doctor read it and enter their name in "Medically reviewed by".
 *  2. Add your own experience (how your team actually works) – first-hand detail ranks better
 *     than generic text and is what families want.
 *  3. Add a cover photo you have the rights to.
 * The articles are general information only: no prices, statistics, success rates or claims about
 * accreditation are included, and none should be added unless the business can verify them.
 *
 * Body format: blank line between paragraphs, "## " heading, "- " bullet list,
 * [link text](/internal/path) for links to pages on this website.
 */
import { connectDb, disconnectDb } from '../config/db.js';
import { BlogPost, CareService } from '../models/index.js';
import { ARTICLES_2 } from './blogArticles2.js';
import { ARTICLES_3 } from './blogArticles3.js';

const ARTICLES_1 = [
  {
    slug: 'how-to-choose-home-nursing-services',
    title: 'How to Choose Home Nursing Services: A Guide for Families in Tamil Nadu',
    excerpt: 'What to ask before you book a home nurse – qualifications, care plans, replacements, safety and how to compare home nursing services near you.',
    seo: { title: 'Choosing Home Nursing Services in Tamil Nadu', description: 'A practical checklist for families choosing a home nurse: questions to ask, qualifications, care plans, safety and what good home nursing care looks like.' },
    tags: ['home nursing', 'guides', 'choosing care'],
    services: ['home-nursing-care', 'patient-attendant-services', '24-hour-nursing-assistance'],
    body: `When a parent comes home from hospital, or an elderly relative starts needing more help than the family can give, the search usually starts with "home nursing services near me". The options can feel confusing. This guide explains what to look for so you can choose care with confidence.

## First, decide what kind of help is needed

Home care covers very different levels of support. Being clear about the need helps you ask for the right person.

- A trained nurse is needed for clinical tasks such as injections, IV lines, wound dressing, catheter care, tube feeding or monitoring after surgery.
- A patient attendant or caretaker helps with daily living: bathing, toileting, feeding, moving safely and companionship.
- Some families need both – for example a nurse visit each day for a dressing, and an attendant for the rest of the day.

If you are unsure, ask the hospital team before discharge what care the patient will need at home, and share the discharge summary with the home care provider. Read more about [home nursing care](/services/home-nursing-care) and [patient attendant services](/services/patient-attendant-services).

## Questions to ask any home nursing provider

- What qualification will the nurse or attendant have (for example GNM, ANM or B.Sc Nursing for nurses), and can you show it?
- How are staff screened – identity checks, references and police verification?
- Who plans the care, and will there be a written care plan for my family member?
- Who do we call if there is a problem, including at night?
- What happens if the nurse is unwell or on leave – how quickly is a replacement arranged?
- How do you work with the patient's own doctor?
- What exactly is included in the fee, and what costs extra?

A good provider answers these questions clearly and in writing. Be cautious of anyone who promises outcomes, or who cannot tell you who is responsible for the care.

## Day, night or 24-hour care?

Short visits suit tasks such as injections or dressings. Day or night shifts suit patients who need supervision for part of the day. Continuous [24-hour nursing assistance](/services/24-hour-nursing-assistance) is usually arranged with more than one carer working in shifts, so that each person gets proper rest – one carer cannot safely stay awake around the clock.

## Prepare your home

- Keep the doctor's prescriptions, discharge summary and a list of medicines in one folder.
- Set up a clean area for supplies, with good light near the bed.
- Remove trip hazards such as loose rugs and wires, and add a night light on the way to the bathroom.
- Agree on how the nurse will update the family each day – a short WhatsApp message or a written log works well.

## Signs the care is working well

You should see the care plan being followed, medicines given on time and recorded, the patient kept clean and comfortable, and concerns raised early with the family and the doctor. Feel free to give feedback – good providers welcome it.

## When to call a doctor or emergency services

Home nursing does not replace emergency care. Call the patient's doctor or 108 for emergencies such as chest pain, difficulty breathing, sudden weakness on one side, confusion, heavy bleeding or a fall with injury.

If you would like to talk through what your family member needs, you can [contact our care team](/contact) or [request a booking](/book).`,
  },
  {
    slug: 'elderly-care-at-home-guide',
    title: 'Elderly Care at Home: How to Plan Care for Ageing Parents',
    excerpt: 'A practical plan for caring for elderly parents at home – daily routines, safety, medicines, nutrition and when to bring in a caregiver or nurse.',
    seo: { title: 'Elderly Care at Home: A Family Guide', description: 'How to plan elderly care at home in India: daily routine, fall prevention, medicines, food and hydration, memory changes and when to get professional help.' },
    tags: ['elderly care', 'guides', 'seniors'],
    services: ['elderly-care', 'patient-attendant-services', 'physiotherapy-at-home'],
    body: `Most older people want to stay in their own home, close to family and familiar routines. With some planning, many can do so safely. Here is how to think it through.

## Start with a conversation

Talk with your parent about what they find hard and what matters most to them. Some want help only with shopping and appointments; others need support with bathing or walking. Involving them keeps their dignity and independence at the centre of the plan.

## Make the home safer

Falls are one of the biggest risks for older adults. Simple changes help:

- Grab bars in the bathroom and a non-slip mat in the shower area.
- Good lighting, especially at night between the bed and the toilet.
- Remove loose rugs, low stools and trailing wires.
- A sturdy chair with arms for sitting and standing.
- Keep frequently used items within easy reach.

A physiotherapist can suggest exercises for strength and balance. See [physiotherapy at home](/services/physiotherapy-at-home).

## Medicines

- Keep an up-to-date list of all medicines, doses and timings, and take it to every doctor's visit.
- A weekly pill organiser reduces missed or double doses.
- Never stop or change a medicine without asking the doctor.

## Food, water and the Tamil Nadu heat

Older people often feel less thirsty, which can lead to dehydration in hot weather. Offer water, buttermilk or other fluids regularly through the day unless the doctor has advised a fluid limit. Soft, easy-to-chew meals with enough protein help maintain strength.

## Watch for changes

Tell the doctor about new confusion, memory problems that are getting worse, falls, weight loss, poor appetite, changes in sleep, or low mood. These can have treatable causes.

## When to bring in help

Families often wait until they are exhausted. Consider professional support when:

- Your parent needs help with bathing, toileting or moving safely.
- They are alone for long hours while family members work.
- There are clinical needs such as diabetes injections, wound dressing or catheter care.
- The family carer is not getting enough rest.

An attendant can help with daily living, while a nurse handles clinical care. Learn about [elderly care at home](/services/elderly-care) and [patient attendant services](/services/patient-attendant-services).

## Look after the carer too

Caring for a parent is meaningful but tiring. Share tasks among family members, take regular breaks, and accept help early rather than late.

To discuss a care plan for your parent, [talk to our care team](/contact).`,
  },
  {
    slug: 'bedridden-patient-care-at-home',
    title: 'Caring for a Bedridden Patient at Home: Pressure Sores, Positioning and Hygiene',
    excerpt: 'How to care for a bedridden family member at home – preventing bedsores, safe turning, hygiene, feeding and the warning signs to report.',
    seo: { title: 'Bedridden Patient Care at Home: A Family Guide', description: 'How to care for a bedridden patient at home: preventing bedsores, turning and positioning, hygiene, feeding, skin care and warning signs to tell the doctor.' },
    tags: ['bedridden care', 'guides', 'pressure sores'],
    services: ['bedridden-patient-care', 'wound-dressing', 'home-nursing-care'],
    body: `Caring for someone who spends most of the day in bed takes skill and patience. With the right routine you can keep them comfortable and prevent many common problems.

## Preventing pressure sores (bedsores)

Pressure sores develop when the skin over bony areas – the lower back, hips, heels, elbows and the back of the head – is pressed for too long. They can start within hours and are much easier to prevent than to treat.

- Change the person's position regularly, as advised by their nurse or doctor – often every two hours.
- Use pillows to keep knees and ankles from pressing on each other and to lift the heels off the bed.
- Ask about a pressure-relieving (air) mattress for people who cannot move themselves.
- Keep the skin clean and dry, and the bedsheet smooth and free of crumbs.
- Check the skin every day. Tell the nurse at once about red areas that do not fade after the pressure is removed, blisters or broken skin.

If a wound has already formed, it needs proper assessment and dressing. See [wound dressing at home](/services/wound-dressing).

## Turning and moving safely

Moving a person incorrectly can hurt both the patient and the carer. Ask the nurse or physiotherapist to show you how to roll the person using a draw sheet, and how to protect your own back. Never pull a person by the arms.

## Hygiene and dignity

- A daily bed bath, with special care for skin folds, keeps the skin healthy.
- Mouth care twice a day prevents infections – especially important for people who are not eating normally.
- Change soiled pads or sheets promptly and use a barrier cream if advised.
- Keep the person covered during care and explain what you are doing, even if they cannot respond.

## Eating and drinking

Sit the person up as advised during meals and for a while afterwards to reduce the risk of choking. Watch for coughing during swallowing and tell the doctor – they may need a swallowing assessment. People on tube feeding need care from a trained nurse.

## Warning signs to report

Contact the doctor if you notice fever, breathing difficulty, a new or worsening wound, reduced urine, swelling or pain in one leg, increased drowsiness or confusion.

## Getting support

Bedridden care is demanding, especially overnight. Trained nurses and attendants can share the load. Learn about [bedridden patient care](/services/bedridden-patient-care) or [contact us](/contact) to discuss your situation.`,
  },
  {
    slug: 'post-surgery-care-at-home',
    title: 'Post-Surgery Care at Home: Preparing for a Safe Recovery',
    excerpt: 'How to prepare for recovery at home after surgery – before discharge, the first week, wound care, medicines, mobility and warning signs.',
    seo: { title: 'Post-Surgery Care at Home: Recovery Checklist', description: 'A checklist for post-surgery recovery at home: questions before discharge, wound and medicine care, moving safely, diet and warning signs that need a doctor.' },
    tags: ['post-surgical care', 'guides', 'recovery'],
    services: ['post-surgical-care', 'wound-dressing', 'physiotherapy-at-home'],
    body: `Recovering at home after an operation is often more comfortable than staying in hospital, but the first days need planning. This checklist helps families prepare.

## Before leaving the hospital, ask

- What care does the wound need, and when should stitches or staples be removed?
- What medicines should be taken, for how long, and which ones were stopped?
- How much movement is allowed – walking, climbing stairs, lifting, bathing?
- What diet is advised?
- When is the follow-up appointment, and whom do we call with questions?
- Which warning signs mean we should come back?

Ask for the discharge summary and keep it with the prescriptions.

## Prepare the home

- If stairs are difficult, set up a bed on the ground floor for the first days.
- Keep a clear path to the bathroom; a commode or raised toilet seat can help.
- Arrange a chair with arms, and keep water, phone and medicines within reach.

## Wound care

Keep the wound clean and dry and follow the surgeon's instructions on dressings and bathing. Wash hands before touching the area. Do not apply powders, oils or home remedies unless the doctor approves. A trained nurse can change dressings and check healing – see [wound dressing at home](/services/wound-dressing).

## Medicines and pain

Give medicines exactly as prescribed and note the times. Pain that is controlled helps the patient move and breathe deeply, which aids recovery. Tell the doctor if pain is getting worse rather than better.

## Moving and breathing

Unless told otherwise, short, regular walks help prevent blood clots and chest infections. Deep breathing exercises may be advised. A physiotherapist can guide safe exercises, especially after joint replacement or spine surgery – see [physiotherapy at home](/services/physiotherapy-at-home).

## Warning signs – contact the doctor

- Fever or chills.
- Redness, swelling, warmth, pus or a bad smell from the wound, or the wound opening.
- Bleeding that does not stop.
- Pain, swelling or redness in the calf.
- Breathlessness or chest pain – call 108 immediately.
- Vomiting, inability to pass urine, or severe constipation.

## When a home nurse helps

A nurse can monitor vital signs, manage dressings, drains and injections, and spot problems early – giving the family peace of mind. Read about [post-surgical care at home](/services/post-surgical-care) or [request a booking](/book).`,
  },
  {
    slug: 'home-nurse-vs-patient-attendant',
    title: 'Home Nurse or Patient Attendant: Which Does Your Family Need?',
    excerpt: 'The difference between a home nurse and a patient attendant (caretaker), what each can do, and how to choose the right support at home.',
    seo: { title: 'Home Nurse vs Patient Attendant (Caretaker)', description: 'Home nurse or caretaker? Understand what a trained nurse and a patient attendant can each do at home, and how to choose the right support for your family.' },
    tags: ['home nursing', 'patient attendant', 'guides'],
    services: ['home-nursing-care', 'patient-attendant-services', 'hospital-attendant-services'],
    body: `Families often ask whether they need a nurse or an attendant (also called a caretaker or caregiver). The answer depends on the patient's medical needs. Choosing correctly keeps the patient safe and avoids paying for skills that are not needed.

## What a home nurse does

A home nurse is a trained, qualified nursing professional. Typical tasks include:

- Giving injections and managing IV lines, as prescribed by a doctor.
- Wound dressing and care of surgical drains.
- Catheter and tube-feeding care.
- Checking blood pressure, pulse, temperature, oxygen levels and blood sugar, and reporting changes.
- Managing complex medicine schedules.
- Recognising early signs that a patient is getting worse.

See [home nursing care](/services/home-nursing-care).

## What a patient attendant does

A patient attendant helps with personal care and daily living:

- Bathing, grooming and toileting.
- Helping the person eat and drink.
- Moving safely – from bed to chair, walking support, turning in bed.
- Reminding about medicines (not giving injections or clinical treatment).
- Companionship and supervision.

See [patient attendant services](/services/patient-attendant-services).

## A simple way to decide

- Does the patient need any clinical procedure (injections, dressings, catheter, tube feeding, oxygen, monitoring)? You need a nurse for those tasks.
- Is the main need help with daily living and safety? An attendant is usually suitable.
- Both? Many families combine a short daily nurse visit with an attendant for the rest of the day.

The patient's doctor can advise what level of care is safe. Needs also change over time – a patient may need a nurse after surgery and then only an attendant as they recover.

## In hospital too

Some families also need someone to stay with a patient during a hospital admission. See [hospital attendant services](/services/hospital-attendant-services).

Not sure which you need? [Talk to our care team](/contact) – we will help you decide.`,
  },
  {
    slug: 'icu-care-at-home-what-to-know',
    title: 'ICU Care at Home: What It Involves and When It May Be Suitable',
    excerpt: 'What "ICU at home" means, which patients it may suit, the equipment and staffing involved, and the questions to ask the treating doctor first.',
    seo: { title: 'ICU Care at Home: What Families Should Know', description: 'What ICU care at home involves: who it may suit, equipment, trained critical-care nursing, safety planning and questions to ask the treating doctor first.' },
    tags: ['critical care', 'ICU at home', 'guides'],
    services: ['icu-patient-care-at-home', 'critical-care-nursing', '24-hour-nursing-assistance'],
    body: `"ICU at home" usually means continuing some intensive-level monitoring and nursing at home for a patient who is stable but still needs close care – for example someone on long-term oxygen or a ventilator, or with a tracheostomy. It is not a replacement for a hospital ICU in an emergency.

## Who it may suit

The decision must be made with the treating doctor. Home-based critical care may be considered when the patient's condition is stable, the care needs are predictable, and the family wants care at home – for instance during long-term recovery or towards the end of life.

## Questions to ask the treating doctor

- Is the patient stable enough to be cared for at home?
- What equipment is needed, and who will set it up and maintain it?
- What monitoring is required, and what readings should trigger a call?
- Which doctor will oversee care at home, and how often will they review?
- What is the emergency plan, and which hospital will the patient go to?

## Equipment that may be involved

Depending on the patient: a hospital bed and pressure-relieving mattress, oxygen concentrator or cylinders, a patient monitor, suction machine, and in some cases a ventilator or BiPAP machine. Back-up power (inverter or generator) is important in case of power cuts.

## Staffing

Critical care at home needs nurses trained in critical care, usually working in shifts so someone alert is always with the patient. See [critical care nursing](/services/critical-care-nursing) and [24-hour nursing assistance](/services/24-hour-nursing-assistance).

## Safety plan

- Keep emergency numbers and the hospital's address by the bed.
- Make sure the family knows how to call 108 and what to say.
- Keep the discharge summary and current prescriptions ready to hand to the ambulance team.

To discuss whether [ICU patient care at home](/services/icu-patient-care-at-home) is right for your family member, share the doctor's advice with our team through the [contact page](/contact).`,
  },
  {
    slug: 'wound-care-at-home-signs-of-infection',
    title: 'Wound Care at Home: Keeping Wounds Clean and Spotting Infection Early',
    excerpt: 'Basic wound care at home after surgery or injury, how diabetic wounds differ, and the signs of infection that need a doctor.',
    seo: { title: 'Wound Care at Home: Signs of Infection', description: 'How to look after a wound at home, why diabetic and pressure wounds need extra care, and the signs of infection that mean you should call the doctor.' },
    tags: ['wound care', 'guides', 'diabetes'],
    services: ['wound-dressing', 'post-surgical-care', 'home-nursing-care'],
    body: `Good wound care helps healing and lowers the risk of infection. Here is what families should know when caring for a wound at home.

## General rules

- Wash your hands with soap before and after touching the wound or dressing.
- Follow the doctor's or nurse's instructions on how often to change the dressing and which products to use.
- Keep the dressing clean and dry. Ask before bathing over a wound.
- Do not apply turmeric, oils, powders or other home remedies unless the doctor agrees.
- Encourage good nutrition and fluids – the body needs protein to heal.

## Wounds that need extra care

Some wounds heal slowly and need regular professional dressing:

- Diabetic foot wounds – people with diabetes may not feel pain in their feet, so small injuries can become serious. Check the feet daily and keep blood sugar under control as advised by the doctor.
- Pressure sores in people who are bedridden.
- Surgical wounds with drains, or wounds that have opened.
- Leg ulcers.

A trained nurse can assess the wound, dress it correctly and keep the doctor informed. See [wound dressing at home](/services/wound-dressing).

## Signs of infection – contact the doctor

- Increasing redness or swelling spreading around the wound.
- The area feels hot, or pain is getting worse.
- Pus, cloudy fluid or a bad smell.
- Fever or feeling generally unwell.
- The wound is getting bigger or opening up.
- Red streaks spreading from the wound.

People with diabetes, older adults and those with weak immunity should seek advice early, as infections can progress quickly.

Need help with dressings at home? [Request a booking](/book) or [contact our care team](/contact).`,
  },
  {
    slug: 'palliative-care-at-home',
    title: 'Palliative Care at Home: Comfort, Dignity and Support for the Family',
    excerpt: 'What palliative care at home means, how it helps with comfort and symptoms, and how families can be supported through serious illness.',
    seo: { title: 'Palliative Care at Home: A Guide for Families', description: 'What palliative care at home involves: comfort and symptom care, working with the doctor, emotional support, and caring for the family carer.' },
    tags: ['palliative care', 'guides', 'end of life'],
    services: ['palliative-care', 'home-nursing-care', 'bedridden-patient-care'],
    body: `Palliative care focuses on comfort and quality of life for people living with a serious illness, such as advanced cancer, heart, lung, kidney or neurological conditions. It can be given alongside other treatment – it is not only for the last days of life. Many families prefer to provide this care at home.

## What palliative care at home can include

- Help with symptoms such as pain, breathlessness, nausea, constipation and sleeplessness, following the doctor's plan.
- Gentle personal care, mouth care and skin care to keep the person comfortable.
- Help with eating and drinking according to the person's wishes and ability.
- Positioning and pressure-area care for people who spend most of the time in bed.
- Emotional support and time to talk, for the patient and the family.

## Working with the doctor

A palliative care plan is led by the patient's doctor or a palliative care specialist. Nurses at home follow that plan, give prescribed medicines, observe how the person is doing and let the doctor know when symptoms change. Keep the doctor's contact details and the medicine list in one place.

## Talking about wishes

When the person is able, gently ask what matters most to them – where they want to be cared for, who they want around them, and their wishes about hospital treatment. Writing these down helps the family and the care team respect them.

## Caring for the carer

Looking after a loved one with a serious illness is emotionally and physically exhausting. Accept help, share night duties, and take time to rest. A trained nurse or attendant can take over some shifts so the family can be present as family, not only as carers.

Learn more about [palliative care at home](/services/palliative-care), or [talk to our team](/contact) in confidence.`,
  },
];

export const ARTICLES = [...ARTICLES_1, ...ARTICLES_2, ...ARTICLES_3];

/** Create missing articles as drafts. Returns { created, skipped }. */
export async function seedBlog() {
  const services = await CareService.find({ 'website.slug': { $in: [...new Set(ARTICLES.flatMap((a) => a.services))] } }).select('website.slug');
  const idOf = Object.fromEntries(services.map((s) => [s.website.slug, s._id]));
  let created = 0;
  let skipped = 0;
  for (const a of ARTICLES) {
    if (await BlogPost.exists({ slug: a.slug })) {
      skipped += 1;
      continue;
    }
    const { services: svc, ...rest } = a;
    await BlogPost.create({ ...rest, status: 'DRAFT', serviceIds: svc.map((s) => idOf[s]).filter(Boolean) });
    created += 1;
  }
  return { created, skipped };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await connectDb();
  const r = await seedBlog();
  console.log(`Care guides: ${r.created} draft(s) created, ${r.skipped} already existed. Review and publish them in Admin › Blog.`);
  await disconnectDb();
}
