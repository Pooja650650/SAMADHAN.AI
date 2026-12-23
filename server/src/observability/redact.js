// ---------------------------------------------------------------------------
// The privacy boundary for external tracing.
//
// Everything that leaves this process for Langfuse passes through here first.
// Nothing else in the observability layer is allowed to build an attribute by
// hand, because a single forgotten field is a privacy incident, not a bug.
//
// STRICT ALLOWLIST, NOT A BLOCKLIST.
//
// A blocklist answers "which fields must I strip?", so a field nobody thought
// about is exported by default. An allowlist answers "which fields may I
// send?", so an unknown field is dropped by default. That is the same
// fail-safe stance the category resolver took in Step 12C: safety must come
// from what the code does by default, not from every caller remembering.
//
// WHAT MAY NEVER LEAVE, under any key name:
//   complaint title, description or any free text        citizen name
//   e-mail, phone                                        street/locality/address
//   the LLM prompt or its response                       officer identity
//   model chain-of-thought or reasoning                  raw error messages
//   raw request or response payloads
//
// None of those appear in ATTRIBUTE_RULES below, so none of them can be
// exported, whatever a caller passes.
//
// THE DECISION-EVENT ATTRIBUTES DO NOT RELAX ANY OF THAT.
//
// The agent-handoff and policy-decision attributes added for the mandatory
// Chain-of-Thought requirement are codes from frozen vocabularies declared in
// observability/decisionEvents.js, plus two identifier lists in which every
// entry is a one-letter KIND MARKER followed by digits - `c12,c48` for chunks,
// `d3,d4` for documents - separated by commas and bounded at sixteen.
//
// The marker is a privacy control, not a label. An earlier draft of those two
// attributes admitted a bare run of digits, and the adversarial suite caught
// it immediately: `9876543210` is a valid digit string and also a mobile
// number, as an Aadhaar, account or card number would be. Requiring a leading
// letter refuses all of them without having to recognise any of them, which is
// the same defence MODEL_NAME_PATTERN below already applies for exactly the
// same reason.
//
// In particular `decisionRationale` is a FIXED CODE per rule id - it is not a
// sentence, it is not assembled at a call site, and it interpolates nothing.
// "model chain-of-thought or reasoning" remains on the never-leaves list above
// and still has no entry here: what those attributes describe is the SYSTEM's
// decision path, recorded by the system from values policy already validated,
// not anything the model said to itself.
//
// This module is pure: no I/O, no network, no database, and it never mutates
// the object it is given.
// ---------------------------------------------------------------------------

import { PRIORITY_VALUES } from '../constants.js'
import { MATCHED_ON } from '../policy/categoryResolver.js'
import { ESCALATION_LEVELS } from '../policy/escalationClock.js'
import { ACTIONS, ACTORS, DECISION_VALUES, RULE_IDS } from '../policy/rules.js'
import {
  AGENTS,
  AUTO_RESOLUTION_OUTCOMES,
  CONFIDENCE_SOURCES,
  DECISION_RATIONALE_CODES,
  PIPELINE_STAGES,
  PROPOSAL_OUTCOME_VALUES,
  PROPOSAL_REASON_VALUES,
  RETRIEVAL_MODES,
  RETRIEVED_IDS_MAX_LENGTH,
  RETRIEVED_IDS_PATTERN,
} from './decisionEvents.js'

/**
 * Error categories. A provider's raw message can quote the prompt back at us,
 * so the message itself is never exported - only one of these fixed labels.
 */
export const ERROR_CATEGORIES = Object.freeze([
  'TIMEOUT',
  'NETWORK',
  'HTTP_ERROR',
  'INVALID_RESPONSE',
  'AUTH',
  'UNKNOWN',
])

/**
 * Key segments Langfuse silently drops on ingest to prevent prototype
 * pollution. Rejected here too, so a malformed key is visibly refused rather
 * than vanishing server-side.
 */
const FORBIDDEN_KEY_SEGMENTS = Object.freeze(['__proto__', 'constructor', 'prototype'])

/**
 * A model name must START with a letter and contain no whitespace.
 *
 * The leading-letter rule is what stops a bare number - a phone number, an
 * Aadhaar number, an account number - from being accepted here because it
 * happens to be short and punctuation-free.
 */
const MODEL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._:/-]{0,63}$/

/**
 * Prefixes used by common credential formats. A misconfigured deployment that
 * put a key where a model name belongs must not have that key exported, so the
 * value is refused even though it would otherwise match the pattern above.
 */
const SECRET_LIKE_PREFIX = /^(sk|pk|rk|api|key|token|bearer|secret|ghp|gho|ghs|xox)[-_]/i

