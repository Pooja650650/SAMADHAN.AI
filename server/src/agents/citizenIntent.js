// ---------------------------------------------------------------------------
// What is this citizen message actually trying to do?
//
// WHY THIS MODULE EXISTS. Complaint intake used to be the FALLTHROUGH branch
// of the chat route: anything that was not a yes, a no or one of four keyword
// templates was appended to the complaint description. So "hi" became the
// complaint, "name batao" was appended to it, and a draft read
// "hi hi name batao" while the assistant kept asking which department it
// belonged to.
//
// The first fix for that matched greetings against a closed list of whole
// messages. That was safe but far too narrow: "tumch nav ky ahe" and "tuz nav
// kay" are the same question as "what is your name", and no list of exact
// spellings will ever cover Roman Marathi.
//
// SO THE RULE HERE IS A SHAPE, NOT A SPELLING. An identity question is a
// POSSESSIVE token plus a NAME token, in any of the four written forms this
// portal accepts. That covers "tumcha nav kay aahe", "तुझं नाव काय आहे",
// "aapka naam", and spellings nobody has thought of yet.
//
// THE VETO IS WHAT MAKES IT SAFE. Before any of that runs, the message is
// checked for a COMPLAINT SIGNAL - a category word, a problem word, a place
// marker. If one is present the message is a complaint and nothing in this
// module can reclassify it. That is what keeps "Hi, paani nahi aa raha" a
// complaint while "hi" on its own is a greeting.
//
// Pure: no I/O, no database, no clock, no model.
// ---------------------------------------------------------------------------

