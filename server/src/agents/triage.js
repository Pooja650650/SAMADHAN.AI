import { DEPARTMENT_BY_CATEGORY, SLA_BY_PRIORITY } from '../constants.js'

// ---------------------------------------------------------------------------
// Rule-based triage engine.
// It works with no API key, no network, and no cost, which makes the demo easy
// to run. If an LLM key is configured (see llm.js), the pipeline prefers the
// model and falls back to these rules when the call fails.
// ---------------------------------------------------------------------------

// WHY THERE ARE HINDI, MARATHI AND HINGLISH TERMS HERE.
//
// The portal invites complaints in three languages and the citizen assistant
// now classifies from the citizen's own words. With an English-only table,
// "mere area mein 3 din se paani nahi aa raha" - the most ordinary complaint
// this system will ever receive - matched nothing at all, so neither this
// engine nor the assistant could name a department for it.
//
// Chosen conservatively, because countMatches does a SUBSTRING test: a short
// token matches inside unrelated words. 'nal' was left out for exactly that
// reason (it sits inside 'signal'), and 'आग' for the same one (inside 'आगे').
// Every term below is long enough to stand on its own.
const CATEGORY_KEYWORDS = {
  Infrastructure: [
    'streetlight',
    'street light',
    // "Street lighting on X has been out" is the ordinary way this is said and
    // matched neither of the two entries above.
    'street lighting',
    'pothole',
    // BARE 'road' WAS REMOVED, AND THAT IS THE POINT OF THIS BLOCK.
    //
    // Matching is a substring test over the whole message, and a message
    // normally contains the citizen's ADDRESS. "Old Mill Road" and "Sai Mandir
    // Road" are addresses, not road complaints, and bare 'road' classified
    // every one of them as Infrastructure - including "Sai Mandir Road mein
    // paani nahi aa raha hai", a water complaint filed as a road defect.
    //
    // It was masked until now by the case bug: "Road" never matched 'road'.
    // Folding case correctly exposed it, so the keyword has to carry the fault
    // itself rather than relying on capitalisation to hide addresses.
    //
    // 'road' alone is not recoverable here. complaintDraft.js removes the
    // extracted place before classifying, which is the real guard; triage.js
    // is called on raw text too, so it must not depend on that.
    'road surface',
    'damaged road',
    'broken road',
    'road caved',
    'road is damaged',
    'rasta kharab',
    'crater',
    'footbridge',
    'bridge',
    'pavement',
    'footpath',
    'signal',
    'bus stop',
    'library',
    // Hindi / Marathi / Hinglish
    'sadak',
    'सड़क',
    'रस्ता',
    'गड्ढा',
    'खड्डा',
    'पथदिवा',
    'स्ट्रीट लाइट',
    'स्ट्रीटलाइट',
    'पुल',
    'फुटपाथ',
  ],
  'Water Supply': [
    'water',
    'tap',
    'tanker',
    'pipeline',
    'pipe',
    'leak',
    'leaking',
    'supply',
    'drinking',
    'contaminated',
    'brown',
    'odour',
    // Hindi / Marathi / Hinglish
    'paani',
    'pani',
    'पानी',
    'पाणी',
    'नळ',
    'टंकी',
    'टँकर',
    'जलापूर्ति',
    'पाणीपुरवठा',
    'गंदा पानी',
  ],
  Sanitation: [
    'garbage',
    'waste',
    'bin',
    'sewage',
    'sewer',
    'manhole',
    // A BLOCKED DRAIN IS A SANITATION COMPLAINT, not a road one. "The drain is
    // blocked and overflowing onto the road" scored 'drain' for Sanitation and
    // 'road' for Infrastructure - a tie, which the declaration order handed to
    // Infrastructure. Both halves of that are fixed: 'road' no longer matches
    // an address, and the overflow itself now counts.
    'overflowing',
    'blocked drain',
    'dumping',
    'sanitation',
    'toilet',
    'drain',
    'mosquito',
    'smell',
    // Hindi / Marathi / Hinglish
    'kachra',
    'kachara',
    'कचरा',
    'कूड़ा',
    'नाली',
    'गटार',
    'सीवर',
    'शौचालय',
    'स्वच्छता',
    'डास',
    'मच्छर',
    'बदबू',
    'दुर्गंधी',
  ],
  Electricity: [
    'power',
    // "POWER SUPPLY" BELONGS HERE, AND USED TO BE TAKEN BY WATER SUPPLY.
    // 'supply' is a Water Supply keyword, so "Power supply has been cut"
    // scored one each and the tie went to whichever category is declared
    // first - Water Supply. Naming the phrase makes Electricity win it on
    // score rather than on luck, and leaves "no water supply" untouched.
    'power supply',
    'electricity supply',
    'inverter',
    'outage',
    'transformer',
    'electric',
    'electricity',
    'voltage',
    'wire',
    'sparking',
    'appliance',
    // Hindi / Marathi / Hinglish
    'bijli',
    'बिजली',
    'वीज',
    'ट्रांसफॉर्मर',
    'रोहित्र',
    'वोल्टेज',
    'तार',
    'खंडित',
    // "LIGHT" FOR A POWER CUT - the most common way this is said in Indian
    // English, Hinglish and Roman Marathi, and it classified as nothing at
    // all: "Nanded madhe light nahi" produced no category, so the assistant
    // kept asking which department a power cut belonged to.
    //
    // ADDED AS PHRASES, NEVER AS THE BARE WORD. Matching is a substring test,
    // so a lone 'light' would fire inside "flight", "highlight", "delight" and
    // "lightly". Each entry below carries a second word that fixes the sense.
    //
    // 'streetlight' and 'street light' stay with Infrastructure, and a tie is
    // won by the category declared first - Infrastructure - so a streetlight
    // complaint is unaffected by any of these.
    'light nahi',
    'light nahin',
    'light nai',
    'light gayi',
    'light gaya',
    'light gele',
    'light band',
    'light cut',
    'light problem',
    'light not working',
    'no light',
    'power cut',
    'current nahi',
    'current gaya',
    'लाइट',
    'लाईट',
  ],
  'Public Safety': [
    'unsafe',
    'accident',
    'injur',
    'child',
    'children',
    'school',
    'stray dog',
    'dog',
    'hazard',
    'fire',
    'emergency',
    'crime',
    'harassment',
    // STRUCTURAL HAZARDS, which the list covered only through 'hazard' itself.
    // A collapsed wall or an unguarded pit is the commonest non-electrical
    // public-safety report here and matched nothing unless the citizen
    // happened to use the word "hazard".
    //
    // 'collapse' rather than 'collapsed': the substring test covers both.
    'collapse',
    'open pit',
    'unguarded',
    // Hindi / Marathi / Hinglish
    'khatra',
    'खतरा',
    'धोका',
    'deewar gir',
    'दीवार गिर',
    'भिंत पडली',
    'kutta',
    'कुत्ता',
    'कुत्रा',
    'दुर्घटना',
    'अपघात',
    'असुरक्षित',
    'आग लग',
    'शाळा',
    'स्कूल',
    'बच्चे',
    'मुले',
  ],
}

