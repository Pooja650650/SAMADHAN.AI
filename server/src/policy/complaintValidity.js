// ---------------------------------------------------------------------------
// IS THIS ACTUALLY A COMPLAINT?
//
// WHAT THIS GATE IS FOR. A grievance is a permanent record: it takes a
// reference number, routes to a department, starts an SLA clock and notifies
// somebody. "hi", "test test test" and "asdfasdf" should not do any of that.
//
// AND WHAT IT MUST NOT DO, WHICH IS THE HARDER HALF. The people this system
// exists for write short, angry, misspelled Marathi on a phone with one
// thumb. A gate that demanded fluency, length or politeness would reject
// exactly the reports that matter most and would do it silently, because a
// rejected complaint leaves no trace to audit.
//
// SO IT IS A REJECT-LIST, NOT AN ACCEPT-LIST.
//
//   Nothing is accepted because it "looks like" a complaint. Text is accepted
//   UNLESS a specific, named, deterministic signal fires. There is no civic
//   vocabulary check, no topic model and no "does this mention water" rule -
//   any of those would reject a genuine report about something nobody thought
//   to list. The burden is on the refusal, every time.
//
// DETERMINISTIC, AND NO MODEL DECIDES. Every rule below is arithmetic over the
// characters: counts, ratios, repetition and a closed list of greetings. An
// unreachable or wrong model cannot cause a citizen's report to be thrown
// away, because no model is consulted.
//
// THREE SCRIPTS, ONE SET OF RULES. Devanagari and Latin are both counted as
// letters; a rule that measured "words" by ASCII spaces alone would treat
// every Marathi sentence as gibberish.
//
// THIS IS NOT THE INJECTION SCANNER, DELIBERATELY. policy/injectionScan.js
// asks a different question - "is someone trying to give the system orders?" -
// and its answer never refuses a complaint. A report containing the word
// "ignore" is a report. The two are kept apart so that neither can be used to
// do the other's job: validity decides whether a record is created, injection
// decides whether an officer is warned.
// ---------------------------------------------------------------------------

/** Why a submission was refused. Stable codes; the sentences are for people. */
export const VALIDITY_REASONS = Object.freeze({
  EMPTY: 'EMPTY',
  TOO_SHORT: 'TOO_SHORT',
  GREETING_ONLY: 'GREETING_ONLY',
  REPEATED_TEXT: 'REPEATED_TEXT',
  NO_LETTERS: 'NO_LETTERS',
  PLACEHOLDER: 'PLACEHOLDER',
  LOCATION_MISSING: 'LOCATION_MISSING',
})

/**
 * The shortest description accepted, in LETTERS after normalisation.
 *
 * Measured against the briefing's own shortest valid example -
 * "माझ्या भागात पाणी येत नाही." - which carries 21 Devanagari letters. The
 * floor is set well below it so that a terser real complaint still passes.
 * This number exists to exclude "hi" and "ok", not to enforce an essay.
 */
export const MIN_DESCRIPTION_LETTERS = 12

/** The shortest location accepted. "Ward 7" is six characters. */
export const MIN_LOCATION_LETTERS = 2

/** At least this many distinct letters, or the text is a keyboard mash. */
export const MIN_DISTINCT_LETTERS = 5

/**
 * Greetings and small talk, as WHOLE messages.
 *
 * MATCHED AGAINST THE ENTIRE TEXT, never as a substring. "नमस्कार, आमच्या
 * भागात पाणी नाही" opens with a greeting and is a complaint; refusing it for
 * containing one would punish politeness.
 */
