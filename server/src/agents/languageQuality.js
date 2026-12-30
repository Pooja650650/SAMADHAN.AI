// ---------------------------------------------------------------------------
// DID THE MODEL ACTUALLY ANSWER IN THE LANGUAGE IT WAS ASKED TO?
//
// WHY THIS EXISTS. agents/citizenReplies.js restricts model prose to English,
// and the reason is recorded there as a measurement rather than a preference:
// asked for Hindi, the configured model produced mojibake. That restriction
// is correct, but it is also PERMANENT in the wrong way - there is no way to
// lift it for a model that can write Hindi, because nothing can tell the
// difference between good Hindi and broken Hindi at runtime.
//
// This module is that check. It gives two things:
//
//   1. A RUNTIME GUARD. Before a reply in Hindi or Marathi is returned, it
//      can be asked "is this actually Devanagari, and is it intact?" - so a
//      model that degrades mid-sentence is caught and the deterministic
//      sentence is sent instead. The citizen never sees the broken output.
//
//   2. AN EVALUATION PRIMITIVE. The same function scores a model offline,
//      which is how a language earns its way past the gate rather than being
//      enabled because a model card claimed support.
//
// WHAT IT CAN AND CANNOT DO, STATED PLAINLY.
//
//   IT CAN tell Devanagari from Latin, detect replacement characters and
//   control junk, and notice a reply that is mostly the wrong script. Those
//   are exactly the failures that produced the original restriction.
//
//   IT CANNOT tell good Hindi from clumsy Hindi, and it CANNOT reliably tell
//   Hindi from Marathi - they share a script and much vocabulary. Marker
//   words give a hint and the hint is reported as a hint, never as a verdict.
//   Anyone reading a hi/mr distinction out of this as though it were certain
//   is misusing it.
//
// Pure. No model, no network, no database, no clock.
// ---------------------------------------------------------------------------

/** What a stretch of text is written in, as far as characters can say. */
export const SCRIPT = Object.freeze({
  DEVANAGARI: 'DEVANAGARI',
  LATIN: 'LATIN',
  MIXED: 'MIXED',
  NONE: 'NONE',
})

/** Why a reply was judged unusable. */
export const QUALITY_FAULTS = Object.freeze({
  EMPTY: 'EMPTY',
  /** U+FFFD and friends: a decoding failure made visible. */
  REPLACEMENT_CHARACTERS: 'REPLACEMENT_CHARACTERS',
  /** Control bytes or unprintable runs inside prose. */
  CONTROL_JUNK: 'CONTROL_JUNK',
  /** Asked for one script, answered mostly in another. */
  WRONG_SCRIPT: 'WRONG_SCRIPT',
  /** Devanagari with broken or orphaned combining marks. */
  BROKEN_CLUSTERS: 'BROKEN_CLUSTERS',
  /** So short it cannot be an answer. */
  TOO_SHORT: 'TOO_SHORT',
})

/** The script each reply language must be written in. */
const EXPECTED_SCRIPT = Object.freeze({
  en: SCRIPT.LATIN,
  hi: SCRIPT.DEVANAGARI,
  mr: SCRIPT.DEVANAGARI,
})

/** Below this share, a script is not what the text is written in. */
export const MIN_SCRIPT_SHARE = 0.6

/** A reply shorter than this in letters is not an answer. */
export const MIN_REPLY_LETTERS = 8

const DEVANAGARI = /[ऀ-ॿ]/
const LATIN = /[A-Za-z]/
// U+FFFD, plus the Latin-1 mojibake that a mis-decoded UTF-8 Devanagari byte
// run produces - the exact signature in the note that created the gate.
const REPLACEMENT = /[�]/
// MATCHING CONTROL CHARACTERS IS THE WHOLE POINT HERE, so the rule that warns
// about them is disabled deliberately rather than worked around. A reply with
// a NUL or a stray 0x01 in it is damaged output, and the only way to notice
// that is to look for exactly these bytes. Tab, newline and carriage return
// are excluded from the range because they are ordinary in prose.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/

/**
 * Count letters by script, ignoring punctuation, digits and spaces.
 *
 * Devanagari combining marks count towards Devanagari: they are part of the
 * letters, and excluding them would under-count every word that has a vowel.
 */
export function scriptCounts(value) {
  const text = String(value ?? '').normalize('NFC')
  let devanagari = 0
  let latin = 0
  for (const character of text) {
    if (DEVANAGARI.test(character)) devanagari += 1
    else if (LATIN.test(character)) latin += 1
  }
  return { devanagari, latin, total: devanagari + latin }
}

/**
 * Which script this text is written in.
 *
 * MIXED is a real answer, not a failure: Hinglish is mixed by definition, and
 * so is Marathi prose quoting an English department name.
 */
export function scriptOf(value) {
  const { devanagari, latin, total } = scriptCounts(value)
  if (total === 0) return SCRIPT.NONE
  if (devanagari / total >= MIN_SCRIPT_SHARE) return SCRIPT.DEVANAGARI
  if (latin / total >= MIN_SCRIPT_SHARE) return SCRIPT.LATIN
  return SCRIPT.MIXED
}

