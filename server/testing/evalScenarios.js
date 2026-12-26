// ---------------------------------------------------------------------------
// A HOLDOUT SET OF COMPLAINTS THE SYSTEM HAS NEVER SEEN.
//
// WHY THIS EXISTS. Every other suite in this repository tests the code against
// the examples it was written from. That proves the code does what its authors
// meant, and nothing at all about a sentence nobody anticipated - which is the
// only kind a judge or a citizen will type.
//
// WHAT THIS IS NOT. These are hand-written synthetic sentences. They are not
// drawn from a population, they are not independent of the author, and nothing
// here supports a claim about real-world accuracy. A score of 90% means "90% of
// 120 sentences one person wrote", and the report says exactly that. No
// statistical generalisation is claimed or implied.
//
// TWO PHRASING STYLES, DELIBERATELY. A 'direct' case contains the obvious word
// ("no water", "garbage"); an 'oblique' case describes the same problem the way
// people actually complain, WITHOUT the canonical keyword ("the taps have been
// dry since Tuesday"). A keyword classifier scores near-perfectly on direct
// cases and that number is close to meaningless. The oblique split is where the
// honest signal is, so the report breaks the two apart and never averages them
// into one flattering figure.
//
// DETERMINISTIC. A fixed seed and a pure PRNG, so the same scenarios are
// produced on every machine and every run. No Math.random anywhere.
//
// SEPARATION FROM THE HISTORY. The complaint wording below is written for this
// file. evalScenarios.test.js asserts that no generated sentence appears in
// mock_grievance_history.csv. Taluka names ARE shared with the history, because
// they are the real geography the product serves and duplicate detection keys
// on them; that is a deliberate exception and is stated in the report.
// ---------------------------------------------------------------------------

