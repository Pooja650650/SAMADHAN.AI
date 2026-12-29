// ---------------------------------------------------------------------------
// TURNING A POLICY QUESTION INTO A FORM FIELD, AND AN INPUT BACK INTO JSON.
//
// THIS IS NOT A VALIDATOR, AND THAT DISTINCTION IS THE WHOLE POINT.
//
// The server decides whether an answer is acceptable - server/src/policy/
// answerValidation.js owns the grammar, reads the ACTIVE field definitions,
// and is the only thing whose verdict counts. Re-implementing that here would
// create a second opinion that drifts the moment a policy version changes, and
// a browser is exactly where a stale copy of the rules is least visible.
//
// What this module does instead is narrower and safe to do twice:
//
//   RENDER HINTS   `min`/`max`/`choices`, read out of the constraint string the
//                  API itself sent. A number box that offers 1..100 because the
//                  API said "1..100" is DISPLAYING policy, not deciding it.
//   COERCION       An <input> yields a string, always. The API contract wants a
//                  JSON number for `integer` and a JSON boolean for `boolean`.
//                  Converting at the boundary is this file's real job, because
//                  sending "3" where 3 is required would be refused by the
//                  server - correctly - and the citizen would have no idea why.
//
// NOTHING HERE IS HARDCODED. There is no list of question ids, no prompt text
// and no range anywhere in this file. Every one of those arrives from
// GET /api/my/grievances/:id/questions at runtime, so a policy version that
// adds a question needs no frontend change at all.
//
// Pure: no React, no network, no storage. That is what makes it testable
// without a browser.
// ---------------------------------------------------------------------------

/** The field types the policy dataset defines. Mirrors the server's list. */
export const FIELD_TYPES = Object.freeze(['text', 'integer', 'boolean', 'enum'])

/**
 * Read a constraint string into hints an input element can use.
 *
 * TOLERANT BY DESIGN. An unreadable or absent constraint yields empty hints and
 * the field still renders - as a plain box the citizen can type into, whose
 * answer the server will judge. A frontend that refused to draw a question it
 * could not fully parse would hide a question the policy requires, which is
 * strictly worse than drawing it plainly.
 *
 * @returns {{min: number|null, max: number|null, choices: string[]}}
 */
export function renderHints(type, constraint) {
  const empty = { min: null, max: null, choices: [] }
  const text = typeof constraint === 'string' ? constraint.trim() : ''
  if (text === '') return empty

  if (type === 'integer') {
    const match = /^(-?\d+)\.\.(-?\d+)$/.exec(text)
    if (!match) return empty
    const min = Number.parseInt(match[1], 10)
    const max = Number.parseInt(match[2], 10)
    if (min > max) return empty
    return { min, max, choices: [] }
  }

  if (type === 'enum') {
    const choices = text
      .split('|')
      .map((part) => part.trim())
      .filter((part) => part !== '')
    return { min: null, max: null, choices }
  }

  return empty
}

/** True when a form input holds nothing a citizen actually typed or chose. */
export function isBlank(raw) {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')
}

/**
 * Convert one form input into the JSON value the API contract expects.
 *
 * Returns `undefined` for a blank input, which the caller OMITS from the
 * payload. Omitting and sending an empty string are different things: the first
 * means "not answered yet" and the second would be an answer that fails, which
 * would then be reported back as an error the citizen never made.
 *
 * A NUMBER THAT IS NOT A NUMBER IS PASSED THROUGH UNCHANGED. "12abc" is sent as
 * the string it is, and the server refuses it with its own message. Silently
 * dropping it would lose what the citizen typed; silently parsing it to 12
 * would invent an answer they did not give.
 */
export function coerceAnswer(type, raw) {
  if (isBlank(raw)) return undefined

  if (type === 'boolean') {
    if (raw === true || raw === false) return raw
    if (raw === 'true') return true
    if (raw === 'false') return false
    return raw
  }

  if (type === 'integer') {
    if (typeof raw === 'number') return raw
    const text = String(raw).trim()
    // Whole numbers only, because that is what the contract asks for. Anything
    // else travels unchanged and the server explains the problem.
    if (/^-?\d+$/.test(text)) {
      const value = Number.parseInt(text, 10)
      return Number.isSafeInteger(value) ? value : text
    }
    return text
  }

  // text and enum are already strings, and are NOT trimmed here: a citizen's
  // spacing is theirs, and the server's own rule is "nonempty after trimming",
  // which is a test rather than an instruction to rewrite their answer.
  return raw
}

/**
 * Build the payload for POST /my/grievances/:id/answers from form state.
 *
 * Only fields the citizen actually filled in are included, so answering two of
 * three questions sends two answers and leaves the third genuinely unanswered
 * rather than sending a blank for it.
 */
export function buildAnswersPayload(questions, draft) {
  const payload = {}
  for (const question of questions ?? []) {
    const value = coerceAnswer(question.type, draft?.[question.fieldId])
    if (value !== undefined) payload[question.fieldId] = value
  }
  return payload
}

/** True when nothing has been filled in, so there is nothing to send. */
export function isPayloadEmpty(payload) {
  return !payload || Object.keys(payload).length === 0
}

/**
 * Field-level errors, keyed by field id, from the server's own reply.
 *
 * THE MESSAGES ARE THE SERVER'S, NEVER INVENTED HERE. A question comes back
 * with `why: 'INVALID'` and the sentence that explains it; this only indexes
 * them so an input can show the one that belongs to it.
 */
export function errorsByField(questions) {
  const errors = {}
  for (const question of questions ?? []) {
    if (question?.why === 'INVALID' && question.message) {
      errors[question.fieldId] = question.message
    }
  }
  return errors
}

/**
 * Carry the citizen's typing across a refreshed question list.
 *
 * WHY THIS EXISTS. After an answer is submitted the server replies with the
 * questions that are STILL outstanding. Rebuilding the form from that reply
 * would wipe anything typed into a box that was not submitted - and anything
 * typed into a box whose answer was refused, which is the worst case, because
 * the citizen would have to retype the very thing they were asked to correct.
 *
 * So the draft is kept for every question still being asked, and dropped only
 * for questions that have gone away - either answered acceptably, or no longer
 * required by the active policy.
 */
export function retainDraft(draft, questions) {
  const keep = new Set((questions ?? []).map((question) => question.fieldId))
  const next = {}
  for (const [fieldId, value] of Object.entries(draft ?? {})) {
    if (keep.has(fieldId)) next[fieldId] = value
  }
  return next
}

/**
 * A short, human count of what is still outstanding.
 * Returns null when nothing is - so a caller can render nothing at all.
 */
export function outstandingCount(questions) {
  const count = (questions ?? []).length
  return count === 0 ? null : count
}
