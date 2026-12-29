import { hasComplaintSignal, normalise } from './citizenIntent.js'
import { extractCategory } from './complaintDraft.js'
import { ticketFromText } from '../citizen.js'

// ---------------------------------------------------------------------------
// IS THIS CITIZEN ASKING ABOUT COMPLAINTS THEY HAVE ALREADY FILED?
//
// WHY THIS MODULE EXISTS. Complaint intake is the fallthrough branch of the
// chat route: anything no earlier branch claims is appended to a complaint
// description. Two earlier branches - small talk and the general-question path
// - are vetoed by hasComplaintSignal(), and the words a citizen uses to ask
// for their own list are *in that veto's own table*:
//
//     citizenIntent.js  FAULT_TOKENS          'complaint', 'complaints',
//                                             'shikayat', 'takrar', 'takrari'
//                       FAULT_STEMS_DEVANAGARI 'शिकायत', 'तक्रार'
//
// So "show all my complaints" raised a fault signal, was refused by both
// classifiers that could have answered it, reached mergeDraft, and became the
// description of a brand-new complaint. The assistant then asked the citizen
// where the problem was and which department it belonged to. Measured on all
// eight phrasings in the audit; seven reached intake and the eighth reached
// the 'track' guidance template, which tells them to type a ticket number
// they did not ask about.
//
// THE RULE IS A SHAPE, NOT A SPELLING - the same principle citizenIntent.js
// already uses for identity questions, and for the same reason: no list of
// exact spellings will ever cover Hinglish and Roman Marathi.
//
//     POSSESSIVE-OR-ALL   +   COMPLAINT-NOUN      ->  a history query
//     ('my', 'meri', 'sare', 'माझ्या', 'सर्व')        ('complaints', 'तक्रारी')
//
// BOTH HALVES ARE REQUIRED, and that is what keeps "how do I file a complaint"
// out of here: it names the noun but claims nothing as the citizen's own, so
// it stays with guidance, which has a written answer for it.
//
// Pure: no database, no clock, no network, no model. The route decides what to
// fetch; this module only decides what was asked.
// ---------------------------------------------------------------------------

/** The three answerable shapes. All three produce the same body. */
export const HISTORY_KINDS = Object.freeze(['list', 'count', 'status'])

// ---------------------------------------------------------------------------
// Half one: the citizen claiming the complaints as THEIRS, or asking for ALL.
// ---------------------------------------------------------------------------

/** Latin possessives, matched as whole tokens. */
const POSSESSIVE_TOKENS = new Set([
  // English
  'my', 'mine',
  // Hindi / Hinglish
  'mera', 'mere', 'meri', 'meree', 'apni', 'apne', 'apna', 'hamari', 'hamare',
  // Roman Marathi
  'maza', 'maze', 'mazi', 'majhi', 'majhya', 'maajhya', 'majha', 'mazya',
])

/** Latin quantifiers that stand in for a possessive: "all complaints". */
const ALL_TOKENS = new Set([
  'all', 'every',
  'sab', 'sabhi', 'sare', 'saare', 'sari', 'saari', 'sarya', 'sarv',
])

/**
 * Devanagari is matched as a SUBSTRING, deliberately.
 *
 * These are stems: 'माझ्या' / 'माझी' / 'माझ्या' inflect, and Devanagari has no
 * \b that JavaScript recognises. citizenIntent.js made the same choice for the
 * same reason, and the collisions that motivated token matching there were all
 * Latin.
 */
const POSSESSIVE_STEMS_DEVANAGARI = ['मेरी', 'मेरे', 'मेरा', 'माझ्या', 'माझी', 'माझे', 'माझा', 'आमच्या', 'हमारी', 'हमारे']
const ALL_STEMS_DEVANAGARI = ['सारी', 'सारे', 'सभी', 'सब', 'सर्व', 'सगळ्या', 'सगळे']

/**
 * FIRST-PERSON OWNERSHIP WITHOUT A POSSESSIVE WORD.
 *
 * "how many complaints do I have" claims the complaints as the citizen's own
 * without ever saying 'my'. English puts the ownership in the verb.
 *
 * ACCEPTED ONLY ALONGSIDE A COUNT OR STATUS MARKER, and that restriction is
 * the entire point. "I have a complaint" is one of the most ordinary ways to
 * OPEN a new complaint, and treating it as a request for a list would hand a
 * citizen with a problem a summary of old cases instead of filing anything.
 * "how many ... do I have" cannot be read that way; a bare "I have a
 * complaint" still goes to intake, exactly as it does today.
 */
const FIRST_PERSON_PHRASES = [
  'do i have', 'i have', 'ive got', 'i filed', 'i registered', 'i raised',
  'mere paas', 'maine ki', 'maine darj', 'मेरे पास', 'मैंने', 'माझ्याकडे', 'मी केल',
]

