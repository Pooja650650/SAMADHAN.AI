// ---------------------------------------------------------------------------
// MOVING ONE TASK UP THE CHAIN OF COMMAND (extension 07, task level).
//
// SEPARATE FROM agents/ownershipEscalation.js ON PURPOSE, and separate from the
// grievance it belongs to.
//
//   A multi-department complaint is ONE case with SEVERAL independent pieces of
//   work. Water Supply missing its deadline says nothing about whether Roads is
//   late, and escalating the whole complaint because one department is slow
//   would drag three other departments' officers into a problem that is not
//   theirs. So each task climbs its OWN ladder, on its OWN deadline, with its
//   OWN history - and the parent grievance keeps the grievance-level ladder it
//   has always had.
//
// WHAT IT NEVER TOUCHES.
//
//   THE TASK'S `due_at` IS NEVER OVERWRITTEN. That is the deadline the work was
//   given when the issue was routed, derived from the official category master.
//   The new owner's window goes in `owner_due_at`, which is a different column
//   holding a different fact.
//
//   THE PARENT GRIEVANCE IS NEVER WRITTEN AT ALL. Not its status, not its
//   assigned_to, not its due_at, not its timeline. A task escalation is a fact
//   about one department's work, and the complaint's own ladder is decided by
//   agents/ownershipEscalation.js from the complaint's own timeline. If this
//   module wrote to either, the two ladders would be reading each other's
//   events and neither would mean what it says.
//
// WHO IS TOLD, AND WHO IS NOT.
//
//   Recipients are resolved from the TASK's own department_id and from nothing
//   else - never from the parent's department, never from a caller-supplied id.
//   An officer in another department is not told, because the work is not
//   theirs to do and the complaint may concern a matter they have no business
//   reading.
//
//   SUPERVISOR         -> the officers of the TASK's department
//   SENIOR_OFFICER     -> administrators
//   HUMAN_INTERVENTION -> administrators, flagged as needing a person
//
//   A department with no officers at all falls back to administrators, exactly
//   as the grievance-level ladder does, and reports that it did.
//
// DOING IT TWICE CHANGES NOTHING. The move is guarded twice over: the UPDATE
// matches only the level the task is leaving, and the history row carries a
// deterministic dedupe_key that the schema makes UNIQUE. A second sweep in the
// same minute advances nothing and writes no second notification, because the
// level it would move FROM is no longer the level the task is on.
// ---------------------------------------------------------------------------

import {
  applyTaskEscalation,
  getTaskEscalations,
  hasTaskNotificationSince,
  listAdminIds,
  listOfficerIdsByDepartment,
  recordAgentRun,
} from '../repository.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import { LADDER_ACTOR, OWNERSHIP_LEVELS } from '../policy/ownershipLadder.js'
import { assessTaskOwnership, taskMoves } from '../policy/taskEscalation.js'

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The notification type for a TASK escalation.
 *
 * DELIBERATELY NOT 'escalated', which the grievance-level ladder uses. The two
 * ladders notify the same officers about the same complaint, and the only
 * thing distinguishing their notifications was the timestamp - which is
 * identical when both move on the same sweep. A separate type means the
 * grievance ladder's own reconcile can never mistake a task notice for its
 * own, and vice versa.
 *
 * The notification screens fall back to a default icon for a type they do not
 * know (`TYPE_ICONS[item.type] ?? Bell` in both NotificationBell.jsx and
 * UserNotifications.jsx), so this is additive for every existing client.
 */
export const TASK_NOTICE_TYPE = 'task-escalated'

/** Which existing account type stands in for each rung, at task level. */
export const TASK_RUNG_RECIPIENTS = Object.freeze({
  [OWNERSHIP_LEVELS.SUPERVISOR]: 'DEPARTMENT_OFFICERS',
  [OWNERSHIP_LEVELS.SENIOR_OFFICER]: 'ADMINISTRATORS',
  [OWNERSHIP_LEVELS.HUMAN_INTERVENTION]: 'ADMINISTRATORS',
})

const RUNG_WORDING = Object.freeze({
  [OWNERSHIP_LEVELS.SUPERVISOR]: 'a supervisor',
  [OWNERSHIP_LEVELS.SENIOR_OFFICER]: 'a senior officer',
  [OWNERSHIP_LEVELS.HUMAN_INTERVENTION]: 'manual review',
})

