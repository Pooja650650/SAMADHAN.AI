import { Router } from 'express'
import { HttpError } from '../errors.js'
import { notifyUsers } from '../notifyPolicy.js'
import {
  addTimelineEvent,
  applyTaskStatus,
  claimTaskFor,
  createTask,
  getGrievance,
  getGrievanceDepartmentId,
  getGrievanceRouting,
  getGrievanceTaskEvents,
  getIssue,
  getTask,
  getTaskEvents,
  listDepartmentTasks,
  listIssues,
  listOfficerIdsByDepartment,
  listTasks,
  newTaskId,
  recordLoopStopped,
  setIssue,
  transferTaskTo,
} from '../repository.js'
import { getLookups } from '../data/lookupStore.js'
import { categoryRelease } from '../policy/categoryRelease.js'
import { toOfficerIssue, toOfficerIssueList } from '../issueView.js'
import {
  ALLOWED_TRANSITIONS,
  TASK_STATUS,
  detectHandoffLoop,
  grievanceCompletable,
  releasedDependants,
  summariseTasks,
  wouldCycle,
} from '../policy/taskGraph.js'
import { clean } from '../validation.js'

// ---------------------------------------------------------------------------
// LINKED DEPARTMENT TASKS (HackFusion extension 03) - the officer's routes.
//
// "One complaint can require several teams... Show which tasks can start now
//  and which must wait."
//
// EVERY ROUTE HERE IS OFFICER-ONLY, by the mount in index.js, and every one of
// them re-checks the DEPARTMENT of the specific task being acted on - read
// from the database by primary key, never from the request body. Role and
// department are two different questions and both are asked.
//
// WHY THERE IS NO ADMIN WRITE PATH. An administrator can read every task
// through GET /api/grievances/:id/tasks and can change nothing. Departmental
// work is departmental: an admin claiming a Water task would put a name
// against work they are not going to do, and the audit trail would record a
// responsibility nobody actually took.
//
// A CITIZEN CANNOT REACH ANY OF THIS. There is no task route under /api/my,
// and nothing in the citizen projection carries a task, an owner or a
// department. Ownership is not a field a citizen can see, let alone set.
//
// EVERY WRITE IS ATTRIBUTED. The actor is req.user.id from the verified
// session and the timestamp is generated here; neither is ever taken from a
// caller. repository.js writes the history row in the same transaction as the
// change itself.
// ---------------------------------------------------------------------------

export const officerTasksRouter = Router()

/** The signed-in officer's own department, or a refusal. */
function ownDepartment(req) {
  const own = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  if (own === '') {
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }
  return own
}

/**
 * The task, if this officer's department owns it.
 *
 * 404 WHEN IT DOES NOT EXIST, 403 WHEN IT BELONGS ELSEWHERE. The distinction
 * matters: a task id is not a secret - an officer can legitimately be told
 * "that is Roads' task, not yours" - whereas inventing a 404 would make a
 * genuine authorization failure look like a typo and send them hunting.
 */
function departmentTask(req) {
  const own = ownDepartment(req)
  const task = getTask(req.params.taskId)
  if (!task) throw new HttpError(404, 'Task not found.')
  if (task.departmentId !== own) {
    throw new HttpError(403, 'This task belongs to another department.')
  }
  return { task, own }
}

// ===========================================================================
// Reading
// ===========================================================================

/**
 * GET /api/my-department/tasks - this department's board.
 *
 * Returns every task scoped to the officer's own department, each annotated
 * with whether it can start, what it is waiting on, whether it is unassigned
 * and whether it is overdue - which is the "show which tasks can start now and
 * which must wait" requirement, as data.
 */
