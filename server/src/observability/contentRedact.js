// ---------------------------------------------------------------------------
// CONTENT REDACTION FOR OBSERVABILITY (HackFusion, Langfuse batch 4A).
//
// WHAT THIS MODULE IS FOR. The existing observability layer exports a strict
// allowlist of 47 SCALAR attributes and no free text whatsoever - see
// redact.js. An approved product decision adds a narrow, separate path that
// may carry a redacted copy of what was sent to a model and what it answered.
// This file is the first half of that path: THE TRANSFORMATION AND THE GATE.
// It decides whether a piece of text is safe enough to leave the process.
//
// IT IS DELIBERATELY PURE.
//
//   No import of redact.js, langfuse.js or config.js. No database, no clock,
//   no network, no environment. Importing config.js would load server/.env,
//   which this module must never cause, and coupling to langfuse.js would let
//   a future edit here change what the 47-attribute allowlist admits.
//
//   The consequence worth stating: THIS MODULE CANNOT TURN CAPTURE ON. It
//   reports whether text COULD be emitted safely. Whether it IS emitted is
//   decided in batch 4B by a policy module that reads configuration. A caller
//   that never consults that policy gets nothing from here by accident,
//   because every default below refuses.
//
// WHAT IT CAN AND CANNOT PROMISE - READ THIS BEFORE TRUSTING IT.
//
//   IT CAN remove things with a SHAPE: a ten-digit Indian mobile number, an
//   e-mail address, a twelve-digit Aadhaar, a PAN, a coordinate pair, a
//   bearer token, a house number. Shapes are mechanical and a regular
//   expression is the right tool for them.
//
//   IT CANNOT PROVE THAT A PERSON'S NAME IS ABSENT. "Rahul" and "Monday" are
//   the same shape. The only names removed here are ones the CALLER already
//   knows - the authenticated user, the complainant on the record - supplied
//   as `knownIdentifiers`. A neighbour, a contractor or an official named in
//   free text is not detected and WILL NOT BE.
//
//   SO NAME SAFETY IS NEVER INFERRED, IT IS ASSERTED. `safeContent()` refuses
//   to emit anything unless the caller passes `identifierSetClosed: true`,
//   which is an assertion that every person who could appear in this text is
//   already in `knownIdentifiers`. That is true of synthetic fixtures, which
//   we write ourselves, and FALSE of anything a member of the public typed.
//   The default is false, so the refusal is what happens when nobody thinks
//   about it.
//
// FAIL-CLOSED, EVERYWHERE. Every unknown, every malformed input, every
// pattern that survives redaction and every unrecognised structured field
// produces an omission with a reason code. There is no branch in this file
// that emits text on uncertainty.
// ---------------------------------------------------------------------------

/**
 * What a removed value is replaced with.
 *
 * VISIBLE PLACEHOLDERS, NOT DELETION. A reviewer reading a trace needs to see
 * that a phone number was there and was removed; a silently shortened
 * sentence would hide the redaction and make the trace misleading about what
 * the model was actually given.
 */
export const REDACTION_PLACEHOLDERS = Object.freeze({
  PERSON: '[PERSON]',
  PHONE: '[PHONE]',
  EMAIL: '[EMAIL]',
  GOVT_ID: '[GOVT_ID]',
  GPS: '[GPS]',
  ADDRESS: '[ADDRESS]',
  LOCATION: '[LOCATION]',
  CREDENTIAL: '[CREDENTIAL]',
})

/**
 * The four outcomes a content capture can have.
 *
 * EXACTLY FOUR, AND THEY ARE A CLOSED SET. Batch 4B records one of these on
 * every generation observation, including when nothing was captured, so a
 * reviewer can always tell "omitted, and here is why" from "this feature was
 * never built". Adding a fifth would widen what reaches Langfuse and is a
 * decision for whoever needs it, not a convenience.
 */
export const CONTENT_STATUS = Object.freeze({
  /** Redacted text passed every check and may be emitted. */
  CAPTURED: 'captured',
  /** Something survived redaction, or name safety was not asserted. */
  REDACTION_FAILED: 'content_redaction_failed',
  /** Policy did not permit capture here at all. */
  NOT_APPROVED: 'content_not_approved',
  /** There was nothing to capture: empty, blank, or not a string. */
  EMPTY: 'content_empty',
})

