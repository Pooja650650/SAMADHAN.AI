// ---------------------------------------------------------------------------
// READING AND WRITING TASKS (HackFusion extension 03).
//
// SEPARATE FROM data/taskStore.js ON PURPOSE. That module is the SCHEMA - the
// DDL the migration runs - and tests/schemaV5.test.js asserts, by name, that
// it contains no UPDATE, DELETE, DROP or ALTER. That assertion is what proves
// the v5 migration cannot destroy data, and it is worth keeping literal, so
// the statements that legitimately change a task row live here instead.
//
// Every function takes an INJECTED handle, like data/evidenceStore.js, so a
// test can pass a temporary database and nothing here can reach the protected
// one.
//
// THE HISTORY TABLE IS APPEND-ONLY. There is an INSERT for events and no
// UPDATE or DELETE anywhere in this file that touches grievance_task_events -
// "keep the transfer history" is enforced by the absence of a statement that
// could remove one.
// ---------------------------------------------------------------------------
const TASK_COLUMNS = `id, grievance_id, department_id, title, status,
  depends_on_task_id, owner_user_id, required, due_at, created_at, updated_at,
  issue_id, owner_level, owner_due_at`

/** Row -> the camelCase shape the rest of the server speaks. */
export function mapTaskRow(row) {
  if (!row) return null
  return {
    id: row.id,
    grievanceId: row.grievance_id,
    departmentId: row.department_id,
    title: row.title,
    status: row.status,
    dependsOnTaskId: row.depends_on_task_id,
    ownerUserId: row.owner_user_id,
    required: row.required === 1,
    dueAt: row.due_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Schema version 7: issue linkage and independent ownership ladder.
    issueId: row.issue_id ?? null,
    ownerLevel: row.owner_level ?? 'DUTY_OFFICER',
    ownerDueAt: row.owner_due_at ?? null,
  }
}

