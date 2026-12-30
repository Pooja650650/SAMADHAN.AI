// ---------------------------------------------------------------------------
// IS THIS MESSAGE ABOUT A CIVIC PROBLEM?
//
// WHAT THIS FILE IS AND IS NOT. It supplies EVIDENCE, not verdicts. Four
// questions are answered here - does the text name a civic thing, does it say
// something is wrong with something, is it a question aimed at this software,
// and is it keyboard noise - and policy/complaintGate.js is where those
// answers are combined into a decision. Keeping the two apart is what lets the
// evidence be tested one signal at a time.
//
// THE RULE THAT GOVERNS EVERY LIST BELOW:
//
//   PRESENCE IS EVIDENCE. ABSENCE IS NEVER A REFUSAL.
//
// A word that is here can help a message be ACCEPTED. A word that is missing
// - an uncommon dialect word, a misspelling, a term nobody thought of - can
// only ever send the message to CLARIFICATION_REQUIRED, where the citizen is
// asked a question and keeps everything they wrote. No list here can reject
// anybody. That is the whole difference between this and a keyword allowlist,
// and it is why the lists being incomplete is survivable: they always will be.
//
// AND A SUBJECT ALONE IS NOT ENOUGH. "The water supply in our area" names a
// civic thing and reports nothing. The gate requires a SUBJECT and a FAULT
// together, so naming a department's remit is not by itself a complaint.
//
// WHY THERE IS A FAULT VOCABULARY HERE WHEN agents/citizenIntent.js HAS ONE.
// That module exports `hasComplaintSignal`, which is deliberately broader than
// fault: it also returns true for a bare PLACE MARKER, because for the chat
// flow "somewhere in Nanded" is reason enough not to treat a line as small
// talk. This gate needs the narrower question - does the text say something is
// WRONG - and the narrower sets are not exported. So the fault vocabulary is
// restated here as a superset, and civicRelevance.test.js asserts that
// anything citizenIntent calls a fault is still a fault here, so the two
// cannot drift apart silently.
//
// Pure. No database, no clock, no model, no network, no imports.
// ---------------------------------------------------------------------------

