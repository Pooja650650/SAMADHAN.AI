// ---------------------------------------------------------------------------
// WHICH TASKS CAN START NOW, AND WHICH MUST WAIT (HackFusion extension 03).
//
// "One complaint can require several teams. Create linked tasks under the same
//  grievance. Give each task an owner, a deadline and a status. Show which
//  tasks can start now and which must wait... a burst pipe damages a road and
//  a streetlight. Water Supply repairs the pipe. Electricity can inspect the
//  light in parallel. Road repairs must wait until the leak is fixed."
//
// THIS MODULE IS PURE. It is handed an array of task rows and answers
// questions about them. No database, no clock, no request. That is what makes
// the cycle detector testable against a graph nobody could build through the
// API, and what keeps the rules in one place instead of scattered through
// route handlers.
//
// THE DEPENDENCY MODEL IS ONE PREREQUISITE PER TASK, which is what the schema
// stores (`grievance_tasks.depends_on_task_id`). Chains of any depth work -
// A waits for B waits for C - and so do any number of tasks waiting on the
// SAME prerequisite, which is how the brief's parallel example is expressed.
// A task that must wait for TWO unrelated prerequisites cannot be expressed;
// that needs a join table and is reported as a limitation rather than faked.
//
// WHY CYCLES MATTER HERE. A task whose prerequisite chain leads back to itself
// can never become ready, so the grievance can never complete - the case would
// sit open forever with no human able to see why. SQL can only refuse the
// one-step case (`depends_on_task_id <> id`); everything longer is detected
// here, before the edge is written.
// ---------------------------------------------------------------------------

/** Every state a task may be in. Mirrors the CHECK in data/taskStore.js. */
export const TASK_STATUS = Object.freeze({
  /** Waiting for a prerequisite. The safe default for a new dependent task. */
  BLOCKED: 'blocked',
  /** Nothing is in the way. May be claimed. */
  READY: 'ready',
  /** Claimed by an officer and under way. */
  IN_PROGRESS: 'in_progress',
  /** Finished. Releases anything waiting on it. */
  DONE: 'done',
  /** Abandoned. Does NOT release its dependants - see releasedBy(). */
  CANCELLED: 'cancelled',
})

/** States from which no further transition is possible. */
export const TERMINAL_STATUSES = Object.freeze([TASK_STATUS.DONE, TASK_STATUS.CANCELLED])

/**
 * The transitions a PERSON may ask for, and nothing else.
 *
 * Two absences are the point of this table, not oversights:
 *
 *   blocked -> ready    IS NOT HERE. Readiness is a CONSEQUENCE of a
 *                       prerequisite finishing, never a thing an officer may
 *                       assert. Allowing it by hand would let someone start
 *                       road repairs while the pipe is still leaking, which is
 *                       the exact failure the dependency exists to prevent.
 *   blocked -> done     IS NOT HERE either, for the same reason: a task cannot
 *                       be finished before the work it waits on.
 *
 * `cancelled` IS reachable from blocked, because abandoning work that is
 * waiting is legitimate - the dependency does not trap it.
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  [TASK_STATUS.BLOCKED]: Object.freeze([TASK_STATUS.CANCELLED]),
  [TASK_STATUS.READY]: Object.freeze([TASK_STATUS.IN_PROGRESS, TASK_STATUS.CANCELLED]),
  [TASK_STATUS.IN_PROGRESS]: Object.freeze([TASK_STATUS.DONE, TASK_STATUS.CANCELLED]),
  [TASK_STATUS.DONE]: Object.freeze([]),
  [TASK_STATUS.CANCELLED]: Object.freeze([]),
})

/**
 * Does finishing a prerequisite in this state release what waits on it?
 *
 * ONLY `done` DOES. A cancelled prerequisite means the work was abandoned, not
 * completed: releasing road repairs because the pipe repair was cancelled
 * would send a crew to resurface a road over a leak. A dependant whose
 * prerequisite is cancelled stays blocked and needs a person to decide what
 * happens next - which is the honest outcome.
 */
export function releasedBy(prerequisiteStatus) {
  return prerequisiteStatus === TASK_STATUS.DONE
}

/** Index tasks by id. Accepts rows in either snake or camel shape. */
export function indexTasks(tasks) {
  const byId = new Map()
  for (const task of tasks ?? []) {
    if (!task) continue
    const id = task.id ?? task.taskId
    if (typeof id !== 'string' || id === '') continue
    byId.set(id, normaliseTask(task))
  }
  return byId
}

function normaliseTask(task) {
  return {
    id: task.id ?? task.taskId,
    grievanceId: task.grievanceId ?? task.grievance_id ?? null,
    departmentId: task.departmentId ?? task.department_id ?? null,
    title: task.title ?? null,
    status: task.status ?? null,
    dependsOnTaskId: task.dependsOnTaskId ?? task.depends_on_task_id ?? null,
    ownerUserId: task.ownerUserId ?? task.owner_user_id ?? null,
    required: (task.required ?? 1) === 1 || task.required === true,
    dueAt: task.dueAt ?? task.due_at ?? null,
  }
}