/**
 * Devanagari cluster sanity.
 *
 * A combining mark with no base letter in front of it is what a truncated or
 * mis-decoded byte stream produces. One stray mark is a typo; a reply that
 * opens with one, or carries several, is damaged.
 */
function hasBrokenClusters(value) {
  const text = String(value ?? '').normalize('NFC')
  // A dependent vowel sign or virama with nothing to attach to.
  const orphan = /(^|[\s।॥])[ा-्ॕ-ॗॢॣ]/u
  return orphan.test(text)
}

/**
 * Is this reply usable as prose in the language it was asked for?
 *
 * @param {string} text      what the model produced
 * @param {string} language  'en' | 'hi' | 'mr'
 * @returns {{ok: boolean, faults: string[], script: string, letters: number}}
 */
export function assessReplyQuality(text, language = 'en') {
  const value = typeof text === 'string' ? text : ''
  const faults = []
  const { total } = scriptCounts(value)
  const script = scriptOf(value)

  if (value.trim() === '' || total === 0) {
    return Object.freeze({ ok: false, faults: [QUALITY_FAULTS.EMPTY], script, letters: total })
  }
  if (REPLACEMENT.test(value)) faults.push(QUALITY_FAULTS.REPLACEMENT_CHARACTERS)
  if (CONTROL.test(value)) faults.push(QUALITY_FAULTS.CONTROL_JUNK)
  if (total < MIN_REPLY_LETTERS) faults.push(QUALITY_FAULTS.TOO_SHORT)

  const expected = EXPECTED_SCRIPT[language] ?? SCRIPT.LATIN
  // MIXED is tolerated for a Devanagari language - a Marathi sentence may
  // legitimately carry an English department name or a ticket id - but a
  // reply that is OUTRIGHT the other script is not the language asked for.
  if (expected === SCRIPT.DEVANAGARI && script === SCRIPT.LATIN) {
    faults.push(QUALITY_FAULTS.WRONG_SCRIPT)
  }
  if (expected === SCRIPT.LATIN && script === SCRIPT.DEVANAGARI) {
    faults.push(QUALITY_FAULTS.WRONG_SCRIPT)
  }
  if (expected === SCRIPT.DEVANAGARI && hasBrokenClusters(value)) {
    faults.push(QUALITY_FAULTS.BROKEN_CLUSTERS)
  }

  return Object.freeze({
    ok: faults.length === 0,
    faults: Object.freeze(faults),
    script,
    letters: total,
  })
}

// ---------------------------------------------------------------------------
// HINDI vs MARATHI - A HINT, AND NEVER MORE THAN A HINT.
//
// They share a script and a great deal of vocabulary. These markers are words
// that are ordinary in one and unusual in the other; a count of them leans one
// way or the other and is reported as a lean. NOTHING SHOULD GATE ON IT.
// ---------------------------------------------------------------------------

const MARATHI_MARKERS = ['आहे', 'आहेत', 'नाही', 'तुम्ही', 'आमच्या', 'करा', 'मध्ये', 'वर', 'साठी', 'कृपया']
const HINDI_MARKERS = ['है', 'हैं', 'नहीं', 'आप', 'हमारे', 'करें', 'में', 'पर', 'लिए', 'कृपया']

/**
 * Which Devanagari language this leans towards.
 *
 * @returns {{lean: 'hi'|'mr'|null, hindi: number, marathi: number}}
 */
export function devanagariLean(value) {
  const text = String(value ?? '').normalize('NFC')
  const count = (list) => list.reduce((sum, word) => sum + (text.includes(word) ? 1 : 0), 0)
  const hindi = count(HINDI_MARKERS)
  const marathi = count(MARATHI_MARKERS)
  if (hindi === marathi) return Object.freeze({ lean: null, hindi, marathi })
  return Object.freeze({ lean: hindi > marathi ? 'hi' : 'mr', hindi, marathi })
}

/** Civic vocabulary an answer about this portal ought to be able to use. */
const CIVIC_TERMS = Object.freeze({
  en: ['complaint', 'department', 'water', 'road', 'light', 'document', 'ward'],
  hi: ['शिकायत', 'विभाग', 'पानी', 'सड़क', 'दस्तावेज', 'वार्ड', 'कागज'],
  mr: ['तक्रार', 'विभाग', 'पाणी', 'रस्ता', 'कागदपत्र', 'वॉर्ड', 'प्रभाग'],
})

/**
 * Did the reply use any civic vocabulary of the target language?
 *
 * A WEAK SIGNAL AND LABELLED AS ONE. A correct short answer may use none of
 * these. It is reported for an evaluation summary, never used to reject a
 * reply at runtime.
 */
export function usesCivicTerms(text, language = 'en') {
  const value = String(text ?? '').normalize('NFC').toLowerCase()
  const terms = CIVIC_TERMS[language] ?? CIVIC_TERMS.en
  return terms.some((term) => value.includes(term.toLowerCase()))
}