const CRITICAL_WORDS = [
  'child',
  'children',
  'school',
  'unsafe',
  'injur',
  'accident',
  'sparking',
  'fire',
  'collapse',
  'electrocution',
  'gas leak',
  'emergency',
  'hazard',
  'slipped',
  'chased',
]

const HIGH_WORDS = [
  'health',
  'illness',
  'sewage',
  'contaminated',
  'overflow',
  'outage',
  'damage',
  'blocked',
  'danger',
  'dark',
  'night',
  'days',
  'week',
  'multiple',
  'families',
]

const LOW_WORDS = ['minor', 'cosmetic', 'suggestion', 'request', 'soon', 'flickering']

const ANGRY_WORDS = ['unacceptable', 'unsafe', 'angry', 'furious', 'danger', 'injur', 'damaged', 'repeatedly']
const FRUSTRATED_WORDS = ['frustrated', 'days', 'still', 'again', 'nobody', 'waiting', 'afraid', 'unbearable']

/**
 * How many of `words` appear in `text`, compared without regard to case.
 *
 * THE DEFECT THIS FIXES. The comparison used to run against the RAW text while
 * every table below is written in lower case, so a sentence that begins with
 * the keyword - which is how a person writes one - matched nothing at all:
 *
 *   "Garbage has not been collected here."  ->  no category
 *   "garbage has not been collected here."  ->  Sanitation
 *
 * It was invisible because every fixture in the suite was lower case. A holdout
 * set of ordinary sentences found it immediately.
 *
 * FOLDED ONCE, HERE, rather than at the four call sites. detectCategory,
 * detectPriority, detectSentiment and buildTags all read through this function,
 * and all four carried the same bug; fixing it in one place is what keeps them
 * from drifting apart later.
 *
 * Both sides are folded. The tables are lower case today, and an entry that
 * acquired a capital would otherwise silently stop matching for ever.
 *
 * Devanagari is unaffected - the script is caseless, so toLowerCase() is a
 * no-op for it and the Hindi and Marathi entries behave exactly as before.
 */