/**
 * Would making `taskId` depend on `dependsOnId` create a cycle?
 *
 * Walks the prerequisite chain UPWARD from the proposed prerequisite. If the
 * walk reaches `taskId`, the edge would close a loop and must be refused.
 *
 * Returns the path that would close the loop, so a refusal can say WHICH tasks
 * are involved rather than only that something is wrong.
 *
 * @returns {{cycle: boolean, path: string[]}}
 */
export function wouldCycle(tasks, taskId, dependsOnId) {
  if (typeof dependsOnId !== 'string' || dependsOnId === '') return { cycle: false, path: [] }

  // The one case SQL already refuses, repeated here so callers get the same
  // answer whether or not the database is consulted.
  if (taskId === dependsOnId) return { cycle: true, path: [taskId, taskId] }

  const byId = indexTasks(tasks)
  const path = [taskId, dependsOnId]
  const seen = new Set([taskId])
  let cursor = dependsOnId

  // A bound as well as a visited-set: a pre-existing cycle in the stored data
  // must not spin this walk forever while it is being asked about a new edge.
  for (let step = 0; step < byId.size + 2; step += 1) {
    if (cursor === taskId) return { cycle: true, path }
    if (seen.has(cursor)) {
      // Reached a loop that does NOT include taskId. The proposed edge is
      // still unsafe - it attaches this task to a chain that never completes.
      return { cycle: true, path }
    }
    seen.add(cursor)

    const next = byId.get(cursor)?.dependsOnTaskId ?? null
    if (next === null) return { cycle: false, path: [] }
    path.push(next)
    cursor = next
  }

  // Ran out of steps with no end in sight: treat as unsafe. Failing closed on
  // an unreadable graph is the correct direction for a check that exists to
  // stop a case being trapped.
  return { cycle: true, path }
}

/**
 * Every cycle already present in a set of tasks.
 *
 * "Flag existing cycles for review." Data can become cyclic in ways the API
 * refuses - a direct database edit, a restored backup, a future bug - and an
 * officer screen needs to be able to say so rather than quietly showing tasks
 * that will never start.
 *
 * @returns {string[][]} each entry is the ids forming one loop
 */
export function findCycles(tasks) {
  const byId = indexTasks(tasks)
  const colour = new Map() // undefined = unvisited, 1 = visiting, 2 = done
  const cycles = []
  const seenKeys = new Set()

  for (const startId of byId.keys()) {
    if (colour.get(startId) === 2) continue

    const stack = []
    const onStack = new Set()
    let cursor = startId

    while (cursor !== null && cursor !== undefined) {
      if (onStack.has(cursor)) {
        // Found a loop: take the segment of the stack from this node onward.
        const loop = stack.slice(stack.indexOf(cursor))
        const key = [...loop].sort().join('>')
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          cycles.push(loop)
        }
        break
      }
      if (colour.get(cursor) === 2) break

      colour.set(cursor, 1)
      stack.push(cursor)
      onStack.add(cursor)
      cursor = byId.get(cursor)?.dependsOnTaskId ?? null
    }

    for (const id of stack) colour.set(id, 2)
  }

  return cycles
}

/**
 * What a task's status SHOULD be, given its prerequisite.
 *
 * Only ever answers for a task that has not started: a task already in
 * progress, done or cancelled is left exactly as it is. Readiness is about
 * whether work MAY begin, not about rewinding work that has.
 */
export function derivedStatus(task, prerequisite) {
  const current = task?.status ?? null
  if (current !== TASK_STATUS.BLOCKED && current !== TASK_STATUS.READY) return current

  // No prerequisite at all: nothing is in the way.
  if (!task?.dependsOnTaskId) return TASK_STATUS.READY
  if (!prerequisite) {
    // A prerequisite id that resolves to nothing. Fail closed: a task whose
    // dependency cannot be read must not be declared startable.
    return TASK_STATUS.BLOCKED
  }
  return releasedBy(prerequisite.status) ? TASK_STATUS.READY : TASK_STATUS.BLOCKED
}

/**
 * Why a task cannot start, in a sentence, or null when it can.
 */
export function blockingReason(task, prerequisite) {
  if (!task?.dependsOnTaskId) return null
  if (!prerequisite) return 'Its prerequisite task could not be found.'
  if (releasedBy(prerequisite.status)) return null
  if (prerequisite.status === TASK_STATUS.CANCELLED) {
    return `Waiting on ${prerequisite.id}, which was cancelled rather than completed.`
  }
  return `Waiting on ${prerequisite.id} (${prerequisite.status}).`
}

/**
 * Tasks whose readiness changes once `completedTaskId` is done.
 *
 * Returns ONLY the ids that genuinely move from blocked to ready, so a caller
 * writes the smallest possible set of rows and the history records real
 * transitions rather than no-ops.
 */
export function releasedDependants(tasks, completedTaskId) {
  const byId = indexTasks(tasks)
  const released = []
  for (const task of byId.values()) {
    if (task.dependsOnTaskId !== completedTaskId) continue
    if (task.status !== TASK_STATUS.BLOCKED) continue
    released.push(task.id)
  }
  return released
}

