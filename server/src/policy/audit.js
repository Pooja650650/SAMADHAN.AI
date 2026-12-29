// ---------------------------------------------------------------------------
// Audit record construction.
//
// Guide section 4.8 requires every automated decision to record who acted,
// when, what was decided and why. This module builds that record and is the
// ONLY place allowed to decide what a record may contain.
//
// TWO DESIGN RULES
//
// 1. The caller cannot supply narrative text. `summary` is not an input; it is
//    rendered from an internal template keyed by ruleId. Only two values are
//    ever interpolated (categoryId and confidence) and both are validated
//    first. A caller-supplied summary is dropped like any other unknown key.
//
// 2. Every field is validated independently against its own contract. Nothing
//    is trusted because a neighbouring field happened to be valid.
//
// FAILURE POLICY
//   Mandatory field invalid -> throw AuditValidationError.
//     The caller MUST abort the protected action. A record that misstates who
//     did what to which case is more dangerous than a loud failure.
//   Optional field invalid  -> the field becomes null and its NAME is listed
//     in droppedFields. A malformed trace id must never destroy an audit trail.
//
// Error messages name the FIELD and never the VALUE: an injected payload must
// not reach a log by way of an exception message.
//
// WHAT THIS DOES NOT DO
//   The format validators bound personal data to short, identifier-shaped
//   tokens. They do not DETECT personal data. A crafted 64-character string
//   such as 'block-C-near-the-clinic' satisfies the recordId pattern. Semantic
//   PII detection is out of scope.
// ---------------------------------------------------------------------------

import {
  DECISION_VALUES,
  DECISIONS,
  RETIRED_RULE_IDS,
  UNKNOWN_ACTION,
  UNKNOWN_ACTOR,
  isAction,
  isActor,
  isRuleId,
  isTrustedRecipientSource,
} from './rules.js'

export class AuditValidationError extends Error {
  /**
   * @param {string} field  the offending field name
   * @param {string} reason a FIXED internal description, never a caller value
   */
  constructor(field, reason) {
    super(`Audit field "${field}" is invalid: ${reason}`)
    this.name = 'AuditValidationError'
    this.field = field
  }
}

export const MAX_SUMMARY_LENGTH = 200

const MANDATORY_INPUT_KEYS = Object.freeze([
  'actor',
  'at',
  'action',
  'decision',
  'ruleId',
  'requiresHumanReview',
  'anonymiseIdentity',
])

const OPTIONAL_INPUT_KEYS = Object.freeze([
  'agent',
  'model',
  'confidence',
  'categoryId',
  'recordId',
  'traceId',
  'recipientVerifiedAsserted',
  'recipientVerificationSource',
])

const KNOWN_INPUT_KEYS = Object.freeze([...MANDATORY_INPUT_KEYS, ...OPTIONAL_INPUT_KEYS])

// Rejected outright rather than dropped: their presence signals an attempt to
// reach the prototype chain, which is worth failing loudly over.
const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype'])

// Every pattern excludes '@' (e-mail), '+', space and parentheses (telephone)
// and ',' (coordinate pairs), and caps length so free text cannot fit.
const AGENT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
// Must contain a letter, so a bare coordinate component such as '28.6139'
// cannot pass as a model name.
const MODEL_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9._:-]{1,64}$/
const CATEGORY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const IDENTIFIER_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/

/**
 * Summaries, one per rule id. Plain sentences, no caller input.
 * `c.categoryId` is a validated id or the literal 'unknown';
 * `c.confidence` is a validated number or the literal 'unavailable'.
 */