function countMatches(text, words) {
  const haystack = String(text ?? '').toLowerCase()
  return words.reduce(
    (count, word) => (haystack.includes(String(word).toLowerCase()) ? count + 1 : count),
    0,
  )
}

// Own-property lookup only.
//
// A plain DEPARTMENT_BY_CATEGORY[category] read also reaches INHERITED members
// of Object.prototype, so a citizen-supplied category of 'constructor',
// '__proto__', 'toString', 'valueOf' or 'hasOwnProperty' returned a function or
// an object instead of a department name. `??` never fired, because the value
// was not nullish, and the non-string was then bound straight into SQLite.
//
// This mirrors the own-property fix already applied to the update allowlist in
// repository.js: an own-property check is the only thing that makes a lookup
// table an actual allowlist.
function departmentForCategory(category) {
  return Object.hasOwn(DEPARTMENT_BY_CATEGORY, category)
    ? DEPARTMENT_BY_CATEGORY[category]
    : undefined
}

export function detectCategory(text, fallback = 'Infrastructure') {
  let best = { category: fallback, score: 0 }

  for (const [category, words] of Object.entries(CATEGORY_KEYWORDS)) {
    const score = countMatches(text, words)
    if (score > best.score) best = { category, score }
  }

  return best.category
}

export function detectPriority(text) {
  const critical = countMatches(text, CRITICAL_WORDS)
  const high = countMatches(text, HIGH_WORDS)
  const low = countMatches(text, LOW_WORDS)
  const score = critical * 2 + high - low

  if (critical >= 2 || score >= 5) return 'critical'
  if (score >= 2) return 'high'
  if (score <= -1) return 'low'
  return 'medium'
}

export function detectSentiment(text) {
  if (countMatches(text, ANGRY_WORDS) >= 1) return 'angry'
  if (countMatches(text, FRUSTRATED_WORDS) >= 1) return 'frustrated'
  return 'neutral'
}

export function buildTags(text, category, priority) {
  const tags = [category.toLowerCase(), `${priority} priority`]
  const signals = [
    ['public safety', ['child', 'children', 'school', 'unsafe', 'accident', 'hazard']],
    ['health risk', ['health', 'illness', 'sewage', 'contaminated', 'mosquito']],
    ['multiple households', ['families', 'households', 'neighbour', 'neighbors', 'residents']],
    ['repeat complaint', ['again', 'repeatedly', 'days', 'week']],
    ['night visibility', ['night', 'dark', 'visibility']],
  ]

  for (const [tag, words] of signals) {
    if (countMatches(text, words) > 0) tags.push(tag)
  }

  return [...new Set(tags)].slice(0, 5)
}

