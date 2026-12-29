import { DEPARTMENT_BY_CATEGORY } from '../constants.js'
import { detectCategory } from './triage.js'
import { clean } from '../validation.js'

// ---------------------------------------------------------------------------
// The deterministic half of the citizen assistant.
//
// WHY THIS MODULE EXISTS. The assistant used to ask the model for a JSON
// envelope carrying the reply, the draft, the missing fields AND the decision
// to submit. The configured model cannot produce JSON - measured, repeatedly,
// including against a one-line contract it still ignored - so the assistant
// answered nothing at all.
//
// Forcing the model harder was the wrong fix. The structured half of that
// envelope was never a language problem: which fields a complaint needs,
// whether a category is real, and whether a citizen has agreed to file are all
// decidable without a model, and are safer decided without one.
//
// So the split is:
//
//   the model   writes prose, and only prose
//   this module decides what is missing, what is valid, and whether the
//               citizen has actually said yes
//
// NOTHING HERE INVENTS. A category is returned only when the citizen's own
// words matched the existing keyword table; a location only when they typed
// one. Where a value is unknown the answer is null and the caller asks. The
// alternative - guessing a department from an ambiguous sentence - produces a
// complaint routed to the wrong office with a citizen's name on it.
//
// Pure: no I/O, no database, no clock, no model.
// ---------------------------------------------------------------------------

/** A complaint cannot be filed without these. Order is the order they are asked for. */
export const REQUIRED_FIELDS = Object.freeze(['description', 'location', 'category'])

/** Sentinel for "the keyword table matched nothing". Never a real category. */
const NO_CATEGORY = '\u0000none'

/**
 * The category the citizen's own words point at, or null.
 *
 * Reuses the existing keyword table rather than copying it, so triage and the
 * assistant can never disagree about what counts as Water Supply. The sentinel
 * defeats detectCategory's fallback, which exists for triage - where a guess
 * is reviewable - and would be an invention here.
 */
export function categoryFromText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  // Lowercased here because the keyword table is lowercase and countMatches
  // does a plain substring test. Devanagari is unaffected; Hinglish typed with
  // capitals was not matching at all.
  const found = detectCategory(text.toLowerCase(), NO_CATEGORY)
  if (found === NO_CATEGORY) return null
  // Own-property check, as everywhere else that reads this table.
  return Object.hasOwn(DEPARTMENT_BY_CATEGORY, found) ? found : null
}

// ---------------------------------------------------------------------------
// BOUNDED TYPO TOLERANCE.
//
// WHY ANY AT ALL. Matching is a substring test, so "electrity" misses
// "electricity" by two characters and a citizen's complaint went unclassified.
//
// WHY SO LITTLE. Fuzzy matching is how "later" becomes "water" and a complaint
// is routed to the wrong department with a citizen's name on it. Four
// safeguards keep that from happening:
//
//   1. ONLY A SMALL, HIGH-SIGNAL SET. The table below, not the full keyword
//      lists and never the category NAMES - "Water Supply" is matched exactly
//      or not at all.
//   2. A MINIMUM LENGTH OF 7. Short words are where near-misses collide, so
//      they get no tolerance whatever: "later", "water", "elect" are exact-only.
//   3. DISTANCE SCALED TO LENGTH. One edit for 7-8 characters, two for 9 or
//      more, so a longer word earns its extra tolerance by having more of
//      itself left to match.
//   4. AMBIGUITY IS A REFUSAL. If a token comes equally close to two different
//      categories, nothing is chosen. A coin toss between departments is worse
//      than asking the citizen.
// ---------------------------------------------------------------------------

/** The only words fuzzy matching may reach, and the category each implies. */
const FUZZY_KEYWORDS = Object.freeze({
  electricity: 'Electricity',
  electric: 'Electricity',
  transformer: 'Electricity',
  streetlight: 'Infrastructure',
  pothole: 'Infrastructure',
  footpath: 'Infrastructure',
  pavement: 'Infrastructure',
  drainage: 'Sanitation',
  garbage: 'Sanitation',
  sanitation: 'Sanitation',
  sewage: 'Sanitation',
  manhole: 'Sanitation',
  pipeline: 'Water Supply',
  drinking: 'Water Supply',
  contaminated: 'Water Supply',
})

const MIN_FUZZY_LENGTH = 7