/**
 * P3. "TELL *ME*" - the dative, which claims the question for the speaker.
 *
 * "muze ... batao" and "mala ... sanga" are how a great many citizens ask,
 * and neither contains a possessive word at all. 'muze' carried no meaning
 * here, so "muze existing complin mai kitne pending hai batao" failed the
 * ownership half even once its spelling was forgiven.
 *
 * THESE COUNT ONLY ALONGSIDE A COUNT OR STATUS ASK, exactly as
 * FIRST_PERSON_PHRASES do - and for a sharper reason. "muze complaint karni
 * hai" is a citizen about to FILE one; read as ownership it would answer
 * someone with a problem by listing their old cases.
 */
const DATIVE_TOKENS = new Set(['muze', 'mujhe', 'mujhko', 'mujko', 'mala'])

// ---------------------------------------------------------------------------
// Half two: the word for a complaint.
//
// EVERY ENTRY HERE IS ALSO A FAULT TOKEN IN citizenIntent.js. That overlap is
// not an oversight, it is the whole problem this module exists to solve, and
// it is why the veto below has to strip these words before asking whether
// anything ELSE in the message says something is wrong.
// ---------------------------------------------------------------------------

const COMPLAINT_TOKENS = new Set([
  'complaint', 'complaints', 'grievance', 'grievances', 'ticket', 'tickets',
  'shikayat', 'shikayaten', 'shikayate', 'shikayaat', 'shikaayat',
  'takrar', 'takrari', 'takrarinchi', 'takraari',
])

const COMPLAINT_STEMS_DEVANAGARI = ['शिकायत', 'तक्रार']

// ---------------------------------------------------------------------------
// P4. GARBLES NO BOUNDED EDIT DISTANCE CAN SAFELY REACH.
//
// 'comlence' is FIVE edits from every real complaint noun - the same distance
// as 'compliance' and further than 'compliment'. A tolerance wide enough to
// catch it would catch those too, which is exactly the failure this module
// must not have. So the handful of garbles actually observed in the portal
// are listed, and nothing is inferred from them.
//
// EXTEND ONLY WITH EVIDENCE. Every entry here should be traceable to a real
// message a citizen sent; a guessed spelling is a liability, not a feature.
// ---------------------------------------------------------------------------
const COMPLAINT_ALIASES = new Set([
  'comlence', 'comlaint', 'comlaints', 'complence', 'komplaint',
])

// ---------------------------------------------------------------------------
// P1. BOUNDED TYPO TOLERANCE, with the four safeguards agents/complaintDraft.js
// already uses for category keywords - the same shape, for the same reason.
//
//   1. ONLY A SMALL, HIGH-SIGNAL SET. The nouns below and nothing else.
//      'ticket' is DELIBERATELY ABSENT: at six letters it is two edits from
//      'bucket', 'pocket' and 'packet', so it stays exact-only.
//   2. A MINIMUM LENGTH. Below six letters a near-miss is a fragment, not a
//      typo: 'compl' and 'comp' get no tolerance whatever.
//   3. A FIXED, MEASURED LIMIT. Two edits. The nearest ordinary English word
//      is 'compliment' at THREE from 'complaint'; 'complete' and 'complex' are
//      three from 'complain' and 'compliance' is four. None is reachable.
//   4. AMBIGUITY IS A REFUSAL. A token equally close to two different CONCEPTS
//      resolves to neither. Every entry below means the same thing today, so
//      no tie can arise - the check exists so that adding a noun with another
//      meaning cannot quietly start guessing.
// ---------------------------------------------------------------------------

/** Each fuzzy-matchable noun and the concept it denotes. */
const FUZZY_NOUNS = Object.freeze({
  complaint: 'complaint',
  complaints: 'complaint',
  complain: 'complaint',
  grievance: 'complaint',
  grievances: 'complaint',
  shikayat: 'complaint',
  takrar: 'complaint',
})

const MIN_FUZZY_LENGTH = 6
const MAX_FUZZY_DISTANCE = 2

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

/** Is this word a complaint noun - exactly, as an observed garble, or near enough? */
function isComplaintWord(word) {
  if (COMPLAINT_TOKENS.has(word)) return true
  if (COMPLAINT_ALIASES.has(word)) return true
  if (word.length < MIN_FUZZY_LENGTH) return false

  let bestDistance = MAX_FUZZY_DISTANCE + 1
  let bestConcept = null
  let tied = false

  for (const [noun, concept] of Object.entries(FUZZY_NOUNS)) {
    const distance = editDistance(word, noun, MAX_FUZZY_DISTANCE)
    if (distance > MAX_FUZZY_DISTANCE) continue
    if (distance < bestDistance) {
      bestDistance = distance
      bestConcept = concept
      tied = false
    } else if (distance === bestDistance && concept !== bestConcept) {
      tied = true
    }
  }

  // Two different meanings equally close is not a reading of the message.
  return bestConcept !== null && !tied
}

