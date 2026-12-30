// ---------------------------------------------------------------------------
// CITIZEN ANSWERS, CHECKED AGAINST THE ACTIVE FIELD DEFINITIONS.
//
// WHAT THIS IS FOR. The participant brief calls a new required question a
// SCHEMA change: "Adding a required question to the complaint form is a schema
// change... ask only for missing details." The supplied README states the
// grammar exactly, and this module is the only place that implements it:
//
//   "Split required_fields on |. Each listed field is mandatory. Parse the
//    answers_json object with a JSON parser. text = nonempty after trimming,
//    integer = whole JSON number in the inclusive range a..b, boolean = true
//    or false, enum = one exact listed choice separated by |. Missing or
//    invalid answers need a follow-up. Revalidate using the active field
//    definitions."
//
// THE FOUR RULES ARE READ LITERALLY, AND THAT MATTERS.
//
//   text     Nonempty AFTER TRIMMING. "   " is not an answer.
//   integer  A WHOLE JSON NUMBER. The string "3" is NOT a JSON number, and
//            3.5 is not whole. Both are refused rather than coerced, because
//            a system that quietly reads "3" as 3 will just as quietly read
//            "3 sites" as 3.
//   boolean  JSON true or false. Not "true", not 1, not "yes".
//   enum     ONE EXACT listed choice. No case folding and no trimming of the
//            stored choice: "Morning" is not "morning".
//
// NOTHING IS EVER COERCED, AND NOTHING IS EVER DISCARDED. An answer that
// fails is reported as invalid and the value is KEPT by the caller. The brief
// is explicit that a bad answer is a reason to ask again, not a reason to
// throw away a citizen's report: "Request missing information without losing a
// report or delaying urgent review."
//
// MISSING AND INVALID ARE DIFFERENT THINGS, deliberately kept apart. "You have
// not told us yet" and "what you told us does not fit the current rules" lead
// to different sentences on screen, and conflating them would make a citizen
// who answered honestly under an older policy look as though they had ignored
// the question.
//
// THIS MODULE IS PURE. It reads no database, no clock and no configuration;
// the field definitions and the answers are both passed in. That is what makes
// re-validating a two-month-old case under a brand-new policy version the same
// operation as validating a fresh submission.
// ---------------------------------------------------------------------------

import { parseFieldConstraint } from '../data/policySchema.js'

/**
 * The largest answers payload this server will store, in BYTES of UTF-8 JSON.
 *
 * WHY A LIMIT EXISTS AT ALL. `answers_json` is free-form text written by a
 * caller. Without a bound, one request can put an arbitrarily large blob in a
 * row that every officer screen then reads. 8 KB is far more than the eight
 * short questions the supplied datasets define - the whole of V4's fields.csv
 * is 468 bytes - while still being small enough that a row stays cheap.
 *
 * MEASURED IN BYTES, NOT CHARACTERS. A Marathi or Hindi landmark costs three
 * bytes per character in UTF-8, and a limit counted in characters would be a
 * different, smaller limit for those citizens than for English ones.
 */
export const MAX_ANSWERS_BYTES = 8192

/**
 * Why one answer was refused. These are STABLE identifiers for callers and
 * tests; the human sentence travels separately in `message`.
 */
export const ANSWER_REJECTIONS = Object.freeze({
  /** No field with this id exists in the active policy version. */
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  /** A text answer that is empty, or only whitespace. */
  EMPTY_TEXT: 'EMPTY_TEXT',
  /** Not a JSON number where one was required. */
  NOT_A_NUMBER: 'NOT_A_NUMBER',
  /** A number, but not a whole one. */
  NOT_AN_INTEGER: 'NOT_AN_INTEGER',
  /** A whole number outside the field's inclusive range. */
  OUT_OF_RANGE: 'OUT_OF_RANGE',
  /** Not JSON true or false. */
  NOT_A_BOOLEAN: 'NOT_A_BOOLEAN',
  /** Not one of the listed choices, exactly. */
  NOT_A_CHOICE: 'NOT_A_CHOICE',
  /** A field definition this server cannot interpret. */
  UNUSABLE_DEFINITION: 'UNUSABLE_DEFINITION',
})

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Index field definition rows by id.
 *
 * Accepts the rows policyStore.getFields() returns - `{field_id, prompt, type,
 * constraint_text}` - and also the camelCase shape a test or a future caller
 * might hand over, because a validator that silently sees NO fields would
 * declare every answer unknown, which is the worst possible failure here.
 */