/**
 * May the parent grievance be closed?
 *
 * "The grievance must stay open until all required tasks are complete."
 *
 * REQUIRED TASKS ONLY. A task marked optional (`required = 0`) is work someone
 * thought worth tracking, not a condition of the case - holding a citizen's
 * complaint open for it would be the wrong trade.
 *
 * CANCELLED COUNTS AS SETTLED. A required task that was deliberately abandoned
 * has been decided upon by a person; it is not outstanding work. Only blocked,
 * ready and in-progress tasks hold the case open.
 *
 * A grievance with NO tasks is completable, which keeps every complaint that
 * predates this feature behaving exactly as it always did.
 *
 * @returns {{ok: boolean, pending: Array<{id, status, departmentId, title}>}}
 */
export function grievanceCompletable(tasks) {
  const pending = []
  for (const task of indexTasks(tasks).values()) {
    if (!task.required) continue
    if (task.status === TASK_STATUS.DONE || task.status === TASK_STATUS.CANCELLED) continue
    pending.push({
      id: task.id,
      status: task.status,
      departmentId: task.departmentId,
      title: task.title,
    })
  }
  return { ok: pending.length === 0, pending }
}

/**
 * The board an officer actually looks at: every task with its readiness
 * explained, plus the counts a queue header shows.
 *
 * `overdue` is computed against an injected `now` so a test can reason about
 * deadlines without waiting, and so nothing here reads the clock on its own.
 */
export function summariseTasks(tasks, { now = Date.now() } = {}) {
  const byId = indexTasks(tasks)
  const cycles = findCycles(tasks)
  const inACycle = new Set(cycles.flat())

  const rows = []
  for (const task of byId.values()) {
    const prerequisite = task.dependsOnTaskId ? byId.get(task.dependsOnTaskId) ?? null : null
    const overdue =
      typeof task.dueAt === 'string' &&
      task.dueAt !== '' &&
      !TERMINAL_STATUSES.includes(task.status) &&
      new Date(task.dueAt).getTime() < now

    rows.push({
      ...task,
      canStart: task.status === TASK_STATUS.READY,
      waitingOn: task.dependsOnTaskId ?? null,
      blockedReason: task.status === TASK_STATUS.BLOCKED ? blockingReason(task, prerequisite) : null,
      unassigned: task.ownerUserId === null,
      overdue,
      // Surfaced so a screen can warn rather than silently showing a task that
      // will never become ready.
      inCycle: inACycle.has(task.id),
    })
  }

  const count = (predicate) => rows.filter(predicate).length
  return {
    tasks: rows,
    cycles,
    counts: {
      total: rows.length,
      blocked: count((r) => r.status === TASK_STATUS.BLOCKED),
      ready: count((r) => r.status === TASK_STATUS.READY),
      inProgress: count((r) => r.status === TASK_STATUS.IN_PROGRESS),
      done: count((r) => r.status === TASK_STATUS.DONE),
      cancelled: count((r) => r.status === TASK_STATUS.CANCELLED),
      unassigned: count((r) => r.unassigned && !TERMINAL_STATUSES.includes(r.status)),
      overdue: count((r) => r.overdue),
      inCycle: inACycle.size,
    },
  }
}

/**
 * Has this task been handed back and forth without progress?
 *
 * "If departments keep returning the same task to one another without progress,
 *  stop the transfers and alert a senior officer."
 *
 * WHAT COUNTS AS "WITHOUT PROGRESS": transfers with no PROGRESSED, CLAIMED or
 * COMPLETED event between them. A task that was genuinely worked on and then
 * passed along is a hand-off, not a loop, and must not be penalised.
 *
 * THE RULE IS A REPEATED DEPARTMENT, not merely a count. A -> B -> A is a loop
 * at three events; A -> B -> C -> D is four transfers and is not. The test is
 * whether a department the task has ALREADY left is receiving it again with
 * nothing having happened in between.
 *
 * @param {Array} events  rows from listTaskEvents, oldest first
 * @returns {{looping: boolean, departments: string[], transfers: number}}
 */
export function detectHandoffLoop(events) {
  const visited = []
  let transfers = 0

  for (const event of events ?? []) {
    const name = event?.event ?? event?.name
    if (name === 'PROGRESSED' || name === 'CLAIMED' || name === 'COMPLETED') {
      // Real work happened. The slate is clean: anything after this is a fresh
      // hand-off chain, not a continuation of the old one.
      visited.length = 0
      transfers = 0
      continue
    }
    if (name !== 'TRANSFERRED') continue

    transfers += 1
    const from = event.fromDepartmentId ?? event.from_department_id ?? null
    const to = event.toDepartmentId ?? event.to_department_id ?? null
    if (from && visited.length === 0) visited.push(from)
    if (to) {
      if (visited.includes(to)) {
        return { looping: true, departments: [...visited, to], transfers }
      }
      visited.push(to)
    }
  }

  return { looping: false, departments: visited, transfers }
}