const str = (pattern, maxLength) => ({
  kind: 'string',
  check: (v) => typeof v === 'string' && v.length > 0 && v.length <= maxLength && pattern.test(v),
})
const enumOf = (values) => ({
  kind: 'enum',
  check: (v) => typeof v === 'string' && values.includes(v),
})
const int = (min, max) => ({
  kind: 'int',
  check: (v) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max,
})
const bool = () => ({ kind: 'bool', check: (v) => typeof v === 'boolean' })

/**
 * THE ALLOWLIST. One entry per attribute that may be exported.
 *
 * Every entry is an identifier, an enumerated policy outcome, a boolean flag
 * or a number. There is deliberately no free-text entry of any kind: if an
 * attribute cannot be expressed as a code or a number, it does not belong in
 * an external trace.
 *
 * `identitySensitive` marks values that could help re-identify a complainant.
 * They are dropped entirely when identity hiding is in force.
 */
const ATTRIBUTE_RULES = Object.freeze({
  // --- identifiers --------------------------------------------------------
  // A reference number is not inherently safe to publish: it is the handle a
  // citizen uses for their own case. It is exported only to correlate a trace
  // with an audit row, and never when identity hiding applies.
  grievanceId: { ...str(/^GRV-[A-Za-z0-9-]{1,40}$/, 48), identitySensitive: true },

  // --- official policy data (codes only, never names) ---------------------
  categoryId: str(/^C\d{3}$/, 8),
  departmentId: str(/^D\d{3}$/, 8),
  categoryMatchedOn: enumOf(Object.values(MATCHED_ON)),

  // --- policy gate outcome ------------------------------------------------
  decision: enumOf(DECISION_VALUES),
  ruleId: enumOf(RULE_IDS),
  requestedAction: enumOf(ACTIONS),
  actor: enumOf(ACTORS),
  requiresHumanReview: bool(),
  anonymiseIdentity: bool(),

  // --- automated-resolution proposal (M2-T1) ------------------------------
  // Codes from a closed vocabulary, never free text and never the draft. The
  // proposed resolution itself is citizen-facing prose about one person's
  // case; it is stored for an officer and is not an observability value, so
  // there is deliberately no attribute here through which it could travel.
  proposalOutcome: enumOf(PROPOSAL_OUTCOME_VALUES),
  proposalReason: enumOf(PROPOSAL_REASON_VALUES),
  proposalOffered: bool(),

  // --- provenance ---------------------------------------------------------
  observeOnly: bool(),
  enforceable: bool(),
  lookupsReady: bool(),
  confidenceRejected: bool(),
  priorityRecognised: bool(),

  // --- numbers ------------------------------------------------------------
  confidence: int(0, 100),
  slaDays: int(0, 3650),
  slaHours: int(0, 87_600),

  // --- SLA / escalation ---------------------------------------------------
  priority: enumOf(PRIORITY_VALUES),
  slaSource: str(/^[A-Z_]{1,40}$/, 40),
  slaAssessable: bool(),
  escalationLevel: enumOf(Object.values(ESCALATION_LEVELS)),
  escalationReason: str(/^[A-Z_]{1,40}$/, 40),
  shouldEscalate: bool(),

  // --- model / classification --------------------------------------------
  // The model NAME only. Never the prompt, never the response.
  //
  // Two guards, both found necessary by an adversarial test: the pattern
  // refuses a bare number such as a phone number, and the prefix check refuses
  // anything shaped like a credential if one is ever misconfigured into this
  // field.
  model: {
    kind: 'string',
    check: (v) =>
      typeof v === 'string' && MODEL_NAME_PATTERN.test(v) && !SECRET_LIKE_PREFIX.test(v),
  },
  classificationSource: enumOf(['llm', 'rules']),
  promptTokens: int(0, 10_000_000),
  completionTokens: int(0, 10_000_000),
  totalTokens: int(0, 10_000_000),
  latencyMs: int(0, 86_400_000),

  // --- failures -----------------------------------------------------------
  errorCategory: enumOf(ERROR_CATEGORIES),
  httpStatus: int(100, 599),
  auditPersisted: bool(),

  // --- agent handoff and decision path ------------------------------------
  // What the problem statement demands a judge be able to reconstruct: who
  // called whom, at which stage, and why the gate answered as it did.
  //
  // Every one of these is an enum over a frozen vocabulary. A caller that
  // passes a sentence, a name or a model's reasoning passes something that is
  // not a member of the set, and it is dropped exactly like any other unknown
  // value - no special case, no escape hatch.
  agentCaller: enumOf(AGENTS),
  agentCallee: enumOf(AGENTS),
  pipelineStage: enumOf(PIPELINE_STAGES),
  decisionRationale: enumOf(DECISION_RATIONALE_CODES),
  autoResolutionOutcome: enumOf(AUTO_RESOLUTION_OUTCOMES),
  confidenceAvailable: bool(),
  confidenceSource: enumOf(CONFIDENCE_SOURCES),

  // --- retrieval provenance: IDENTIFIERS AND COUNTS, NEVER TEXT -----------
  // A chunk id is a row number. A chunk's text is some other citizen's
  // historical complaint, which is exactly what must not travel off-site.
  //
  // The two id lists are identitySensitive. Under identity hiding a reader
  // still learns that retrieval ran, in which mode, and over how many results
  // - but not WHICH past cases were consulted, since on a sensitive case that
  // set narrows the nature of the complaint. The same reasoning that drops
  // grievanceId applies, so the same flag is used.
  retrievalMode: enumOf(RETRIEVAL_MODES),
  retrievedCount: int(0, 1000),
  retrievedChunkIds: {
    ...str(RETRIEVED_IDS_PATTERN, RETRIEVED_IDS_MAX_LENGTH),
    identitySensitive: true,
  },
  retrievedDocumentIds: {
    ...str(RETRIEVED_IDS_PATTERN, RETRIEVED_IDS_MAX_LENGTH),
    identitySensitive: true,
  },
})

