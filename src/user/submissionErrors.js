// ---------------------------------------------------------------------------
// TURNING THE SERVER'S REFUSAL INTO THE CITIZEN'S LANGUAGE.
//
// WHY THERE IS NO SECOND COPY OF THE RULES HERE. The server decides whether a
// submission is a complaint, and it is the only thing that can: a browser
// check can be skipped with one curl command. Re-implementing those rules in
// this file would create two answers to the same question that would drift
// apart, and the one the citizen saw would not be the one that was enforced.
//
// SO THIS FILE ONLY TRANSLATES. It maps the code the API already returned onto
// a key in the dictionaries, so a Marathi speaker is refused in Marathi
// instead of in English. An unrecognised code falls back to a sentence that is
// still useful rather than to a blank.
//
// Pure, and deliberately tiny.
// ---------------------------------------------------------------------------

/** The prefix the API uses for "this is not a complaint". */
const VALIDITY_PREFIX = 'INVALID_COMPLAINT_'

/**
 * The code for "this might be a complaint, but we cannot tell yet".
 *
 * A DIFFERENT THING FROM A REFUSAL, and the screens treat it differently: it
 * is a question with an example, shown as guidance rather than as an error.
 * Nothing was created either way, but a citizen who is asked will try again
 * and a citizen who is accused will not.
 */
export const CLARIFICATION_CODE = 'COMPLAINT_NEEDS_DETAIL'

/** Server reason -> dictionary key. Mirrors policy/complaintGate.js. */
const VALIDITY_KEYS = Object.freeze({
  // from policy/complaintValidity.js, unchanged
  EMPTY: 'form.invalid.empty',
  TOO_SHORT: 'form.invalid.tooShort',
  GREETING_ONLY: 'form.invalid.greeting',
  REPEATED_TEXT: 'form.invalid.repeated',
  NO_LETTERS: 'form.invalid.noLetters',
  PLACEHOLDER: 'form.invalid.placeholder',
  LOCATION_MISSING: 'form.invalid.location',
  // from the civic-relevance stage
  SMALL_TALK: 'form.invalid.smallTalk',
  ABOUT_THE_SYSTEM: 'form.invalid.question',
  KEYBOARD_MASH: 'form.invalid.mash',
  FILLER_TEXT: 'form.invalid.filler',
})

/**
 * The dictionary key for a refusal code, or null when it is not one of ours.
 *
 * NULL IS A MEANINGFUL ANSWER. It tells the caller to show the server's own
 * message rather than inventing one, which is what should happen for every
 * refusal this list does not know about.
 */
/** Which "say a bit more" question to ask. Mirrors GATE_REASONS. */
const CLARIFY_KEYS = Object.freeze({
  NEEDS_DETAIL: 'form.clarify.needDetail',
  NEEDS_PROBLEM: 'form.clarify.needProblem',
  TOO_BRIEF: 'form.clarify.tooBrief',
})

export function validityKeyForCode(code, reason = null) {
  // The general question is the fallback, and it is correct in every case -
  // the sub-code only makes it more specific.
  if (code === CLARIFICATION_CODE) return CLARIFY_KEYS[reason] ?? 'form.clarify.needDetail'
  if (typeof code !== 'string' || !code.startsWith(VALIDITY_PREFIX)) return null
  return VALIDITY_KEYS[code.slice(VALIDITY_PREFIX.length)] ?? 'form.invalid.generic'
}

/**
 * Is this the server asking for more words, rather than refusing?
 *
 * The screens use this to choose between a question and an error. Getting it
 * wrong in the cautious direction - showing a question as an error - is
 * survivable; the reverse would tell somebody their complaint was filed.
 */
export const needsMoreDetail = (code) => code === CLARIFICATION_CODE

/** True when this refusal is about the words, so the form should stay filled. */
export const isValidityRefusal = (code) => validityKeyForCode(code) !== null

/** Which field the citizen should be sent back to, when the API named one. */
export function validityField(code, field) {
  if (!isValidityRefusal(code)) return null
  return field === 'location' || field === 'description' ? field : null
}

/** Verdict from the image check -> dictionary key. */
const IMAGE_KEYS = Object.freeze({
  ACCEPTED: 'evidence.auth.accepted',
  REJECTED_INVALID: 'evidence.auth.invalid',
  REJECTED_HIGH_CONFIDENCE_SYNTHETIC: 'evidence.auth.synthetic',
  REVIEW_REQUIRED: 'evidence.auth.review',
})

/**
 * The dictionary key for an image verdict.
 *
 * ANYTHING UNRECOGNISED BECOMES "needs checking", NOT "accepted". A verdict
 * this build does not understand must not be shown to a citizen as a success -
 * that is the one direction in which guessing does harm.
 */
export const imageCheckKey = (outcome) => IMAGE_KEYS[outcome] ?? 'evidence.auth.review'

/** True when an image verdict means the photo was NOT taken as evidence. */
export const imageCheckIsProblem = (outcome) => outcome !== 'ACCEPTED'