const SUMMARY_TEMPLATES = Object.freeze({
  G1: () => 'Blocked: the requested action was not recognised.',
  G2: () => 'Blocked: the requesting actor was not recognised.',
  A1: () => 'Blocked: this actor is not permitted to perform this action.',
  A2: () =>
    'Sent for human review: a citizen-requested escalation requires an officer decision.',
  G3: () =>
    'Sent for human review: the category policy record was malformed or did not match the category.',
  P5: () =>
    'Sent for human review: merging duplicates always requires human confirmation. No records were merged.',
  G4a: () =>
    'Escalation allowed without category policy as a documented safety exception. No case was closed.',
  G4c: () => 'Sent for human review: the category could not be resolved.',
  G5a: () =>
    'Sent for human review: the notification recipient was not verified server-side.',
  G5b: () =>
    'Sent for human review: the recipient verification came from an untrusted source.',
  P1: (c) => `Automated resolution blocked: category ${c.categoryId} is marked sensitive.`,
  P2: (c) =>
    `Automated resolution blocked: category ${c.categoryId} does not permit automated resolution.`,
  G6: () => 'Sent for human review: the confidence score was missing or invalid.',
  P4: (c) =>
    `Sent for human review: confidence ${c.confidence} is below the configured threshold.`,
  G8: () => 'Allowed: no policy rule required intervention.',
})

/**
 * Build an immutable audit record.
 *
 * @param {object} context
 * @returns {Readonly<object>} 18 keys, null prototype, frozen
 * @throws {AuditValidationError} on any invalid mandatory field
 */
export function buildAuditRecord(context) {
  if (!isPlainObject(context)) {
    throw new AuditValidationError('context', 'must be a plain object')
  }
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(context, key)) {
      throw new AuditValidationError(key, 'is not an accepted field name')
    }
  }

  // ---- mandatory ---------------------------------------------------------
  const decision = requireEnum(context.decision, DECISION_VALUES, 'decision')
  const ruleId = requireRuleId(context.ruleId)

  // A blocked request must remain auditable, but its actor and action strings
  // are untrusted. Under this NARROW licence only — the record describes
  // exactly the failure that caused it — they are replaced by fixed sentinels.
  // The licence covers both fields under either rule id, because G1 precedes
  // G2 and a request can be unrecognised in both.
  const sentinelsLicensed = decision === DECISIONS.BLOCK && (ruleId === 'G1' || ruleId === 'G2')

  const actor = isActor(context.actor)
    ? context.actor
    : licensedOrThrow(sentinelsLicensed, UNKNOWN_ACTOR, 'actor', 'is not a recognised actor')

  const action = isAction(context.action)
    ? context.action
    : licensedOrThrow(sentinelsLicensed, UNKNOWN_ACTION, 'action', 'is not a recognised action')

  const at = normaliseTimestamp(context.at)
  const requiresHumanReview = requireBoolean(context.requiresHumanReview, 'requiresHumanReview')
  const anonymiseIdentity = requireBoolean(context.anonymiseIdentity, 'anonymiseIdentity')

  // ---- optional ----------------------------------------------------------
  const droppedFields = []
  const optional = (key, isValid) => {
    const value = context[key]
    if (value === undefined || value === null) return null
    if (isValid(value)) return value
    droppedFields.push(key)
    return null
  }

  const agent = optional('agent', (v) => typeof v === 'string' && AGENT_PATTERN.test(v))
  const model = optional('model', (v) => typeof v === 'string' && MODEL_PATTERN.test(v))
  const confidence = optional('confidence', isConfidence)
  const categoryId = optional(
    'categoryId',
    (v) => typeof v === 'string' && CATEGORY_ID_PATTERN.test(v),
  )
  const recordId = optional('recordId', (v) => typeof v === 'string' && IDENTIFIER_PATTERN.test(v))
  const traceId = optional('traceId', (v) => typeof v === 'string' && IDENTIFIER_PATTERN.test(v))
  const recipientVerifiedAsserted = optional(
    'recipientVerifiedAsserted',
    (v) => typeof v === 'boolean',
  )
  const recipientVerificationSource = optional(
    'recipientVerificationSource',
    isTrustedRecipientSource,
  )

  // Unknown keys are counted but NEVER named: a key name can itself be
  // personal data, as in { 'someone@example.com': 1 }.
  const unknownFieldCount = Object.keys(context).filter(
    (key) => !KNOWN_INPUT_KEYS.includes(key),
  ).length

  const summary = renderSummary(ruleId, { categoryId, confidence })

  const record = Object.assign(Object.create(null), {
    // mandatory
    actor,
    at,
    action,
    decision,
    ruleId,
    summary,
    requiresHumanReview,
    anonymiseIdentity,
    droppedFields: Object.freeze([...new Set(droppedFields)].sort()),
    unknownFieldCount,
    // optional
    agent,
    model,
    confidence,
    categoryId,
    recordId,
    traceId,
    recipientVerifiedAsserted,
    recipientVerificationSource,
  })

  return Object.freeze(record)
}