/** Lowercased, punctuation stripped, whitespace collapsed. */
export function normaliseText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[.,!?;:'"`()[\]{}।॥]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---------------------------------------------------------------------------
// 1. THE SUBJECT - the civic thing a complaint is about.
// ---------------------------------------------------------------------------

/**
 * Nouns the sixty official categories are about, in the four written forms
 * this portal accepts.
 *
 * MATCHED AS WHOLE TOKENS for Latin. agents/citizenIntent.js learned this the
 * hard way: `includes()` over short entries found 'nai' inside "nainital" and
 * 'band' inside "bandra", so three place names were read as complaints.
 */
const SUBJECT_TOKENS = new Set([
  // water
  'water', 'tap', 'taps', 'pipeline', 'pipelines', 'pipe', 'pipes', 'borewell',
  'tanker', 'tankers', 'well', 'handpump', 'supply', 'drinking',
  'paani', 'pani', 'panee', 'nal', 'nall', 'nalla', 'boring',
  // drainage and sewerage
  'sewer', 'sewers', 'sewage', 'sewerage', 'drain', 'drains', 'drainage',
  'gutter', 'gutters', 'manhole', 'manholes', 'nala', 'nullah', 'culvert',
  'gatar', 'gutar', 'gattar', 'nali', 'naali',
  // waste
  'garbage', 'trash', 'waste', 'rubbish', 'dustbin', 'dustbins', 'bin', 'bins',
  'litter', 'sweeping', 'sanitation', 'dumping', 'dump', 'debris',
  'kachra', 'kachara', 'kacharaa', 'kacra', 'safai', 'saaf',
  // roads
  'road', 'roads', 'street', 'streets', 'lane', 'footpath', 'footpaths',
  'pavement', 'pothole', 'potholes', 'speedbreaker', 'speedbreakers',
  'highway', 'bridge', 'culverts', 'divider',
  'rasta', 'raste', 'rastyavar', 'rastha', 'sadak', 'sadhak', 'sadac',
  'khadda', 'khadde', 'khaddyat', 'gali', 'galli',
  // light and power
  'streetlight', 'streetlights', 'light', 'lights', 'lamp', 'lamps',
  'lamppost', 'pole', 'poles', 'electricity', 'power', 'transformer',
  'meter', 'wire', 'wires', 'cable', 'cables', 'supplyline',
  'diva', 'divabatti', 'batti', 'veej', 'vij', 'bijli', 'bijlee',
  // buildings and services
  'toilet', 'toilets', 'shauchalay', 'hospital', 'dispensary', 'clinic',
  'school', 'anganwadi', 'anganwadis', 'library', 'bus', 'buses', 'stop',
  'park', 'garden', 'playground', 'ground', 'market', 'crematorium',
  // environment and nuisance
  'tree', 'trees', 'branch', 'branches', 'stray', 'strays', 'dog', 'dogs',
  'cattle', 'pig', 'pigs', 'monkey', 'monkeys', 'mosquito', 'mosquitoes',
  'dengue', 'malaria', 'encroachment', 'encroachments', 'construction',
  'noise', 'pollution', 'smell', 'stench', 'burning',
  // the report itself
  'complaint', 'complaints', 'grievance', 'grievances',
  'takrar', 'takrari', 'shikayat', 'shikayats',
])

/**
 * Devanagari stays a SUBSTRING match, like citizenIntent.js:80-89.
 *
 * These are stems - 'रस्त्या' covers रस्त्यावर and रस्त्यावरील - and
 * Devanagari has no word boundary JavaScript recognises. The collisions that
 * forced whole-token matching for Latin were all Latin: a Devanagari stem of
 * three or more characters does not hide inside a Roman place name.
 */
const SUBJECT_STEMS_DEVANAGARI = [
  // water
  'पाणी', 'पाण्या', 'पानी', 'नळ', 'नल', 'पाइप', 'पाईप', 'टँकर', 'टैंकर',
  'बोअर', 'विहीर', 'हातपंप', 'पिण्याच', 'पीने',
  // drainage
  'गटार', 'गटर', 'नाली', 'नाल', 'सीवर', 'मॅनहोल', 'मैनहोल', 'चेंबर',
  // waste
  'कचरा', 'कचर', 'कचऱ्या', 'कूड़ा', 'कुडा', 'घाण', 'स्वच्छ', 'सफाई', 'डस्टबिन',
  // roads
  'रस्ता', 'रस्त्या', 'रस्ते', 'सड़क', 'सडक', 'पदपथ', 'फुटपाथ', 'खड्ड',
  'गढ्ढ', 'गड्ढ', 'पूल', 'गल्ली', 'गली', 'चौक',
  // light and power
  'दिवा', 'दिव', 'लाईट', 'लाइट', 'बत्ती', 'खांब', 'खांबा', 'वीज', 'विज',
  'बिजली', 'ट्रान्सफॉर्मर', 'ट्रांसफार्मर', 'तार', 'मीटर',
  // buildings and services
  'शौचालय', 'संडास', 'स्वच्छता', 'रुग्णालय', 'अस्पताल', 'दवाखान', 'शाळा',
  'स्कूल', 'अंगणवाडी', 'आंगनवाडी', 'बस', 'उद्यान', 'बाग', 'मैदान', 'बाजार',
  // environment and nuisance
  'झाड', 'वृक्ष', 'फांदी', 'कुत्र', 'कुत्त', 'जनावर', 'डुक्कर', 'माकड',
  'डास', 'मच्छर', 'डेंग्यू', 'अतिक्रमण', 'बांधकाम', 'आवाज', 'गोंगाट',
  'प्रदूषण', 'दुर्गंध',
  // the report itself
  'तक्रार', 'शिकायत', 'फिर्याद',
]

/**
 * Does the text name a civic thing?
 *
 * EVIDENCE ONLY. complaintGate.js never accepts on this alone - naming water
 * is not reporting a problem with it.
 */
export function hasCivicSubject(value) {
  const text = normaliseText(value)
  if (text === '') return false
  for (const word of text.split(' ')) {
    if (SUBJECT_TOKENS.has(word)) return true
  }
  for (const stem of SUBJECT_STEMS_DEVANAGARI) {
    if (text.includes(stem)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// 2. THE FAULT - the text says something is wrong.
// ---------------------------------------------------------------------------

/**
 * Words that report a defect, an absence or a failure.
 *
 * A SUPERSET OF agents/citizenIntent.js's FAULT_TOKENS, and deliberately
 * generous: this is a REQUIREMENT for acceptance, so a gap here costs a
 * genuine complaint an extra question. Over-inclusion costs far less, because
 * a fault word alone still accepts nothing without a subject.
 */
const FAULT_TOKENS = new Set([
  // the report itself
  'problem', 'problems', 'issue', 'issues', 'complaint', 'complaints',
  'grievance', 'trouble', 'troubles',
  // breakage
  'broken', 'break', 'breaks', 'broke', 'damaged', 'damage', 'damages',
  'cracked', 'crack', 'cracks', 'collapsed', 'collapse', 'burst', 'bursting',
  'fallen', 'falling', 'uprooted', 'tilted', 'sunk', 'sinking',
  // leaks and blockage
  'leak', 'leaks', 'leaking', 'leakage', 'blocked', 'blockage', 'block',
  'clogged', 'choked', 'choke', 'jammed', 'overflow', 'overflowing',
  'overflowed', 'flooded', 'flooding', 'stagnant', 'waterlogged', 'logging',
  // absence and failure
  // 'stop' and 'stops' are NOT here. A bus stop is a place, not a failure,
  // and with 'bus' already a civic subject the pair accepted "regarding the
  // bus stop near the market" as a complaint. The past tense is unambiguous
  // and is kept.
  'outage', 'missing', 'stolen', 'gone', 'stopped', 'stopping',
  'cut', 'dead', 'dark', 'off', 'failed', 'failure', 'faulty', 'fault',
  'irregular', 'erratic', 'shortage', 'low', 'weak', 'insufficient',
  'uncollected', 'unattended', 'pending', 'delayed', 'delay', 'ignored',
  // condition
  'dirty', 'filthy', 'unclean', 'contaminated', 'polluted', 'smelly',
  'stink', 'stinks', 'stinking', 'smelling', 'rotten', 'muddy',
  'dangerous', 'danger', 'unsafe', 'risky', 'hazard', 'menace', 'nuisance',
  'illegal', 'unauthorised', 'unauthorized', 'encroached',
  // repair language
  'repair', 'repairs', 'repairing', 'fix', 'fixing', 'fixed', 'replace',
  'replaced', 'clean', 'cleaned', 'clear', 'cleared', 'remove', 'removed',
  // DEFECT NOUNS - words whose very presence is the problem.
  //
  // A pothole is not neutral infrastructure the way a road is; it is a hole
  // in one. "Road has big potholes" carries no verb of failure and is still
  // plainly a complaint, and without these a citizen reporting the commonest
  // grievance in the country would be asked what was wrong with it.
  'pothole', 'potholes', 'khadda', 'khadde', 'khaddyat', 'garbage', 'trash',
  'rubbish', 'litter', 'debris', 'sewage', 'stray', 'strays', 'mosquito',
  'mosquitoes', 'dengue', 'malaria', 'encroachment', 'encroachments',
  'dumping', 'stench', 'pollution', 'noise', 'kachra', 'kachara', 'kacharaa',
  'dry', 'dusty',
  // negation, which carries most Indian-language complaints
  'not', 'no', 'never', 'without', 'nobody', 'noone', 'none',
  'nahi', 'nahin', 'nai', 'naahi', 'nay', 'nahti',
  // Hinglish / Roman Marathi
  'band', 'bandh', 'kharab', 'kharaab', 'kharap', 'tutla', 'tutle', 'tutli',
  'tutlay', 'uchalat', 'samasya', 'takrar', 'takrari', 'shikayat',
  'bharla', 'bharli', 'bharlay', 'gayab', 'gandha', 'ghan', 'ghaan',
  'tumbla', 'tumble', 'tumblay', 'sachla', 'sachlay', 'futla', 'futli',
  'padla', 'padli', 'ukhadla', 'modla', 'modli', 'yet', 'jat',
])

/** Latin phrases, matched with the words around them. */
const FAULT_PHRASES = [
  'not working', 'not work', 'no water', 'no power', 'no light', 'no supply',
  'not been', 'has not', 'have not', 'had not', 'did not', 'does not',
  'do not', 'is not', 'are not', 'was not', 'were not', 'cannot', 'can not',
  'yet nahi', 'gas leak', 'nahi aa raha', 'nahi ye', 'nahi aali', 'nahi aale',
  'out of order', 'out of service', 'no response', 'no action',
]

/**
 * Devanagari fault stems, matched as substrings for the reason given above.
 *
 * The negations come first because they carry most Marathi and Hindi
 * complaints: "पाणी येत नाही" is the commonest shape there is.
 */
const FAULT_STEMS_DEVANAGARI = [
  // negation
  'नाही', 'नाहीत', 'नहीं', 'नही', 'येत नाही', 'जात नाही', 'होत नाही',
  'नहीं आ', 'नसल', 'विना',
  // the report itself
  'समस्या', 'तक्रार', 'शिकायत', 'त्रास', 'अडचण',
  // breakage and condition
  'खराब', 'बंद', 'टूट', 'तुटल', 'तुटले', 'फुटल', 'मोडल', 'उखडल', 'पडल',
  'भरल', 'उचलत', 'गंदा', 'गळत', 'गळती', 'लीक', 'साचल', 'तुंबल', 'तुंबले',
  'बिघड', 'नादुरुस्त', 'अडथळ', 'जाम', 'चोरी', 'गायब', 'बुजल', 'खचल',
  'घाण', 'दुर्गंध', 'धोक', 'धोकादायक', 'असुरक्षित', 'बेकायदा',
  // repair language
  'दुरुस्त', 'दुरुस्ती', 'साफ', 'स्वच्छ करा', 'हटव', 'काढा',
  // defect nouns - see the Latin set above for why these count as faults
  'खड्ड', 'गढ्ढ', 'गड्ढ', 'कचरा', 'कचर', 'कचऱ्या', 'कूड़ा', 'कुडा',
  'डास', 'मच्छर', 'डेंग्यू', 'अतिक्रमण', 'गोंगाट', 'प्रदूषण', 'भटक',
]

/**
 * Does the text say something is WRONG?
 *
 * NARROWER THAN citizenIntent.hasComplaintSignal ON PURPOSE. That function
 * also returns true for a bare place marker, which is right for deciding "not
 * small talk" and wrong for deciding "a problem was reported". Naming a place
 * is not a fault.
 */
export function hasFaultContext(value) {
  const text = normaliseText(value)
  if (text === '') return false

  for (const word of text.split(' ')) {
    if (FAULT_TOKENS.has(word)) return true
  }
  for (const phrase of FAULT_PHRASES) {
    if (text.includes(phrase)) return true
  }
  for (const stem of FAULT_STEMS_DEVANAGARI) {
    if (text.includes(stem)) return true
  }
  // A contraction - "isn't", "doesn't", "won't" - after punctuation stripping
  // leaves the apostrophe gone and the 't' attached, so it is matched here.
  return /\b\w+n t\b/.test(text)
}

// ---------------------------------------------------------------------------
// 2b. A PLACE - the text points at somewhere real.
//
// WHY THIS EXISTS SEPARATELY FROM citizenIntent.hasComplaintSignal.
//
// That function answers "is this more than small talk?" and returns true for
// EITHER a fault word OR a place marker. The gate used it as a stand-in for a
// civic subject, which quietly broke the rule it was supposed to enforce: for
// any text whose fault word is also one of citizenIntent's - a bare "नाही",
// "नहीं" or "nahi" - BOTH halves of the test were satisfied by the SAME word,
// so "मुझे नहीं पता", "काही नाही" and "kuch nahi hai" were accepted as
// complaints with no subject and no place anywhere in them.
//
// A place must therefore be detected on its own. Naming where something is
// stands in for naming what it is - "wataer not comming in our arae" is a
// real report from someone who cannot spell "water" - but a negation on its
// own names neither.
// ---------------------------------------------------------------------------

/** Markers that introduce a place name, in the order each language puts them. */
const PLACE_MARKERS_AFTER = [
  'in', 'at', 'near', 'around', 'outside', 'behind', 'opposite', 'beside',
  'along', 'towards', 'inside',
]
const PLACE_MARKERS_BEFORE = [
  'madhe', 'madhye', 'mein', 'me', 'javal', 'javal', 'paashi', 'pashi',
  'मध्ये', 'में', 'मे', 'जवळ', 'पाशी', 'परिसरात', 'भागात', 'इलाके',
]

/**
 * "me" IS A PLACE MARKER IN HINGLISH AND A PRONOUN IN ENGLISH.
 *
 * "Nanded me paani nahi" names a place; "tell me your name" does not. The
 * same guard citizenIntent.js:102 carries, for the same reason.
 */
const ME_IS_A_PRONOUN_AFTER = new Set([
  'tell', 'give', 'call', 'show', 'send', 'let', 'help', 'ask', 'told',
  'gave', 'for', 'to', 'with', 'about', 'at', 'by', 'from', 'excuse',
])

/** Word endings that make a token an Indian place name. */
const PLACE_SUFFIXES = new Set([
  'nagar', 'colony', 'road', 'rd', 'marg', 'peth', 'chowk', 'wadi', 'vihar',
  'puram', 'pura', 'bazar', 'bazaar', 'galli', 'gali', 'lane', 'sector',
  'ward', 'society', 'apartment', 'chawl', 'basti', 'mohalla', 'township',
  'layout', 'plot', 'block', 'phata', 'naka', 'tanda', 'vasti',
])

const PLACE_STEMS_DEVANAGARI = [
  'नगर', 'कॉलनी', 'रोड', 'मार्ग', 'पेठ', 'चौक', 'वाडी', 'वस्ती', 'गल्ली',
  'वॉर्ड', 'प्रभाग', 'सोसायटी', 'चाळ', 'मोहल्ला', 'बस्ती', 'नाका',
]

/**
 * Does the text point at somewhere real?
 *
 * A PLACE MARKER ONLY COUNTS WITH SOMETHING ON THE SIDE IT GOVERNS, so a
 * dangling "in" at the end of a sentence is not a location.
 */
export function hasPlaceReference(value) {
  const text = normaliseText(value)
  if (text === '') return false
  const words = text.split(' ')

  for (const [index, word] of words.entries()) {
    if (PLACE_SUFFIXES.has(word)) return true
    if (PLACE_MARKERS_BEFORE.includes(word) && index > 0) {
      if (word === 'me' && ME_IS_A_PRONOUN_AFTER.has(words[index - 1])) continue
      return true
    }
    if (PLACE_MARKERS_AFTER.includes(word) && index < words.length - 1) return true
  }

  for (const stem of PLACE_STEMS_DEVANAGARI) {
    if (text.includes(stem)) return true
  }

  // "ward 5", "ward no 5", "sector 12", "plot 14"
  return /\b(ward|sector|gali|galli|lane|plot|block|peth|chowk)\s*(no\.?|number)?\s*\d+/.test(text)
}

// ---------------------------------------------------------------------------
// 3. A QUESTION ABOUT THIS SOFTWARE, rather than about a civic problem.
// ---------------------------------------------------------------------------

/**
 * Words naming this system or its operator.
 *
 * WHOLE TOKENS ONLY, and the reason is a bug this file nearly shipped with: a
 * substring fallback over short entries matched 'u' inside "just", so "this is
 * just a test message" was classified as a question about the software.
 */
const SYSTEM_TOKENS = new Set([
  'website', 'web', 'site', 'app', 'apps', 'application', 'portal', 'page',
  'chatbot', 'bot', 'assistant', 'samadhan', 'system', 'software',
  'you', 'your', 'yours', 'yourself', 'u', 'ur', 'ai', 'gpt', 'model',
  'tu', 'tum', 'tumhi', 'aap', 'tula', 'tumcha', 'tumche', 'aapka', 'tera',
])

const SYSTEM_STEMS_DEVANAGARI = [
  'वेबसाइट', 'वेबसाईट', 'अ‍ॅप', 'ऍप', 'अॅप', 'पोर्टल', 'संकेतस्थळ',
  'तुम्ही', 'तुमच', 'आपण', 'आपका', 'तुझ', 'तू',
]

/** Interrogatives in the four written forms. */
// REAL INTERROGATIVES ONLY. 'is', 'are', 'do' and 'does' were here and had to
// go: they begin a question and they also sit in the middle of every ordinary
// declarative sentence, so "this website is useful" was read as a question
// about the software. A word that common cannot carry this decision.
const QUESTION_WORDS = new Set([
  'what', 'how', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose',
  'can', 'could', 'kya', 'kaise', 'kaisa', 'kaisi', 'kab', 'kahan', 'kaun',
  'kitna', 'kitne', 'kay', 'kasa', 'kase', 'kashi', 'kuthe', 'kevha', 'kiti',
  'kon', 'kona',
])

const QUESTION_STEMS_DEVANAGARI = [
  'क्या', 'कैसे', 'कब', 'कहाँ', 'कहां', 'कौन', 'कितना', 'कितने',
  'काय', 'कसे', 'कसा', 'कुठे', 'केव्हा', 'किती', 'कोण',
]

/**
 * Is this a question aimed at the software rather than a report of a problem?
 *
 * BOTH HALVES ARE REQUIRED - something asked, AND this system named. An
 * interrogative on its own is not enough, and that restraint is the whole
 * point: "WHY IS NOBODY FIXING THE STREETLIGHT" is a furious complaint, and
 * an earlier draft of this gate rejected it on the word "why" alone. The
 * caller also checks civic evidence first, so this can only ever fire on text
 * that reports nothing.
 */
export function isQuestionAboutTheSystem(value) {
  const text = normaliseText(value)
  if (text === '') return false
  const words = text.split(' ')

  const asksSomething =
    String(value ?? '').includes('?') ||
    words.some((word) => QUESTION_WORDS.has(word)) ||
    QUESTION_STEMS_DEVANAGARI.some((stem) => text.includes(stem))
  if (!asksSomething) return false

  const namesThisSystem =
    words.some((word) => SYSTEM_TOKENS.has(word)) ||
    SYSTEM_STEMS_DEVANAGARI.some((stem) => text.includes(stem))
  return namesThisSystem
}

// ---------------------------------------------------------------------------
// 4. NOISE - keyboard mash and filler.
// ---------------------------------------------------------------------------

/** Below this share of vowels, a Latin word is not a word. */
export const MIN_VOWEL_RATIO = 0.2

/** A Latin run shorter than this says nothing about its own structure. */
const MASH_MIN_LENGTH = 4

/**
 * Is this Latin keyboard noise?
 *
 * MEASURED, NOT LISTED. "zxcmnvb" and "asdlkfj" are refused because they are
 * built almost entirely of consonants, which no word in any of this portal's
 * languages is - not for a word of four letters or more.
 *
 * DEVANAGARI IS NEVER JUDGED HERE. Its vowels are written as marks on the
 * consonants rather than as separate letters, so the ratio means nothing and
 * applying it would refuse ordinary Marathi. Only runs of Latin letters are
 * measured, and a message with none is never mash.
 */
export function looksLikeKeyboardMash(value) {
  const words = normaliseText(value).split(' ').filter(Boolean)
  const latin = words.filter((word) => /^[a-z]+$/.test(word) && word.length >= MASH_MIN_LENGTH)
  if (latin.length === 0) return false

  let unpronounceable = 0
  for (const word of latin) {
    const vowels = (word.match(/[aeiou]/g) ?? []).length
    if (vowels / word.length < MIN_VOWEL_RATIO) unpronounceable += 1
  }
  // Most of the long words, not just one: "rhythm" in an otherwise ordinary
  // sentence must not condemn it.
  return unpronounceable >= Math.max(1, Math.ceil(latin.length * 0.6))
}

/** Words that appear when a box is being filled rather than a problem reported. */
const FILLER_TOKENS = new Set([
  'lorem', 'ipsum', 'dolor', 'amet', 'consectetur', 'adipiscing', 'elit',
  'qwerty', 'qwertyuiop', 'asdf', 'asdfgh', 'asdfghjkl', 'zxcvbn', 'zxcvbnm',
  'abcd', 'abcde', 'abcdef', 'xyz', 'blah', 'bla',
])

/**
 * Is the message filler rather than a report?
 *
 * TWO HITS, OR ONE IN A VERY SHORT MESSAGE. A single such word inside a real
 * sentence proves nothing, and the caller has already accepted anything
 * carrying civic evidence before this runs.
 */
export function isFillerText(value) {
  const words = normaliseText(value).split(' ').filter(Boolean)
  if (words.length === 0) return false
  const hits = words.filter((word) => FILLER_TOKENS.has(word)).length
  if (hits === 0) return false
  return hits >= 2 || words.length <= 2 || hits / words.length >= 0.5
}

/** Exported for tests that assert the lists stay evidence rather than policy. */
export const VOCABULARY_SIZES = Object.freeze({
  subjectTokens: SUBJECT_TOKENS.size,
  subjectStems: SUBJECT_STEMS_DEVANAGARI.length,
  faultTokens: FAULT_TOKENS.size,
  faultPhrases: FAULT_PHRASES.length,
  faultStems: FAULT_STEMS_DEVANAGARI.length,
})
