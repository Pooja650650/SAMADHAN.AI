// ---------------------------------------------------------------------------
// Current human-review state for one grievance.
//
// A pure function. No database, no I/O, no clock, no environment: it is given
// the audit records and the timeline and returns what is true now. That makes
// every rule below unit-testable without a fixture database.
//
// WHY THIS EXISTS AT ALL
//
// `requires_human_review` is written on an audit row and never updated - the
// audit log is append-only. A row therefore records what was true at the
// moment it was written, not what is true today. Two tempting queries are both
// wrong, in different ways:
//
//   SELECT ... WHERE requires_human_review = 1
//       Returns every historical row. One grievance appears many times, a
//       demand satisfied months ago still appears, and nothing is ever
//       discharged.
//
//   "the latest audit row wins"
//       WORSE, and the reason this module is not three lines long. Re-triage
//       writes a fresh CLASSIFY row. If that row happens to come out
//       requiresHumanReview:false while an earlier ESCALATE row demanded
//       review, "latest wins" silently drops the case out of the queue - an AI
//       action clearing a human-review demand with no human involved. That
//       breaches the invariant that sensitive or uncertain cases must reach a
//       person. A demand is only ever discharged by a HUMAN.
//
// THE MODEL: an outstanding demand, discharged only by an officer.
//
//   demand      any audit record whose requiresHumanReview is true
//   discharge   a timeline event with type 'human' AND actor 'Officer' whose
//               timestamp is STRICTLY LATER than the latest demand
//
// WHY actor MATTERS AS WELL AS type
//
// Three places write type:'human'. Two are officer actions through the
// admin-only router (routes/grievances.js - status change and internal note).
// The third is routes/my.js:113, the CITIZEN reopening their own case. Keying
// on type alone would let a citizen clear their own case out of the review
// queue by reopening it - and a reopen is precisely when a case should return
// to attention, not leave it.
//
// WHAT THIS PROXY DOES AND DOES NOT PROVE
//
// There is no "a human reviewed this" record in the schema. An officer status
// change or internal note after the demand is a PROXY for review, and an
// unrelated note discharges it just as a deliberate one would. The queue
// therefore means "needs attention", not "unacknowledged". `actor` is also a
// hardcoded literal rather than an authenticated identity, so this cannot name
// the reviewer. Both limitations are deliberate for this step: recording a
// real acknowledgement would need a new write path and schema.
//
// AMBIGUITY IS ALWAYS RESOLVED TOWARDS PENDING. A timestamp that cannot be
// parsed is never treated as zero, as "now", or as a valid date; it makes the
// ordering unknowable, and an unknowable ordering cannot prove a discharge.
// ---------------------------------------------------------------------------

/** The only actor label the admin routes write. Not an authenticated identity. */
export const OFFICER_ACTOR = 'Officer'

/** The only timeline type a person's action carries. */
export const HUMAN_EVENT_TYPE = 'human'

/**
 * Milliseconds for a timestamp, or null when it cannot be trusted.
 *
 * Deliberately strict. `Date.parse` accepts a great deal, and anything it
 * rejects - along with null, undefined, numbers and empty strings - becomes
 * null rather than a silent 0, which would date the event to 1970 and make a
 * malformed demand look ancient and dischargeable.
 */
