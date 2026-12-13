// ---------------------------------------------------------------------------
// Phase 1 migration: official dataset foundation.
//
// STRICTLY ADDITIVE. This migration only creates new tables, adds new nullable
// columns and creates indexes. It contains no UPDATE, no DELETE, no DROP and no
// table rebuild, so no existing application record is read-modified-written.
//
// Legacy rows keep NULL in every new column. NULL means "never evaluated by the
// policy gate", which is the honest value for the 13 grievances created before
// the official dataset existed. A default of 0 would wrongly assert that those
// cases were checked and found not sensitive.
//
// Referential integrity between grievance_history, category_master and
// department_directory is deliberately NOT expressed as SQL FOREIGN KEYs. The
// datasets are reloadable and a judging-day file may be partial; a hard
// constraint would abort the load. Rules R4-R6 in validate.js check the same
// relationships and report them instead.
// ---------------------------------------------------------------------------

import { AUDIT_LOG_INDEXES, AUDIT_LOG_TABLE } from './auditLog.js'

/** Tables created by this migration, in creation order. */
export const NEW_TABLES = [
  {
    name: 'category_master',
    sql: `
      CREATE TABLE IF NOT EXISTS category_master (
        category_id               TEXT PRIMARY KEY,
        category                  TEXT NOT NULL,
        subcategory               TEXT NOT NULL,
        responsible_department_id TEXT NOT NULL,
        responsible_department    TEXT,
        default_assignee          TEXT,
        sla_days                  INTEGER NOT NULL,
        sensitive                 INTEGER NOT NULL DEFAULT 0,
        identity_hiding           INTEGER NOT NULL DEFAULT 0,
        default_priority          TEXT NOT NULL DEFAULT 'MEDIUM',
        auto_resolution_allowed   INTEGER NOT NULL DEFAULT 0,
        policy_note               TEXT,
        source_file               TEXT NOT NULL,
        loaded_at                 TEXT NOT NULL
      )`,
  },
  {
    name: 'department_directory',
    sql: `
      CREATE TABLE IF NOT EXISTS department_directory (
        department_id        TEXT PRIMARY KEY,
        department_name      TEXT NOT NULL,
        service_scope        TEXT,
        jurisdiction_type    TEXT,
        jurisdiction_mapping TEXT,
        contact_email_demo   TEXT,
        contact_channel      TEXT,
        mock_webhook_id      TEXT,
        is_real_contact      INTEGER NOT NULL DEFAULT 0,
        notes                TEXT,
        source_file          TEXT NOT NULL,
        loaded_at            TEXT NOT NULL
      )`,
  },
  {
    name: 'grievance_history',
    sql: `
      CREATE TABLE IF NOT EXISTS grievance_history (
        grievance_id            TEXT PRIMARY KEY,
        complaint_text          TEXT NOT NULL,
        category_id             TEXT,
        category                TEXT,
        subcategory             TEXT,
        department_id           TEXT,
        broad_location_taluka   TEXT,
        broad_location_locality TEXT,
        submission_date         TEXT,
        resolution_date         TEXT,
        status                  TEXT,
        resolution_text         TEXT,
        citizen_feedback        TEXT,
        priority                TEXT,
        sla_days                INTEGER,
        sensitive               INTEGER NOT NULL DEFAULT 0,
        identity_hiding         INTEGER NOT NULL DEFAULT 0,
        resolution_actor        TEXT,
        ai_auto_closed          INTEGER NOT NULL DEFAULT 0,
        data_origin             TEXT,
        source_file             TEXT NOT NULL,
        loaded_at               TEXT NOT NULL
      )`,
  },
  {
    name: 'dataset_loads',
    sql: `
      CREATE TABLE IF NOT EXISTS dataset_loads (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        file              TEXT NOT NULL,
        sha256            TEXT NOT NULL,
        row_count         INTEGER NOT NULL,
        validation_passed INTEGER NOT NULL DEFAULT 0,
        notes             TEXT,
        loaded_at         TEXT NOT NULL
      )`,
  },
  // Append-only record of AI actions. Separate from agent_runs so the existing
  // activity feed and its read path are untouched. Owned by data/auditLog.js,
  // which holds the canonical DDL; it is repeated here only so the standard
  // additive migration creates it alongside the other Phase 1 tables.
  AUDIT_LOG_TABLE,
]