/** Levenshtein distance, bounded: it stops as soon as it exceeds `limit`. */
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    let best = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost)
      if (current[j] < best) best = current[j]
    }
    if (best > limit) return limit + 1
    previous = current
  }
  return previous[b.length]
}

/** One edit for 7-8 characters, two for 9 or more. */
const allowedDistance = (length) => (length >= 9 ? 2 : 1)

/**
 * The category a misspelt word points at, or null.
 *
 * Returns null for an exact match too: an exact hit is the keyword table's
 * job, and this is only consulted when that found nothing.
 */
export function fuzzyCategoryForToken(token) {
  const word = String(token ?? '').toLowerCase()
  if (word.length < MIN_FUZZY_LENGTH) return null
  // Already a real keyword: not this function's business.
  if (Object.hasOwn(FUZZY_KEYWORDS, word)) return null

  const limit = allowedDistance(word.length)
  let best = null
  let bestDistance = limit + 1
  let tiedCategory = null

  for (const [keyword, category] of Object.entries(FUZZY_KEYWORDS)) {
    if (keyword.length < MIN_FUZZY_LENGTH) continue
    const distance = editDistance(word, keyword, limit)
    if (distance > limit) continue
    if (distance < bestDistance) {
      bestDistance = distance
      best = category
      tiedCategory = null
    } else if (distance === bestDistance && category !== best) {
      // AMBIGUITY. Two departments equally close is not a classification.
      tiedCategory = category
    }
  }

  if (tiedCategory) return null
  return best
}

/** The category implied by any misspelt word in a message, or null. */
export function fuzzyCategoryFromText(text) {
  const words = String(text ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  for (const word of words) {
    const category = fuzzyCategoryForToken(word)
    if (category) return category
  }
  return null
}

/**
 * Phrases that mean "file it".
 *
 * A CLOSED LIST, MATCHED WHOLE. Anything outside it is not agreement, and a
 * near-miss is treated as a no. Submitting a complaint is not reversible by
 * the citizen, so the cost of asking twice is far below the cost of filing
 * something they had not agreed to.
 *
 * "register karo" and its kin are deliberately ABSENT: a citizen saying
 * "complaint register karo" is asking to begin, not confirming a draft they
 * have read. The draft is shown first and agreement asked for separately.
 */
const CONFIRMATIONS = Object.freeze([
  'yes',
  'yes please',
  'confirm',
  'confirmed',
  'submit',
  'submit it',
  'go ahead',
  'ok submit',
  'okay submit',
  'haan',
  'han',
  'hoy',
  'haan bhejo',
  'theek hai',
  'thik hai',
  'bhej do',
  'bhejo',
  'ha',
  'हाँ',
  'हां',
  'ठीक है',
  'भेज दो',
  'भेजो',
  'पुष्टि',
  'होय',
  'ठीक आहे',
  'पाठवा',
  'पाठवून द्या',
])

/** Phrases that mean "no". Checked first, so "no, don't submit" is never a yes. */
const REFUSALS = Object.freeze([
  'no',
  'not yet',
  'wait',
  'cancel',
  'stop',
  'nahi',
  'nahin',
  'ruko',
  'mat bhejo',
  'नहीं',
  'रुको',
  'मत भेजो',
  // Marathi. 'नाही' was missing while its Hindi twin 'नहीं' was present, so a
  // Marathi citizen declining a draft was read as neither a yes nor a no and
  // their refusal was appended to the complaint as more description.
  'नाही',
  'नको',
  'थांबा',
])

// A QUESTION MARK IS NOT STRIPPED, AND THE OTHER MARKS ARE.
//
// "yes." and "हाँ।" are agreement typed with ordinary punctuation. "yes?" is
// not: the mark turns the word into a question, and a hesitant citizen asking
// whether they should say yes has not said it. Everything that files a
// complaint has to be unambiguous, because they cannot undo it.
const normalise = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[.!,।॥]+$/g, '')
    .trim()

/**
 * Did the citizen just agree to file?
 *
 * Whole-message matching only. "yes" is agreement; "yes but can you change the
 * address first" is not, and must not be, because the draft it would file is
 * the one they just asked to change.
 */
export function isConfirmation(message) {
  const text = normalise(message)
  if (text === '') return false
  if (REFUSALS.includes(text)) return false
  return CONFIRMATIONS.includes(text)
}

