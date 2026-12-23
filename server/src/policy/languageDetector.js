// ---------------------------------------------------------------------------
// Which language did the citizen actually write in?
//
// WHAT WAS THERE BEFORE. routes/chat.js accepted `language` as a parameter and
// replied from templates keyed by it. That is a language SELECTOR, not
// detection: a citizen who leaves the toggle on English and types in Marathi
// is answered in English, and the system never notices. The problem statement
// names fluent Marathi, Hindi and English support as a capability and the
// README said plainly that detection did not exist. This is the detection.
//
// WHAT IT CAN AND CANNOT KNOW, AND IT SAYS WHICH.
//
// SCRIPT is nearly free to determine: Devanagari and Latin occupy disjoint
// code-point ranges, so text containing Devanagari letters is not English.
// That much this module will assert confidently.
//
// LANGUAGE IS HARDER, and this is where an honest detector differs from a
// confident one. Hindi and Marathi share the Devanagari script and a great
// deal of vocabulary. "पाणी" is Marathi, "पानी" is Hindi, and a sentence can
// easily contain neither marker. When the evidence does not separate them this
// module returns DEVANAGARI as the script and NULL as the language, and the
// caller keeps whatever the citizen selected. It does not pick the more common
// one, and it does not pick the first one tested.
//
// That null is the same answer policy/confidence.js gives an unusable score
// and policy/riskModel.js gives a thin sample. Guessing between two languages
// a person might be writing in is not a small error: replying to a Marathi
// speaker in Hindi because a coin landed that way is worse than replying in
// the language they themselves chose.
//
// ROMANISED TEXT needs more evidence, not less. "paani nahi aa raha hai" is
// Hindi written in Latin letters, and a citizen typing that deserves a Hindi
// reply - but "road" and "water" are English words that appear in genuinely
// English complaints constantly. So a romanised claim requires at least
// MIN_ROMANISED_MARKERS distinct marker words, and anything less stays English.
//
// EVERY ANSWER CARRIES ITS EVIDENCE. The caller receives which markers matched,
// so a wrong detection can be diagnosed from the record rather than guessed at.
//
// PURE. No database, no clock, no environment, no state.
// ---------------------------------------------------------------------------

/** The languages the application can actually reply in. */
export const LANGUAGES = Object.freeze(['en', 'hi', 'mr'])

/** How the conclusion was reached. A closed vocabulary; these reach a record. */
export const DETECTION_SOURCES = Object.freeze({
  NO_TEXT: 'NO_TEXT',
  LATIN_ONLY: 'LATIN_ONLY',
  ROMANISED_MARKERS: 'ROMANISED_MARKERS',
  DEVANAGARI_MARKERS: 'DEVANAGARI_MARKERS',
  DEVANAGARI_AMBIGUOUS: 'DEVANAGARI_AMBIGUOUS',
})

/**
 * Romanised Hindi needs this many DISTINCT markers before it is claimed.
 *
 * Two, not one. A single "hai" appears in English text about places and names
 * often enough to matter, and a false positive here replies to an English
 * speaker in Hindi.
 */
export const MIN_ROMANISED_MARKERS = 2

/** Longest text inspected. A guard, so a paste cannot dominate a request. */
export const MAX_TEXT_LENGTH = 2000

/**
 * Words that appear in Marathi and not in standard Hindi.
 *
 * Chosen to be distinctive rather than merely common. "आहे" (is) and "नाही"
 * (not) are the two most reliable: Hindi uses "है" and "नहीं".
 */
const MARATHI_MARKERS = Object.freeze([
  'आहे', 'आहेत', 'नाही', 'नाहीत', 'पाणी', 'रस्ता', 'माझ्या', 'तुम्ही',
  'कृपया', 'झाले', 'आमच्या', 'येत', 'मध्ये', 'केली', 'सांगा', 'दुरुस्त',
])

/** Words that appear in Hindi and not in standard Marathi. */
const HINDI_MARKERS = Object.freeze([
  'है', 'हैं', 'नहीं', 'पानी', 'सड़क', 'मेरा', 'मेरी', 'आपको',
  'कृपा', 'हुआ', 'हमारे', 'रहा', 'कीजिए', 'गया', 'बताइए', 'ठीक',
])

/**
 * Romanised Hindi/Urdu markers.
 *
 * Deliberately excludes words that are also ordinary English ("main", "do",
 * "to", "is", "hum"), because those are what would mislabel an English
 * complaint.
 */
const ROMANISED_MARKERS = Object.freeze([
  'nahi', 'nahin', 'kripya', 'paani', 'pani', 'samasya', 'shikayat',
  'hamara', 'hamari', 'mera', 'meri', 'aapka', 'raha', 'rahi', 'kiya',
  'bijli', 'sadak', 'kachra', 'pareshan', 'jaldi', 'kripaya',
])

const DEVANAGARI = /[ऀ-ॿ]/