/**
 * The ceiling on an emitted string. LONGER TEXT IS REFUSED, NEVER TRIMMED.
 *
 * WHY REFUSAL AND NOT TRUNCATION. An earlier draft cut over-long text to this
 * length and validated the cut string. That was safe in the narrow sense -
 * the prefix really was checked - and wrong in the way that matters: it
 * emitted a fragment of something nobody had examined in full, and the
 * decision about which half of a citizen's sentence reached a trace was made
 * by a character count. A partial sentence is also the kind of artefact a
 * reviewer most easily misreads, because it looks complete.
 *
 * So the rule is now the same as every other uncertainty in this module:
 * when the whole string cannot be emitted, NOTHING is emitted.
 */
export const MAX_CONTENT_CHARS = 2000

/**
 * The response fields a final answer may be read from.
 *
 * TAKEN FROM THE REAL RETURN SHAPES in llm.js: converseWithLlm answers with
 * `text` (llm.js:1096) and proposeResolutionWithLlm with `proposedText`
 * (llm.js:934). Both are ALREADY the extracted final string - neither carries
 * the provider envelope, and neither carries reasoning.
 *
 * AN ALLOWLIST, NOT A BLOCKLIST. A provider that starts returning a new field
 * tomorrow is refused by default rather than exported by default.
 */
export const APPROVED_RESPONSE_FIELDS = Object.freeze(['text', 'proposedText'])

/**
 * Field names that must never be read, listed so the prohibition is testable.
 *
 * These are the shapes reasoning arrives in. They are refused by the allowlist
 * above on their own - this constant exists so a test can assert the specific
 * promise "chain-of-thought is never captured" rather than only the general
 * one "unknown fields are rejected".
 */
export const FORBIDDEN_RESPONSE_FIELDS = Object.freeze([
  'reasoning',
  'reasoning_content',
  'thinking',
  'thought',
  'thoughts',
  'chain_of_thought',
  'chainOfThought',
  'analysis',
  'deliberation',
  'scratchpad',
  'internal',
  'rationale',
  'tool_calls',
  'toolCalls',
  'function_call',
  'system',
  'messages',
  'prompt',
  'choices',
  'raw',
])

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/** Zero-width and bidirectional marks, which hide inside a pattern. */
const INVISIBLE = new RegExp('[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\uFEFF]', 'g')
/**
 * C0 and C1 control characters, tab and newline excepted.
 *
 * The control-character match is the POINT of this constant, not an accident:
 * a NUL or a bell inside text bound for a trace is exactly what must be
 * stripped before anything is exported. Suppressed deliberately, with the
 * reason stated, rather than worked around.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp('[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F]', 'g')

/**
 * Put text into one form before anything looks at it.
 *
 * WHY THE EMITTED TEXT IS THE NORMALISED ONE, not the original. A phone
 * number written with a zero-width space between its digits does not match
 * scanning a normalised copy while emitting the original would export the
 * number the scan just missed. The two must be the same string, so
 * normalisation happens first and everything downstream - including the
 * output - uses its result.
 *
 * NFKC folds full-width digits and compatibility forms onto their plain
 * equivalents, which is what makes `９８７６５` match a digit class at all.
 */
export function normaliseForScan(text) {
  if (typeof text !== 'string') return ''
  return text.normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ')
}

// ---------------------------------------------------------------------------
// The detectors
//
// ORDER IS LOAD-BEARING and is the order of the array below:
//
//   credentials first  - a token can contain anything, including digit runs
//                        that would otherwise be eaten by a narrower pattern
//   e-mail next        - an address contains dots and digits
//   government id      - TWELVE digits, and it must run BEFORE the ten-digit
//                        phone pattern or a phone rule would claim its tail
//   phone              - ten digits, Indian mobile series
//   coordinates        - a decimal pair
//   address            - house/plot/flat forms
//
// Names and places are handled separately, from caller-supplied values.
// ---------------------------------------------------------------------------