/**
 * The user ids to tell about a task promotion.
 *
 * THE TASK'S DEPARTMENT, NOT THE COMPLAINT'S. `departmentId` is read off the
 * task row by the caller, which read it from the database. Nothing here
 * accepts a department from a request.
 *
 * Never throws: a failed lookup means nobody was reachable, which is reported
 * as an empty list rather than as a failed escalation.
 */
export function taskRecipientsFor(level, departmentId) {
  try {
    if (level === OWNERSHIP_LEVELS.SUPERVISOR) {
      const officers =
        typeof departmentId === 'string' && departmentId.trim() !== ''
          ? listOfficerIdsByDepartment(departmentId.trim())
          : []
      return officers.length > 0
        ? { ids: officers, role: TASK_RUNG_RECIPIENTS[level] }
        : { ids: listAdminIds(), role: TASK_RUNG_RECIPIENTS[OWNERSHIP_LEVELS.SENIOR_OFFICER] }
    }
    if (level === OWNERSHIP_LEVELS.SENIOR_OFFICER || level === OWNERSHIP_LEVELS.HUMAN_INTERVENTION) {
      return { ids: listAdminIds(), role: TASK_RUNG_RECIPIENTS[level] }
    }
  } catch (error) {
    console.warn(`[task-ladder] recipients unavailable: ${error.message}`)
  }
  return { ids: [], role: null }
}

/**
 * Move ONE task up its own ladder, if the ladder says it should move.
 *
 * @param {object} input
 * @param {object} input.task      a stored task row (id, departmentId, status, dueAt, ownerLevel)
 * @param {string} input.trigger   ESCALATION_TRIGGERS member
 * @param {string} [input.categoryId] the issue's official category, for the SLA hours
 * @param {object} deps            {lookups}
 * @param {object} [options]       {now}
 * @returns {object} the decision, plus applied/notified/recipientRole
 */