/** Attribute names that may be exported. Exposed for tests and review. */
export const ALLOWED_ATTRIBUTES = Object.freeze(Object.keys(ATTRIBUTE_RULES).sort())

/** Attributes dropped when identity hiding is in force. */
export const IDENTITY_SENSITIVE_ATTRIBUTES = Object.freeze(
  Object.entries(ATTRIBUTE_RULES)
    .filter(([, rule]) => rule.identitySensitive === true)
    .map(([key]) => key)
    .sort(),
)

function isSafeKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  return !FORBIDDEN_KEY_SEGMENTS.includes(key)
}

/**
 * Reduce an arbitrary object to the attributes that may be exported.
 *
 * @param {object} input            candidate attributes; may contain anything
 * @param {object} [options]
 * @param {boolean} [options.identityHidden]  drop identity-sensitive values
 * @returns {Readonly<object>} a NEW frozen object; `input` is never modified
 */
export function redactAttributes(input, options = {}) {
  const identityHidden = options.identityHidden === true
  const safe = {}

  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return Object.freeze(safe)
  }

  // Object.keys reads own enumerable keys only, so inherited members cannot
  // enter the loop; Object.hasOwn then guards the rule lookup itself, exactly
  // as repository.js does for its column allowlist.
  for (const key of Object.keys(input)) {
    if (!isSafeKey(key)) continue
    if (!Object.hasOwn(ATTRIBUTE_RULES, key)) continue // unknown -> dropped

    const rule = ATTRIBUTE_RULES[key]
    if (identityHidden && rule.identitySensitive === true) continue

    const value = input[key]
    if (!rule.check(value)) continue // wrong type or out of range -> dropped

    safe[key] = value
  }

  return Object.freeze(safe)
}

/**
 * Classify a thrown error into a fixed label.
 *
 * The message is deliberately discarded. A provider error can echo the request
 * body - which holds the citizen's complaint - so exporting it would leak the
 * exact text this module exists to protect.
 */
export function classifyError(error) {
  if (error === null || error === undefined) return 'UNKNOWN'

  const name = typeof error.name === 'string' ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') return 'TIMEOUT'
  if (name === 'TypeError') return 'NETWORK'

  const status = Number(error.status ?? error.statusCode)
  if (Number.isInteger(status)) {
    if (status === 401 || status === 403) return 'AUTH'
    if (status >= 400) return 'HTTP_ERROR'
  }

  if (error instanceof SyntaxError) return 'INVALID_RESPONSE'
  return 'UNKNOWN'
}

/**
 * Map an HTTP status to an error category, without reading the response body.
 */
export function classifyHttpStatus(status) {
  if (!Number.isInteger(status)) return 'UNKNOWN'
  if (status === 401 || status === 403) return 'AUTH'
  if (status >= 400) return 'HTTP_ERROR'
  return 'UNKNOWN'
}

/**
 * Read provider-reported token usage.
 *
 * Returns an empty object when the provider sent nothing usable. A missing
 * count stays missing: an invented zero would read as "this call used no
 * tokens", which is a different and false claim.
 */
export function readTokenUsage(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return {}

  const read = (value) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

  const prompt = read(usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens)
  const completion = read(usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens)
  const total = read(usage.total_tokens ?? usage.totalTokens)

  const out = {}
  if (prompt !== undefined) out.promptTokens = prompt
  if (completion !== undefined) out.completionTokens = completion
  if (total !== undefined) out.totalTokens = total
  else if (prompt !== undefined && completion !== undefined) out.totalTokens = prompt + completion

  return out
}