/** Did they decline? Used to clear a pending confirmation rather than ignore it. */
export function isRefusal(message) {
  const text = normalise(message)
  return text !== '' && REFUSALS.includes(text)
}

/**
 * Merge what the citizen has said into a draft, and say what is still missing.
 *
 * `existing` is the draft the conversation already holds, already passed
 * through the route's normalizeDraft. `message` is what was just typed.
 *
 * THE DESCRIPTION IS THE CITIZEN'S OWN WORDS, accumulated. Nothing is
 * paraphrased, summarised or rewritten, because a complaint is a statement by
 * a person and a model's restatement of it is not the same document.
 */
/** Words a location never starts or ends with. Used to trim an extraction. */
const LOCATION_STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'not', 'no', 'and', 'please',
  'problem', 'issue', 'complaint', 'nahi', 'nahin', 'yet', 'ahe', 'aahe', 'hai', 'he',
  'madhe', 'madhye', 'mein', 'me', 'in', 'at', 'near', 'around',
  // POSSESSIVES. "Mere area mein paani nahi" parses as marker + "mere area",
  // which is "my area" - not an address. Dropping the possessive leaves
  // "area", which the generic-noun guard then rejects, so the assistant asks
  // where rather than filing a complaint against "Mere area".
  'my', 'our', 'mere', 'mera', 'meri', 'hamare', 'hamara',
  'amcha', 'amchya', 'majha', 'mazya',
  'मेरे', 'मेरा', 'मेरी', 'हमारे', 'आमच्या', 'माझ्या',
  // VERB FRAGMENTS. "paani nahi aa raha Nanded madhe" put the words before the
  // marker into the address and produced "aa raha Nanded" - the citizen's verb
  // filed as part of the place. These are never any part of an address.
  'aa', 'raha', 'rahi', 'rahe', 'rha',
  'येत', 'आहे', 'येते',
])

/**
 * Words at which an address has ENDED.
 *
 * WHY THIS EXISTS. A marker used to take a fixed window of words - four after
 * "in", three before "madhe" - and `trimStopWords` eroded only the two ends of
 * it. Nothing looked for where the place actually stopped, so a duration ran
 * straight into the address:
 *
 *   "no water in Nanded for three days"  ->  location "Nanded for three days"
 *
 * That was invisible on a configured portal, because a known place is matched
 * first and returns before the marker step runs at all. It appeared on a fresh
 * install, where the history - and therefore the place list - is empty.
 *
 * A CLOSED LIST, AND A SHORT ONE. Every entry starts a new clause and cannot be
 * part of a place name. The Hindi particles `ke`, `ka` and `ki` were considered
 * and deliberately LEFT OUT: they are common enough inside ordinary phrasing
 * that excluding them is not worth the small gain.
 *
 * A COMMA IS NOT A BOUNDARY HERE, also deliberately. It would fix
 * "in Nanded, pipeline broken", but it would equally cut "in Shivaji Nagar,
 * Nanded" down to "Shivaji Nagar" - and with no place list there is no way to
 * tell a second place from a new clause. The comma case stays as it is rather
 * than being half-fixed.
 */
const CLAUSE_BREAKERS = new Set([
  'for', 'since', 'from', 'till', 'until', 'because', 'after', 'before',
  'when', 'while', 'but', 'so', 'then',
  'today', 'yesterday', 'tomorrow',
  'pasun', 'se',
])

const bareWord = (word) => String(word ?? '').toLowerCase().replace(/[.,!?;:]+$/g, '')

/** A forward window ends at the FIRST breaker: the place came before it. */
const cutAtForwardBreak = (words) => {
  const index = words.findIndex((word) => CLAUSE_BREAKERS.has(bareWord(word)))
  return index === -1 ? words : words.slice(0, index)
}

/** A backward window starts after the LAST breaker: the place came after it. */
const cutAtBackwardBreak = (words) => {
  let start = 0
  for (let i = 0; i < words.length; i += 1) {
    if (CLAUSE_BREAKERS.has(bareWord(words[i]))) start = i + 1
  }
  return words.slice(start)
}

const MARKER_BEFORE = new Set(['madhe', 'madhye', 'mein', 'मध्ये', 'में', 'मे'])
const MARKER_AFTER = new Set(['in', 'at', 'near', 'around', 'outside', 'behind', 'opposite'])