export function escalateTaskOwnership({ task, trigger, categoryId = null }, deps, options = {}) {
  if (!isPlainObject(task) || typeof task.id !== 'string') {
    return Object.freeze({
      applied: false,
      shouldEscalate: false,
      reason: 'TASK_NOT_FOUND',
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  const nowIso = toIso(options.now)
  const history = getTaskEscalations(task.id)
  const decision = assessTaskOwnership(
    { ...task, categoryId: categoryId ?? task.categoryId ?? null },
    history,
    trigger,
    deps,
    { now: nowIso },
  )

  if (!decision.shouldEscalate) {
    // NOTHING IS WRITTEN on a refusal. A task that did not move must leave no
    // trace suggesting it did, or the next pass will read that trace as a rung
    // it never reached.
    return Object.freeze({
      ...decision,
      applied: false,
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  // ONE TRANSACTION: the ownership window and its history row move together,
  // or neither does. applyTaskEscalation guards on the level being left, so
  // two sweeps racing for the same rung cannot both win.
  const result = applyTaskEscalation(task.id, decision, { at: nowIso, note: decision.note })
  if (!result.ok) {
    return Object.freeze({
      ...decision,
      shouldEscalate: false,
      applied: false,
      reason: result.reason,
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  // Visible in the admin agents view alongside every other agent. The label is
  // a PLAIN LITERAL because the registry's completeness scanner cannot resolve
  // a variable and skipping it silently is how such a check starts lying.
  try {
    recordAgentRun({
      agent: 'Task Escalation Agent',
      grievanceId: task.grievanceId,
      action: 'task-ownership-escalated',
      detail: `${task.id}: ${decision.from} -> ${decision.to} (${decision.trigger})`,
      createdAt: nowIso,
    })
  } catch (error) {
    // The activity feed is best-effort. The escalation itself is committed.
    console.warn(`[task-ladder] activity not recorded for ${task.id}: ${error.message}`)
  }

  const { ids, role } = taskRecipientsFor(decision.to, task.departmentId)
  const notified = notifyAll(ids, task, decision, nowIso)

  return Object.freeze({
    ...decision,
    applied: true,
    at: nowIso,
    task: result.task,
    notified: Object.freeze(notified),
    recipientRole: role,
  })
}

/**
 * Tell anyone who should already have been told about a task promotion, and
 * was not.
 *
 * The same gap, and the same answer, as reconcileOwnershipNotices: the move is
 * transactional but a notification cannot join that transaction, so the
 * question is asked of the record rather than remembered. Idempotent by
 * observation - once the notification exists this sends nothing.
 *
 * @returns {string[]} the user ids newly notified
 */
export function reconcileTaskNotices(task, options = {}) {
  if (!isPlainObject(task) || typeof task.id !== 'string') return []
  const history = getTaskEscalations(task.id)
  const moves = taskMoves(history)
  if (moves.length === 0) return []

  const latest = moves.reduce((best, move) =>
    Date.parse(String(move.at ?? '')) >= Date.parse(String(best.at ?? '')) ? move : best,
  )
  if (!latest.at) return []

  const { ids } = taskRecipientsFor(latest.to, task.departmentId)
  const nowIso = toIso(options.now)
  const sent = []
  for (const userId of ids) {
    try {
      // SCOPED TO THIS TASK. Two tasks of one complaint, in one department,
      // escalating on the same sweep share a timestamp exactly; asking only
      // "was this user told about this complaint since then" would let the
      // first task's notice answer for the second, and the second officer
      // would never hear about work that is now theirs.
      if (
        hasTaskNotificationSince(userId, task.grievanceId, task.id, TASK_NOTICE_TYPE, latest.at)
      ) {
        continue
      }
      notifyOne(userId, task, latest, nowIso)
      sent.push(userId)
    } catch (error) {
      console.warn(`[task-ladder] notice not reconciled for ${task.id}: ${error.message}`)
    }
  }
  return sent
}

function notifyAll(ids, task, decision, nowIso) {
  const notified = []
  for (const userId of ids) {
    try {
      notifyOne(userId, task, decision, nowIso)
      notified.push(userId)
    } catch (error) {
      // One unreachable recipient must not stop the others being told, and
      // must not undo an escalation that is already on the record.
      console.warn(`[task-ladder] notification not delivered: ${error.message}`)
    }
  }
  return notified
}

function notifyOne(userId, task, decision, nowIso) {
  notifyWithPolicy(
    {
      userId,
      grievanceId: task.grievanceId,
      title:
        decision.to === OWNERSHIP_LEVELS.HUMAN_INTERVENTION
          ? 'Department task needs manual review'
          : 'Department task escalated to you',
      message: buildMessage(task, decision),
      type: TASK_NOTICE_TYPE,
      createdAt: nowIso,
    },
    {
      actor: LADDER_ACTOR,
      // The recipient came from the stored user directory, not from a request
      // session - which is the distinction the notify gate exists to record.
      provenance: NOTIFY_PROVENANCE.DIRECTORY,
      // The issue's official category, supplied by the sweep from the stored
      // issue row. Null rather than a guess when none is on file.
      categoryId: typeof task.categoryId === 'string' ? task.categoryId : null,
      grievanceId: task.grievanceId,
    },
  )
}

/**
 * The notification body.
 *
 * NO COMPLAINT TEXT AND NO CITIZEN DETAIL. The recipient opens the case to read
 * it; copying the description into a notification would scatter citizen text
 * into a table that has no redaction of its own. The task TITLE is the one
 * citizen-authored string this feature could leak, and it is deliberately not
 * included for the same reason.
 *
 * THE TASK ID IS INCLUDED, AND IS LOAD-BEARING. It names WHICH task of a
 * complaint this is about - a complaint can have several - and it is what
 * reconcileTaskNotices matches on to tell one task's notice from another's.
 * It is an opaque server-generated handle, already shown to the officers of
 * that department on their own board, and says nothing about the citizen.
 */
function buildMessage(task, decision) {
  const who = RUNG_WORDING[decision.to] ?? 'the next level'
  const why =
    decision.trigger === 'DISPUTE'
      ? 'the citizen disputed the resolution'
      : 'the previous deadline was missed'
  const when = decision.dueAt
    ? ` The new deadline is ${decision.dueAt}.`
    : ' No further automatic escalation is possible; a person must decide.'
  return `Task ${task.id} on complaint ${task.grievanceId} has been escalated to ${who} because ${why}.${when}`
}

function toIso(value) {
  if (value === undefined || value === null) return new Date().toISOString()
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}