officerTasksRouter.get('/tasks', (req, res) => {
  const own = ownDepartment(req)
  const tasks = listDepartmentTasks(own, { limit: 500 })

  // Readiness is explained against the FULL graph of each grievance, not just
  // this department's slice: a Roads task waits on a Water task, and a board
  // that could not see the Water task would be unable to say why.
  const byGrievance = new Map()
  for (const task of tasks) {
    if (!byGrievance.has(task.grievanceId)) {
      byGrievance.set(task.grievanceId, listTasks(task.grievanceId))
    }
  }
  const explained = new Map()
  for (const [, all] of byGrievance) {
    for (const row of summariseTasks(all).tasks) explained.set(row.id, row)
  }

  const data = tasks.map((task) => explained.get(task.id) ?? task)
  const count = (predicate) => data.filter(predicate).length
  res.json({
    data,
    meta: {
      departmentId: own,
      total: data.length,
      blocked: count((t) => t.status === TASK_STATUS.BLOCKED),
      ready: count((t) => t.status === TASK_STATUS.READY),
      inProgress: count((t) => t.status === TASK_STATUS.IN_PROGRESS),
      unassigned: count((t) => t.unassigned === true),
      overdue: count((t) => t.overdue === true),
      inCycle: count((t) => t.inCycle === true),
    },
  })
})

/**
 * GET /api/my-department/grievances/:id/tasks - the task graph for one case.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE BOARD. The board is scoped to this
 * department's own tasks, which is right for a queue - but a case drawer has
 * to show the WHOLE chain, including the Water task a Roads task is waiting
 * on. Without that, "blocked" would appear on screen with nothing to explain
 * it.
 *
 * SCOPED TO THE OFFICER'S OWN CASES, by the same rule that governs creating a
 * task: the grievance must be routed to their department. An officer cannot
 * read the task graph of another department's complaint.
 *
 * READ-ONLY. It writes nothing and changes nothing.
 */
officerTasksRouter.get('/grievances/:id/tasks', (req, res) => {
  const own = ownDepartment(req)
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  const all = listTasks(grievance.id)

  // TWO WAYS TO BE ENTITLED TO THIS CASE, AND THE SECOND IS NEW.
  //
  // The first is the original rule: the complaint itself is routed to this
  // department. The second exists because a complaint can now be split across
  // several departments - a burst pipe AND a damaged footpath under one
  // reference number. Water Supply holds a task on a complaint routed to
  // Roads, and under the original rule alone they could claim that task and
  // then be refused the case drawer explaining it.
  //
  // BOTH ARE READ FROM THE DATABASE. `own` is the department on the verified
  // session and the tasks come from the stored rows; nothing here consults a
  // request body or a query parameter. An officer with no task on a complaint
  // routed elsewhere is refused exactly as before.
  const caseDepartment = getGrievanceDepartmentId(grievance.id)
  const holdsATask = all.some((task) => task.departmentId === own)
  if (caseDepartment !== own && !holdsATask) {
    throw new HttpError(403, 'This complaint belongs to another department.')
  }
  const summary = summariseTasks(all)
  const completable = grievanceCompletable(all)

  res.json({
    data: {
      grievanceId: grievance.id,
      tasks: summary.tasks,
      events: getGrievanceTaskEvents(grievance.id),
      // Named so the drawer can explain WHY the case cannot be closed, rather
      // than only discovering it when somebody presses resolve.
      canResolve: completable.ok,
      pending: completable.pending,
      cycles: summary.cycles,
      // ADDITIVE, AND SCOPED PER ISSUE. The drawer can say which part of the
      // citizen's report each task answers and which part is still waiting to
      // be placed - but an officer who is here only because they hold ONE task
      // gets the other departments' parts as shape without words. See
      // issueTextWithheld for the rule and why each branch exists.
      //
      // Both inputs come from the server: `own` is the department on the
      // verified session, `caseDepartment` is read from the stored row.
      issues: toOfficerIssueList(listIssues(grievance.id), getLookups(), {
        officerDepartmentId: own,
        caseDepartmentId: caseDepartment,
        release: categoryRelease,
      }),
      routingMode: getGrievanceRouting(grievance.id)?.routingMode ?? 'SINGLE',
    },
    meta: summary.counts,
  })
})

/**
 * POST /api/my-department/issues/:issueId/review - an officer's decision on
 * one part of a complaint.
 *
 * AN ISSUE IS NEVER REJECTED BY THE SYSTEM. The router refuses to place a part
 * it cannot match, and that refusal is a NEEDS_REVIEW row, not a rejection.
 * Deciding that a reported problem is not a separate matter is a judgement
 * about a citizen's complaint, so it takes a named officer, an authorisation
 * check and an audit trail - which is what this route is.
 *
 * WHO MAY DECIDE. An officer of the department the issue was routed to, or -
 * for an issue that has no department precisely because it could not be
 * placed - an officer of the department holding the complaint. Both are read
 * from the stored rows and the verified session; neither is ever taken from
 * the request.
 */