export function insertTask(db, task) {
  db.prepare(
    `INSERT INTO grievance_tasks
       (id, grievance_id, department_id, title, status, depends_on_task_id,
        owner_user_id, required, due_at, created_at, updated_at,
        issue_id, owner_level, owner_due_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    task.id,
    task.grievanceId,
    task.departmentId,
    task.title,
    task.status,
    task.dependsOnTaskId ?? null,
    // OWNER IS NOT A PARAMETER. A task is created unassigned, always; the only
    // way an owner appears is claimTask(). Leaving it out of the statement
    // means a caller cannot set one even by mistake.
    task.required === false ? 0 : 1,
    task.dueAt ?? null,
    task.createdAt,
    task.updatedAt ?? task.createdAt,
    task.issueId ?? null,
    task.ownerLevel ?? 'DUTY_OFFICER',
    task.ownerDueAt ?? null,
  )
  return getTask(db, task.id)
}

export function getTask(db, id) {
  if (typeof id !== 'string' || id === '') return null
  return mapTaskRow(
    db.prepare(`SELECT ${TASK_COLUMNS} FROM grievance_tasks WHERE id = ?`).get(id),
  )
}

/** Every task under one grievance, oldest first. */
export function listTasksForGrievance(db, grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return []
  return db
    .prepare(
      `SELECT ${TASK_COLUMNS} FROM grievance_tasks
       WHERE grievance_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .all(grievanceId)
    .map(mapTaskRow)
}

/**
 * One department's queue.
 *
 * SCOPED IN SQL, exactly as the department grievance list is. The id comes
 * from the authenticated session; nothing here reads a request.
 */
export function listTasksForDepartment(db, departmentId, { limit = 200 } = {}) {
  if (typeof departmentId !== 'string' || departmentId.trim() === '') return []
  return db
    .prepare(
      `SELECT ${TASK_COLUMNS} FROM grievance_tasks
       WHERE department_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
    )
    .all(departmentId.trim(), limit)
    .map(mapTaskRow)
}

/**
 * Claim a task, atomically.
 *
 * THE GUARD IS IN THE WHERE CLAUSE, and that is the whole point. Two officers
 * pressing Claim at the same moment both pass any read-then-write check; only
 * one of them can match `owner_user_id IS NULL` in a single UPDATE. The loser
 * sees changes === 0 and is told who holds it, rather than silently taking it.
 *
 * `status = 'ready'` is part of the same condition, so a blocked task cannot be
 * claimed into motion no matter what the caller believes about it.
 *
 * @returns {boolean} true when THIS caller won the claim
 */
export function claimTask(db, id, ownerUserId, at) {
  const result = db
    .prepare(
      `UPDATE grievance_tasks
          SET owner_user_id = ?, status = 'in_progress', updated_at = ?
        WHERE id = ? AND owner_user_id IS NULL AND status = 'ready'`,
    )
    .run(ownerUserId, at, id)
  return result.changes === 1
}

/**
 * Move a task to a new status, guarded on the status it is leaving.
 *
 * SAME DISCIPLINE AS THE CLAIM: `WHERE status = ?` means two concurrent
 * requests cannot both apply a transition from the same starting state.
 *
 * @returns {boolean} true when the transition was applied
 */
export function setTaskStatus(db, id, { from, to, at }) {
  const result = db
    .prepare(
      `UPDATE grievance_tasks SET status = ?, updated_at = ?
        WHERE id = ? AND status = ?`,
    )
    .run(to, at, id, from)
  return result.changes === 1
}

/** Release one blocked task. Guarded so it can only ever leave `blocked`. */
export function markReady(db, id, at) {
  return setTaskStatus(db, id, { from: 'blocked', to: 'ready', at })
}

/**
 * Hand a task to another department.
 *
 * THE OWNER IS CLEARED. A task that has moved to Roads is not still held by
 * the Water officer who sent it; leaving the old owner attached would make the
 * queue lie about who is responsible. The new department's officer must claim
 * it, which is the same rule that governs every other task.
 */
export function transferTask(db, id, { toDepartmentId, at }) {
  const result = db
    .prepare(
      `UPDATE grievance_tasks
          SET department_id = ?, owner_user_id = NULL,
              status = CASE WHEN status = 'in_progress' THEN 'ready' ELSE status END,
              updated_at = ?
        WHERE id = ? AND status NOT IN ('done', 'cancelled')`,
    )
    .run(toDepartmentId, at, id)
  return result.changes === 1
}

/** Append one history row. There is no update or delete for these. */
export function appendTaskEvent(db, event) {
  db.prepare(
    `INSERT INTO grievance_task_events
       (task_id, at, event, from_department_id, to_department_id, actor_user_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.taskId,
    event.at,
    event.event,
    event.fromDepartmentId ?? null,
    event.toDepartmentId ?? null,
    event.actorUserId ?? null,
    event.note ?? null,
  )
}

/** One task's history, oldest first. Read-only. */
export function listTaskEvents(db, taskId, limit = 200) {
  if (typeof taskId !== 'string' || taskId === '') return []
  return db
    .prepare(
      `SELECT id, task_id, at, event, from_department_id, to_department_id, actor_user_id, note
       FROM grievance_task_events WHERE task_id = ? ORDER BY at ASC, id ASC LIMIT ?`,
    )
    .all(taskId, limit)
    .map((row) => ({
      id: row.id,
      taskId: row.task_id,
      at: row.at,
      event: row.event,
      fromDepartmentId: row.from_department_id,
      toDepartmentId: row.to_department_id,
      actorUserId: row.actor_user_id,
      note: row.note,
    }))
}

/** The history of every task under one grievance, oldest first. */
export function listTaskEventsForGrievance(db, grievanceId, limit = 500) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return []
  return db
    .prepare(
      `SELECT e.id, e.task_id, e.at, e.event, e.from_department_id,
              e.to_department_id, e.actor_user_id, e.note
         FROM grievance_task_events e
         JOIN grievance_tasks t ON t.id = e.task_id
        WHERE t.grievance_id = ?
        ORDER BY e.at ASC, e.id ASC LIMIT ?`,
    )
    .all(grievanceId, limit)
    .map((row) => ({
      id: row.id,
      taskId: row.task_id,
      at: row.at,
      event: row.event,
      fromDepartmentId: row.from_department_id,
      toDepartmentId: row.to_department_id,
      actorUserId: row.actor_user_id,
      note: row.note,
    }))
}


/**
 * Advance ONE TASK's ownership ladder window (schema version 7).
 *
 * due_at is the original task SLA and is NEVER touched. owner_due_at holds
 * the current owner's window, and the append-only escalation table holds the
 * history. Guarded on the level it leaves so two sweeps cannot both win.
 *
 * @returns {boolean} true when this call advanced the ownership level
 */
export function advanceTaskOwner(db, id, { fromLevel, toLevel, ownerDueAt, at }) {
  const result = db
    .prepare(
      'UPDATE grievance_tasks SET owner_level = ?, owner_due_at = ?, updated_at = ? WHERE id = ? AND owner_level = ?',
    )
    .run(toLevel, ownerDueAt ?? null, at, id, fromLevel)
  return result.changes === 1
}


/**
 * Every task that could still need escalating: not terminal, has a department,
 * and carries either its own SLA deadline or a current owner window.
 *
 * READ ONLY, and deliberately narrow. The sweep walks this list once a minute,
 * so a task that can never escalate - done, cancelled, or with no deadline at
 * all - must not be loaded at all.
 *
 * THE CAP IS REPORTED, NOT HIDDEN. One more row than the limit is fetched, so
 * the caller can tell "there were exactly `limit`" from "there were more and
 * some were not looked at". A sweep that silently stopped assessing the oldest
 * 500 tasks and said nothing is how an overdue case goes unnoticed for good;
 * the caller logs the shortfall instead.
 *
 * @returns {{tasks: Array, truncated: boolean, limit: number}}
 */
export function listEscalatableTasks(db, { limit = 500 } = {}) {
  const rows = db
    .prepare(
      `SELECT ${TASK_COLUMNS} FROM grievance_tasks
         WHERE status NOT IN ('done', 'cancelled')
           AND department_id IS NOT NULL
           AND (due_at IS NOT NULL OR owner_due_at IS NOT NULL)
         ORDER BY created_at ASC, id ASC LIMIT ?`,
    )
    .all(limit + 1)
  const truncated = rows.length > limit
  return { tasks: rows.slice(0, limit).map(mapTaskRow), truncated, limit }
}
