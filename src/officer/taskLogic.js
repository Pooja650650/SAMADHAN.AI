// ---------------------------------------------------------------------------
// WHAT AN OFFICER MAY SEE AND PRESS (HackFusion extension 03, frontend).
//
// THE BACKEND IS THE ONLY AUTHORITY. Nothing in this file decides whether an
// action is permitted - server/src/routes/tasks.js does that, re-reading the
// task's department and owner from the database on every request. What these
// helpers decide is whether a BUTTON IS WORTH OFFERING, which is a question
// about the interface, not about permission.
//
// The difference matters: a disabled button is a courtesy, and the screen
// still has to handle a 403 or a 409 arriving anyway - because the task may
// have been claimed, transferred or completed by somebody else between the
// page loading and the click. Every caller of these helpers treats the
// server's refusal as the real answer.
//
// NOTHING HERE IS HARDCODED ABOUT POLICY. Statuses come from the API rows and
// the transition rules mirror the server's table; there is no department list,
// no task title and no count that did not arrive over HTTP.
//
// Pure: no React, no network. Testable without a browser.
// ---------------------------------------------------------------------------

/** The statuses the API returns. Mirrors policy/taskGraph.js TASK_STATUS. */
export const TASK_STATUS = Object.freeze({
  BLOCKED: 'blocked',
  READY: 'ready',
  IN_PROGRESS: 'in_progress',
  DONE: 'done',
  CANCELLED: 'cancelled',
})

/** Human labels. The API speaks snake_case; a person should not have to. */
export const STATUS_LABELS = Object.freeze({
  blocked: 'Blocked',
  ready: 'Ready',
  in_progress: 'In progress',
  done: 'Completed',
  cancelled: 'Cancelled',
})

export const statusLabel = (status) => STATUS_LABELS[status] ?? status ?? 'Unknown'

/**
 * The transitions the server will entertain, mirrored for button state.
 *
 * DELIBERATELY IDENTICAL TO THE SERVER'S TABLE, including its two absences:
 * blocked cannot become ready and blocked cannot become done. A screen that
 * offered either would be inviting a refusal and teaching an officer that the
 * buttons lie.
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  blocked: Object.freeze(['cancelled']),
  ready: Object.freeze(['in_progress', 'cancelled']),
  in_progress: Object.freeze(['done', 'cancelled']),
  done: Object.freeze([]),
  cancelled: Object.freeze([]),
})

export const allowedTransitions = (status) => ALLOWED_TRANSITIONS[status] ?? []

/** Work that is finished one way or the other. */
export const isSettled = (task) =>
  task?.status === TASK_STATUS.DONE || task?.status === TASK_STATUS.CANCELLED

/**
 * May this officer be OFFERED the claim button?
 *
 * Ready, unclaimed, and in their own department - which the board already
 * guarantees, because the server scopes it. The department test is repeated
 * anyway so the panel inside a case drawer, which can show OTHER departments'
 * tasks, gets the same answer.
 */
export function canClaim(task, officer) {
  if (!task || !officer) return false
  if (task.status !== TASK_STATUS.READY) return false
  if (task.ownerUserId) return false
  return task.departmentId === officer.departmentId
}

/**
 * May this officer be offered status buttons?
 *
 * Only the officer who claimed it. Being in the right department is what lets
 * someone claim; having claimed is what lets them report on their own work.
 */
export function canChangeStatus(task, officer) {
  if (!task || !officer) return false
  if (isSettled(task)) return false
  if (!task.ownerUserId) return false
  return task.ownerUserId === officer.id && allowedTransitions(task.status).length > 0
}

/**
 * May this officer be offered the transfer button?
 *
 * Any officer of the holding department, claimed or not: handing work to the
 * right team should not require claiming it first. Settled work cannot move.
 */
export function canTransfer(task, officer) {
  if (!task || !officer) return false
  if (isSettled(task)) return false
  return task.departmentId === officer.departmentId
}

/** True when this task is held by the signed-in officer. */
export const isMine = (task, officer) =>
  Boolean(task?.ownerUserId && officer?.id && task.ownerUserId === officer.id)

/**
 * The counts the board header shows.
 *
 * COMPUTED FROM THE ROWS THE API RETURNED, never from a separate endpoint that
 * could disagree with the list underneath it. `unassigned`, `overdue` and
 * `inCycle` are flags the server already derived; this only tallies them.
 */
export function summarise(tasks, officer) {
  const rows = Array.isArray(tasks) ? tasks : []
  const count = (predicate) => rows.filter(predicate).length
  return {
    total: rows.length,
    unassigned: count((t) => !t.ownerUserId && !isSettled(t)),
    mine: count((t) => isMine(t, officer) && !isSettled(t)),
    blocked: count((t) => t.status === TASK_STATUS.BLOCKED),
    ready: count((t) => t.status === TASK_STATUS.READY),
    inProgress: count((t) => t.status === TASK_STATUS.IN_PROGRESS),
    overdue: count((t) => t.overdue === true),
    completed: count((t) => t.status === TASK_STATUS.DONE),
    cancelled: count((t) => t.status === TASK_STATUS.CANCELLED),
    inCycle: count((t) => t.inCycle === true),
  }
}

/** The filters the board offers, as predicates over API rows. */
export const TASK_FILTERS = Object.freeze({
  all: { label: 'All', match: () => true },
  unassigned: { label: 'Unassigned', match: (t) => !t.ownerUserId && !isSettled(t) },
  mine: { label: 'Mine', match: (t, officer) => isMine(t, officer) && !isSettled(t) },
  blocked: { label: 'Blocked', match: (t) => t.status === TASK_STATUS.BLOCKED },
  overdue: { label: 'Overdue', match: (t) => t.overdue === true },
  completed: { label: 'Completed', match: (t) => isSettled(t) },
})