officerTasksRouter.post('/issues/:issueId/review', (req, res) => {
  const own = ownDepartment(req)
  const issue = getIssue(req.params.issueId)
  if (!issue) throw new HttpError(404, 'Issue not found.')

  const caseDepartment = getGrievanceDepartmentId(issue.grievanceId)
  const entitled = issue.departmentId ? issue.departmentId === own : caseDepartment === own
  if (!entitled) {
    throw new HttpError(403, 'This issue belongs to another department.')
  }

  const decision = clean(req.body?.decision, 20).toUpperCase()
  if (decision !== 'CONFIRM' && decision !== 'REJECT') {
    throw new HttpError(400, 'decision must be CONFIRM or REJECT.', { code: 'UNKNOWN_DECISION' })
  }
  // A rejection is a refusal to act on part of someone's complaint, so it is
  // never accepted without a stated reason an auditor can read back.
  const note = clean(req.body?.note, 400)
  if (decision === 'REJECT' && note === '') {
    throw new HttpError(400, 'A rejection must say why.', { code: 'REASON_REQUIRED' })
  }

  const at = new Date().toISOString()

  // A CONFIRM NEVER MOVES AN ISSUE BACKWARDS.
  //
  // The lifecycle today writes only 'pending_review' (unplaced at intake),
  // 'ready' (placed at intake) and 'rejected' (an officer's decision), so an
  // unconditional `status: 'ready'` is harmless at this moment. The CHECK
  // constraint already admits 'blocked', 'in_progress', 'resolved' and
  // 'cancelled', though, and the first thing that starts writing them would
  // find a second confirmation silently resetting work in progress back to
  // 'ready' - a bug with no symptom until someone noticed the wrong state.
  //
  // So a confirmation only moves an issue INTO the working state from one
  // that is not working yet. An issue already at or past 'ready' keeps the
  // status it has, and only its review_state is affirmed. This adds no new
  // workflow and no new vocabulary; it declines to overwrite a value this
  // route did not set.
  const CONFIRM_MAY_REPLACE = new Set(['pending_review', 'rejected'])
  const fields = {
    reviewState: decision === 'REJECT' ? 'REJECTED' : 'CONFIRMED',
    // WHO decided, recorded with the decision itself. 'AI_DETECTED' describes
    // how the issue was FOUND and stays true; the review state and this line
    // record that a person then ruled on it.
    resolutionReason: `OFFICER_${decision}:${req.user.id}:${note || 'confirmed'}`,
    updatedAt: at,
  }
  if (decision === 'REJECT') {
    fields.status = 'rejected'
  } else if (CONFIRM_MAY_REPLACE.has(issue.status)) {
    fields.status = 'ready'
  }
  const updated = setIssue(issue.id, fields)

  // The complaint's own record of the decision, in the citizen's history.
  addTimelineEvent(issue.grievanceId, {
    at,
    actor: 'Officer',
    action: decision === 'REJECT' ? 'Part of complaint set aside' : 'Part of complaint confirmed',
    note: note || null,
    type: 'officer',
  })

  res.json({ data: toOfficerIssue(updated, getLookups()) })
})

/** GET /api/my-department/tasks/:taskId - one task with its full history. */
officerTasksRouter.get('/tasks/:taskId', (req, res) => {
  const { task } = departmentTask(req)
  const all = listTasks(task.grievanceId)
  const summary = summariseTasks(all)
  const events = getTaskEvents(task.id)
  res.json({
    data: {
      task: summary.tasks.find((row) => row.id === task.id) ?? task,
      // The whole graph for this grievance, so a screen can draw the chain.
      siblings: summary.tasks,
      events,
      loop: detectHandoffLoop(events),
    },
  })
})

// ===========================================================================
// Creating
// ===========================================================================