const DETECTORS = Object.freeze([
  {
    key: 'credential',
    placeholder: REDACTION_PLACEHOLDERS.CREDENTIAL,
    // An Authorization value, a provider key, an explicit key=value secret, or
    // a long hex run of the kind a session token or a digest takes.
    pattern:
      /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}|\bsk-[A-Za-z0-9_-]{8,}|\b(?:api[\s_-]?key|secret|password|passwd|pwd|token|auth)\b\s*(?:is|=|:)\s*\S+|\b[0-9a-f]{32,}\b/gi,
  },
  {
    key: 'email',
    placeholder: REDACTION_PLACEHOLDERS.EMAIL,
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g,
  },
  {
    key: 'phone',
    placeholder: REDACTION_PLACEHOLDERS.PHONE,
    // A NUMBER CARRYING AN EXPLICIT COUNTRY CODE OR TRUNK PREFIX, and it MUST
    // run before the government-id detector.
    //
    // WHY, because this was a real defect caught by the suite: "+91" followed
    // by a ten-digit mobile is TWELVE DIGITS, which is exactly an Aadhaar's
    // shape. With the id rule first, "+919876543210" came out as
    // "+[GOVT_ID]" - still redacted, so no number leaked, but labelled as a
    // government identifier when it was a telephone number. A placeholder
    // that misdescribes what was removed misleads the reviewer the trace
    // exists to inform, so the more specific pattern claims it first.
    pattern:
      /(?:\+|00)\s?91[\s-]?[6-9]\d{4}[\s-]?\d{5}(?![\d-])|(?<![\d-])0[6-9]\d{4}[\s-]?\d{5}(?![\d-])/g,
  },
  {
    key: 'govtId',
    placeholder: REDACTION_PLACEHOLDERS.GOVT_ID,
    // Aadhaar: twelve digits, optionally grouped 4-4-4. PAN: five letters,
    // four digits, one letter. This still precedes the BARE phone rule below,
    // so a twelve-digit id is never mistaken for a ten-digit number.
    pattern: /(?<![\d-])\d{4}[\s-]?\d{4}[\s-]?\d{4}(?![\d-])|\b[A-Z]{5}\d{4}[A-Z]\b/g,
  },
  {
    key: 'phone',
    placeholder: REDACTION_PLACEHOLDERS.PHONE,
    // A bare Indian mobile: series 6-9, ten digits, with an optional single
    // separator in the middle. The lookarounds stop it claiming part of a
    // longer digit run - a ticket number, an amount, an id already handled.
    pattern: /(?<![\d\-+])[6-9]\d{4}[\s-]?\d{5}(?![\d-])/g,
  },
  {
    key: 'gps',
    placeholder: REDACTION_PLACEHOLDERS.GPS,
    // A coordinate PAIR, or a labelled single value. A lone decimal is not
    // matched: it is far more often a rupee amount or a measurement, and
    // redacting those would make a trace unreadable for no privacy gain.
    pattern:
      /(?<![\d.])[-+]?\d{1,3}\.\d{4,}\s*[,;]\s*[-+]?\d{1,3}\.\d{4,}(?![\d.])|\b(?:lat|latitude|lng|long|longitude)\b\s*[:=]?\s*[-+]?\d{1,3}\.\d+/gi,
  },
  {
    key: 'address',
    placeholder: REDACTION_PLACEHOLDERS.ADDRESS,
    pattern:
      /\b(?:house|flat|plot|door|survey|khasra)\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Za-z]?[\d][\w/-]*|\bh\.?\s?no\.?\s*[:#-]?\s*[A-Za-z]?[\d][\w/-]*/gi,
  },
])

/** Patterns re-run after substitution. If one still fires, the text is refused. */
const RESIDUAL_CHECKS = Object.freeze(
  DETECTORS.filter((d) => d.key !== 'address').map((d) => ({ key: d.key, pattern: d.pattern })),
)

/** Escape a caller-supplied literal so it cannot act as a pattern. */
function escapeLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Caller-supplied literals, longest first.
 *
 * LONGEST FIRST MATTERS: replacing "Rahul" before "Rahul Sharma" would leave
 * "[PERSON] Sharma" on the page, which is most of a name.
 *
 * Values shorter than three characters are DROPPED, not matched. A two-letter
 * name would turn every "to", "of" and "an" containing it into a placeholder
 * and destroy the sentence without protecting anybody.
 */