/** Lowercased, punctuation stripped, whitespace collapsed. */
export function normalise(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[.,!?;:'"`()[\]{}।॥]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---------------------------------------------------------------------------
// COMPLAINT SIGNALS - the veto.
//
// Deliberately broad on PROBLEM words and narrow on everything else. A false
// positive here costs a greeting being treated as a complaint, which the
// intake flow then asks sensible questions about. A false NEGATIVE costs a
// real complaint being answered with "you're welcome", which is far worse.
// ---------------------------------------------------------------------------

// MATCHED AS WHOLE TOKENS, NOT AS SUBSTRINGS.
//
// WHAT THE SUBSTRING VERSION DID. `text.includes(word)` over short entries
// found 'nai' inside "nainital", 'fix' inside "fixture", 'band' inside
// "bandra" and 'repair' inside "repairing shop timings" - so four ordinary
// strings, three of them place names, were read as complaints. Anything
// carrying a complaint signal can never be small talk or a general question,
// so those messages had nowhere to go but the draft.
//
// Latin words are now compared token for token. "repair the road" still
// signals; "repairing shop timings" does not, because 'repairing' is not
// 'repair'. That is the intended boundary: an exact complaint word, not a
// word that happens to contain one.
const FAULT_TOKENS = new Set([
  // English
  'problem', 'problems', 'issue', 'issues', 'complaint', 'complaints',
  'broken', 'break', 'leak', 'leaks', 'leaking', 'damaged', 'damage',
  'blocked', 'blockage', 'overflow', 'overflowing', 'outage', 'missing',
  'stolen', 'dirty', 'stink', 'stinks', 'smell', 'smelling', 'repair', 'repairs',
  'fix', 'faulty', 'burst', 'clogged',
  // Hinglish / Roman Marathi
  'nahi', 'nahin', 'nai', 'band', 'kharab', 'kharaab', 'tutla', 'tutle', 'tutli',
  'uchalat', 'samasya', 'takrar', 'takrari', 'shikayat', 'bharla', 'bharli',
  'gayab', 'kharcha',
])

/** Latin phrases, matched with word boundaries on both ends. */
const FAULT_PHRASES = [
  'not working', 'no water', 'no power', 'no light', 'yet nahi', 'gas leak',
  'nahi aa raha', 'nahi ye',
]

// DEVANAGARI STAYS A SUBSTRING MATCH, DELIBERATELY.
//
// These are stems: 'टूट' covers टूटा / टूटी / टूटले, and Devanagari has no \b
// that JavaScript recognises. The collisions this file had were all Latin -
// a Devanagari stem of three or more characters does not appear inside a
// Roman place name, which is where the false positives came from.
const FAULT_STEMS_DEVANAGARI = [
  'नहीं', 'नाही', 'समस्या', 'तक्रार', 'शिकायत', 'खराब', 'बंद', 'टूट', 'तुटल',
  'भरल', 'उचलत', 'गंदा', 'गळती', 'लीक', 'येत नाही',
]

/** Markers that introduce or follow a place name. */
const PLACE_MARKERS_AFTER = ['in', 'at', 'near', 'around', 'outside', 'behind', 'opposite']
const PLACE_MARKERS_BEFORE = ['madhe', 'madhye', 'mein', 'me', 'मध्ये', 'में', 'मे']

// "me" IS A PLACE MARKER IN HINGLISH AND A PRONOUN IN ENGLISH.
//
// "Nanded me paani nahi" names a place; "tell me your name" does not. The
// difference is the word in front of it, so these verbs disqualify it. Without
// this, every natural phrasing of the identity question - "tell me your name",
// "give me your name" - raised a complaint signal and was vetoed out of
// identity detection, then appended to the complaint.
const ME_IS_A_PRONOUN_AFTER = new Set([
  'tell', 'give', 'call', 'show', 'send', 'let', 'help', 'ask', 'told', 'gave',
  'for', 'to', 'with', 'about', 'at', 'by', 'from',
])

/**
 * Does this message say something is wrong, or name a place?
 *
 * Used as a veto before any small-talk classification. Exported because the
 * draft merge needs the same judgement.
 */
export function hasComplaintSignal(message, { categoryHit = false } = {}) {
  if (categoryHit) return true
  const text = normalise(message)
  if (text === '') return false

  const words = text.split(' ')

  // Whole tokens for Latin, stems for Devanagari. See the tables above.
  for (const word of words) {
    if (FAULT_TOKENS.has(word)) return true
  }
  for (const phrase of FAULT_PHRASES) {
    if (text.includes(phrase)) return true
  }
  for (const stem of FAULT_STEMS_DEVANAGARI) {
    if (text.includes(stem)) return true
  }

  // A place marker only counts when something sits on the side it governs.
  for (const [index, word] of words.entries()) {
    if (PLACE_MARKERS_BEFORE.includes(word) && index > 0) {
      // "tell me", "give me" - a pronoun, not a place marker.
      if (word === 'me' && ME_IS_A_PRONOUN_AFTER.has(words[index - 1])) continue
      return true
    }
    if (PLACE_MARKERS_AFTER.includes(word) && index < words.length - 1) return true
  }

  // "ward 5", "ward no 5", "sector 12"
  if (/\b(ward|sector|gali|lane|plot|block)\s*(no\.?|number)?\s*\d+/i.test(text)) return true

  return false
}

// ---------------------------------------------------------------------------
// SMALL TALK, BY SHAPE
// ---------------------------------------------------------------------------

/** "your" in every form this portal accepts. */
const POSSESSIVE = [
  'your', 'ur',
  'tumhara', 'tumhare', 'tumhari', 'tera', 'tere', 'teri',
  'aapka', 'apka', 'aapke', 'apke', 'aapki', 'apki',
  'tumcha', 'tumche', 'tumchi', 'tumch', 'tuza', 'tuzha', 'tuz', 'tujha', 'tujhe', 'tujh',
  'तुम्हारा', 'तुम्हारे', 'तुम्हारी', 'तेरा', 'तेरे', 'आपका', 'आपके', 'आपकी',
  'तुमचं', 'तुमचे', 'तुमचा', 'तुझं', 'तुझे', 'तुझा', 'तुला', 'तुम्ही',
]

/** "name" in every form. */
const NAME_WORD = ['name', 'naam', 'nam', 'nav', 'naav', 'नाम', 'नाव']

/** "who" in every form. */
const WHO_WORD = ['who', 'kaun', 'kon', 'कौन', 'कोण']

/** "you / to you" - needed for "tula mi ky mhanu". */
const YOU_WORD = ['you', 'u', 'tu', 'tum', 'tumhi', 'aap', 'tula', 'tula', 'तू', 'तुम', 'आप', 'तुला', 'तुम्ही']

/** "call / say" - "what should I call you". */
const CALL_WORD = ['call', 'mhanu', 'mhanto', 'mhante', 'mhanaych', 'bolu', 'kahu', 'म्हणू', 'म्हणतो', 'बोलू', 'कहूँ', 'कहूं']

/** "tell me" - the imperative half of "name batao". */
const TELL_WORD = [
  'batao', 'bata', 'bataiye', 'batana', 'sango', 'sang', 'sanga', 'bol', 'bolo',
  'बताओ', 'बता', 'बताइए', 'सांगा', 'सांग', 'बोल',
]

// GREETINGS ARE SPLIT BY HOW AMBIGUOUS THEY ARE.
//
// WHAT WENT WRONG. 'ram' and 'yo' sat in one flat list, and any token match in
// a message of four words or fewer made it a greeting. So "Ram Nagar",
// "Shri Ram Colony", "Ram Mandir road" and "Yo Nagar" were all classified as
// greetings - and because small talk is decided BEFORE intake, a citizen
// answering "where is this happening?" with "Ram Nagar" was greeted back and
// their location was never recorded. The assistant then asked again, forever.
// "Ram Nagar" is one of the most common locality names in India.
//
// An UNAMBIGUOUS word is a greeting wherever it appears in a short message.
const GREETING_WORDS = [
  'hi', 'hii', 'hiii', 'hey', 'heyy', 'hello', 'helo', 'hlo', 'hallo',
  'namaste', 'namaskar', 'namaskaar', 'namskar', 'salaam', 'salam',
  'नमस्ते', 'नमस्कार', 'हैलो', 'हेलो', 'हाय',
]

// An AMBIGUOUS word is also a place name, a part of one, or an ordinary noun.
// It only counts when the WHOLE message is made of greeting material - so
// "ram ram" and "good morning" are greetings, while "Ram Nagar" is not,
// because 'nagar' is not greeting material.
const AMBIGUOUS_GREETING_WORDS = ['ram', 'राम', 'yo', 'morning', 'afternoon', 'evening']

/** Words that may pad a greeting without carrying it. */
const GREETING_FILLERS = ['good', 'very', 'ji', 'sir', 'madam', 'there', 'all', 'a', 'to', 'you']

// PLACE-SHAPED MESSAGES ARE NEVER SMALL TALK.
//
// Defence in depth behind the split above: a message containing any of these
// is an address, whatever else it contains. It also protects the next word
// someone adds to a greeting list without thinking about Indian place names.
const PLACE_SUFFIXES = [
  'nagar', 'colony', 'road', 'rd', 'marg', 'peth', 'chowk', 'wadi', 'vihar',
  'puram', 'pura', 'bazar', 'bazaar', 'galli', 'gali', 'lane', 'sector', 'ward',
  'society', 'apartment', 'chawl', 'basti', 'mohalla', 'township', 'layout',
  'नगर', 'कॉलनी', 'रोड', 'मार्ग', 'पेठ', 'चौक', 'वाडी', 'वस्ती', 'गल्ली',
]

const THANKS_WORDS = [
  'thanks', 'thanx', 'thankyou', 'thx', 'ty', 'thank',
  'dhanyavad', 'dhanyavaad', 'dhanyawad', 'shukriya', 'aabhari', 'abhari',
  'धन्यवाद', 'शुक्रिया', 'आभार', 'आभारी',
]

const WELLBEING_PATTERNS = [
  /\bhow\s+(are|r)\s+(you|u)\b/,
  /\bkaise\s+(ho|hain|hai)\b/,
  /\bkasa\s+ahes\b/,
  /\bkase\s+ahat\b/,
  /\bkay\s+chalu\s+ahe\b/,
  /\bkya\s+haal\b/,
  /कैसे\s*(हो|हैं)/,
  /कसा\s*आहेस/,
  /कसे\s*आहात/,
]

/**
 * Banter and insults - "yed ahe ka tu", "are you mad".
 *
 * ANSWERED RATHER THAN ABSORBED. Without this the message has no complaint
 * signal and no place to go, and the old flow appended it to the complaint.
 * It is a small, closed set: anything not listed simply falls through to the
 * general-question path, which is the safe default.
 */
const BANTER_PATTERNS = [
  /\byed\s*(ahe|aahe|ahes)\b/,
  /\bvedya?\b/,
  /\bpagal\b/,
  /\bmad\b/,
  /\bstupid\b/,
  /\bbakwas\b/,
  /\bbekar\b/,
  /वेड/,
  /पागल/,
]

const has = (words, list) => words.some((word) => list.includes(word))

/**
 * Classify a message as small talk, or return null.
 *
 * NULL IS THE SAFE ANSWER AND THE COMMON ONE. Anything not recognised here
 * carries on to the complaint flow or the general-question path untouched.
 *
 * @returns {{id: string}|null} one of greeting | identity | wellbeing |
 *          thanks | banter
 */
export function detectSmallTalk(message, { categoryHit = false } = {}) {
  const text = normalise(message)
  if (text === '') return null

  // THE VETO. A message that says something is wrong is a complaint, whatever
  // else it also contains. "Hi, paani nahi aa raha" stops here.
  if (hasComplaintSignal(message, { categoryHit })) return null

  const words = text.split(' ')

  // THE SECOND VETO: an address is never chat, whatever words it contains.
  if (words.some((word) => PLACE_SUFFIXES.includes(word))) return null

  // ---- identity -----------------------------------------------------------
  // A possessive plus a name word, in any order and any spelling. This is the
  // shape that covers "tumch nav ky ahe", "tuz nav kay", "आपका नाम क्या है"
  // and "what is your name" with one rule.
  if (has(words, NAME_WORD) && has(words, POSSESSIVE)) return { id: 'identity' }
  // "name batao" / "naam bataiye" / "नाव सांगा" - a name word plus an
  // imperative to tell it. No possessive is spoken in these, which is why the
  // rule above misses them.
  if (has(words, NAME_WORD) && has(words, TELL_WORD)) return { id: 'identity' }
  // "who are you" / "aap kaun ho" / "तुम कौन हो"
  if (has(words, WHO_WORD) && has(words, YOU_WORD)) return { id: 'identity' }
  // "tula mi ky mhanu" - what should I call you
  if (has(words, CALL_WORD) && has(words, YOU_WORD)) return { id: 'identity' }
  // A bare "name" / "nav" / "naam" as the entire message is an identity
  // question in this context, and cannot be a complaint.
  if (words.length === 1 && NAME_WORD.includes(words[0])) return { id: 'identity' }

  // ---- thanks -------------------------------------------------------------
  if (has(words, THANKS_WORDS)) return { id: 'thanks' }

  // ---- wellbeing ----------------------------------------------------------
  for (const pattern of WELLBEING_PATTERNS) {
    if (pattern.test(text)) return { id: 'wellbeing' }
  }

  // ---- banter -------------------------------------------------------------
  for (const pattern of BANTER_PATTERNS) {
    if (pattern.test(text)) return { id: 'banter' }
  }

  // ---- greeting -----------------------------------------------------------
  // LAST, LENGTH-BOUNDED, AND SPLIT BY AMBIGUITY.
  //
  // An unambiguous word carries a short message on its own: "hi there",
  // "namaste ji". An ambiguous one - 'ram', 'yo', 'morning' - only counts when
  // every other word is also greeting material, so "ram ram" and "good
  // morning" are greetings while "Ram Nagar" and "Yo Nagar" are addresses.
  if (words.length <= 4) {
    if (has(words, GREETING_WORDS)) return { id: 'greeting' }

    const allGreetingMaterial = words.every(
      (word) =>
        AMBIGUOUS_GREETING_WORDS.includes(word) ||
        GREETING_WORDS.includes(word) ||
        GREETING_FILLERS.includes(word),
    )
    if (allGreetingMaterial && has(words, AMBIGUOUS_GREETING_WORDS)) {
      return { id: 'greeting' }
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// GENERAL QUESTIONS
// ---------------------------------------------------------------------------

const QUESTION_WORDS = [
  'what', 'how', 'why', 'when', 'where', 'which', 'can', 'do', 'does', 'is', 'are',
  'kya', 'kaise', 'kaisa', 'kab', 'kahan', 'kaun', 'kitna', 'kitne',
  'kay', 'kasa', 'kase', 'kuthe', 'kevha', 'kiti',
  'क्या', 'कैसे', 'कब', 'कहाँ', 'कहां', 'कितना', 'कितने',
  'काय', 'कसे', 'कुठे', 'केव्हा', 'किती',
]

/**
 * Does this look like a question the citizen wants answered, rather than a
 * complaint or an answer to the question they were just asked?
 *
 * Used to route a turn to the written guidance or to the model. It is a hint,
 * not an authority: the complaint signal veto runs first, so a question that
 * describes a problem is still a complaint.
 */
export function looksLikeGeneralQuestion(message, { categoryHit = false } = {}) {
  const text = normalise(message)
  if (text === '') return false
  if (hasComplaintSignal(message, { categoryHit })) return false

  const words = text.split(' ')
  if (words.length > 14) return false
  // An explicit question mark, or an interrogative word.
  if (String(message).includes('?')) return true
  return has(words, QUESTION_WORDS)
}