/**
 * POST /api/my-department/grievances/:id/tasks - add a linked task.
 *
 * WHO MAY CREATE: an officer of the department the grievance is currently
 * routed to. They are the team holding the case, so they are the ones who
 * discover that a burst pipe has also damaged a road.
 *
 * THE NEW TASK MAY BE FOR ANOTHER DEPARTMENT - that is the entire point of a
 * linked task - but it is created UNASSIGNED and only an officer of THAT
 * department can claim it. Nobody can push work onto a named individual.
 *
 * A DEPENDENCY IS CHECKED BEFORE IT IS WRITTEN. An edge that would close a
 * loop is refused with the path that would have closed it.
 */
officerTasksRouter.post('/grievances/:id/tasks', (req, res) => {
  const own = ownDepartment(req)
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  const caseDepartment = getGrievanceDepartmentId(grievance.id)
  if (!caseDepartment) {
    throw new HttpError(409, 'This complaint has not been routed to a department yet.')
  }
  if (caseDepartment !== own) {
    throw new HttpError(403, 'This complaint belongs to another department.')
  }

  const body = req.body ?? {}
  const title = clean(body.title, 200)
  const departmentId = clean(body.departmentId, 40)
  if (!title) throw new HttpError(400, 'A task needs a title.')
  if (!departmentId) throw new HttpError(400, 'A task needs a department.')

  // The prerequisite, if one was named. It must belong to the SAME grievance:
  // a task cannot wait on work filed under a different complaint, and allowing
  // it would let one case silently hold another hostage.
  const dependsOnTaskId = clean(body.dependsOnTaskId, 64) || null
  const siblings = listTasks(grievance.id)
  if (dependsOnTaskId) {
    const prerequisite = siblings.find((task) => task.id === dependsOnTaskId)
    if (!prerequisite) {
      throw new HttpError(400, 'The prerequisite task does not belong to this complaint.', {
        code: 'PREREQUISITE_NOT_FOUND',
      })
    }
  }

  const id = newTaskId()
  // A brand-new task is not yet in `siblings`, so it is added to the graph the
  // cycle check walks. With a single prerequisite per task a new node cannot
  // close a loop on its own - but checking unconditionally means the rule
  // still holds if the model ever grows.
  const probe = [...siblings, { id, dependsOnTaskId }]
  const { cycle, path } = wouldCycle(probe, id, dependsOnTaskId)
  if (cycle) {
    throw new HttpError(409, 'That dependency would create a loop of tasks that can never start.', {
      code: 'DEPENDENCY_CYCLE',
      path,
    })
  }

  // BLOCKED UNLESS NOTHING IS IN THE WAY. A task waiting on work that is not
  // finished starts blocked; one with no prerequisite, or whose prerequisite
  // is already done, starts ready.
  const prerequisite = dependsOnTaskId
    ? siblings.find((task) => task.id === dependsOnTaskId)
    : null
  const status =
    !dependsOnTaskId || prerequisite?.status === TASK_STATUS.DONE
      ? TASK_STATUS.READY
      : TASK_STATUS.BLOCKED

  const at = new Date().toISOString()
  const created = createTask(
    {
      id,
      grievanceId: grievance.id,
      departmentId,
      title,
      status,
      dependsOnTaskId,
      required: body.required === false ? false : true,
      dueAt: clean(body.dueAt, 40) || null,
      createdAt: at,
      updatedAt: at,
    },
    { actorUserId: req.user.id, note: clean(body.note, 500) || null },
  )

  res.status(201).json({ data: created })
})

// ===========================================================================
// Claiming
// ===========================================================================

/**
 * POST /api/my-department/tasks/:taskId/claim
 *
 * "Give each task an owner" - by the owner stepping forward, never by the
 * system choosing one. Tasks are created unassigned and stay that way until
 * an officer of the right department claims one.
 *
 * TWO OFFICERS PRESSING AT ONCE: the conditional UPDATE in the repository lets
 * exactly one win. The other is told who holds it, with 409.
 */