function literalList(values) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  const out = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed.length < 3) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(trimmed)
  }
  return out.sort((a, b) => b.length - a.length)
}

/** Replace each supplied literal, whole-word, case-insensitively. */
function replaceLiterals(text, values, placeholder) {
  let out = text
  let count = 0
  for (const value of literalList(values)) {
    // Word boundaries only where the literal's own edges are word characters,
    // so a name with a dot or a hyphen still matches.
    const left = /^\w/.test(value) ? '\\b' : ''
    const right = /\w$/.test(value) ? '\\b' : ''
    const pattern = new RegExp(`${left}${escapeLiteral(value)}${right}`, 'gi')
    out = out.replace(pattern, () => {
      count += 1
      return placeholder
    })
  }
  return { text: out, count }
}

/**
 * Redact one piece of text.
 *
 * NOTHING HERE DECIDES WHETHER TO EMIT. It transforms and reports. The caller
 * - safeContent() below, and the policy module in batch 4B - decides.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {string[]} [options.knownIdentifiers]  names the caller already knows
 * @param {string[]} [options.knownLocations]    place names the caller knows
 * @returns {{
 *   ok: boolean, text: string, counts: object, residual: string[], overLength: boolean
 * }}
 *   `ok` means nothing recognisable survived. It does NOT mean "safe" - see
 *   the module header on names. `text` is '' on every refusal, including an
 *   over-length one, so NO CALLER CAN OBTAIN A PARTIAL STRING from here.
 */
export function redactContent(text, options = {}) {
  const empty = { ok: false, text: '', counts: {}, residual: [], overLength: false }
  if (typeof text !== 'string') return empty

  let working = normaliseForScan(text)
  if (working.trim() === '') return empty

  // THE CEILING IS CHECKED FIRST, AND IT REFUSES THE WHOLE STRING.
  //
  // Measured on the NORMALISED text, because that is what would have been
  // emitted. Checked before any substitution for two reasons: there is no
  // point redacting something that cannot be emitted, and - more importantly
  // - nothing downstream ever holds a prefix of an over-long string, so no
  // later edit can accidentally start returning one.
  if (working.length > MAX_CONTENT_CHARS) {
    return { ok: false, text: '', counts: {}, residual: ['length'], overLength: true }
  }

  const counts = {}
  for (const detector of DETECTORS) {
    working = working.replace(detector.pattern, () => {
      counts[detector.key] = (counts[detector.key] ?? 0) + 1
      return detector.placeholder
    })
  }

  const person = replaceLiterals(working, options.knownIdentifiers, REDACTION_PLACEHOLDERS.PERSON)
  working = person.text
  if (person.count > 0) counts.person = person.count

  const place = replaceLiterals(working, options.knownLocations, REDACTION_PLACEHOLDERS.LOCATION)
  working = place.text
  if (place.count > 0) counts.location = place.count

  // Collapse the runs of blank space substitution can leave behind, so the
  // emitted sentence reads as a sentence.
  working = working.replace(/[ \t]{2,}/g, ' ').trim()

  // THE SECOND PASS. A pattern that still fires means the first pass did not
  // finish its job - overlapping matches, an unusual separator - and the only
  // safe reading of that is "do not emit this".
  const residual = []
  for (const check of RESIDUAL_CHECKS) {
    check.pattern.lastIndex = 0
    if (check.pattern.test(working)) residual.push(check.key)
    check.pattern.lastIndex = 0
  }

  return { ok: residual.length === 0, text: working, counts, residual, overLength: false }
}

/**
 * Read the final answer out of a model result.
 *
 * THE WHOLE POINT IS WHAT IT REFUSES. A provider response is an object with a
 * final string somewhere in it and, increasingly often, the model's reasoning
 * beside it. Serialising the object would export the reasoning; reading a
 * named field cannot.
 *
 * A PLAIN STRING IS ACCEPTED, because the two real call sites in llm.js have
 * already extracted one by the time a trace is written.
 *
 * @returns {{ok: boolean, text: string, field: string|null, reason: string|null}}
 */