// ---------------------------------------------------------------------------
// Which of the three shapes it is.
// ---------------------------------------------------------------------------

/**
 * ASKING HOW SOMETHING WORKS IS NOT ASKING FOR THE RECORDS.
 *
 * "how do I track my complaint" has a possessive and a complaint noun and is
 * still not a request for a list - the citizen wants to know how tracking
 * works. citizenReplies.js has a written answer for exactly that, and an
 * earlier version of this module took it away by claiming the message here.
 *
 * Narrow on purpose. 'how many' is NOT in this table: counting is a question
 * about the records themselves, not about the process.
 */
const PROCESS_PHRASES = [
  'how do i', 'how to', 'how can i', 'how does', 'how is',
  'kaise', 'kaise', 'kashi', 'kasa', 'kase',
  'कैसे', 'कैसी', 'कशी', 'कसे', 'कसा',
  // THE WORD 'PROCESS' ITSELF, AND ITS TRANSLATIONS.
  //
  // "Meri complaint ka PROCESS kya hai?" has a possessive and a complaint noun,
  // so it satisfied both halves of the history test and was answered with a
  // list of the citizen's cases. They asked how the process works. Measured:
  // the one misroute this module caused when it was added.
  'process', 'prakriya', 'prakriyaa', 'kaarya pranali', 'procedure',
  'प्रक्रिया', 'प्रकिया', 'कार्यप्रणाली', 'पद्धत', 'पद्धती',
]

const COUNT_TOKENS = new Set(['kitni', 'kitne', 'kitna', 'kiti', 'count', 'total'])
const COUNT_PHRASES = ['how many', 'how much']
const COUNT_STEMS_DEVANAGARI = ['कितनी', 'कितने', 'किती', 'कुल', 'एकूण']

const STATUS_TOKENS = new Set([
  'status', 'resolved', 'solved', 'pending', 'open', 'closed', 'sthiti',
  'nipatara', 'sutli', 'sutlya', 'zalya', 'jhalya',
])
const STATUS_PHRASES = ['kya hua', 'ka kya', 'solve hui', 'solve hue']
const STATUS_STEMS_DEVANAGARI = ['स्थिति', 'स्थिती', 'निकाल', 'सुटल', 'झाल्या', 'निस्तार', 'प्रगती', 'प्रगति']

/** Does any Devanagari stem appear in this text? */
function hasStem(text, stems) {
  return stems.some((stem) => text.includes(stem))
}

/** Does any whole Latin token appear in this word list? */
function hasToken(words, tokens) {
  return words.some((word) => tokens.has(word))
}

// ---------------------------------------------------------------------------
// P2. WORDS RUN TOGETHER ARE STILL TWO WORDS.
//
// "mere kitnecomlence pending hai" contains both a count word and a complaint
// noun, and neither was ever seen: they arrived as one 13-character token.
//
// THE SPLIT ONLY EVER ADDS TOKENS. The original is kept, so no message that
// matched before can stop matching because a prefix happened to line up.
//
// Conservative on both sides. The prefix must be a count or possessive word of
// at least four letters, and at least four letters must remain after it - so
// 'merely' (two letters left) and 'totally' (two left) are untouched, while
// 'kitnecomlence' and 'mycomplaints'-shaped joins are recovered. A split that
// produces a non-word costs nothing: an unrecognised token matches no table.
// ---------------------------------------------------------------------------

const MIN_SPLIT_HEAD = 4
const MIN_SPLIT_TAIL = 4

/** Count and possessive words long enough to be a safe prefix. */
const SPLIT_HEADS = Object.freeze(
  [...COUNT_TOKENS, ...POSSESSIVE_TOKENS, ...ALL_TOKENS].filter(
    (word) => word.length >= MIN_SPLIT_HEAD,
  ),
)

/** The words of the message, plus the halves of any joined token. */
function withJoinedTokensSplit(words) {
  const out = [...words]
  for (const word of words) {
    for (const head of SPLIT_HEADS) {
      if (word.length < head.length + MIN_SPLIT_TAIL) continue
      if (!word.startsWith(head)) continue
      out.push(head, word.slice(head.length))
      break
    }
  }
  return out
}