officerTasksRouter.post('/tasks/:taskId/claim', (req, res) => {
  const { task } = departmentTask(req)

  if (task.status === TASK_STATUS.BLOCKED) {
    throw new HttpError(409, 'This task is still waiting on another task.', {
      code: 'TASK_BLOCKED',
      waitingOn: task.dependsOnTaskId,
    })
  }
  if (task.status !== TASK_STATUS.READY) {
    throw new HttpError(409, `A task that is ${task.status} cannot be claimed.`, {
      code: 'TASK_NOT_READY',
      status: task.status,
    })
  }

  const result = claimTaskFor(task.id, req.user.id, new Date().toISOString())
  if (!result.ok) {
    throw new HttpError(409, 'Another officer claimed this task first.', {
      code: result.reason,
      ownerUserId: result.task?.ownerUserId ?? null,
    })
  }

  // The rest of the department learns the work is taken, so two officers do
  // not both start on it. `excludeUserId` keeps the claimer from being told
  // about their own action.
  notifyTaskWatchers(task.departmentId, req.user.id, {
    grievanceId: task.grievanceId,
    title: 'Task claimed',
    message: `${task.id} (${task.title}) was claimed in your department.`,
    type: 'task',
  })

  res.json({ data: result.task })
})

// ===========================================================================
// Progress and completion
// ===========================================================================

/**
 * POST /api/my-department/tasks/:taskId/status
 *
 * ONLY THE OWNER MAY MOVE A CLAIMED TASK. Being in the right department is
 * what lets an officer claim; having claimed is what lets them report. A
 * colleague who believes the work is done should claim it or ask the owner,
 * not overwrite someone else's account of their own work.
 *
 * THE TRANSITION TABLE IS THE AUTHORITY. blocked -> ready and blocked -> done
 * are absent from it by design, so no request can start or finish work that is
 * still waiting on a prerequisite.
 *
 * COMPLETING RELEASES WHAT WAS WAITING, in the same transaction.
 */
officerTasksRouter.post('/tasks/:taskId/status', (req, res) => {
  const { task } = departmentTask(req)
  const to = clean(req.body?.status, 40)

  if (!Object.values(TASK_STATUS).includes(to)) {
    throw new HttpError(400, `Status must be one of: ${Object.values(TASK_STATUS).join(', ')}`)
  }

  const allowed = ALLOWED_TRANSITIONS[task.status] ?? []
  if (!allowed.includes(to)) {
    throw new HttpError(409, `A task that is ${task.status} cannot become ${to}.`, {
      code: 'TRANSITION_NOT_ALLOWED',
      from: task.status,
      to,
      allowed: [...allowed],
    })
  }

  if (task.ownerUserId === null) {
    throw new HttpError(409, 'Claim this task before reporting on it.', { code: 'TASK_UNCLAIMED' })
  }
  if (task.ownerUserId !== req.user.id) {
    throw new HttpError(403, 'Only the officer who claimed this task can update it.', {
      code: 'NOT_TASK_OWNER',
    })
  }

  // Which dependants this completion frees. Computed BEFORE the write, from
  // the stored graph, so the transaction knows exactly what it is releasing.
  const releaseIds =
    to === TASK_STATUS.DONE ? releasedDependants(listTasks(task.grievanceId), task.id) : []

  const result = applyTaskStatus(task.id, {
    from: task.status,
    to,
    at: new Date().toISOString(),
    actorUserId: req.user.id,
    note: clean(req.body?.note, 500) || null,
    releaseIds,
  })

  if (!result.ok) {
    throw new HttpError(409, 'This task changed while you were working on it. Reload and retry.', {
      code: result.reason,
    })
  }

  if (to === TASK_STATUS.DONE) {
    notifyTaskWatchers(task.departmentId, req.user.id, {
      grievanceId: task.grievanceId,
      title: 'Task completed',
      message: `${task.id} (${task.title}) was completed.`,
      type: 'task',
    })
    // THE RELEASED WORK IS THE POINT. A department whose task has just become
    // startable is told so, which is what turns "road repairs wait for the
    // pipe" into something anyone notices without watching a board.
    for (const releasedId of result.released) {
      const released = getTask(releasedId)
      if (!released) continue
      notifyTaskWatchers(released.departmentId, null, {
        grievanceId: released.grievanceId,
        title: 'Task ready to start',
        message: `${released.id} (${released.title}) is no longer blocked — ${task.id} is complete.`,
        type: 'task',
      })
    }
  }

  res.json({ data: result.task, meta: { released: result.released } })
})

// ===========================================================================
// Transfers
// ===========================================================================