export function indexFields(fieldRows) {
  const byId = new Map()
  for (const row of fieldRows ?? []) {
    if (!row) continue
    const id = row.field_id ?? row.fieldId
    if (typeof id !== 'string' || id.trim() === '') continue
    byId.set(id.trim(), {
      fieldId: id.trim(),
      prompt: row.prompt ?? null,
      type: row.type ?? null,
      constraintText: row.constraint_text ?? row.constraintText ?? null,
    })
  }
  return byId
}

/**
 * Check ONE answer against ONE field definition.
 *
 * @returns {{ok: true}|{ok: false, reason: string, message: string}}
 */
export function validateAnswer(definition, value) {
  if (!definition || typeof definition.type !== 'string') {
    return {
      ok: false,
      reason: ANSWER_REJECTIONS.UNUSABLE_DEFINITION,
      message: 'this question has no usable definition in the active policy',
    }
  }

  const { type, constraintText } = definition

  if (type === 'text') {
    if (typeof value !== 'string' || value.trim() === '') {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.EMPTY_TEXT,
        message: 'an answer is required, and spaces alone are not an answer',
      }
    }
    return { ok: true }
  }

  if (type === 'boolean') {
    // JSON true or false. NOT "true", NOT 1. A string that looks like a
    // boolean is a different type of thing and is refused rather than read.
    if (value !== true && value !== false) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.NOT_A_BOOLEAN,
        message: 'expected true or false',
      }
    }
    return { ok: true }
  }

  if (type === 'integer') {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.NOT_A_NUMBER,
        message: 'expected a number',
      }
    }
    if (!Number.isInteger(value)) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.NOT_AN_INTEGER,
        message: `expected a whole number, received ${value}`,
      }
    }
    // The RANGE comes from the ACTIVE definition, re-parsed here rather than
    // cached, so a version that narrows 1..500 to 1..100 takes effect the
    // moment it is activated.
    const parsed = parseFieldConstraint('integer', constraintText)
    if (!parsed.ok) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.UNUSABLE_DEFINITION,
        message: `this question's range cannot be read: ${parsed.message}`,
      }
    }
    if (value < parsed.min || value > parsed.max) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.OUT_OF_RANGE,
        message: `expected a whole number between ${parsed.min} and ${parsed.max}, received ${value}`,
      }
    }
    return { ok: true }
  }

  if (type === 'enum') {
    const parsed = parseFieldConstraint('enum', constraintText)
    if (!parsed.ok) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.UNUSABLE_DEFINITION,
        message: `this question's choices cannot be read: ${parsed.message}`,
      }
    }
    // EXACT. No trimming of the answer and no case folding: the README says
    // "one exact listed choice".
    if (typeof value !== 'string' || !parsed.choices.includes(value)) {
      return {
        ok: false,
        reason: ANSWER_REJECTIONS.NOT_A_CHOICE,
        message: `expected one of: ${parsed.choices.join(', ')}`,
      }
    }
    return { ok: true }
  }

  return {
    ok: false,
    reason: ANSWER_REJECTIONS.UNUSABLE_DEFINITION,
    message: `unknown field type "${type}"`,
  }
}

/**
 * Validate a whole answers object against the active field definitions.
 *
 * @param {object}   answers        `{fieldId: value}` as supplied by a caller
 * @param {object}   options
 * @param {Array}    options.fields        rows from policyStore.getFields()
 * @param {string[]} options.requiredFields field ids this category demands
 * @param {string}   options.policyVersion  the version being validated against
 *
 * @returns {{
 *   values:   object,   every supplied answer, VERBATIM - nothing removed
 *   invalid:  Array<{fieldId, reason, message, required}>,
 *   missing:  string[], required ids with no answer at all
 *   unknown:  string[], supplied ids the active policy does not define
 *   satisfied: boolean, true when nothing is missing and nothing is invalid
 *   policyVersion: string|null,
 * }}
 */
export function validateAnswers(answers, { fields = [], requiredFields = [], policyVersion = null } = {}) {
  const byId = indexFields(fields)
  const required = (requiredFields ?? []).filter(
    (id) => typeof id === 'string' && id.trim() !== '',
  )

  // VERBATIM. Whatever was supplied is carried through untouched, including
  // the answers that fail below. Callers persist this object, so discarding
  // here would be exactly the silent deletion the brief forbids.
  const values = isPlainObject(answers) ? { ...answers } : {}

  const invalid = []
  const unknown = []

  for (const [fieldId, value] of Object.entries(values)) {
    const definition = byId.get(fieldId)
    if (!definition) {
      // KEPT, NOT DROPPED. A field the active version no longer defines was a
      // real question when it was asked; the answer stays and is reported.
      unknown.push(fieldId)
      invalid.push({
        fieldId,
        reason: ANSWER_REJECTIONS.UNKNOWN_FIELD,
        message: 'the active policy version does not define this question',
        required: required.includes(fieldId),
      })
      continue
    }
    const verdict = validateAnswer(definition, value)
    if (!verdict.ok) {
      invalid.push({
        fieldId,
        reason: verdict.reason,
        message: verdict.message,
        required: required.includes(fieldId),
      })
    }
  }

  // MISSING IS COMPUTED FROM THE REQUIRED LIST, not from the answers. A field
  // that was never asked under the old version is missing the instant a new
  // version requires it - which is the whole point of "ask only for missing
  // details" after an update.
  const missing = required.filter((fieldId) => !Object.hasOwn(values, fieldId))

  // "Satisfied" counts only REQUIRED questions. An optional answer that no
  // longer fits is still reported as invalid, but it does not hold a case up.
  const blocking = invalid.filter((entry) => entry.required)

  return {
    values,
    invalid,
    missing,
    unknown,
    satisfied: missing.length === 0 && blocking.length === 0,
    policyVersion,
  }
}

