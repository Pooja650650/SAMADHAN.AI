// ---------------------------------------------------------------------------
// The policy gate.
//
// A pure function. It touches no database, performs no I/O, reads no
// environment and holds no state, so the same input always produces the same
// decision and the whole of it is testable in isolation.
//
// TWO INDEPENDENT OUTPUTS
//
//   decision             may this action proceed automatically, right now?
//   requiresHumanReview  must this case reach a person?
//
// They are computed by different mechanisms on purpose. `decision` comes from
// a first-match rule chain; `requiresHumanReview` and `anonymiseIdentity` come
// from formulas evaluated for EVERY input regardless of which rule matched.
// An earlier design folded the flags into the rule chain, which made the flags
// depend on which branch happened to match first — the same case could be
// flagged differently depending on the action taken on it.
//
// Invariant, asserted by the tests:
//     decision !== ALLOW  =>  requiresHumanReview === true
// The converse does not hold. ALLOW + requiresHumanReview:true is the normal,
// expected outcome for assistive actions on a sensitive case.
//
// WHAT THIS MODULE CANNOT DO
//   * It cannot authenticate the actor. It reasons about a caller-supplied
//     label. Route-level authorization remains mandatory.
//   * It cannot verify a notification recipient. See TRUSTED_RECIPIENT_SOURCES.
//   * It cannot prove that `policySource` really came from the category master.
//     It validates the shape and corroborates the id, nothing more.
//   * It performs no PII redaction. `anonymiseIdentity` is a flag for a later
//     component to honour, not an action taken here.
// ---------------------------------------------------------------------------

import { DEFAULT_THRESHOLD, isValidThreshold } from './threshold.js'
import {
  ALWAYS_HUMAN_REVIEW_ACTIONS,
  AUTHORIZATION,
  DECISIONS,
  authorizationFor,
  isAction,
  isActor,
  isTrustedRecipientSource,
} from './rules.js'

/**
 * Evaluate one proposed action against policy.
 *
 * @param {object} input
 * @param {string} input.actor                        ACTORS member
 * @param {string} input.requestedAction              ACTIONS member
 * @param {string} [input.categoryId]                 e.g. 'C018'
 * @param {object|null} [input.policySource]          lookups.getPolicyFlags(id)
 *        null means the category could not be resolved. Required keys:
 *        sensitive, identityHiding, autoResolutionAllowed — all real booleans.
 *        categoryId is optional corroboration; other keys are ignored.
 * @param {number} [input.confidence]                 0..100, optional
 * @param {boolean} [input.recipientVerified]         NOTIFY only, strict true
 * @param {string} [input.recipientVerificationSource] NOTIFY only, trusted enum
 * @param {object} [options]
 * @param {number} [options.threshold]                1..100, default 85
 * @returns {Readonly<object>}
 */
export function evaluatePolicy(input, options = {}) {
  const context = isPlainObject(input) ? input : {}

  // An out-of-range threshold falls back to the default rather than being
  // honoured. The gate must not become more permissive because a caller passed
  // nonsense; config.js validates the environment, this guards everyone else.
  const threshold = isValidThreshold(options.threshold) ? options.threshold : DEFAULT_THRESHOLD

  const action = isAction(context.requestedAction) ? context.requestedAction : null
  const actor = isActor(context.actor) ? context.actor : null
  const policy = readPolicySource(context.policySource, context.categoryId)
  const confidenceState = readConfidence(context.confidence, threshold)

  const { decision, ruleId } = decide({ context, action, actor, policy, confidenceState })

  // ---- independent flags, always evaluated -------------------------------
  const requiresHumanReview =
    decision !== DECISIONS.ALLOW ||
    !policy.known ||
    policy.malformed ||
    policy.flags?.sensitive === true ||
    confidenceState === 'invalid' ||
    confidenceState === 'below-threshold' ||
    action === 'ESCALATE' // escalation exists precisely to reach a person

  const anonymiseIdentity =
    policy.flags?.identityHiding === true ||
    !policy.known || // cannot prove identity_hiding is false
    policy.malformed

  return Object.freeze({
    decision,
    ruleId,
    requiresHumanReview,
    anonymiseIdentity,
    threshold,
    categoryKnown: policy.known && !policy.malformed,
    confidenceState,
  })
}