/**
 * POST /api/my-department/tasks/:taskId/transfer
 *
 * "Keep the transfer history." Every hand-off records who sent it, where from,
 * where to, when, and WHY - the reason is required, because a transfer with no
 * stated reason is exactly the kind of hand-off the loop rule exists to catch.
 *
 * THE RECEIVING DEPARTMENT MUST BE A DIFFERENT ONE, and the task arrives
 * unassigned: the sending officer's name does not travel with it.
 *
 * A LOOP IS DETECTED AND RECORDED HERE. If this hand-off returns the task to a
 * department it has already left with no work done in between, the transfer is
 * refused and a LOOP_STOPPED event is written naming the officer who hit it -
 * which is how "show who takes responsibility when the loop stops" is
 * answerable afterwards.
 */
officerTasksRouter.post('/tasks/:taskId/transfer', (req, res) => {
  const { task, own } = departmentTask(req)
  const toDepartmentId = clean(req.body?.departmentId, 40)
  const note = clean(req.body?.note, 500)

  if (!toDepartmentId) throw new HttpError(400, 'A transfer needs a destination department.')
  if (!note) {
    throw new HttpError(400, 'A transfer needs a reason.', { code: 'TRANSFER_REASON_REQUIRED' })
  }
  if (toDepartmentId === own) {
    throw new HttpError(400, 'That task is already with your department.')
  }
  if (task.status === TASK_STATUS.DONE || task.status === TASK_STATUS.CANCELLED) {
    throw new HttpError(409, `A task that is ${task.status} cannot be transferred.`, {
      code: 'TASK_SETTLED',
    })
  }

  const at = new Date().toISOString()
  const events = getTaskEvents(task.id)

  // Would this hand-off close a loop? The question is asked against the
  // history as it stands, with the proposed move appended.
  const probe = [...events, { event: 'TRANSFERRED', fromDepartmentId: own, toDepartmentId }]
  const loop = detectHandoffLoop(probe)
  if (loop.looping) {
    recordLoopStopped(task.id, {
      at,
      actorUserId: req.user.id,
      note:
        `Transfer to ${toDepartmentId} refused: the task has already been through ` +
        `${loop.departments.join(' -> ')} without progress. Escalated for a senior officer.`,
    })
    throw new HttpError(409, 'This task has been passed between departments without progress. A senior officer has been alerted.', {
      code: 'HANDOFF_LOOP_STOPPED',
      departments: loop.departments,
      transfers: loop.transfers,
    })
  }

  const result = transferTaskTo(task.id, {
    fromDepartmentId: own,
    toDepartmentId,
    at,
    actorUserId: req.user.id,
    note,
  })
  if (!result.ok) {
    throw new HttpError(409, 'This task could not be transferred.', { code: result.reason })
  }

  // THE RECEIVING DEPARTMENT IS TOLD. Work arriving unannounced is how a task
  // sits unclaimed until somebody happens to look at a queue.
  notifyTaskWatchers(toDepartmentId, req.user.id, {
    grievanceId: task.grievanceId,
    title: 'Task transferred to your department',
    message: `${task.id} (${task.title}) was transferred from ${own}. Reason: ${note}`,
    type: 'task',
  })

  res.json({ data: result.task })
})

/**
 * Tell a department's officers that one of their tasks moved.
 *
 * REUSES THE EXISTING NOTIFICATION PATH ENTIRELY - notifyUsers, the same
 * function routes/grievances.js and routes/my.js already call, which runs the
 * notification policy gate and writes to the same table the bell reads. No
 * second system, no new delivery mechanism, and no change to how any existing
 * notification behaves.
 *
 * `type: 'task'` is a NEW value in an existing column. The column is
 * `TEXT NOT NULL DEFAULT 'update'` with no CHECK, and NotificationBell.jsx
 * falls back to a default icon for a type it does not recognise, so this adds
 * a category without breaking any reader.
 *
 * NEVER THROWS, and never blocks the action that caused it: notifyUsers
 * swallows per-recipient failures by design, and a task must not fail to be
 * claimed because a notification could not be written.
 */
function notifyTaskWatchers(departmentId, excludeUserId, payload) {
  try {
    if (!departmentId) return
    notifyUsers(listOfficerIdsByDepartment(departmentId), {
      ...payload,
      createdAt: new Date().toISOString(),
    }, { actor: 'HUMAN_OFFICER', excludeUserId })
  } catch {
    /* delivery is best-effort; the task change has already been committed */
  }
}