/**
 * The message with every complaint-noun removed.
 *
 * THIS IS WHAT MAKES THE VETO POSSIBLE. hasComplaintSignal() answers true for
 * 'complaint' and 'तक्रार' themselves, so asking it about the raw message
 * would veto every history query - including the ones this module exists to
 * recognise. Removing the nouns first asks a different and much more useful
 * question: *apart from the word 'complaint', does this message say anything
 * is wrong?*
 *
 *   "show all my complaints"                 -> "show all my"        -> no
 *   "meri complaint hai ki paani nahi aa raha" -> "meri hai ki paani
 *                                                 nahi aa raha"      -> YES
 *
 * MISSPELT NOUNS ARE STRIPPED TOO, by the same test that recognised them. If
 * only the exactly-spelt words were removed, "meri complin hai ki paani nahi
 * aa raha" would keep 'complin' in the remainder - where it contributes
 * nothing - while the real fault words decide the veto anyway. Using one test
 * for both keeps the two halves of this module describing the same vocabulary.
 */
function withoutComplaintWords(text) {
  let stripped = text
  for (const stem of COMPLAINT_STEMS_DEVANAGARI) {
    stripped = stripped.split(stem).join(' ')
  }
  return stripped
    .split(' ')
    .filter((word) => word !== '' && !isComplaintWord(word))
    .join(' ')
}

/**
 * What is this citizen asking about their own complaints, if anything?
 *
 * @param {unknown} message whatever the citizen typed
 * @returns {{ kind: 'list'|'count'|'status' }|null} frozen, or null
 */
export function looksLikeHistoryQuery(message) {
  // normalise() tolerates anything: it String()s its argument first. A Symbol
  // is the one value that throws on String() coercion, so it is refused here
  // rather than allowed to reach it.
  if (typeof message === 'symbol') return null

  const text = normalise(message)
  if (text === '') return null

  // A NAMED TICKET IS A TICKET LOOKUP, NOT A LIST. chat.js checks for one
  // before this module is ever consulted; refusing it here as well means the
  // module cannot become the reason that lookup stops working, whatever order
  // a future caller chooses.
  if (ticketFromText(text)) return null

  // A question about HOW to do something belongs to guidance, which has
  // written answers for it. See PROCESS_PHRASES.
  if (PROCESS_PHRASES.some((phrase) => text.includes(phrase))) return null

  // The halves of any joined token are ADDED to the real ones, never swapped
  // for them. See withJoinedTokensSplit.
  const words = withJoinedTokensSplit(text.split(' ').filter((word) => word !== ''))

  const complaintNoun =
    words.some(isComplaintWord) || hasStem(text, COMPLAINT_STEMS_DEVANAGARI)
  if (!complaintNoun) return null

  // Worked out before ownership, because first-person phrasing only counts as
  // ownership when one of these is present. See FIRST_PERSON_PHRASES.
  const counting =
    hasToken(words, COUNT_TOKENS) ||
    COUNT_PHRASES.some((phrase) => text.includes(phrase)) ||
    hasStem(text, COUNT_STEMS_DEVANAGARI)

  const statusAsk =
    hasToken(words, STATUS_TOKENS) ||
    STATUS_PHRASES.some((phrase) => text.includes(phrase)) ||
    hasStem(text, STATUS_STEMS_DEVANAGARI)

  const owned =
    hasToken(words, POSSESSIVE_TOKENS) ||
    hasToken(words, ALL_TOKENS) ||
    hasStem(text, POSSESSIVE_STEMS_DEVANAGARI) ||
    hasStem(text, ALL_STEMS_DEVANAGARI) ||
    ((counting || statusAsk) &&
      (FIRST_PERSON_PHRASES.some((phrase) => text.includes(phrase)) ||
        hasToken(words, DATIVE_TOKENS)))
  if (!owned) return null

  // -------------------------------------------------------------------------
  // THE VETO. A COMPLAINT THAT MENTIONS BEING A COMPLAINT IS STILL A COMPLAINT.
  //
  // "meri complaint hai ki paani nahi aa raha" satisfies both halves above and
  // is unmistakably a new complaint. Two conditions, both required, mirroring
  // the veto guidanceFor() already applies for the same reason:
  //
  //   1. the message names a real civic CATEGORY, and
  //   2. something OTHER than the word 'complaint' says a thing is wrong.
  //
  // Either alone is not enough. "my water complaint status" names a category
  // and nothing else is wrong with it, so it stays a history query.
  //
  // KNOWN TRADE-OFF, stated rather than hidden: "paani nahi aa raha, meri
  // complaint ka kya hua" satisfies both and is routed to intake. A keyword
  // system cannot separate it from the example above, and handing a real
  // complaint to a list of old ones is the worse of the two mistakes.
  // -------------------------------------------------------------------------
  const remainder = withoutComplaintWords(text)
  if (extractCategory(text) && hasComplaintSignal(remainder)) return null

  // A counting word wins over a status word: "how many are resolved" is a
  // count OF a status, and the reply carries the full breakdown either way, so
  // only the opening sentence differs.
  if (counting) return Object.freeze({ kind: 'count' })
  if (statusAsk) return Object.freeze({ kind: 'status' })
  return Object.freeze({ kind: 'list' })
}
