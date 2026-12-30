// ---------------------------------------------------------------------------
// MOVING A CASE UP THE CHAIN OF COMMAND (extension 07, the acting half)
//
// policy/ownershipLadder.js DECIDES. This file ACTS: it reads the case, asks
// the ladder, writes the one timeline event that records the move, and tells
// the people who now have to deal with it. The split is the same one
// escalationClock/pipeline already use, and for the same reason - the decision
// stays testable without a database, and everything that touches the database
// stays in one place where its writes can be counted.
//
// WHAT IT DELIBERATELY DOES NOT WRITE.
//
//   `due_at` IS NEVER OVERWRITTEN. That column is the CITIZEN's deadline, set
//   from the category SLA when the case was filed. The brief says escalation
//   must "keep the original age, evidence, previous deadlines and reasons", so
//   overwriting it on each promotion would destroy exactly what it asks to
//   preserve - and would let a case that has already missed its deadline
//   report a comfortable future one. The new OWNER's window goes in the
//   timeline note and is read back by ladderDeadline().
//
//   `status` IS NEVER REWRITTEN. The ladder result carries preserveStatus:
//   true and this file honours it. A case that climbs is still open. This is
//   the same decision D3 that pipeline.js records for the SLA sweep, which was
//   taken after overwriting status with 'escalated' destroyed the real status
//   and left cases unable to escalate again.
//
//   `assigned_to` IS NEVER OVERWRITTEN. It holds the duty officer who was
//   actually given the case. There is no supervisor ACCOUNT to replace it with
//   (see the recipient note below), so writing a rung name into a column that
//   holds a person would lose a real fact to record a derived one. The rung is
//   derived from the timeline by currentLevel(), which cannot drift from the
//   history because it IS the history.
//
// WHO THE "NEW OWNER" IS, HONESTLY.
//
//   The users table has three roles: citizen, officer, admin. There is no
//   supervisor role and no senior-officer role, and adding them is a schema
//   change this file is not entitled to make. So the rungs are mapped onto the
//   accounts that actually exist:
//
//     SUPERVISOR         -> the officers of the case's own department
//     SENIOR_OFFICER     -> administrators
//     HUMAN_INTERVENTION -> administrators, flagged as needing a person
//
//   This mapping is reported in the result as `recipientRole` so a caller is
//   never left guessing who was told. When a rung resolves to NOBODY - a
//   department with no officers - the escalation is still RECORDED and the
//   result says `notified: []`. Silently dropping the escalation because there
//   was no one to email would hide the case entirely; an unnotified escalation
//   on the record is recoverable, a missing one is not.
// ---------------------------------------------------------------------------

import {
  addTimelineEvent,
  beginTransaction,
  commitTransaction,
  getGrievance,
  getGrievanceDepartmentId,
  hasNotificationSince,
  listAdminIds,
  listOfficerIdsByDepartment,
  recordAgentRun,
  rollbackTransaction,
  updateGrievance,
} from '../repository.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import {
  LADDER_ACTION,
  LADDER_ACTOR,
  LADDER_REASONS,
  OWNERSHIP_LEVELS,
  assessOwnership,
  ladderDeadline,
  ladderMoves,
  ladderNote,
} from '../policy/ownershipLadder.js'

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The five writes this module performs, behind one replaceable object.
 *
 * WHY THE SEAM EXISTS. The transaction below has one job: leave the case
 * untouched when a write fails part-way. That guarantee is only worth having
 * if it is tested, and testing it means making a write fail on demand. ES
 * module namespaces are frozen, so a test cannot reach in and break
 * recordAgentRun from outside.
 *
 * So the writes are taken from `deps`, exactly as the policy lookups already
 * are. Production passes nothing and gets the real ones; the suite passes a
 * version that throws where it wants to and then checks the record is clean.
 * No flag, no environment check, and no branch that behaves differently when
 * nobody is looking.
 */
function writerFor(deps) {
  const supplied = isPlainObject(deps) && isPlainObject(deps.writer) ? deps.writer : {}
  return {
    begin: supplied.begin ?? (() => beginTransaction()),
    commit: supplied.commit ?? (() => commitTransaction()),
    rollback: supplied.rollback ?? (() => rollbackTransaction()),
    addTimelineEvent: supplied.addTimelineEvent ?? addTimelineEvent,
    updateGrievance: supplied.updateGrievance ?? updateGrievance,
    recordAgentRun: supplied.recordAgentRun ?? recordAgentRun,
  }
}