/** Exposed for tests and for callers that need the canonical field list. */
export const AUDIT_RECORD_KEYS = Object.freeze([
  'actor',
  'at',
  'action',
  'decision',
  'ruleId',
  'summary',
  'requiresHumanReview',
  'anonymiseIdentity',
  'droppedFields',
  'unknownFieldCount',
  'agent',
  'model',
  'confidence',
  'categoryId',
  'recordId',
  'traceId',
  'recipientVerifiedAsserted',
  'recipientVerificationSource',
])

// ---------------------------------------------------------------------------
// Field validators
// ---------------------------------------------------------------------------

/**
 * Accept both canonical forms and normalise to milliseconds.
 *
 * '2026-12-13T10:30:00Z' and '2026-12-13T10:30:00.000Z' are both valid input;
 * the stored value is always the millisecond form, so records sort correctly
 * as plain strings.
 *
 * The round-trip comparison is what rejects impossible calendar dates, and it
 * does so whether the host engine returns an invalid date for '2026-02-30' or
 * silently rolls it over to 2 March.
 */
function normaliseTimestamp(raw) {
  if (typeof raw !== 'string') {
    throw new AuditValidationError('at', 'must be an ISO-8601 UTC string')
  }
  if (!ISO_UTC_PATTERN.test(raw)) {
    throw new AuditValidationError('at', 'must match YYYY-MM-DDTHH:MM:SS[.mmm]Z')
  }
  const normalised = raw.includes('.') ? raw : raw.replace('Z', '.000Z')
  const parsed = new Date(normalised)
  if (!Number.isFinite(parsed.getTime())) {
    throw new AuditValidationError('at', 'is not a valid instant')
  }
  if (parsed.toISOString() !== normalised) {
    throw new AuditValidationError('at', 'is not a real calendar instant')
  }
  return normalised
}

function requireEnum(value, allowed, field) {
  if (typeof value === 'string' && allowed.includes(value)) return value
  throw new AuditValidationError(field, 'is not an accepted value')
}

function requireRuleId(value) {
  if (typeof value === 'string' && RETIRED_RULE_IDS.includes(value)) {
    throw new AuditValidationError('ruleId', 'names a retired rule')
  }
  if (!isRuleId(value)) {
    throw new AuditValidationError('ruleId', 'is not a known rule identifier')
  }
  return value
}

function requireBoolean(value, field) {
  if (typeof value === 'boolean') return value
  throw new AuditValidationError(field, 'must be a boolean')
}

function licensedOrThrow(licensed, sentinel, field, reason) {
  if (licensed) return sentinel
  throw new AuditValidationError(field, reason)
}

function isConfidence(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

function renderSummary(ruleId, { categoryId, confidence }) {
  const template = SUMMARY_TEMPLATES[ruleId]
  if (typeof template !== 'function') {
    // Unreachable while every RULE_IDS member has a template; a test enforces
    // that. Failing loudly beats emitting a record with no explanation.
    throw new AuditValidationError('summary', 'has no template for this rule')
  }
  const text = template({
    categoryId: categoryId ?? 'unknown',
    confidence: confidence ?? 'unavailable',
  })
  return text.slice(0, MAX_SUMMARY_LENGTH)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