/**
 * Words that are not an address, however they are marked.
 *
 * "there is a problem outside my house" parses as marker + noun and would
 * otherwise yield a location of "house" - an invented address on an ordinary
 * sentence, which is the exact failure this module exists to prevent. A
 * citizen has to name a place; a generic noun is not one.
 */
// ---------------------------------------------------------------------------
// A QUESTION IS NEVER AN ADDRESS.
//
// WHAT THIS CLOSES. 'mein' and 'in' are place markers, so the words beside
// them were taken as the citizen's address - and in a QUESTION those words are
// the question itself:
//
//   "Streetlight complaint kis department mein jayegi?" -> "kis department"
//   "What does In Progress mean?"                       -> "Progress mean?"
//
// The first was the worse of the two: with a category, a description and an
// "address", the draft was COMPLETE, so a citizen asking which department
// handles streetlights was shown their own question and asked to confirm it
// as a complaint.
//
// An interrogative word disqualifies the whole candidate rather than being
// trimmed from it, because a phrase built around one is a question whatever
// else it contains. Nothing here guesses a place - it only refuses one.
// ---------------------------------------------------------------------------
const INTERROGATIVE_PLACE_WORDS = new Set([
  'kis', 'kisme', 'kismein', 'kaun', 'kaunsa', 'kaunse', 'kaunsi', 'konta', 'kontya',
  'kuthe', 'kahan', 'kaha', 'kya', 'kaise', 'kitna', 'kitne', 'kitni', 'kiti',
  'what', 'which', 'where', 'who', 'whom', 'whose', 'how', 'why', 'when',
  'किस', 'कौन', 'कौनसा', 'कोणत्या', 'कुठे', 'कहाँ', 'कहां', 'क्या', 'कैसे', 'किती',
])

const GENERIC_PLACE_WORDS = new Set([
  'house', 'home', 'street', 'road', 'area', 'place', 'side', 'colony', 'building',
  'ghar', 'jagah', 'ilaka', 'parisar',
  // ADMINISTRATIVE NOUNS AND STATUS WORDS. A citizen naming the department or
  // the status of a case is not naming where they live.
  'department', 'vibhag', 'vibhaag', 'office', 'karyalay', 'mahkama',
  'progress', 'status', 'portal', 'system', 'app', 'website',
  // ASKING WHAT A WORD MEANS IS NOT GIVING AN ADDRESS. "What does In Progress
  // mean?" parsed as marker 'in' + "Progress mean?" and became a location.
  'mean', 'means', 'meaning', 'matlab', 'arth', 'mhanje',
  'विभाग', 'कार्यालय', 'खाते', 'प्रगति', 'प्रगती', 'स्थिति', 'स्थिती',
  'मतलब', 'अर्थ', 'म्हणजे',
  'घर', 'जगह', 'इलाका', 'परिसर', 'भाग',
])

const trimStopWords = (words) => {
  let start = 0
  let end = words.length
  while (start < end && LOCATION_STOP_WORDS.has(words[start].toLowerCase())) start += 1
  while (end > start && LOCATION_STOP_WORDS.has(words[end - 1].toLowerCase())) end -= 1
  return words.slice(start, end)
}

/**
 * The place this message names, or null.
 *
 * INDEPENDENT OF WHICHEVER QUESTION IS PENDING. The old merge assigned the
 * ENTIRE message to location whenever location happened to be the next
 * missing field, which is how "electrity nanded" became a location and the
 * word that should have chosen a department was filed in the address.
 *
 * Three sources, strongest first: a name the portal already knows, a place
 * marker, and a numbered ward. Anything else returns null and the caller asks
 * a follow-up - nothing here guesses.
 *
 * `knownPlaces` is supplied by the caller (routes/chat.js passes the talukas
 * from the official history). Empty is a supported default.
 */