const GREETINGS = Object.freeze([
  // English
  'hi', 'hii', 'hiii', 'hey', 'hello', 'helo', 'hlo', 'yo', 'good morning',
  'good evening', 'good afternoon', 'good night', 'how are you', 'how r u',
  'whats up', 'what is up', 'thanks', 'thank you', 'thx', 'ok', 'okay', 'k',
  'yes', 'no', 'bye', 'goodbye', 'please', 'sorry', 'welcome', 'nice',
  // Hindi / Marathi
  'नमस्ते', 'नमस्कार', 'हाय', 'हॅलो', 'हैलो', 'कसे आहात', 'कैसे हो',
  'क्या हाल है', 'धन्यवाद', 'शुक्रिया', 'आभारी आहे', 'ठीक आहे', 'ठीक है',
  'हो', 'होय', 'नाही', 'नहीं', 'हां', 'हा', 'अच्छा', 'बरं', 'बरे',
])

/**
 * Markers of a message written to fill a box rather than report a problem.
 *
 * REJECTED ONLY WHEN THEY ARE THE WHOLE MESSAGE. "the streetlight test switch
 * is broken" contains 'test' and is a complaint.
 */
const PLACEHOLDERS = Object.freeze([
  'test', 'testing', 'test test', 'demo', 'sample', 'dummy', 'temp',
  'asdf', 'asdfgh', 'qwerty', 'qwertyuiop', 'abcd', 'abcde', 'xyz',
  'lorem ipsum', 'na', 'n/a', 'nil', 'none', 'nothing', 'blah',
  'चाचणी', 'परीक्षण', 'टेस्ट',
])

/** Letters in any script this system sees, plus digits for the mash check. */
const LETTER = /[\p{Letter}\p{Mark}]/u
const NON_LETTER = /[^\p{Letter}\p{Mark}]/gu

