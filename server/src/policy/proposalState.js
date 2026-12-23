// ---------------------------------------------------------------------------
// Current state of an automated-resolution proposal for one grievance.
//
// A pure function, for the same reasons policy/reviewState.js is one: it is
// given the audit records and the timeline and returns what is true now, so
// every rule below is unit-testable without a fixture database.
//
// WHY IT IS DERIVED RATHER THAN STORED.
//
// The audit log is append-only; a row records what was true when it was
// written and is never updated. There is no `proposal_status` column to read,
// and adding one would mean a schema migration AND a mutable field on an
// otherwise append-only trail - the second of which is the larger problem,
// because it would put the officer's decision somewhere a later write could
// quietly change it. Deriving instead means the decision is a FACT IN THE
// RECORD, exactly like the human-review demand reviewState.js derives.
//
// THE MODEL
//
//   proposal    an audit record whose action is AUTO_RESOLVE. Its decision is
//               the gate's answer: ALLOW means a draft was offered to an
//               officer, anything else means it was refused and no draft
//               exists.
//   draft       the timeline event the Resolution Agent wrote. Present only
//               for an offered proposal.
//   decision    a timeline event with type 'human' AND actor 'Officer' whose
//               action is one of the two decision labels, timestamped
//               STRICTLY LATER than the proposal.
//
// WHY THE ACTION LABEL MATTERS AND NOT JUST THE ACTOR. reviewState.js keys a
// discharge on type and actor alone, because ANY officer attention discharges
// a "needs attention" demand. A proposal is different: it asks a specific
// question with two specific answers, and an unrelated internal note is not an
// answer to it. An officer adding a note must not be recorded as having
// approved a drafted resolution they may never have read.
//
// AMBIGUITY IS ALWAYS RESOLVED TOWARDS PENDING, and towards NOT APPROVED. An
// unparseable timestamp makes the ordering unknowable, and an unknowable
// ordering cannot prove that an officer answered. The cost of being wrong in
// that direction is an extra case in a queue; the cost of being wrong in the
// other direction is a resolution recorded as approved by a person who never
// approved it.
// ---------------------------------------------------------------------------

/** The action name the gate, the audit log and this module all share. */
export const AUTO_RESOLVE_ACTION = 'AUTO_RESOLVE'

/** The only actor label the officer decision route writes. */
export const OFFICER_ACTOR = 'Officer'

/** The only actor label the proposal step writes. */
export const RESOLUTION_AGENT_ACTOR = 'Resolution Agent'

/** The only timeline type a person's action carries. */
export const HUMAN_EVENT_TYPE = 'human'

/** The two answers an officer may give, and the labels that record them. */
export const PROPOSAL_DECISIONS = Object.freeze({
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
})

export const PROPOSAL_DECISION_VALUES = Object.freeze(Object.values(PROPOSAL_DECISIONS))

/**
 * Timeline action labels, one per decision.
 *
 * A closed map rather than interpolated text. The label is what the derivation
 * below matches on, so free text here would make an officer's decision
 * unreadable the first time someone reworded a string.
 */
export const DECISION_ACTIONS = Object.freeze({
  APPROVED: 'Approved the proposed resolution',
  REJECTED: 'Rejected the proposed resolution',
})

const ACTION_TO_DECISION = Object.freeze(
  Object.fromEntries(Object.entries(DECISION_ACTIONS).map(([decision, action]) => [action, decision])),
)

/** The label the Resolution Agent writes when it stores a draft. */
export const DRAFT_ACTION = 'Proposed a resolution for officer approval'

/** Strict timestamp reading. Anything Date.parse rejects becomes null. */
function instant(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function isProposalRecord(record) {
  const action = record?.action
  return action === AUTO_RESOLVE_ACTION
}

function recordAt(record) {
  return record?.at ?? record?.created_at ?? null
}

function isOfficerDecision(event) {
  return (
    event?.type === HUMAN_EVENT_TYPE &&
    event?.actor === OFFICER_ACTOR &&
    Object.hasOwn(ACTION_TO_DECISION, event?.action)
  )
}

function isDraft(event) {
  return event?.actor === RESOLUTION_AGENT_ACTOR && event?.action === DRAFT_ACTION
}

/**
 * Derive the current proposal state for one grievance.
 *
 * @param {object} input
 * @param {Array<object>} [input.auditRecords] rows or safe projections, any order
 * @param {Array<object>} [input.timeline]     timeline events, any order
 * @returns {Readonly<object>|null} null when no proposal was ever attempted
 */
export function deriveProposalState({ auditRecords = [], timeline = [] } = {}) {
  const records = Array.isArray(auditRecords) ? auditRecords : []
  const events = Array.isArray(timeline) ? timeline : []

  const proposals = records.filter(isProposalRecord)
  // Nothing ever asked. The queue must not invent an entry for a case where
  // automated resolution was never considered.
  if (proposals.length === 0) return null

  // ---- the latest proposal ----------------------------------------------
  let latest = null
  let latestMs = null
  let unparseableProposal = false

  for (const record of proposals) {
    const ms = instant(recordAt(record))
    if (ms === null) {
      unparseableProposal = true
      if (latest === null) latest = record
      continue
    }
    if (latestMs === null || ms >= latestMs) {
      latestMs = ms
      latest = record
    }
  }

  const decision = latest?.decision ?? null
  const offered = decision === 'ALLOW'

  // ---- the officer's answer, if there is one -----------------------------
  let answer = null
  let answerMs = null
  let unparseableAnswer = false

  for (const event of events) {
    if (!isOfficerDecision(event)) continue
    const ms = instant(event.at)
    if (ms === null) {
      unparseableAnswer = true
      continue
    }
    if (answerMs === null || ms > answerMs) {
      answerMs = ms
      answer = event
    }
  }

  // STRICTLY later, and only when both ends are readable. Equal timestamps are
  // undecided: an officer action recorded in the same millisecond as the
  // proposal cannot have been a response to it.
  const ordered = latestMs !== null && answerMs !== null
  const decided =
    ordered && !unparseableProposal && !unparseableAnswer && answerMs > latestMs

  // ---- the draft ---------------------------------------------------------
  let draft = null
  let draftMs = null
  for (const event of events) {
    if (!isDraft(event)) continue
    const ms = instant(event.at)
    if (ms === null) continue
    if (draftMs === null || ms >= draftMs) {
      draftMs = ms
      draft = event
    }
  }

  return Object.freeze({
    // Awaiting an officer. Only an OFFERED proposal can be pending: a refused
    // one produced no draft and asks the officer nothing.
    pending: offered && !decided,
    offered,
    decided,
    // 'APPROVED' | 'REJECTED' | null. Never inferred from anything but the
    // officer's own recorded answer.
    officerDecision: decided ? ACTION_TO_DECISION[answer.action] : null,
    decidedAt: decided ? answer.at : null,
    // The gate's answer and the rule that produced it.
    gateDecision: decision,
    ruleId: latest?.ruleId ?? latest?.rule_id ?? null,
    // Already 0-1 here: data/auditLog.js converts at the audit boundary. Never
    // re-scaled, and an unusable value stays null rather than being defaulted.
    confidence: latest?.confidence ?? null,
    model: latest?.model ?? null,
    categoryId: latest?.categoryId ?? latest?.category_id ?? null,
    proposedAt: latestMs === null ? null : recordAt(latest),
    // The drafted text, for an officer to read. Null when the gate refused.
    proposedText: offered && draft ? (draft.note ?? null) : null,
    // Honest reporting of why a case is still in view.
    ambiguous: unparseableProposal || unparseableAnswer,
  })
}
