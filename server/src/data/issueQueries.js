// ---------------------------------------------------------------------------
// READING AND WRITING ISSUES AND TASK ESCALATION HISTORY (schema version 7).
//
// Like data/taskQueries.js, this module owns statements that change rows, while
// data/issueStore.js owns DDL only. Every function takes an injected handle,
// so a test can pass a temporary database and nothing here can reach the
// protected one.
//
// THE ESCALATION TABLE IS APPEND-ONLY. There is an INSERT for history and no
// UPDATE or DELETE anywhere in this file touching grievance_task_escalations.
// Repeated sweeps are stopped by `dedupe_key` UNIQUE, not by overwriting.
// ---------------------------------------------------------------------------

import crypto from 'node:crypto'

const ISSUE_COLUMNS = `id, grievance_id, issue_key, source, review_state, status,
  issue_text, category_id, subcategory, department_id, priority, sla_days, due_at,
  policy_source, policy_version, policy_flags_json, confidence, sensitive,
  ambiguous, resolution_reason, created_at, updated_at`

/** Row -> the camelCase shape the rest of the server speaks. */
export function mapIssueRow(row) {
  if (!row) return null
  return {
    id: row.id,
    grievanceId: row.grievance_id,
    issueKey: row.issue_key,
    source: row.source,
    reviewState: row.review_state,
    status: row.status,
    issueText: row.issue_text,
    categoryId: row.category_id,
    subcategory: row.subcategory,
    departmentId: row.department_id,
    priority: row.priority,
    slaDays: row.sla_days,
    dueAt: row.due_at,
    policySource: row.policy_source,
    policyVersion: row.policy_version,
    policyFlagsJson: row.policy_flags_json,
    confidence: row.confidence,
    sensitive: row.sensitive === 1,
    ambiguous: row.ambiguous === 1,
    resolutionReason: row.resolution_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function newIssueId() {
  return `ISS-${crypto.randomBytes(12).toString('hex')}`
}

export function insertIssue(db, issue) {
  db.prepare(
    `INSERT INTO grievance_issues
      (id, grievance_id, issue_key, source, review_state, status, issue_text,
       category_id, subcategory, department_id, priority, sla_days, due_at,
       policy_source, policy_version, policy_flags_json, confidence,
       sensitive, ambiguous, resolution_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    issue.id,
    issue.grievanceId,
    issue.issueKey,
    issue.source ?? 'AI_DETECTED',
    issue.reviewState ?? 'NEEDS_REVIEW',
    issue.status ?? 'pending_review',
    issue.issueText ?? '',
    issue.categoryId ?? null,
    issue.subcategory ?? null,
    issue.departmentId ?? null,
    issue.priority ?? null,
    issue.slaDays ?? null,
    issue.dueAt ?? null,
    issue.policySource ?? null,
    issue.policyVersion ?? null,
    issue.policyFlagsJson ?? null,
    issue.confidence ?? null,
    issue.sensitive ? 1 : 0,
    issue.ambiguous ? 1 : 0,
    issue.resolutionReason ?? null,
    issue.createdAt,
    issue.updatedAt ?? issue.createdAt,
  )
  return getIssue(db, issue.id)
}

export function getIssue(db, id) {
  if (typeof id !== 'string' || id === '') return null
  return mapIssueRow(
    db.prepare(`SELECT ${ISSUE_COLUMNS} FROM grievance_issues WHERE id = ?`).get(id),
  )
}

export function findIssueByKey(db, grievanceId, issueKey) {
  if (typeof grievanceId !== 'string' || typeof issueKey !== 'string') return null
  return mapIssueRow(
    db
      .prepare(
        `SELECT ${ISSUE_COLUMNS} FROM grievance_issues
         WHERE grievance_id = ? AND issue_key = ? AND review_state <> 'REJECTED'`,
      )
      .get(grievanceId, issueKey),
  )
}

/**
 * The same lookup, INCLUDING an issue an officer rejected.
 *
 * WHY BOTH EXIST. findIssueByKey answers "is there a LIVE issue for this key",
 * which is what the dedupe index enforces and what routing reads. This one
 * answers "has this key ever been ruled on", and it is what stops a re-run of
 * the planner quietly resurrecting a part of a complaint that an authorised
 * officer deliberately set aside. The partial index permits that insert; this
 * is what makes the application decline to perform it.
 *
 * Newest first, so a key that was rejected and later re-created reports the
 * decision that is actually in force.
 */
export function findAnyIssueByKey(db, grievanceId, issueKey) {
  if (typeof grievanceId !== 'string' || typeof issueKey !== 'string') return null
  return mapIssueRow(
    db
      .prepare(
        `SELECT ${ISSUE_COLUMNS} FROM grievance_issues
         WHERE grievance_id = ? AND issue_key = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(grievanceId, issueKey),
  )
}

export function listIssuesForGrievance(db, grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return []
  return db
    .prepare(
      `SELECT ${ISSUE_COLUMNS} FROM grievance_issues
       WHERE grievance_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .all(grievanceId)
    .map(mapIssueRow)
}

/**
 * Update an existing issue's decision fields. Only explicit, allowed fields are
 * written; `issue_key` and `grievance_id` are immutable once created.
 */
export function updateIssue(db, id, fields = {}) {
  const allowed = {
    reviewState: 'review_state',
    status: 'status',
    categoryId: 'category_id',
    subcategory: 'subcategory',
    departmentId: 'department_id',
    priority: 'priority',
    slaDays: 'sla_days',
    dueAt: 'due_at',
    policySource: 'policy_source',
    policyVersion: 'policy_version',
    policyFlagsJson: 'policy_flags_json',
    confidence: 'confidence',
    sensitive: 'sensitive',
    ambiguous: 'ambiguous',
    resolutionReason: 'resolution_reason',
    updatedAt: 'updated_at',
  }
  const keys = Object.keys(fields).filter((key) => Object.hasOwn(allowed, key))
  if (keys.length === 0) return getIssue(db, id)
  const assignments = keys.map((key) => `${allowed[key]} = ?`)
  const values = keys.map((key) => {
    const value = fields[key]
    if (key === 'sensitive' || key === 'ambiguous') return value ? 1 : 0
    return value ?? null
  })
  db.prepare(`UPDATE grievance_issues SET ${assignments.join(', ')} WHERE id = ?`).run(...values, id)
  return getIssue(db, id)
}

/**
 * Append one task-escalation record, or do nothing when its dedupe_key already
 * exists. Returns true when this call inserted the row, false on a repeat.
 */
export function recordTaskEscalation(db, record) {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO grievance_task_escalations
        (task_id, grievance_id, from_level, to_level, trigger, due_at, note,
         actor, dedupe_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.taskId,
      record.grievanceId,
      record.fromLevel,
      record.toLevel,
      record.trigger,
      record.dueAt ?? null,
      record.note,
      record.actor ?? 'AI_SYSTEM',
      record.dedupeKey,
      record.createdAt,
    )
  return result.changes === 1
}

export function listTaskEscalations(db, taskId, limit = 200) {
  if (typeof taskId !== 'string' || taskId === '') return []
  return db
    .prepare(
      `SELECT task_id, grievance_id, from_level, to_level, trigger, due_at, note,
              actor, dedupe_key, created_at
       FROM grievance_task_escalations
       WHERE task_id = ? ORDER BY id ASC LIMIT ?`,
    )
    .all(taskId, limit)
    .map((row) => ({
      taskId: row.task_id,
      grievanceId: row.grievance_id,
      fromLevel: row.from_level,
      toLevel: row.to_level,
      trigger: row.trigger,
      dueAt: row.due_at,
      note: row.note,
      actor: row.actor,
      dedupeKey: row.dedupe_key,
      createdAt: row.created_at,
    }))
}

export function escalationDedupeKey({ taskId, fromLevel, toLevel, trigger }) {
  return `${taskId}|${fromLevel}>${toLevel}|${trigger}`
}