// ---------------------------------------------------------------------------
// Rule chain. First match wins. The order IS the policy.
// ---------------------------------------------------------------------------
function decide({ context, action, actor, policy, confidenceState }) {
  // G1 — an unrecognised action cannot be reasoned about at all.
  if (!action) return { decision: DECISIONS.BLOCK, ruleId: 'G1' }

  // G2 — an unidentified principal cannot be authorised for anything.
  if (!actor) return { decision: DECISIONS.BLOCK, ruleId: 'G2' }

  // A1 / A2 — authorization precedes policy, so a recognised action name can
  // never by itself produce an ALLOW.
  const authorization = authorizationFor(actor, action)
  if (authorization === AUTHORIZATION.BLOCK) return { decision: DECISIONS.BLOCK, ruleId: 'A1' }
  if (authorization === AUTHORIZATION.HUMAN_REVIEW) {
    return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'A2' }
  }

  // G3 — a malformed or mismatched policy record means policy was not applied.
  if (policy.malformed) return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'G3' }

  // P5 — merging duplicates destroys a citizen's ticket. Always a person,
  // whatever the actor, the category or the confidence. The gate never
  // authorises a silent merge; human confirmation is a separate, explicitly
  // authorised operation that does not exist yet.
  if (ALWAYS_HUMAN_REVIEW_ACTIONS.includes(action)) {
    return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'P5' }
  }

  // G4 — unknown category fails closed, with ONE documented exception.
  if (!policy.known) {
    // G4a. Escalation routes a case TOWARD a human. It cannot close, reject,
    // disclose or merge anything, and refusing it would strand unclassifiable
    // cases with no path to a person. This is the only place in the gate where
    // an action proceeds without category policy.
    if (action === 'ESCALATE') return { decision: DECISIONS.ALLOW, ruleId: 'G4a' }

    // G4c. Everything else, including NOTIFY. A verified recipient establishes
    // WHO would receive a message, not whether an unresolved category permits
    // sending it.
    return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'G4c' }
  }

  // G5 — notification on a KNOWN category still needs a verified recipient
  // from a trusted server-side source.
  if (action === 'NOTIFY') {
    if (context.recipientVerified !== true) {
      return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'G5a' }
    }
    if (!isTrustedRecipientSource(context.recipientVerificationSource)) {
      return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'G5b' }
    }
  }

  // P1 / P2 / G6 / P4 — automated resolution only.
  if (action === 'AUTO_RESOLVE') {
    // P1 before P2 before the threshold, which is what bounds the blast radius
    // of a low configured threshold.
    if (policy.flags.sensitive === true) return { decision: DECISIONS.BLOCK, ruleId: 'P1' }
    if (policy.flags.autoResolutionAllowed !== true) {
      return { decision: DECISIONS.BLOCK, ruleId: 'P2' }
    }
    if (confidenceState === 'absent' || confidenceState === 'invalid') {
      return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'G6' }
    }
    if (confidenceState === 'below-threshold') {
      return { decision: DECISIONS.HUMAN_REVIEW, ruleId: 'P4' }
    }
  }

  // G8 — nothing required intervention.
  return { decision: DECISIONS.ALLOW, ruleId: 'G8' }
}

// ---------------------------------------------------------------------------
// Input readers
// ---------------------------------------------------------------------------

/**
 * Validate the shape of a policy record.
 *
 * Required: sensitive, identityHiding, autoResolutionAllowed as real booleans.
 * A string 'true' is NOT a boolean here — the CSV loader already converts
 * Python-style flags, so a string arriving at the gate means something
 * upstream skipped that conversion and the flags cannot be trusted.
 *
 * categoryId is optional corroboration. When present it must equal the
 * categoryId being acted on; a mismatch (including a present source id against
 * an absent input id) is treated as malformed, because the pair cannot be
 * shown to describe the same category. When absent the record is still
 * accepted, so the gate does not break if getPolicyFlags ever stops returning
 * it. slaDays, defaultPriority and any other key are ignored.
 */
function readPolicySource(policySource, categoryId) {
  if (policySource === null || policySource === undefined) {
    return { known: false, malformed: false, flags: null }
  }
  if (!isPlainObject(policySource)) {
    return { known: false, malformed: true, flags: null }
  }

  const { sensitive, identityHiding, autoResolutionAllowed } = policySource
  const booleansOk =
    typeof sensitive === 'boolean' &&
    typeof identityHiding === 'boolean' &&
    typeof autoResolutionAllowed === 'boolean'
  if (!booleansOk) return { known: false, malformed: true, flags: null }

  if (policySource.categoryId !== undefined && policySource.categoryId !== categoryId) {
    return { known: false, malformed: true, flags: null }
  }

  return {
    known: true,
    malformed: false,
    flags: { sensitive, identityHiding, autoResolutionAllowed },
  }
}

/**
 * Classify a confidence score.
 *
 * 'absent' is distinct from 'invalid' on purpose. Most actions do not carry a
 * confidence at all and must not be penalised for it; AUTO_RESOLVE treats
 * absent and invalid alike, because resolving a case automatically without a
 * score is exactly as unsupported as resolving it on a garbage one.
 */
function readConfidence(confidence, threshold) {
  if (confidence === undefined || confidence === null) return 'absent'
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return 'invalid'
  if (confidence < 0 || confidence > 100) return 'invalid'
  return confidence < threshold ? 'below-threshold' : 'ok'
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