export function applyFilter(tasks, key, officer) {
  const filter = TASK_FILTERS[key] ?? TASK_FILTERS.all
  return (Array.isArray(tasks) ? tasks : []).filter((task) => filter.match(task, officer))
}

/**
 * A short sentence explaining why a task cannot start.
 *
 * THE SERVER'S OWN WORDS WHERE IT GAVE THEM. `blockedReason` arrives already
 * written ("Waiting on TSK-… (in_progress)"); this only supplies a fallback
 * for a row that carries the dependency but no sentence.
 */
export function waitingText(task) {
  if (!task) return null
  if (task.blockedReason) return task.blockedReason
  if (task.status === TASK_STATUS.BLOCKED && task.waitingOn) {
    return `Waiting on ${task.waitingOn}.`
  }
  return null
}

/**
 * Why the parent grievance cannot be closed, in a sentence, or null.
 *
 * Built from the admin/officer task payload's own `pending` list, so the
 * screen says exactly what the server would refuse on.
 */
export function outstandingText(pending) {
  const rows = Array.isArray(pending) ? pending : []
  if (rows.length === 0) return null
  const names = rows.map((row) => `${row.id}${row.departmentId ? ` (${row.departmentId})` : ''}`)
  return rows.length === 1
    ? `This complaint cannot be closed yet: ${names[0]} is still outstanding.`
    : `This complaint cannot be closed yet: ${rows.length} required tasks are still outstanding — ${names.join(', ')}.`
}

/**
 * A readable message for a refusal the server sent back.
 *
 * THE SERVER'S SENTENCE IS PREFERRED, ALWAYS. These fallbacks exist only for
 * a transport failure that produced no body; inventing an explanation when the
 * server gave one would risk contradicting it.
 */
const CODE_FALLBACKS = Object.freeze({
  TASK_BLOCKED: 'That task is still waiting on another task.',
  TASK_NOT_READY: 'That task is no longer available to claim.',
  ALREADY_CLAIMED: 'Another officer claimed this task first.',
  NOT_READY: 'That task is no longer available to claim.',
  TASK_UNCLAIMED: 'Claim this task before reporting on it.',
  NOT_TASK_OWNER: 'Only the officer who claimed this task can update it.',
  TRANSITION_NOT_ALLOWED: 'That change is not allowed from the task’s current state.',
  TRANSFER_REASON_REQUIRED: 'A transfer needs a reason.',
  TASK_SETTLED: 'That task is already finished.',
  HANDOFF_LOOP_STOPPED:
    'This task has been passed between departments without progress. A senior officer has been alerted.',
  STATE_CHANGED: 'This task changed while you were working on it. Reload and try again.',
  DEPENDENCY_CYCLE: 'That dependency would create a loop of tasks that can never start.',
  PREREQUISITE_NOT_FOUND: 'That prerequisite does not belong to this complaint.',
})

export function refusalText(error) {
  if (error?.message) return error.message
  if (error?.code && CODE_FALLBACKS[error.code]) return CODE_FALLBACKS[error.code]
  return 'That action could not be completed. Please try again.'
}

/**
 * Is this refusal one the screen should recover from by reloading?
 *
 * A 409 means the task moved underneath the officer - somebody else claimed
 * it, or finished it. The honest response is to refresh so they are looking at
 * what is actually true, rather than leaving a stale row on screen.
 */
export const shouldReload = (error) => error?.status === 409 || error?.status === 403


// ---------------------------------------------------------------------------
// THE PARTS OF A COMPLAINT (schema version 7).
//
// A complaint can name several problems at once, and each one is routed on its
// own. These turn an issue row into the two short strings a drawer needs, and
// they are here - beside the task helpers - because the panel that shows them
// is the panel that shows the tasks they produced.
// ---------------------------------------------------------------------------

/** Which department an issue went to, or an honest statement that none did. */
export function issueDepartmentText(issue) {
  if (!issue) return ''
  if (issue.department) return issue.department
  if (issue.departmentId) return `Department ${issue.departmentId}`
  // NOT a guess and NOT a blank. An unplaced part is the one an officer has to
  // do something about, so it says so.
  return 'No department yet'
}

/** What is happening to one part of a complaint, in plain words. */
export function issueStateText(issue) {
  switch (issue?.reviewState) {
    case 'CONFIRMED':
      return 'Matched to a department'
    case 'REJECTED':
      return 'Set aside by an officer'
    case 'NEEDS_REVIEW':
      return 'Needs an officer to place it'
    default:
      return 'Not yet reviewed'
  }
}

/** The issue one task answers, or null for a manually created task. */
export function issueForTask(task, issues) {
  if (!task?.issueId || !Array.isArray(issues)) return null
  return issues.find((issue) => issue.id === task.issueId) ?? null
}


/**
 * The wording for a part of a complaint whose text this officer may not read.
 *
 * NOT A BLANK. A missing line reads as a bug or as "nothing was reported";
 * saying plainly that the words belong to another department's part of the
 * case is both true and more useful. The server decides this - the browser
 * only renders what it was given.
 */
export function issueWithheldText(issue) {
  switch (issue?.withheld) {
    case 'RESTRICTED_CATEGORY':
      return 'This part is in a protected category and is handled by its own department.'
    case 'OTHER_DEPARTMENT':
      return 'This part belongs to another department.'
    default:
      return ''
  }
}

/** True when the server sent this issue's own wording. */
export function hasIssueText(issue) {
  return typeof issue?.issue === 'string' && issue.issue.trim() !== ''
}