/** Which existing account type stands in for each rung. See the note above. */
export const RUNG_RECIPIENTS = Object.freeze({
  [OWNERSHIP_LEVELS.SUPERVISOR]: 'DEPARTMENT_OFFICERS',
  [OWNERSHIP_LEVELS.SENIOR_OFFICER]: 'ADMINISTRATORS',
  [OWNERSHIP_LEVELS.HUMAN_INTERVENTION]: 'ADMINISTRATORS',
})

/** Human wording for each rung, for the notification body only. */
const RUNG_WORDING = Object.freeze({
  [OWNERSHIP_LEVELS.SUPERVISOR]: 'a supervisor',
  [OWNERSHIP_LEVELS.SENIOR_OFFICER]: 'a senior officer',
  [OWNERSHIP_LEVELS.HUMAN_INTERVENTION]: 'manual review',
})

/**
 * The user ids to tell about a promotion to `level`.
 *
 * Never throws: a failed lookup means nobody was reachable, which the caller
 * reports as an empty recipient list rather than as a failed escalation.
 */
export function recipientsFor(level, grievanceId) {
  try {
    if (level === OWNERSHIP_LEVELS.SUPERVISOR) {
      const departmentId = getGrievanceDepartmentId(grievanceId)
      const officers = departmentId ? listOfficerIdsByDepartment(departmentId) : []
      // A department with no officers still needs somebody to see the case.
      // Falling back to administrators is the same escalation the ladder would
      // perform one rung later, done now because there is literally no one
      // else - and it is reported as ADMINISTRATORS, not disguised.
      return officers.length > 0
        ? { ids: officers, role: RUNG_RECIPIENTS[level] }
        : { ids: listAdminIds(), role: RUNG_RECIPIENTS[OWNERSHIP_LEVELS.SENIOR_OFFICER] }
    }
    if (level === OWNERSHIP_LEVELS.SENIOR_OFFICER || level === OWNERSHIP_LEVELS.HUMAN_INTERVENTION) {
      return { ids: listAdminIds(), role: RUNG_RECIPIENTS[level] }
    }
  } catch (error) {
    console.warn(`[ladder] recipients unavailable: ${error.message}`)
  }
  return { ids: [], role: null }
}

/**
 * The deadline the CURRENT owner is working to.
 *
 * The last ladder event when the case has climbed, and the citizen's own
 * due_at when it has not - at duty-officer level those are the same deadline.
 */
export function ownerDeadline(grievance) {
  return ladderDeadline(grievance?.timeline) ?? grievance?.dueAt ?? null
}

/**
 * Move one case up the ladder, if the ladder says it should move.
 *
 * ONE WRITE PATH, ONE EVENT. Everything that makes the move idempotent lives
 * in the pure module and is derived from the timeline, so calling this twice
 * for the same trigger at the same rung produces the second result with
 * `shouldEscalate: false` and writes nothing at all.
 *
 * @param {object} input
 * @param {string} input.grievanceId
 * @param {string} input.trigger          ESCALATION_TRIGGERS member
 * @param {object} deps
 * @param {object} deps.lookups
 * @param {object} [options]
 * @param {string|number} [options.now]
 * @returns {object} the ladder result, plus notified/recipientRole/applied
 */