export function extractLocation(message, { knownPlaces = [] } = {}) {
  const raw = String(message ?? '').trim()
  if (raw === '') return null
  const words = raw.split(/\s+/)
  const lower = words.map((word) => word.toLowerCase().replace(/[.,!?;:]+$/g, ''))

  // 1. A place the portal has seen before, matched as a whole word sequence.
  for (const place of knownPlaces) {
    const needle = String(place ?? '').trim().toLowerCase()
    if (needle === '') continue
    const parts = needle.split(/\s+/)
    for (let i = 0; i + parts.length <= lower.length; i += 1) {
      if (parts.every((part, offset) => lower[i + offset] === part)) {
        return words.slice(i, i + parts.length).join(' ').replace(/[.,!?;:]+$/g, '')
      }
    }
  }

  // 2. A place marker. Devanagari and Roman, both orders.
  const bare = (word) => word.toLowerCase().replace(/[.,!?;:]+$/g, '')

  const usable = (candidate) =>
    candidate.length > 0 &&
    // A generic noun is not an address, however it is marked.
    !candidate.every((word) => GENERIC_PLACE_WORDS.has(bare(word))) &&
    // AND A QUESTION IS NEVER ONE. See INTERROGATIVE_PLACE_WORDS: one such
    // word anywhere in the candidate disqualifies all of it.
    !candidate.some((word) => INTERROGATIVE_PLACE_WORDS.has(bare(word)))

  for (const [index, word] of lower.entries()) {
    if (MARKER_BEFORE.has(word) && index > 0) {
      const window = cutAtBackwardBreak(words.slice(Math.max(0, index - 3), index))
      const candidate = trimStopWords(window)
      if (usable(candidate)) return candidate.join(' ')
    }
    if (MARKER_AFTER.has(word) && index < words.length - 1) {
      const window = cutAtForwardBreak(words.slice(index + 1, index + 5))
      const candidate = trimStopWords(window)
      if (usable(candidate)) return candidate.join(' ')
    }
  }

  // 3. A numbered ward, sector, lane or block.
  //
  // THE LITERAL MATCH IS RETURNED, NOT A REBUILT ONE. Returning
  // `${numbered[1]} ${numbered[2]}` turned "ward no 5" into "ward 5", which is
  // the citizen's address with a word removed - and the caller strips the
  // extracted location out of the message before classifying it, so a string
  // that is not present leaves the address in the text the category is read
  // from. Both problems disappear by returning what was actually matched.
  const numbered = raw.match(/\b(ward|sector|gali|lane|plot|block)\s*(?:no\.?|number)?\s*\d+/i)
  if (numbered) return numbered[0]

  return null
}

/**
 * The category this message names or describes, or null.
 *
 * Three attempts, strongest first: an exact category NAME from the list the
 * citizen was shown, the keyword table, then bounded typo tolerance. Never a
 * fallback - an unrecognised message yields null and the caller asks.
 */
export function extractCategory(message) {
  const said = String(message ?? '').trim()
  if (said === '') return null

  const asked = said.toLowerCase()
  const named = Object.keys(DEPARTMENT_BY_CATEGORY).find(
    (category) => asked === category.toLowerCase() || asked.includes(category.toLowerCase()),
  )
  if (named) return named

  return categoryFromText(said) ?? fuzzyCategoryFromText(said)
}

/** Cues that the citizen is correcting something already captured. */
const CORRECTION_CUES = [
  'actually', 'instead', 'change', 'correct', 'sorry', 'not that',
  'galat', 'chuk', 'sudhar', 'badla', 'badal',
  'चूक', 'चुकीचे', 'बदला', 'बदल', 'सुधार', 'गलत',
]

const hasCorrectionCue = (text) => {
  const lower = String(text ?? '').toLowerCase()
  return CORRECTION_CUES.some((cue) => lower.includes(cue))
}

/**
 * The same place, written the way the citizen corrected it.
 *
 * WHY THIS EXISTS. The description accumulates the citizen's own messages, and
 * a correction used to be appended to the end of it: "no water in Nanded for
 * three days" plus "actually it is in Latur". The structured location became
 * Latur and the title followed, but the description an officer reads still
 * named Nanded as though it were a current fact, and carried the correction
 * sentence as though it were part of the complaint.
 *
 * REWRITTEN IN PLACE RATHER THAN DELETED, because deleting the words leaves
 * "no water in for three days". Substituting keeps the sentence the citizen
 * wrote - the problem, the duration, the grammar - and changes only the place.
 *
 * Returns the text unchanged when the old place was never written into the
 * description (it may have been given as a bare answer to the location
 * question, which is not appended at all), so this can never invent a mention.
 */