export function extractFinalText(response, options = {}) {
  const allowed = Array.isArray(options.allowedFields) ? options.allowedFields : APPROVED_RESPONSE_FIELDS

  if (typeof response === 'string') {
    return response.trim() === ''
      ? { ok: false, text: '', field: null, reason: 'empty' }
      : { ok: true, text: response, field: null, reason: null }
  }
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return { ok: false, text: '', field: null, reason: 'not-an-object' }
  }

  for (const field of allowed) {
    const value = response[field]
    if (typeof value === 'string' && value.trim() !== '') {
      return { ok: true, text: value, field, reason: null }
    }
  }
  // No approved field carried a string. Whatever else the object holds -
  // reasoning, tool calls, the raw envelope - is not looked at.
  return { ok: false, text: '', field: null, reason: 'no-approved-field' }
}

/**
 * The gate. Decide whether a piece of text may leave the process, and return
 * the exact string that may leave.
 *
 * THE DEFAULT IS REFUSAL. `identifierSetClosed` defaults to false, so a caller
 * that does not think about names gets CONTENT_REDACTION_FAILED and no text.
 * Asserting it true is a claim that every person who could be named in this
 * text is already listed in `knownIdentifiers` - which is true of a synthetic
 * fixture we wrote and false of anything a citizen typed.
 *
 * `approved` is the policy switch batch 4B supplies from configuration. It is
 * separate from name safety on purpose: one is "are we allowed to capture
 * here at all", the other is "could this particular string be made safe".
 *
 * @returns {{
 *   status: string, content: string|null, counts: object,
 *   residual: string[], overLength: boolean
 * }}
 *   `content` is a string ONLY when status is CAPTURED. It is null otherwise,
 *   so a caller cannot read text out of a refusal by mistake - and there is
 *   no branch anywhere that returns a PREFIX of a refused string.
 */
export function safeContent(text, options = {}) {
  const refuse = (status, extra = {}) => ({
    status,
    content: null,
    counts: {},
    residual: [],
    overLength: false,
    ...extra,
  })

  if (options.approved !== true) return refuse(CONTENT_STATUS.NOT_APPROVED)
  if (typeof text !== 'string' || text.trim() === '') return refuse(CONTENT_STATUS.EMPTY)

  const result = redactContent(text, options)

  // OVER-LENGTH IS A FAILURE, NOT AN EMPTINESS, and the order matters.
  //
  // redactContent reports an over-long string as text: '' so that no prefix
  // exists anywhere. Checked before the empty branch below, that '' would
  // otherwise be reported as CONTENT_EMPTY - which would tell a reviewer
  // "there was nothing to capture" about a message that was in fact too large
  // to validate. The two are different facts and are kept apart.
  if (result.overLength) {
    return refuse(CONTENT_STATUS.REDACTION_FAILED, { residual: result.residual, overLength: true })
  }

  if (result.text === '') return refuse(CONTENT_STATUS.EMPTY)

  // NAME SAFETY IS ASSERTED, NEVER DETECTED - see the module header. Without
  // the assertion this refuses, however clean the text looks, because "looks
  // clean" is exactly what an undetected name looks like.
  if (options.identifierSetClosed !== true) {
    return refuse(CONTENT_STATUS.REDACTION_FAILED, {
      counts: result.counts,
      residual: result.residual,
    })
  }

  if (!result.ok) {
    return refuse(CONTENT_STATUS.REDACTION_FAILED, {
      counts: result.counts,
      residual: result.residual,
    })
  }

  return {
    status: CONTENT_STATUS.CAPTURED,
    content: result.text,
    counts: result.counts,
    residual: [],
    overLength: false,
  }
}

/**
 * The same gate for a model result rather than a bare string.
 *
 * Extraction first, redaction second, and the two failures are reported
 * differently: a response with no approved field is EMPTY (there was nothing
 * to capture), not REDACTION_FAILED (something unsafe was found).
 */
export function safeFinalOutput(response, options = {}) {
  if (options.approved !== true) {
    return { status: CONTENT_STATUS.NOT_APPROVED, content: null, counts: {}, residual: [], overLength: false }
  }
  const extracted = extractFinalText(response, options)
  if (!extracted.ok) {
    return { status: CONTENT_STATUS.EMPTY, content: null, counts: {}, residual: [], overLength: false }
  }
  return safeContent(extracted.text, options)
}