// The fallback used whenever no LLM is configured or the model call fails.
// `respectExplicit` keeps the citizen's chosen category/priority on intake.
// A re-triage passes false so the engine re-derives them from the text.
export function triageWithRules(input, { respectExplicit = true } = {}) {
  const text = `${input.title} ${input.description}`.toLowerCase()

  const detected = detectCategory(text, input.category || 'Infrastructure')
  const category = respectExplicit ? input.category || detected : detected
  const department = departmentForCategory(category) ?? input.department ?? 'Unassigned'
  const priority = respectExplicit ? input.priority || detectPriority(text) : detectPriority(text)
  const sentiment = detectSentiment(text)
  const tags = buildTags(text, category, priority)

  const aiSummary =
    `${category} complaint at ${input.location}. ` +
    `Citizen tone: ${sentiment}. Priority: ${priority}. ` +
    `Suggested owner: ${department}, with a ${SLA_BY_PRIORITY[priority]}-hour response target.`

  // NO CONFIDENCE IS REPORTED HERE, AND THAT IS THE POINT.
  //
  // This function used to return `aiConfidence: 86 + Math.min(10, tags.length * 2)`
  // - a number derived from how many TAGS matched, which always landed between
  // 88 and 96 and measured nothing at all. It was not a confidence; it was a
  // tag count wearing a confidence's name.
  //
  // WHAT THIS ACTUALLY CHANGED, STATED PRECISELY.
  //
  // The real, present harm was a FALSE RECORD. The number was written into the
  // audit record as the problem statement's mandatory `confidence` field, sent
  // to Langfuse, and shown to admins as `avgAiConfidence`. Three separate
  // readers were told a measurement had happened when none had, which is what
  // the responsible-AI rule against presenting scores as verified facts
  // forbids. Removing it fixes that today.
  //
  // The second effect is LATENT, not current, and the distinction matters.
  // policy/gate.js compares confidence against the auto-resolution threshold
  // (default 85) in rules G6 and P4 - but BOTH LIVE INSIDE
  // `if (action === 'AUTO_RESOLVE')`, and nothing in this codebase requests
  // AUTO_RESOLVE. The pipeline asks for CLASSIFY (pipeline.js), the escalation
  // clock asks for ESCALATE, notifyPolicy asks for NOTIFY, duplicatePolicy
  // asks for SUGGEST_DUPLICATE. So the confidence gate is unreachable in
  // production and WAS ALREADY UNREACHABLE before this change: on CLASSIFY the
  // outcome is ALLOW/G8 either way.
  //
  // What the old value would have done, the moment anything did request
  // automated resolution, is clear the threshold every single time - it could
  // never fall below 88 - and silently close cases on the strength of a tag
  // count. That hole is now closed before anyone can step in it.
  //
  // DO NOT READ THIS AS "rule-engine cases now go to a human". They do not;
  // their policy outcome is unchanged. triageAgent.test.js pins both halves:
  // the discriminator test shows the old value would have been auto-resolved,
  // and the G6 test shows the new absence is refused.
  //
  // A keyword engine has no calibrated notion of how likely it is to be right,
  // so the honest report is ABSENCE rather than a number.
  //
  // The tag count itself is not re-exported under a new name. Renaming a
  // meaningless number relocates the problem instead of removing it; `tags` is
  // already returned, so anything that genuinely wants to know how many signals
  // matched can count them and call it what it is.
  return {
    category,
    department,
    priority,
    sentiment,
    tags,
    aiSummary,
    source: 'rules',
  }
}

export function buildTriageEvent(result, note) {
  return {
    at: new Date().toISOString(),
    actor: 'Triage Agent',
    action: `Classified as ${result.priority[0].toUpperCase()}${result.priority.slice(1)}`,
    note: note ?? result.aiSummary,
    type: 'ai',
  }
}