function rewritePlaceInText(text, from, to) {
  const haystack = String(text ?? '')
  const oldPlace = String(from ?? '').trim()
  const newPlace = String(to ?? '').trim()
  if (!haystack || !oldPlace || !newPlace) return haystack
  if (oldPlace.toLowerCase() === newPlace.toLowerCase()) return haystack

  const pattern = new RegExp(oldPlace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  return haystack.replace(pattern, newPlace)
}

/**
 * What a correction message says BEYOND the correction itself.
 *
 * "actually it is in Latur" carries nothing once the place and the cue are
 * taken out, and appending it would put the correction wording into the
 * complaint. "actually it is in Latur and the pipe is broken" carries a real
 * new fact, and dropping it would lose something the citizen chose to report.
 *
 * THE TEST IS WHETHER THE LEFTOVER STILL DESCRIBES A CIVIC PROBLEM - it is
 * kept only when it still classifies to a category on its own. That is a
 * deliberately high bar: filler never survives it, and a sentence that names
 * an actual fault always does.
 */
function correctionRemainder(remainder) {
  let stripped = CORRECTION_CUES.reduce(
    (text, cue) => text.replace(new RegExp(cue, 'gi'), ' '),
    String(remainder ?? ''),
  )
    .replace(/\s+/g, ' ')
    .trim()

  // The connectors that held the correction together - "actually it is in
  // Latur AND THE pipe is broken" leaves "it is in and the pipe is broken"
  // once the place and the cue are removed. Only LEADING ones are dropped, and
  // only from this closed list, so nothing inside the citizen's sentence is
  // touched and no word is ever deleted from the middle of a clause.
  const LEADING_CONNECTORS = new Set([
    'it', 'is', 'in', 'at', 'on', 'the', 'a', 'an', 'and', 'but', 'to', 'of',
    'that', 'this', 'was', 'were', 'are', 'be', 'been', 'there', 'also',
  ])
  let words = stripped.split(' ').filter(Boolean)
  while (words.length > 0 && LEADING_CONNECTORS.has(words[0].toLowerCase().replace(/[,.]/g, ''))) {
    words = words.slice(1)
  }
  stripped = words.join(' ').trim()

  if (!stripped) return ''
  return extractCategory(stripped) ? stripped : ''
}

export function mergeDraft(existing, message, { expecting = null, knownPlaces = [] } = {}) {
  const base = existing && typeof existing === 'object' ? existing : {}
  const said = clean(message, 2000)

  const draft = {
    title: clean(base.title, 160) || '',
    description: clean(base.description, 4000) || '',
    location: clean(base.location, 200) || '',
    category: Object.hasOwn(DEPARTMENT_BY_CATEGORY, base.category) ? base.category : null,
    priority: base.priority ?? null,
    channel: clean(base.channel, 40) || 'Citizen Portal',
  }

  // A confirmation or refusal is an answer ABOUT the draft, never part of it.
  if (!said || isConfirmation(said) || isRefusal(said)) return withTitle(draft)

  // ---- INDEPENDENT EXTRACTION, BOTH FIELDS, FROM THIS MESSAGE -------------
  //
  // Read before anything is stored, and read separately. The old merge made
  // these compete for the same text: whichever question was pending consumed
  // the whole message, so a message naming both a problem and a place could
  // only ever deliver one of them.
  const messageLocation = extractLocation(said, { knownPlaces })
  const correcting = hasCorrectionCue(said)

  // THE CATEGORY IS READ FROM WHAT IS LEFT AFTER THE PLACE IS REMOVED.
  //
  // This is the landmark guard, now applied per message instead of per field.
  // "Ward 7, near the bus stop" is an address, and 'bus stop' is an
  // Infrastructure keyword - reading the whole message would let a landmark
  // choose a department. Removing the place first leaves "Ward 7, near the",
  // which names nothing. The same removal leaves "electricity problem in" in
  // "electricity problem in Nanded", so a message carrying BOTH still yields
  // both.
  const remainder = messageLocation
    ? said.replace(messageLocation, ' ').replace(/\s+/g, ' ').trim()
    : said
  const messageCategory = extractCategory(remainder)

  // ---- LOCATION ----------------------------------------------------------
  //
  // Captured BEFORE the field is written, so the description branch below can
  // tell a correction from a first answer and knows which place was replaced.
  const previousLocation = draft.location
  let locationWasCorrected = false

  const pureLocationAnswer = expecting === 'location' && !messageCategory
  if (pureLocationAnswer) {
    // ANSWERING THE LOCATION QUESTION, AND NOTHING ELSE.
    //
    // Taken verbatim: "Bhagyanagar, Nanded" and "Ward 7, near the bus stop"
    // are both addresses the citizen chose, and trimming them to one extracted
    // fragment would file something they did not write. Reached only when the
    // message names no category, which is what keeps "electrity nanded" out of
    // the address field.
    draft.location = said.slice(0, 200)
  } else if (messageLocation && (!draft.location || correcting)) {
    // A strong signal - a known place, a marker or a numbered ward. Good
    // enough to fill an empty field, or to correct one when the citizen says
    // they are correcting it.
    draft.location = messageLocation.slice(0, 200)
    locationWasCorrected =
      correcting &&
      Boolean(previousLocation) &&
      previousLocation.toLowerCase() !== draft.location.toLowerCase()
  }

  // ---- CATEGORY ----------------------------------------------------------
  if (messageCategory && (!draft.category || correcting || expecting === 'category')) {
    draft.category = messageCategory
  }

  // ---- DESCRIPTION -------------------------------------------------------
  //
  // The citizen's own words, accumulated, never paraphrased. A reply that was
  // purely an address is not repeated into the description.
  if (locationWasCorrected) {
    // A CORRECTION EDITS WHAT WAS SAID; IT IS NOT MORE OF THE COMPLAINT.
    //
    // The superseded place is rewritten where the citizen already wrote it, so
    // the description stops asserting an address that has been withdrawn, and
    // the correction sentence itself is not appended - "actually it is in
    // Latur" is instruction, not grievance.
    //
    // Anything the same message said BEYOND the correction is still kept, so a
    // citizen who corrects the place and reports a new fact in one breath does
    // not lose the fact.
    draft.description = rewritePlaceInText(draft.description, previousLocation, draft.location)
    const extra = correctionRemainder(remainder)
    if (extra) {
      draft.description = draft.description ? `${draft.description} ${extra}` : extra
    }
  } else if (!pureLocationAnswer) {
    draft.description = draft.description ? `${draft.description} ${said}` : said
  }

  // THE CATEGORY MAY STILL COME FROM THE ACCUMULATED DESCRIPTION, NEVER FROM
  // THE ADDRESS. A landmark in a location must not choose a department: "a
  // problem outside my house" at "Ward 7, near the bus stop" came out as
  // Infrastructure because 'bus stop' is an Infrastructure keyword.
  if (!draft.category) {
    draft.category = extractCategory(draft.description)
  }

  return withTitle(draft)
}

/**
 * A title derived from the citizen's own category and location.
 *
 * REGENERATED RATHER THAN SET ONCE, so correcting a location corrects the
 * title with it instead of leaving a heading that disagrees with the fields
 * printed underneath it. Nothing here is written by a model.
 */
function withTitle(draft) {
  if (draft.category && draft.location) {
    draft.title = `${draft.category} issue at ${draft.location}`.slice(0, 160)
  }
  return draft
}

/** Which required fields are still empty, in the order they should be asked for. */
export function missingFields(draft) {
  const held = draft && typeof draft === 'object' ? draft : {}
  return REQUIRED_FIELDS.filter((field) => {
    const value = held[field]
    return typeof value !== 'string' ? !value : value.trim() === ''
  })
}

/** Is there enough to show the citizen a draft worth reading? */
export function isDraftComplete(draft) {
  return missingFields(draft).length === 0
}

/**
 * The submission decision, made here and nowhere else.
 *
 * THREE CONDITIONS, ALL REQUIRED:
 *   1. the draft is complete;
 *   2. it was shown to the citizen on a previous turn - agreeing to something
 *      they have not seen is not agreement;
 *   3. this message is a whole-message confirmation.
 *
 * The model has no say in any of them. Even a reply that announced a complaint
 * had been filed cannot make this true, which is the point.
 */
export function readyToSubmit({ draft, draftWasShown, message }) {
  if (!isDraftComplete(draft)) return false
  if (draftWasShown !== true) return false
  return isConfirmation(message)
}

/** What to ask for next, deterministically. Null when nothing is missing. */
export function nextQuestionFor(draft) {
  const [missing] = missingFields(draft)
  return missing ?? null
}
