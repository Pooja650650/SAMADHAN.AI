// ---------------------------------------------------------------------------
// THE FIRST QUESTION A DEPARTMENT IS ASKED: is this complaint ours to work on?
//
// WHY THIS EXISTS. A complaint arrived in a department's queue because the
// Routing Agent put it there. Until now the department had no way to answer
// that routing: an officer could decide a drafted resolution and a duplicate
// suggestion, but could neither take the case up nor say "this is not ours".
// A case nobody could accept and nobody could hand back simply sat at Open
// while its SLA clock ran.
//
// TWO ANSWERS, AND NEITHER OF THEM CLOSES ANYTHING.
//
//   ACCEPTED  the department takes the case up. The status moves Open ->
//             In progress and the citizen is told work has started.
//   REJECTED  the department hands the case back to the administrator with a
//             written reason. THE CASE STAYS OPEN, keeps its reference number,
//             keeps its deadline and is NOT closed, NOT deleted and NOT marked
//             invalid. Only an administrator can re-route or close it.
//
// WHY "REJECTED" DOES NOT REJECT THE COMPLAINT. policy/rules.js states the
// rule this module obeys: "Rejecting a citizen's complaint is not an outcome
// this system is allowed to produce." A department refusing a case is a
// statement about ROUTING, not about whether the citizen's problem is real.
// The word on the officer's screen is theirs; the effect on the record is a
// return to the administrator, and the citizen is told exactly that.
//
// IT IS DERIVED, NEVER STORED AS MUTABLE STATE. Exactly like
// policy/proposalState.js and policy/reviewState.js: the answer is a timeline
// event with type 'human' and actor 'Officer' carrying one of the two closed
// labels below. An append-only trail cannot be quietly rewritten later, which
// a `department_accepted` column could be.
//
// THE QUESTION IS ASKED AFRESH EVERY TIME THE CASE IS ROUTED. A return hands
// the case back; an administrator may then re-triage it, which writes a new
// Routing Agent event. An answer given BEFORE that re-routing answered a
// different question - put to a different department - so it does not bind the
// department the case has just arrived in. This is the same demand/discharge
// shape reviewState.js uses, with the routing event as the demand.
//
// AMBIGUITY IS ALWAYS RESOLVED TOWARDS "STILL UNANSWERED". An unparseable
// timestamp makes the ordering unknowable, and an unknowable ordering cannot
// prove that an officer answered. The cost of being wrong in that direction is
// that an officer is asked again, and a second return reaches the
// administrators twice; neither closes anything and neither is irreversible.
// The cost of being wrong in the other direction is a decision attributed to a
// person who never made it. Note that an ACCEPTANCE cannot be repeated in any
// case: it moves the status off Open, and the question is only open there.
// ---------------------------------------------------------------------------

/** The only actor label this system writes for a person's action. */
export const OFFICER_ACTOR = 'Officer'

/** The only timeline type a person's action carries. */
export const HUMAN_EVENT_TYPE = 'human'

/** The actor and action prefix agents/routing.js writes when it routes a case. */
export const ROUTING_ACTOR = 'Routing Agent'
export const ROUTED_ACTION_PREFIX = 'Routed to '

/** The two answers a department may give. */
export const INTAKE_DECISIONS = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
})

export const INTAKE_DECISION_VALUES = Object.freeze(Object.values(INTAKE_DECISIONS))

/**
 * Timeline action labels, one per answer.
 *
 * A closed map rather than interpolated text, for the reason proposalState.js
 * gives: the label is what the derivation below matches on, so free text here
 * would make an officer's decision unreadable the first time someone reworded
 * a string.
 *
 * NEITHER LABEL BEGINS "Status changed", so neither is admitted into the
 * citizen's timeline by src/citizen.js. The officer's internal note - which
 * carries their user id - stays departmental. What the citizen sees on an
 * acceptance is the separate status-change event the route writes beside it.
 */
export const DECISION_ACTIONS = Object.freeze({
  ACCEPTED: 'Accepted the complaint for departmental action',
  REJECTED: 'Returned the complaint to the administrator',
})

const ACTION_TO_DECISION = Object.freeze(
  Object.fromEntries(
    Object.entries(DECISION_ACTIONS).map(([decision, action]) => [action, decision]),
  ),
)

/**
 * A return must say why, and the reason is handed to an administrator AND to
 * the citizen. A one-word reason is not an explanation to either of them, and
 * an unbounded one is a free-text field on a notification.
 */
export const MIN_RETURN_REASON = 15
export const MAX_RETURN_REASON = 500

/** The only status from which this question is open. */
export const DECIDABLE_STATUS = 'open'

/** Strict timestamp reading. Anything Date.parse rejects becomes null. */
function instant(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function isRoutingEvent(event) {
  return (
    event?.actor === ROUTING_ACTOR &&
    typeof event?.action === 'string' &&
    event.action.startsWith(ROUTED_ACTION_PREFIX)
  )
}

function isOfficerAnswer(event) {
  return (
    event?.type === HUMAN_EVENT_TYPE &&
    event?.actor === OFFICER_ACTOR &&
    Object.hasOwn(ACTION_TO_DECISION, event?.action)
  )
}

/**
 * Derive whether this department has answered for this case, and how.
 *
 * @param {object} input
 * @param {Array<object>} [input.timeline] timeline events, any order
 * @param {string|null} [input.status]     the grievance's own status
 * @returns {Readonly<object>}
 */
export function deriveIntakeDecision({ timeline = [], status = null } = {}) {
  const events = Array.isArray(timeline) ? timeline : []

  // ---- when the question was last put to a department --------------------
  //
  // A case with no routing event at all - seeded data, or a complaint routed
  // before this feature existed - has `askedAt` null, and ANY answer on the
  // record counts. That is the honest reading: there is no later routing to
  // say the answer is stale.
  let askedMs = null
  let askedAt = null
  let unparseableRouting = false

  for (const event of events) {
    if (!isRoutingEvent(event)) continue
    const ms = instant(event.at)
    if (ms === null) {
      unparseableRouting = true
      continue
    }
    if (askedMs === null || ms > askedMs) {
      askedMs = ms
      askedAt = event.at
    }
  }

  // ---- the department's answer, if there is one --------------------------
  let answer = null
  let answerMs = null
  let unparseableAnswer = false

  for (const event of events) {
    if (!isOfficerAnswer(event)) continue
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

  // An answer counts when it was given AFTER the routing that asked for it.
  // Strictly after: an answer recorded in the same millisecond as a re-routing
  // cannot have been a response to it. With no routing event to compare
  // against, any readable answer counts.
  const ambiguous = unparseableRouting || unparseableAnswer
  const answered = answer !== null && !ambiguous
  const decided = answered && (askedMs === null || answerMs > askedMs)

  const decision = decided ? ACTION_TO_DECISION[answer.action] : null

  return Object.freeze({
    // Whether the department may answer NOW. Both halves matter: a case that
    // has moved on from Open is no longer waiting to be taken up, and a case
    // already answered must not be answered twice.
    pending: status === DECIDABLE_STATUS && !decided,
    decided,
    // 'ACCEPTED' | 'REJECTED' | null. Never inferred from the status, from the
    // assignment or from anything but the department's own recorded answer.
    decision,
    decidedAt: decided ? answer.at : null,
    // The officer's own note, which carries the reason for a return. Officer
    // authored and officer facing; it is not citizen text.
    note: decided ? (answer.note ?? null) : null,
    // When this department was last asked, so a screen can say "re-routed to
    // you on ..." rather than implying the question is new.
    askedAt,
    // Honest reporting of why a case is still being asked about.
    ambiguous,
  })
}