/**
 * Columns added to the existing `grievances` table.
 * Every one is NULLABLE with no DEFAULT, so the 13 legacy rows keep NULL and
 * SQLite performs an O(1) schema-only change rather than rewriting any row.
 */
export const NEW_GRIEVANCE_COLUMNS = [
  { name: 'category_id', definition: 'TEXT' },
  { name: 'subcategory', definition: 'TEXT' },
  { name: 'department_id', definition: 'TEXT' },
  { name: 'sla_days', definition: 'INTEGER' },
  { name: 'sensitive', definition: 'INTEGER' },
  { name: 'identity_hiding', definition: 'INTEGER' },
  { name: 'auto_resolution_allowed', definition: 'INTEGER' },
  { name: 'policy_decision', definition: 'TEXT' },
  { name: 'policy_reason', definition: 'TEXT' },
  { name: 'resolution_actor', definition: 'TEXT' },
  { name: 'ai_auto_closed', definition: 'INTEGER' },
  { name: 'broad_location_taluka', definition: 'TEXT' },
]

export const NEW_INDEXES = [
  {
    name: 'idx_category_master_department',
    sql: 'CREATE INDEX IF NOT EXISTS idx_category_master_department ON category_master (responsible_department_id)',
  },
  {
    name: 'idx_history_category',
    sql: 'CREATE INDEX IF NOT EXISTS idx_history_category ON grievance_history (category_id)',
  },
  {
    name: 'idx_history_department',
    sql: 'CREATE INDEX IF NOT EXISTS idx_history_department ON grievance_history (department_id)',
  },
  {
    name: 'idx_history_taluka',
    sql: 'CREATE INDEX IF NOT EXISTS idx_history_taluka ON grievance_history (broad_location_taluka)',
  },
  {
    name: 'idx_grievances_category_id',
    sql: 'CREATE INDEX IF NOT EXISTS idx_grievances_category_id ON grievances (category_id)',
  },
  {
    name: 'idx_grievances_policy',
    sql: 'CREATE INDEX IF NOT EXISTS idx_grievances_policy ON grievances (policy_decision)',
  },
  ...AUDIT_LOG_INDEXES,
]

/** The 23 columns `grievances` had before this migration, in their original order. */
export const ORIGINAL_GRIEVANCE_COLUMNS = [
  'id', 'title', 'description', 'citizen', 'email', 'phone', 'category',
  'department', 'location', 'status', 'priority', 'channel', 'created_at',
  'updated_at', 'sla_hours', 'due_at', 'sentiment', 'ai_summary',
  'ai_confidence', 'assigned_agent', 'assigned_to', 'tags', 'user_id',
]

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)
}

function hasTable(db, name) {
  return Boolean(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(name),
  )
}

/**
 * Applies the Phase 1 schema changes. Idempotent: safe to run on every boot.
 * Runs inside a single transaction; any failure rolls the whole thing back.
 *
 * @returns {{ tablesCreated: string[], columnsAdded: string[], indexesCreated: string[] }}
 */
export function applyPhase1Migration(db) {
  const applied = { tablesCreated: [], columnsAdded: [], indexesCreated: [] }

  db.exec('BEGIN')
  try {
    for (const table of NEW_TABLES) {
      if (!hasTable(db, table.name)) applied.tablesCreated.push(table.name)
      db.exec(table.sql)
    }

    for (const column of NEW_GRIEVANCE_COLUMNS) {
      if (!hasColumn(db, 'grievances', column.name)) {
        db.exec(`ALTER TABLE grievances ADD COLUMN ${column.name} ${column.definition}`)
        applied.columnsAdded.push(column.name)
      }
    }

    for (const index of NEW_INDEXES) {
      const existed = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
        .get(index.name)
      if (!existed) applied.indexesCreated.push(index.name)
      db.exec(index.sql)
    }

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return applied
}