/** Mulberry32: tiny, pure, fully reproducible. */
export function makeRandom(seed) {
  let a = seed >>> 0
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const EVAL_SEED = 20261226

/**
 * Localities invented for this file. Not copied from the dataset, and not real
 * addresses - they only have to look like something a citizen would type.
 */
const LOCALITIES = [
  'Shanti Chowk',
  'Gurudwara Lane',
  'Panchsheel Colony',
  'Old Mill Road',
  'Teachers Colony',
  'Sai Mandir Road',
  'Transport Nagar',
  'Bhagat Singh Chowk',
]

/** Real talukas - see the header note on why geography is shared. */
const TALUKAS = ['Nanded', 'Mukhed', 'Degloor', 'Kinwat', 'Hadgaon', 'Biloli']

/**
 * Templates, grouped by the display category the triage agent should return.
 *
 * `direct` carries the obvious word. `oblique` deliberately avoids it and
 * describes the symptom instead. `hi` and `mr` are Devanagari; `hinglish` is
 * Roman-script Hindi/Marathi, which is how most people actually type here.
 */
const TEMPLATES = {
  'Water Supply': {
    direct: [
      'There has been no water supply in {place} for the last four days.',
      'The water coming from the tap in {place} is muddy and smells bad.',
      'Water pipeline near {place} is leaking continuously since Monday.',
    ],
    oblique: [
      'The taps in {place} have been completely dry since Tuesday morning.',
      'Nothing comes out of the connection at {place}, even at six in the morning.',
      'We are buying tankers every second day in {place} because the supply stopped.',
    ],
    hi: ['{place} में पानी नहीं आ रहा है, चार दिन हो गए हैं।'],
    mr: ['{place} मध्ये पाणी येत नाही, तीन दिवस झाले आहेत.'],
    hinglish: ['{place} me paani nahi aa raha hai teen din se', '{place} madhe nal kora aahe'],
  },
  Electricity: {
    direct: [
      'Power supply in {place} has been cut since yesterday evening.',
      'The transformer near {place} is sparking and making loud noise.',
      'Street lighting on {place} has been out for a week.',
    ],
    oblique: [
      'We have been sitting in the dark at {place} since last night.',
      'Our inverters are dead in {place} because nothing has come back on.',
      'The poles near {place} went off on Friday and nobody has come.',
    ],
    hi: [
      '{place} में बिजली नहीं है, कल शाम से गुल है।',
      // GROUND TRUTH CORRECTED, AND THE REASON RECORDED. An exposed live wire
      // was first labelled Public Safety here. The official category master
      // files it as C010 "Street Lighting and Electricity / Exposed wire /
      // electrical hazard", so Electricity is the correct answer and the
      // original label was the evaluation's mistake, not the system's. The
      // label was changed; no production code was touched.
      '{place} के पास खुला बिजली का तार लटक रहा है, बच्चे वहीं से जाते हैं।',
    ],
    mr: [
      '{place} मध्ये वीज गेली आहे, काल पासून आलेली नाही.',
      '{place} जवळ उघडी वीज तार लोंबकळत आहे.',
    ],
    hinglish: [
      '{place} me light nahi hai kal se',
      '{place} madhe light gele aahe',
      '{place} ke paas khula wire latak raha hai bahut khatra hai',
    ],
  },
  Sanitation: {
    direct: [
      'Garbage has not been collected in {place} for over ten days.',
      'The drain at {place} is blocked and overflowing onto the road.',
      'Waste is piling up near the market at {place}.',
    ],
    oblique: [
      'The heap at the corner of {place} has started to smell across the whole street.',
      'Flies and stray dogs have taken over the dumping corner at {place}.',
      'Nobody has come to clear the collection point at {place} this fortnight.',
    ],
    hi: ['{place} में कचरा दस दिन से नहीं उठाया गया है।'],
    mr: ['{place} मध्ये कचरा उचलला जात नाही.'],
    hinglish: ['{place} me kachra nahi uth raha', '{place} madhe kachra uchalat nahi'],
  },
  Infrastructure: {
    direct: [
      'There is a deep pothole on the main road at {place}.',
      'The footpath slab near {place} is broken and lifted.',
      'Road surface at {place} has caved in after the rain.',
    ],
    oblique: [
      'Two-wheelers keep skidding at the turn near {place} because of the crater there.',
      'The walking path outside the school at {place} has given way completely.',
      'The tar at {place} has come apart and vehicles are getting stuck.',
    ],
    hi: ['{place} पर सड़क में बड़ा गड्ढा है।'],
    mr: ['{place} येथे रस्त्यावर मोठा खड्डा आहे.'],
    hinglish: ['{place} pe road me bada gaddha hai', '{place} madhe rasta kharab aahe'],
  },
  // Hazards that are NOT electrical - the exposed-wire cases moved to
  // Electricity, where the official master files them (see the note there).
  'Public Safety': {
    direct: [
      'There is an immediate safety hazard at {place} after the wall collapsed.',
      'A stray dog pack attacked a child near {place} yesterday.',
      'An open pit has been left unguarded beside the school gate at {place}.',
    ],
    oblique: [
      'The boundary at {place} came down overnight and the pit is open to the lane.',
      'Someone is going to get hurt at {place} - the slab over the drain has gone.',
      'Children cut through the collapsed compound at {place} and nothing has been barricaded.',
    ],
    hi: ['{place} के पास दीवार गिर गई है, बहुत खतरा है।'],
    mr: ['{place} जवळ भिंत पडली आहे, खूप धोका आहे.'],
    hinglish: ['{place} ke paas deewar gir gayi hai bahut khatra hai'],
  },
}

const STYLES = ['direct', 'oblique', 'hi', 'mr', 'hinglish']
const CATEGORIES = Object.keys(TEMPLATES)

/** Deterministic pick. */
const pick = (rng, list) => list[Math.floor(rng() * list.length)]

/**
 * Build the holdout set.
 *
 * Every scenario carries its own ground truth, decided by the template it came
 * from - never by asking the system under test what it thinks.
 *
 * @param {object} [options]
 * @param {number} [options.seed]  defaults to EVAL_SEED
 * @param {number} [options.perCategoryPerStyle] cases per category per style
 */
export function generateScenarios({ seed = EVAL_SEED, perCategoryPerStyle = 3 } = {}) {
  const rng = makeRandom(seed)
  const scenarios = []
  let n = 0

  for (const category of CATEGORIES) {
    for (const style of STYLES) {
      const pool = TEMPLATES[category][style] ?? []
      if (pool.length === 0) continue
      for (let i = 0; i < perCategoryPerStyle; i += 1) {
        const template = pool[i % pool.length]
        const locality = pick(rng, LOCALITIES)
        const taluka = pick(rng, TALUKAS)
        const place = rng() < 0.5 ? `${locality}, ${taluka}` : locality
        n += 1
        scenarios.push({
          id: `EVAL-${String(n).padStart(4, '0')}`,
          style,
          language: style === 'hi' ? 'hi' : style === 'mr' ? 'mr' : 'en',
          text: template.replace('{place}', place),
          place,
          taluka,
          expectedCategory: category,
        })
      }
    }
  }

  return Object.freeze(scenarios)
}

/**
 * Pairs for duplicate detection: two retellings of ONE incident, and a clearly
 * separate incident in the same place and category.
 *
 * The negative control matters more than the positives. A detector that flags
 * everything scores perfectly on duplicates and is useless, so the harness
 * measures false positives on `shouldMatch: false` pairs too.
 */
export function generateDuplicatePairs({ seed = EVAL_SEED + 1 } = {}) {
  const rng = makeRandom(seed)
  const taluka = pick(rng, TALUKAS)

  return Object.freeze([
    {
      id: 'DUP-0001',
      shouldMatch: true,
      taluka,
      a: {
        title: 'Overflowing drain at the vegetable market',
        description: 'The drain beside the vegetable market has been overflowing across the lane for three days and the water is standing at the entrance.',
      },
      b: {
        title: 'Drain overflowing near vegetable market lane',
        description: 'Water from the blocked drain beside the vegetable market is standing across the lane and has not been cleared for three days.',
      },
    },
    {
      id: 'DUP-0002',
      shouldMatch: true,
      taluka,
      a: {
        title: 'Transformer sparking near the bus depot',
        description: 'The transformer close to the bus depot is sparking loudly every evening and the residents nearby are frightened of a fire.',
      },
      b: {
        title: 'Sparking transformer by the bus depot',
        description: 'Loud sparking from the transformer near the bus depot continues every evening and people living nearby fear a fire.',
      },
    },
    {
      id: 'DUP-0003',
      shouldMatch: false,
      taluka,
      a: {
        title: 'Overflowing drain at the vegetable market',
        description: 'The drain beside the vegetable market has been overflowing across the lane for three days and the water is standing at the entrance.',
      },
      b: {
        title: 'Street lights out on the college approach road',
        description: 'None of the street lights on the approach road to the college have worked for a week and the stretch is completely dark at night.',
      },
    },
    {
      id: 'DUP-0004',
      shouldMatch: false,
      taluka,
      a: {
        title: 'No water supply in the eastern ward',
        description: 'Households in the eastern ward have had no piped water for four days and are depending on tankers.',
      },
      b: {
        title: 'Pothole on the eastern ward link road',
        description: 'A deep pothole has opened on the link road through the eastern ward and two-wheelers are skidding on the turn.',
      },
    },
  ])
}

export const EVAL_METADATA = Object.freeze({
  seed: EVAL_SEED,
  categories: Object.freeze([...CATEGORIES]),
  styles: Object.freeze([...STYLES]),
  localities: Object.freeze([...LOCALITIES]),
  talukas: Object.freeze([...TALUKAS]),
})