/** Whether `name` appears in `text` as a whole word. Index-based, never a built pattern. */
function containsWord(text, word) {
  let from = 0
  for (;;) {
    const at = text.indexOf(word, from)
    if (at === -1) return false
    const before = at === 0 ? undefined : text[at - 1]
    const after = text[at + word.length]
    const boundary = (char) => char === undefined || !/[\p{L}\p{N}]/u.test(char)
    if (boundary(before) && boundary(after)) return true
    from = at + 1
  }
}

/** Devanagari markers are matched by substring: the script has no spaces rule we can rely on. */
function countMarkers(text, markers, wholeWord) {
  const hits = []
  for (const marker of markers) {
    const found = wholeWord ? containsWord(text, marker) : text.includes(marker)
    if (found) hits.push(marker)
  }
  return hits
}

/**
 * Detect the language a message was written in.
 *
 * @param {string} text untrusted citizen text
 * @returns {Readonly<{language: string|null, script: string, source: string,
 *                     markers: string[], confident: boolean}>}
 *   `language` is null when the script is known but the language is not. The
 *   caller must then keep whatever the citizen selected - see routes/chat.js.
 */
export function detectLanguage(text) {
  const frozen = (over) =>
    Object.freeze({
      language: null,
      script: 'UNKNOWN',
      source: DETECTION_SOURCES.NO_TEXT,
      markers: Object.freeze([]),
      confident: false,
      ...over,
    })

  if (typeof text !== 'string' || text.trim() === '') return frozen({})

  const sample = text.slice(0, MAX_TEXT_LENGTH)

  // --- Devanagari ---------------------------------------------------------
  if (DEVANAGARI.test(sample)) {
    const marathi = countMarkers(sample, MARATHI_MARKERS, false)
    const hindi = countMarkers(sample, HINDI_MARKERS, false)

    // A clear majority one way decides it. An equal count - including zero
    // each - does not, and is reported as such rather than resolved.
    if (marathi.length > hindi.length) {
      return frozen({
        language: 'mr',
        script: 'DEVANAGARI',
        source: DETECTION_SOURCES.DEVANAGARI_MARKERS,
        markers: Object.freeze(marathi),
        confident: true,
      })
    }
    if (hindi.length > marathi.length) {
      return frozen({
        language: 'hi',
        script: 'DEVANAGARI',
        source: DETECTION_SOURCES.DEVANAGARI_MARKERS,
        markers: Object.freeze(hindi),
        confident: true,
      })
    }

    // SCRIPT KNOWN, LANGUAGE NOT. This is the honest middle, and it is the
    // common case for a short sentence. We know it is not English.
    return frozen({
      language: null,
      script: 'DEVANAGARI',
      source: DETECTION_SOURCES.DEVANAGARI_AMBIGUOUS,
      markers: Object.freeze([...marathi, ...hindi].sort()),
      confident: false,
    })
  }

  // --- Latin --------------------------------------------------------------
  const lowered = sample.toLowerCase()
  const romanised = countMarkers(lowered, ROMANISED_MARKERS, true)
  if (romanised.length >= MIN_ROMANISED_MARKERS) {
    return frozen({
      language: 'hi',
      script: 'LATIN',
      source: DETECTION_SOURCES.ROMANISED_MARKERS,
      markers: Object.freeze(romanised),
      // Romanised detection is a heuristic over a small word list. It is good
      // enough to act on and NOT good enough to call certain, and the caller
      // is told which.
      confident: false,
    })
  }

  return frozen({
    language: 'en',
    script: 'LATIN',
    source: DETECTION_SOURCES.LATIN_ONLY,
    markers: Object.freeze(romanised),
    confident: romanised.length === 0,
  })
}

/**
 * Choose the language to reply in, given what the citizen selected.
 *
 * THE SELECTION IS A PREFERENCE ABOUT THE REPLY. Detection says what they
 * WROTE. Those are different facts, and conflating them is how a well-meaning
 * override becomes a worse experience than no detection at all.
 *
 * So detection overrides a selection in exactly one direction: when it is
 * CONFIDENT and the detected language is NOT English. That is the failure the
 * problem statement actually cares about - a citizen writing Marathi into a
 * form left on its English default and being answered in English.
 *
 * The reverse is deliberately left alone. Someone who chose Marathi and typed
 * an English sentence has told us which language they want to READ; English
 * words in the box are not a retraction of that, and switching them to English
 * would override a stated preference with an inference. A selection is never
 * overridden with English.
 *
 * The result always reports both, so the choice is visible rather than silent.
 */
export function chooseReplyLanguage(detected, selected) {
  const choice = LANGUAGES.includes(selected) ? selected : 'en'
  const language = detected?.language ?? null

  const shouldOverride =
    detected?.confident === true &&
    LANGUAGES.includes(language) &&
    language !== 'en' &&
    language !== choice

  return Object.freeze({
    language: shouldOverride ? language : choice,
    selected: choice,
    detected: language,
    overrodeSelection: shouldOverride,
    source: detected?.source ?? DETECTION_SOURCES.NO_TEXT,
  })
}