export function escalateOwnership({ grievanceId, grievance: supplied, trigger }, deps, options = {}) {
  // THE CALLER'S OWN COPY, WHEN IT HAS ONE.
  //
  // The sweep has already loaded every grievance WITH its timeline attached -
  // listGrievances runs attachTimeline - so re-reading each one here cost a
  // second row read and a second timeline query per case per minute, for a
  // value the caller was holding. It passes the row instead. The reopen route
  // does the same with the grievance it has just updated.
  const grievance = isPlainObject(supplied) ? supplied : getGrievance(grievanceId)
  if (!grievance) {
    return Object.freeze({
      applied: false,
      shouldEscalate: false,
      reason: 'NOT_FOUND',
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  const write = writerFor(deps)
  const nowIso = toIso(options.now)
  const decision = assessOwnership(
    {
      categoryId: grievance.categoryId ?? null,
      status: grievance.status,
      timeline: grievance.timeline,
      dueAt: ownerDeadline(grievance),
      trigger,
    },
    deps,
    { now: nowIso },
  )

  if (!decision.shouldEscalate) {
    // NOTHING IS WRITTEN on a refusal - not a timeline note, not a
    // notification. A case that did not move must leave no trace suggesting
    // it did, or the next pass will read that trace as a rung it never
    // reached.
    return Object.freeze({ ...decision, applied: false, notified: Object.freeze([]), recipientRole: null })
  }

  // ----------------------------------------------------------------------
  // ALL THREE WRITES, OR NONE OF THEM.
  //
  // These used to run one after another with nothing joining them. If the
  // second or third threw - a locked database, a full disk - the timeline
  // event had already landed, so the case READ as escalated while no
  // notification had been sent. The next sweep then saw a case sitting on the
  // new rung inside a fresh deadline and correctly declined to do anything,
  // and the new owner was never told. The escalation was silently lost, and
  // nothing in the record said so.
  //
  // Wrapped in one transaction, a failure anywhere leaves the case exactly
  // where it was. The deadline it missed is still missed, so the NEXT SWEEP
  // RETRIES THE WHOLE ESCALATION from a clean state. The failure mode becomes
  // "late" rather than "lost", and it needs no retry bookkeeping of its own.
  //
  // NOTIFICATIONS ARE DELIBERATELY OUTSIDE IT. They push to Socket.IO, and a
  // real-time message cannot be rolled back - a recipient told about an
  // escalation that then vanished is worse than one told a moment late.
  // Their own safety net is reconcileOwnershipNotices below.
  //
  // Manual BEGIN/COMMIT rather than db.transaction(), matching the style used
  // throughout repository.js. None of the three opens a transaction of its
  // own, so there is no nesting here.
  // ----------------------------------------------------------------------
  try {
    write.begin()

    // The event IS the state.
    write.addTimelineEvent(grievance.id, {
      at: nowIso,
      actor: LADDER_ACTOR,
      action: LADDER_ACTION,
      note: ladderNote({
        from: decision.from,
        to: decision.to,
        trigger: decision.trigger,
        dueAt: decision.dueAt,
      }),
      type: 'system',
    })

    // updatedAt only. See the header: status, due_at and assigned_to are all
    // deliberately left alone.
    write.updateGrievance(grievance.id, { updatedAt: nowIso })

    // The agent-run record, which is what makes this agent visible in the
    // admin agents view alongside every other one. The NAME is load-bearing:
    // the registry suite asserts byte-for-byte that the label an entry claims
    // is a label some recordAgentRun call actually writes.
    //
    // The label is a PLAIN LITERAL on purpose: that scanner refuses
    // `agent: someConstant`, because a regex cannot resolve a variable and
    // skipping it silently is how a completeness check starts lying.
    write.recordAgentRun({
      agent: 'Ownership Escalation Agent',
      grievanceId: grievance.id,
      action: 'ownership-escalated',
      detail: `${decision.from} -> ${decision.to} (${decision.trigger})`,
      createdAt: nowIso,
    })

    write.commit()
  } catch (error) {
    write.rollback()
    console.warn(`[ladder] ${grievance.id} not escalated, will retry: ${error.message}`)
    return Object.freeze({
      ...decision,
      shouldEscalate: false,
      applied: false,
      reason: LADDER_REASONS.WRITE_FAILED,
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  const { ids, role } = recipientsFor(decision.to, grievance.id)
  const notified = []
  for (const userId of ids) {
    try {
      notifyWithPolicy(
        {
          userId,
          grievanceId: grievance.id,
          title: decision.requiresHumanIntervention
            ? 'Case needs manual review'
            : 'Complaint escalated to you',
          message: buildMessage(grievance.id, decision),
          type: 'escalated',
          createdAt: nowIso,
        },
        {
          // The same literal routes/my.js passes. policy/rules.js exports
          // ACTORS as an ARRAY of permitted names, not a lookup object, so
          // there is no ACTORS.AI_SYSTEM to reference - LADDER_ACTOR is the
          // single place this string is written in this feature.
          actor: LADDER_ACTOR,
          // The recipient came from the stored user directory, not from a
          // request session - which is the distinction the notify gate exists
          // to record.
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          categoryId: grievance.categoryId ?? null,
          grievanceId: grievance.id,
        },
      )
      notified.push(userId)
    } catch (error) {
      // One unreachable recipient must not stop the others being told, and
      // must not undo an escalation that is already on the record.
      console.warn(`[ladder] notification not delivered: ${error.message}`)
    }
  }

  return Object.freeze({
    ...decision,
    applied: true,
    at: nowIso,
    notified: Object.freeze(notified),
    recipientRole: role,
  })
}

/**
 * Tell anyone who should already have been told, and was not.
 *
 * WHY THIS EXISTS. The escalation itself is transactional, so a case is never
 * half-escalated. Notifications cannot join that transaction - they push to
 * Socket.IO, and a real-time message cannot be rolled back - so they are sent
 * after it commits. That leaves one gap: if the process dies, or the
 * notification insert fails, between the commit and the send, the case is
 * correctly escalated and the new owner was never told. Nothing would ever
 * notice, because the next sweep sees a properly escalated case inside a
 * fresh deadline and correctly does nothing.
 *
 * So the question is asked of the record instead of remembered: does each
 * recipient for the rung this case is ON have a notification dated at or
 * after the escalation that put it there? A missing one is sent now.
 *
 * IDEMPOTENT BY OBSERVATION. Once the notification exists the check passes,
 * so a sweep every sixty seconds sends nothing. No retry counter, no flag, no
 * second source of truth that could disagree with the inbox.
 *
 * CHEAP. Cases at duty-officer level - almost all of them - return at the
 * first line without a query.
 *
 * @returns {string[]} the user ids newly notified
 */
export function reconcileOwnershipNotices(grievance, options = {}) {
  if (!isPlainObject(grievance)) return []

  const moves = ladderMoves(grievance.timeline)
  if (moves.length === 0) return []

  // The move that put the case on its current rung: the latest one, which is
  // also the one whose destination currentLevel reports.
  const latest = moves.reduce((best, move) =>
    Date.parse(String(move.at ?? '')) >= Date.parse(String(best.at ?? '')) ? move : best,
  )
  if (!latest.at) return []

  const { ids, role } = recipientsFor(latest.to, grievance.id)
  const nowIso = toIso(options.now)
  const sent = []

  for (const userId of ids) {
    try {
      if (hasNotificationSince(userId, grievance.id, 'escalated', latest.at)) continue
      notifyWithPolicy(
        {
          userId,
          grievanceId: grievance.id,
          title:
            latest.to === OWNERSHIP_LEVELS.HUMAN_INTERVENTION
              ? 'Case needs manual review'
              : 'Complaint escalated to you',
          // The SAME wording the original send would have used, built from the
          // recorded move rather than from a live decision - this is a repeat
          // of a message that was missed, not a new judgement about the case.
          message: buildMessage(grievance.id, {
            to: latest.to,
            trigger: latest.trigger,
            dueAt: latest.dueAt,
          }),
          type: 'escalated',
          createdAt: nowIso,
        },
        {
          actor: LADDER_ACTOR,
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          categoryId: grievance.categoryId ?? null,
          grievanceId: grievance.id,
        },
      )
      sent.push(userId)
    } catch (error) {
      // Still unreachable. The next sweep asks again.
      console.warn(`[ladder] notice not reconciled for ${grievance.id}: ${error.message}`)
    }
  }

  if (sent.length > 0) {
    console.warn(
      `[ladder] ${grievance.id} had ${sent.length} missing ${role ?? 'recipient'} notice(s), now sent`,
    )
  }
  return sent
}

/**
 * The notification body.
 *
 * NO COMPLAINT TEXT AND NO CITIZEN DETAIL. The recipient opens the case to
 * read it; copying the description into a notification would scatter citizen
 * text into a table that has no redaction of its own.
 */
function buildMessage(grievanceId, decision) {
  const who = RUNG_WORDING[decision.to] ?? 'the next level'
  const why =
    decision.trigger === 'DISPUTE'
      ? 'the citizen disputed the resolution'
      : 'the previous deadline was missed'
  const when = decision.dueAt
    ? ` The new deadline is ${decision.dueAt}.`
    : ' No further automatic escalation is possible; a person must decide.'
  return `Complaint ${grievanceId} has been escalated to ${who} because ${why}.${when}`
}

function toIso(value) {
  if (value === undefined || value === null) return new Date().toISOString()
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}
