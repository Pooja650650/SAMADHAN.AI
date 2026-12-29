// ---------------------------------------------------------------------------
// Policy vocabulary: actors, actions, decisions, rule identifiers, the
// actor/action authorization matrix and the recipient-verification allowlist.
//
// This module holds no logic beyond lookups so that the vocabulary can be
// imported by the gate, by the audit builder and by tests without pulling in
// an evaluation engine.
//
// SCOPE WARNING. The actor/action matrix is NOT authentication and NOT
// authorization. It reasons about an actor LABEL supplied by the caller. It
// cannot verify a session, a role or a user id, and a caller that lies about
// `actor` defeats it entirely. Route-level requireAuth / requireAdmin remain
// mandatory. This matrix is defence in depth behind them, never a substitute.
// ---------------------------------------------------------------------------

/** Actors the gate will evaluate. Anything else is rejected at rule G2. */
export const ACTORS = Object.freeze(['AI_SYSTEM', 'HUMAN_OFFICER', 'CITIZEN'])

/** Actions the gate will evaluate. Anything else is rejected at rule G1. */
export const ACTIONS = Object.freeze([
  'CLASSIFY',
  'ROUTE',
  'SUGGEST_DUPLICATE',
  'MERGE_DUPLICATE',
  'NOTIFY',
  'ESCALATE',
  'AUTO_RESOLVE',
])

// Audit-only sentinels. A blocked request must still be auditable, but its
// original actor/action strings are untrusted and must never be stored. These
// two fixed constants stand in for them.
//
// They are deliberately ABSENT from ACTORS and ACTIONS, so a caller that
// submits the literal string 'UNKNOWN_ACTOR' is rejected at G2 exactly like
// any other unrecognised actor. Naming a sentinel grants nothing.
export const UNKNOWN_ACTOR = 'UNKNOWN_ACTOR'
export const UNKNOWN_ACTION = 'UNKNOWN_ACTION'

export const AUDIT_ACTORS = Object.freeze([...ACTORS, UNKNOWN_ACTOR])
export const AUDIT_ACTIONS = Object.freeze([...ACTIONS, UNKNOWN_ACTION])

/**
 * Gate decisions.
 *
 * There is deliberately no REJECT. The gate never rejects a grievance; the
 * worst it does is refuse to let an automated action proceed. Rejecting a
 * citizen's complaint is not an outcome this system is allowed to produce.
 */
export const DECISIONS = Object.freeze({
  ALLOW: 'ALLOW',
  HUMAN_REVIEW: 'HUMAN_REVIEW',
  BLOCK: 'BLOCK',
})

export const DECISION_VALUES = Object.freeze(Object.values(DECISIONS))

/** Every rule identifier the gate can return. Ordered by precedence. */
export const RULE_IDS = Object.freeze([
  'G1', // unrecognised action                      -> BLOCK
  'G2', // unrecognised actor                       -> BLOCK
  'A1', // actor not permitted to perform action    -> BLOCK
  'A2', // actor permitted only with human review   -> HUMAN_REVIEW
  'G3', // policy record malformed or mismatched    -> HUMAN_REVIEW
  'P5', // duplicate merge, unconditionally         -> HUMAN_REVIEW
  'G4a', // unknown category + ESCALATE             -> ALLOW (sole exception)
  'G4c', // unknown category, any other action      -> HUMAN_REVIEW
  'G5a', // notify without verified recipient       -> HUMAN_REVIEW
  'G5b', // notify with untrusted verification      -> HUMAN_REVIEW
  'P1', // auto-resolve on a sensitive category     -> BLOCK
  'P2', // auto-resolve not permitted for category  -> BLOCK
  'G6', // confidence missing or invalid            -> HUMAN_REVIEW
  'P4', // confidence below threshold               -> HUMAN_REVIEW
  'G8', // default                                  -> ALLOW
])

/**
 * Permanently retired rule identifiers. These must never be returned and never
 * be reused for a different meaning.
 *
 * G4b once allowed "unknown category + NOTIFY with a verified recipient" to
 * proceed. That conflated two unrelated guarantees: recipient verification
 * establishes WHO receives a message, not whether the unresolved category's
 * privacy requirements permit sending it. Unknown categories now fail closed
 * for every action except ESCALATE.
 */
export const RETIRED_RULE_IDS = Object.freeze(['G4b'])

/**
 * The only provenances that count as recipient verification.
 *
 * TRUST BOUNDARY. The gate cannot verify a recipient. `recipientVerified` is an
 * ASSERTION made by the caller, and the gate's only defences are strictness
 * (the boolean true, nothing else) and auditability (the asserted source is
 * recorded). Verification must be performed server-side, in process, against
 * the system of record.
 */
