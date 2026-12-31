// ---------------------------------------------------------------------------
// SCHEMA VERSION 7: issue-level routing and task-level escalation storage.
//
// Strictly additive, like data/taskStore.js and data/answerStore.js. This module
// owns DDL only - no UPDATE, no DELETE, no DROP and no ALTER - so the schema
// test can assert that a migration built from it cannot destroy existing data.
// ---------------------------------------------------------------------------

export const ISSUE_TABLES = Object.freeze([
  {
    name: 'grievance_issues',
    sql: `CREATE TABLE IF NOT EXISTS grievance_issues (
      id TEXT PRIMARY KEY,
      -- CASCADE, UNLIKE duplicate_suggestions. A suggestion is a record about
      -- two complaints and is kept deliberately when one of them goes, which
      -- is why that table refuses the delete. An issue is a PART of one
      -- complaint and means nothing without it, so it follows its parent.
      -- deleteGrievance() still removes these rows explicitly and first; the
      -- cascade is what keeps any other correct delete path from failing.
      grievance_id TEXT NOT NULL REFERENCES grievances(id) ON DELETE CASCADE,
      issue_key TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'AI_DETECTED',
      review_state TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
      status TEXT NOT NULL DEFAULT 'pending_review',
      issue_text TEXT NOT NULL DEFAULT '',
      -- No foreign keys to the reloadable reference datasets: category_master
      -- and department_directory are replaced on policy activation, and a
      -- partial judging-day file must not abort the load. Validated in code.
      category_id TEXT,
      subcategory TEXT,
      department_id TEXT,
      priority TEXT,
      sla_days INTEGER,
      due_at TEXT,
      policy_source TEXT,
      policy_version TEXT,
      policy_flags_json TEXT,
      confidence REAL,
      sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
      ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (ambiguous IN (0, 1)),
      resolution_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (source IN ('AI_DETECTED','CITIZEN_SELECTED','OFFICER_CREATED','SYSTEM')),
      CHECK (review_state IN ('CONFIRMED','NEEDS_REVIEW','REJECTED')),
      CHECK (status IN ('pending_review','ready','blocked','in_progress','resolved','cancelled','rejected')),
      CHECK (sla_days IS NULL OR (sla_days >= 0 AND sla_days = CAST(sla_days AS INTEGER)))
    )`,
  },
  {
    name: 'grievance_task_escalations',
    sql: `CREATE TABLE IF NOT EXISTS grievance_task_escalations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES grievance_tasks(id),
      grievance_id TEXT NOT NULL REFERENCES grievances(id) ON DELETE CASCADE,
      from_level TEXT NOT NULL,
      to_level TEXT NOT NULL,
      trigger TEXT NOT NULL,
      due_at TEXT,
      note TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'AI_SYSTEM',
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`,
  },
])

export const ISSUE_INDEXES = Object.freeze([
  {
    name: 'idx_grievance_issues_dedupe',
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_grievance_issues_dedupe
          ON grievance_issues (grievance_id, issue_key) WHERE review_state <> 'REJECTED'`,
  },
  {
    name: 'idx_grievance_issues_parent',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_issues_parent
          ON grievance_issues (grievance_id, created_at)`,
  },
  {
    name: 'idx_grievance_issues_department',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_issues_department
          ON grievance_issues (department_id, review_state, status)`,
  },
  {
    name: 'idx_grievance_issues_review',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_issues_review
          ON grievance_issues (review_state, status)`,
  },
  {
    name: 'idx_grievance_tasks_issue',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_tasks_issue
          ON grievance_tasks (grievance_id, issue_id) WHERE issue_id IS NOT NULL`,
  },
  {
    name: 'idx_grievance_task_escalations_task',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_task_escalations_task
          ON grievance_task_escalations (task_id, created_at)`,
  },
])

export function createIssueSchema(db) {
  const applied = { tablesCreated: [], indexesCreated: [] }

  for (const table of ISSUE_TABLES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(table.name)
    if (!existed) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const index of ISSUE_INDEXES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}