/** Collapse whitespace, strip invisibles, lower-case for comparison. */
function normalise(value) {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFKC')
    .replace(/[​-‏‪-‮⁠-⁤﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** How many letters, ignoring punctuation, digits and spaces. */
function letterCount(text) {
  return [...text].filter((ch) => LETTER.test(ch)).length
}

/** How many DIFFERENT letters. A keyboard mash reuses very few. */
function distinctLetters(text) {
  return new Set([...text.toLowerCase()].filter((ch) => LETTER.test(ch))).size
}

/** Is the whole message one of a closed list, give or take punctuation? */
function matchesWholeMessage(text, list) {
  const bare = text.toLowerCase().replace(NON_LETTER, ' ').replace(/\s+/g, ' ').trim()
  if (bare === '') return false
  return list.some((entry) => bare === entry.toLowerCase().replace(/\s+/g, ' ').trim())
}

/**
 * Is this the same thing over and over?
 *
 * TWO SHAPES, because spam takes both: one character repeated
 * ("aaaaaaaaaaaa") and one token repeated ("test test test test").
 */
function isRepeated(text) {
  const bare = text.replace(/\s+/g, '')
  if (bare.length >= 8) {
    // A single character, or a short cycle, filling the whole message.
    for (const size of [1, 2, 3, 4]) {
      if (bare.length < size * 4) continue
      const unit = bare.slice(0, size)
      if (unit.repeat(Math.ceil(bare.length / size)).slice(0, bare.length) === bare) return true
    }
  }
  const words = text.toLowerCase().split(' ').filter(Boolean)
  if (words.length >= 4) {
    const unique = new Set(words)
    // Four or more words carrying at most one distinct word between them.
    if (unique.size === 1) return true
  }
  return false
}

/**
 * Decide whether this submission may become a grievance.
 *
 * NOTHING HERE READS A MODEL, A DATABASE OR A CLOCK. Given the same text it
 * returns the same answer, which is what lets the refusal be explained to a
 * citizen and defended to an auditor.
 *
 * @returns {{valid: boolean, reason: string|null, field: string|null}}
 */
export function assessComplaintValidity({ description, location, title } = {}) {
  const ok = { valid: true, reason: null, field: null }
  const refuse = (reason, field) => ({ valid: false, reason, field })

  const text = normalise(description)
  const place = normalise(location)

  // --- the description ----------------------------------------------------
  if (text === '') return refuse(VALIDITY_REASONS.EMPTY, 'description')

  const letters = letterCount(text)
  if (letters === 0) return refuse(VALIDITY_REASONS.NO_LETTERS, 'description')

  // Repetition is checked BEFORE length, so a long wall of 'aaaa' is reported
  // as what it is rather than passing a character count.
  if (isRepeated(text)) return refuse(VALIDITY_REASONS.REPEATED_TEXT, 'description')

  if (matchesWholeMessage(text, GREETINGS)) {
    return refuse(VALIDITY_REASONS.GREETING_ONLY, 'description')
  }
  if (matchesWholeMessage(text, PLACEHOLDERS)) {
    return refuse(VALIDITY_REASONS.PLACEHOLDER, 'description')
  }

  if (letters < MIN_DESCRIPTION_LETTERS) {
    return refuse(VALIDITY_REASONS.TOO_SHORT, 'description')
  }

  // A keyboard mash reuses a handful of keys. A real sentence in any script
  // does not. Applied only once the text is long enough for the ratio to mean
  // something, so a short genuine report is never caught by it.
  if (distinctLetters(text) < MIN_DISTINCT_LETTERS) {
    return refuse(VALIDITY_REASONS.REPEATED_TEXT, 'description')
  }

  // --- the place ----------------------------------------------------------
  //
  // REQUIRED, because a complaint nobody can find is a complaint nobody can
  // fix. Deliberately lenient about WHAT it says: "समोरच्या गल्लीत" is a real
  // answer from someone who does not know their ward number.
  if (place === '' || letterCount(place) + [...place].filter((c) => /\d/.test(c)).length < MIN_LOCATION_LETTERS) {
    return refuse(VALIDITY_REASONS.LOCATION_MISSING, 'location')
  }

  // The title is derived from the description by the client and is not a
  // separate gate: refusing on it would refuse for something the citizen
  // never wrote.
  void title

  return ok
}

/**
 * The citizen-facing sentence for a refusal, as a TRANSLATION KEY.
 *
 * A key rather than a sentence, so Marathi and Hindi are not an afterthought
 * and the wording lives with every other string in the dictionaries.
 */
export function validityMessageKey(reason) {
  const keys = {
    [VALIDITY_REASONS.EMPTY]: 'form.invalid.empty',
    [VALIDITY_REASONS.TOO_SHORT]: 'form.invalid.tooShort',
    [VALIDITY_REASONS.GREETING_ONLY]: 'form.invalid.greeting',
    [VALIDITY_REASONS.REPEATED_TEXT]: 'form.invalid.repeated',
    [VALIDITY_REASONS.NO_LETTERS]: 'form.invalid.noLetters',
    [VALIDITY_REASONS.PLACEHOLDER]: 'form.invalid.placeholder',
    [VALIDITY_REASONS.LOCATION_MISSING]: 'form.invalid.location',
  }
  return keys[reason] ?? 'form.invalid.generic'
}

/**
 * The English sentence the API returns.
 *
 * THE API ANSWERS IN ENGLISH and the browser translates, which is how every
 * other refusal in this server already works. Nothing here names a rule, a
 * threshold or a score: a citizen is told what to do, not how they were
 * measured.
 */
export function validityMessage(reason) {
  const messages = {
    [VALIDITY_REASONS.EMPTY]: 'Please describe the problem you are reporting.',
    [VALIDITY_REASONS.TOO_SHORT]:
      'Please write a little more about the problem so it can be acted on.',
    [VALIDITY_REASONS.GREETING_ONLY]:
      'Please describe the problem you want to report, not just a greeting.',
    [VALIDITY_REASONS.REPEATED_TEXT]: 'Please describe the problem in your own words.',
    [VALIDITY_REASONS.NO_LETTERS]: 'Please describe the problem in words.',
    [VALIDITY_REASONS.PLACEHOLDER]: 'Please describe the real problem you want to report.',
    [VALIDITY_REASONS.LOCATION_MISSING]: 'Please tell us where the problem is.',
  }
  return messages[reason] ?? 'Please check what you have written and try again.'
}