export const TRUSTED_RECIPIENT_SOURCES = Object.freeze([
  'SERVER_RECIPIENT_DIRECTORY', // resolved from the stored grievance record
  'SERVER_SESSION', // resolved from an authenticated server-side session
])

/**
 * Named for documentation and for tests. These are never acceptable, and
 * neither is any other value outside TRUSTED_RECIPIENT_SOURCES: the allowlist
 * is what enforces the boundary, not this list.
 */
export const UNTRUSTED_RECIPIENT_SOURCES = Object.freeze([
  'REQUEST_BODY', // citizen-supplied request fields
  'CITIZEN_SUPPLIED',
  'LLM', // model output, including normalizeDraft() in routes/chat.js
  'WEBHOOK', // external, untrusted payloads
])

/** Outcomes of the actor/action matrix. */
export const AUTHORIZATION = Object.freeze({
  POLICY: 'POLICY', // permitted; the policy rules decide the outcome
  HUMAN_REVIEW: 'HUMAN_REVIEW', // permitted only with an officer decision
  BLOCK: 'BLOCK', // never permitted for this actor
})

/**
 * Actor/action authorization. Evaluated BEFORE any category policy, so a
 * recognised action name can never by itself produce an ALLOW.
 *
 * Two entries need justification:
 *
 *   HUMAN_OFFICER + AUTO_RESOLVE -> BLOCK.
 *     An officer closing a case is a manual resolution through the existing
 *     authorised route, not agentic auto-resolution. Blocking it here stops the
 *     gate from ever being used to rubber-stamp an officer's closure as
 *     policy-approved.
 *
 *   CITIZEN + ESCALATE -> HUMAN_REVIEW.
 *     Asking for an escalation is a legitimate citizen action, but a citizen
 *     must not be able to raise the priority of their own case automatically.
 */
export const ACTOR_ACTION_MATRIX = Object.freeze({
  AI_SYSTEM: Object.freeze({
    CLASSIFY: AUTHORIZATION.POLICY,
    ROUTE: AUTHORIZATION.POLICY,
    SUGGEST_DUPLICATE: AUTHORIZATION.POLICY,
    MERGE_DUPLICATE: AUTHORIZATION.POLICY, // then stopped unconditionally by P5
    NOTIFY: AUTHORIZATION.POLICY,
    ESCALATE: AUTHORIZATION.POLICY,
    AUTO_RESOLVE: AUTHORIZATION.POLICY,
  }),
  HUMAN_OFFICER: Object.freeze({
    CLASSIFY: AUTHORIZATION.POLICY,
    ROUTE: AUTHORIZATION.POLICY,
    SUGGEST_DUPLICATE: AUTHORIZATION.POLICY,
    MERGE_DUPLICATE: AUTHORIZATION.POLICY, // then stopped unconditionally by P5
    NOTIFY: AUTHORIZATION.POLICY,
    ESCALATE: AUTHORIZATION.POLICY,
    AUTO_RESOLVE: AUTHORIZATION.BLOCK,
  }),
  CITIZEN: Object.freeze({
    CLASSIFY: AUTHORIZATION.BLOCK,
    ROUTE: AUTHORIZATION.BLOCK,
    SUGGEST_DUPLICATE: AUTHORIZATION.BLOCK,
    MERGE_DUPLICATE: AUTHORIZATION.BLOCK,
    NOTIFY: AUTHORIZATION.BLOCK,
    ESCALATE: AUTHORIZATION.HUMAN_REVIEW,
    AUTO_RESOLVE: AUTHORIZATION.BLOCK,
  }),
})

/** Actions that may never proceed automatically, whoever asks. */
export const ALWAYS_HUMAN_REVIEW_ACTIONS = Object.freeze(['MERGE_DUPLICATE'])

export function isActor(value) {
  return typeof value === 'string' && ACTORS.includes(value)
}

export function isAction(value) {
  return typeof value === 'string' && ACTIONS.includes(value)
}

export function isRuleId(value) {
  return typeof value === 'string' && RULE_IDS.includes(value)
}

export function isTrustedRecipientSource(value) {
  return typeof value === 'string' && TRUSTED_RECIPIENT_SOURCES.includes(value)
}

/**
 * Authorization for an actor/action pair.
 * Returns AUTHORIZATION.BLOCK for anything unrecognised — fail closed.
 */
export function authorizationFor(actor, action) {
  if (!isActor(actor) || !isAction(action)) return AUTHORIZATION.BLOCK
  return ACTOR_ACTION_MATRIX[actor][action] ?? AUTHORIZATION.BLOCK
}