function instant(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function isDemand(record) {
  // The audit projection yields a real boolean (data/auditLog.js); a raw row
  // yields 1/0. Both are accepted, nothing else is. A truthy string or a
  // stray object is NOT a demand - it is malformed input, and inventing a
  // demand would be as wrong as dropping one.
  const value = record?.requiresHumanReview ?? record?.requires_human_review
  return value === true || value === 1
}

function demandAt(record) {
  return record?.at ?? record?.created_at ?? null
}

function isOfficerAction(event) {
  return event?.type === HUMAN_EVENT_TYPE && event?.actor === OFFICER_ACTOR
}

/**
 * Derive the current review state for one grievance.
 *
 * @param {object} input
 * @param {Array<object>} [input.auditRecords] rows or safe projections, any order
 * @param {Array<object>} [input.timeline]     timeline events, any order
 * @returns {Readonly<object>|null} null when the case never demanded review
 */
export function deriveReviewState({ auditRecords = [], timeline = [] } = {}) {
  const records = Array.isArray(auditRecords) ? auditRecords : []
  const events = Array.isArray(timeline) ? timeline : []

  const demands = records.filter(isDemand)
  // Rule 8: no demand ever existed, so there is nothing to report. The queue
  // must never invent an entry for a case that was never flagged.
  if (demands.length === 0) return null

  // ---- the latest demand -------------------------------------------------
  //
  // Rule 2 orders by timestamp, not by insertion order, because `at` is the
  // business time of the decision. Rule 9: a demand whose timestamp cannot be
  // parsed makes the ordering unknowable, so the case stays pending and the
  // most recent parseable demand (or, failing that, the last one supplied)
  // provides the metadata.
  let latest = null
  let latestMs = null
  let unparseableDemand = false

  for (const record of demands) {
    const ms = instant(demandAt(record))
    if (ms === null) {
      unparseableDemand = true
      if (latest === null) latest = record
      continue
    }
    if (latestMs === null || ms >= latestMs) {
      latestMs = ms
      latest = record
    }
  }

  // ---- the latest officer action -----------------------------------------
  //
  // Rule 10: an officer event whose timestamp cannot be parsed cannot be
  // placed relative to the demand. It is not ignored and it is not trusted -
  // its presence alone makes the ordering ambiguous, and ambiguity is pending.
  let officerMs = null
  let unparseableOfficerAction = false

  for (const event of events) {
    if (!isOfficerAction(event)) continue // rule 7: citizens never discharge
    const ms = instant(event.at)
    if (ms === null) {
      unparseableOfficerAction = true
      continue
    }
    if (officerMs === null || ms > officerMs) officerMs = ms
  }

  // ---- the decision ------------------------------------------------------
  //
  // Rule 5: STRICTLY later. Rule 6: equal timestamps are pending, because an
  // officer action recorded in the same millisecond as the demand cannot have
  // been a response to it. Rule 12 falls out of the same comparison: a demand
  // raised after an officer action leaves officerMs behind latestMs.
  const ordered = latestMs !== null && officerMs !== null
  const discharged =
    ordered && !unparseableDemand && !unparseableOfficerAction && officerMs > latestMs

  return Object.freeze({
    pending: !discharged,
    // Business time of the outstanding demand. Null rather than invented when
    // the demand carries no usable timestamp.
    since: latestMs === null ? null : demandAt(latest),
    // Rule 11: metadata always comes from the demand that is outstanding.
    ruleId: latest?.ruleId ?? latest?.rule_id ?? null,
    decision: latest?.decision ?? null,
    // Already 0-1 at this point: data/auditLog.js converts at the audit
    // serialisation boundary (decision D2). Never re-scaled here, and an
    // unusable value stays null rather than being defaulted.
    confidence: latest?.confidence ?? null,
    categoryId: latest?.categoryId ?? latest?.category_id ?? null,
    anonymiseIdentity:
      latest?.anonymiseIdentity === true || latest?.anonymise_identity === 1,
    action: latest?.action ?? null,
    lastOfficerActionAt: officerMs === null ? null : isoOf(events, officerMs),
    // Honest reporting of why a case is still pending, so the UI and a
    // reviewer can tell "nobody has looked at it" from "the history is
    // unreadable, so we are keeping it in view".
    ambiguous: unparseableDemand || unparseableOfficerAction,
  })
}

/** The original string for the officer action at `ms`, never a re-formatted one. */
function isoOf(events, ms) {
  for (const event of events) {
    if (isOfficerAction(event) && instant(event.at) === ms) return event.at
  }
  return null
}