/**
 * The questions a citizen should actually be asked, and nothing else.
 *
 * "Ask only for missing details" (extension 01) and "Request missing
 * information without losing a report" (README). So this returns the REQUIRED
 * questions that are unanswered or whose answer no longer fits, each with the
 * prompt text from the active version - never the ones already answered
 * acceptably.
 */
export function pendingQuestions(validation, fields) {
  const byId = indexFields(fields)
  const ask = new Map()

  for (const fieldId of validation.missing) {
    const definition = byId.get(fieldId)
    ask.set(fieldId, {
      fieldId,
      prompt: definition?.prompt ?? null,
      type: definition?.type ?? null,
      constraint: definition?.constraintText ?? null,
      why: 'MISSING',
      message: null,
    })
  }

  for (const entry of validation.invalid) {
    if (!entry.required) continue
    const definition = byId.get(entry.fieldId)
    ask.set(entry.fieldId, {
      fieldId: entry.fieldId,
      prompt: definition?.prompt ?? null,
      type: definition?.type ?? null,
      constraint: definition?.constraintText ?? null,
      why: 'INVALID',
      message: entry.message,
    })
  }

  return [...ask.values()]
}

/**
 * Serialise an answers envelope, refusing anything over the size bound.
 *
 * THE LIMIT IS CHECKED ON THE SERIALISED BYTES, which is the thing actually
 * stored, rather than on the caller's object - the only measurement that
 * cannot disagree with the column.
 *
 * @returns {{ok: true, json: string, bytes: number}
 *          |{ok: false, bytes: number, limit: number, message: string}}
 */
export function serialiseAnswers(envelope) {
  const json = JSON.stringify(envelope ?? {})
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > MAX_ANSWERS_BYTES) {
    return {
      ok: false,
      bytes,
      limit: MAX_ANSWERS_BYTES,
      message: `answers are ${bytes} bytes, which is over the ${MAX_ANSWERS_BYTES} byte limit`,
    }
  }
  return { ok: true, json, bytes }
}

/**
 * Read a stored envelope back, tolerating anything.
 *
 * A row written by an older build, by hand, or truncated by an operator must
 * not make a grievance unreadable. An unparseable value yields an EMPTY
 * envelope and the raw text is handed back under `unreadable`, so a caller can
 * show that something is there without pretending to understand it.
 */
export function parseAnswersEnvelope(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { values: {}, invalid: [], missing: [], policyVersion: null, validatedAt: null }
  }
  try {
    const parsed = JSON.parse(text)
    if (!isPlainObject(parsed)) {
      return { values: {}, invalid: [], missing: [], policyVersion: null, validatedAt: null, unreadable: text }
    }
    return {
      values: isPlainObject(parsed.values) ? parsed.values : {},
      invalid: Array.isArray(parsed.invalid) ? parsed.invalid : [],
      missing: Array.isArray(parsed.missing) ? parsed.missing : [],
      policyVersion: typeof parsed.policyVersion === 'string' ? parsed.policyVersion : null,
      validatedAt: typeof parsed.validatedAt === 'string' ? parsed.validatedAt : null,
    }
  } catch {
    return { values: {}, invalid: [], missing: [], policyVersion: null, validatedAt: null, unreadable: text }
  }
}

/**
 * Build the envelope that gets stored, from a validation result.
 *
 * `values` is carried straight through. The verdict (`invalid`, `missing`) is
 * DERIVED and may legitimately change when a new policy version is activated;
 * the answers themselves never do.
 */
export function buildAnswersEnvelope(validation, validatedAt) {
  return {
    values: validation.values,
    invalid: validation.invalid,
    missing: validation.missing,
    policyVersion: validation.policyVersion ?? null,
    validatedAt: validatedAt ?? null,
  }
}
