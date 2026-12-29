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
import {
  DUPLICATE_DECISIONS_INDEXES,
  DUPLICATE_DECISIONS_TABLE,
} from './duplicateDecisions.js'
import {
  DUPLICATE_SUGGESTIONS_INDEXES,
  DUPLICATE_SUGGESTIONS_TABLE,
} from './duplicateSuggestions.js'
import { createEvidenceSchema } from './evidenceStore.js'
import { createKnowledgeBaseSchema } from './knowledgeBase.js'
import { createPolicySchema } from './policyStore.js'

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
  // Append-only record of AI-generated duplicate SUGGESTIONS. Owned by
  // data/duplicateSuggestions.js, listed here for the same reason as the
  // audit log.
  //
  // LAST ON PURPOSE. It is the only table in this list with real foreign keys,
  // and they point at `grievances`, which db.js creates before this migration
  // runs. Creating it last keeps that dependency obvious.
  //
  // The no-foreign-key note at the top of this file is about the three
  // reloadable DATASET tables, whose files may legitimately arrive partial.
  // This table describes a relationship between two live application records,
  // so the constraint is appropriate here. See the module for why NO ACTION
  // was chosen over CASCADE.
  DUPLICATE_SUGGESTIONS_TABLE,
  // Append-only history of HUMAN duplicate decisions. Owned by
  // data/duplicateDecisions.js.
  //
  // AFTER duplicate_suggestions, which it references, and after `users`, which
  // db.js creates before this migration runs.
  DUPLICATE_DECISIONS_TABLE,
]

/**
 * Columns added to the existing `users` table.
 *
 * NULLABLE with no DEFAULT, so every existing citizen and admin keeps NULL.
 * NULL means "belongs to no department", which is the honest value for them -
 * and for an officer it would mean "cannot decide anything", because the
 * authorization guard requires a non-null match on both sides.
 *
 * DELIBERATELY NOT a foreign key into department_directory. That table is
 * RELOADABLE from a judging-day CSV: a hard constraint would make reloading a
 * partial directory fail, or would block the load entirely. The department id
 * is instead validated against the authoritative lookups at the moment an
 * officer is created, which is the same approach validate.js takes for the
 * other dataset relationships.
 */
export const NEW_USER_COLUMNS = [{ name: 'department_id', definition: 'TEXT' }]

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
  ...DUPLICATE_SUGGESTIONS_INDEXES,
  ...DUPLICATE_DECISIONS_INDEXES,
  {
    name: 'idx_users_department',
    // Only when this database carries `users` at all - see applyPhase1Migration.
    requiresTable: 'users',
    sql: 'CREATE INDEX IF NOT EXISTS idx_users_department ON users (department_id, role)',
  },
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
 * The schema version this code expects, recorded in PRAGMA user_version.
 *
 * 0 means "never migrated by this mechanism" - which includes a brand-new file
 * AND a database created before the version marker existed.
 *
 *   1  official dataset foundation, audit log, duplicate suggestions/decisions
 *   2  knowledge base for retrieval (kb_documents, kb_chunks, kb_chunks_fts)
 *   3  citizen-attached evidence (grievance_evidence)
 *   4  version-keyed live policy snapshots (policy_versions,
 *      policy_local_rules, policy_fields, and the four new nullable columns
 *      the V2-V4 category master introduces)
 *
 * Every version's migration is additive and idempotent, so a database at 0, at
 * 1 or at 2 is brought to the current version by running the bodies in order.
 * There is no per-version branching to get wrong: running an already-applied
 * body creates nothing and reports nothing.
 */
export const SCHEMA_VERSION = 4

/** Reads PRAGMA user_version. Returns 0 when it has never been set. */
export function readSchemaVersion(db) {
  const row = db.prepare('PRAGMA user_version').get()
  const value = row?.user_version
  return Number.isInteger(value) ? value : 0
}

/**
 * Records the schema version. MUST be called inside the migration transaction
 * so the marker and the schema it describes commit or roll back together.
 *
 * The value is interpolated because SQLite does not accept a bound parameter
 * in a PRAGMA; it is an integer constant from this module, never user input.
 */
export function writeSchemaVersion(db, version = SCHEMA_VERSION) {
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`[migrations] refusing to write a non-integer schema version: ${version}`)
  }
  db.exec(`PRAGMA user_version = ${version}`)
}

/**
 * The migration body, WITHOUT a transaction of its own.
 *
 * Separated so a caller that already holds a transaction - db.js, which runs
 * the base schema and this migration atomically together - can include it
 * without nesting BEGIN inside BEGIN, which SQLite does not support.
 *
 * @returns {{ tablesCreated: string[], columnsAdded: string[], userColumnsAdded: string[], indexesCreated: string[] }}
 */
export function applyPhase1MigrationBody(db) {
  const applied = {
    tablesCreated: [],
    columnsAdded: [],
    userColumnsAdded: [],
    indexesCreated: [],
  }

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

  // Tracked separately from the grievance columns so a caller can tell the
  // two apart, and so the existing shape of `columnsAdded` is unchanged.
  //
  // SKIPPED ENTIRELY WHEN `users` DOES NOT EXIST. This migration is applied
  // to narrow fixture databases that contain only the tables a given test
  // needs - historyQuery and csv build one with `grievances` alone - and it
  // has always tolerated that. An unconditional ALTER TABLE users would make
  // the migration demand a table it never previously required, which breaks
  // those fixtures at import time.
  if (hasTable(db, 'users')) {
    for (const column of NEW_USER_COLUMNS) {
      if (!hasColumn(db, 'users', column.name)) {
        db.exec(`ALTER TABLE users ADD COLUMN ${column.name} ${column.definition}`)
        applied.userColumnsAdded.push(column.name)
      }
    }
  }

  for (const index of NEW_INDEXES) {
    // An index may name a table this database does not carry; skipping is
    // the same tolerance the column loop above applies.
    if (index.requiresTable && !hasTable(db, index.requiresTable)) continue
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}

/**
 * Applies the Phase 1 schema changes in a transaction of its own. Idempotent.
 *
 * THE PUBLIC API, unchanged: existing direct callers - loader, historyQuery,
 * master and auditLog fixtures, and the suites that assert idempotency - keep
 * working exactly as before. db.js does NOT use this entry point; it calls
 * applyPhase1MigrationBody inside its own BEGIN IMMEDIATE so the base schema
 * and this migration commit together.
 *
 * @returns {{ tablesCreated: string[], columnsAdded: string[], userColumnsAdded: string[], indexesCreated: string[] }}
 */
/**
 * Schema version 2: the knowledge base. Transaction-neutral, like the Phase 1
 * body, so db.js can run both inside its single BEGIN IMMEDIATE.
 *
 * Strictly additive: two new tables, their indexes, and an optional FTS5 index.
 * It reads nothing, changes no existing table and touches no existing row.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[], ftsCreated: boolean, ftsAvailable: boolean}}
 */
export function applyPhase2MigrationBody(db, options = {}) {
  return createKnowledgeBaseSchema(db, options)
}

/**
 * Applies schema version 2 in a transaction of its own. Idempotent.
 *
 * The public entry point, mirroring applyPhase1Migration: a caller holding its
 * own transaction should use applyPhase2MigrationBody instead.
 */
export function applyPhase2Migration(db, options = {}) {
  db.exec('BEGIN')
  try {
    const applied = applyPhase2MigrationBody(db, options)
    db.exec('COMMIT')
    return applied
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* transaction already resolved */
    }
    throw error
  }
}

/**
 * Schema version 3: citizen-attached evidence. Transaction-neutral, like the
 * two bodies above, so db.js can run all three inside its single
 * BEGIN IMMEDIATE.
 *
 * Strictly additive: ONE new table and its two indexes. It reads no existing
 * row, adds no column to `grievances` or `users`, and changes nothing that any
 * existing query selects - which is what keeps repository.js's INSERT contract
 * and mapRow projection byte-identical across this migration.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[]}}
 */
export function applyPhase3MigrationBody(db) {
  return createEvidenceSchema(db)
}

/**
 * Applies schema version 3 in a transaction of its own. Idempotent.
 *
 * The public entry point, mirroring applyPhase1Migration and
 * applyPhase2Migration: a caller that already holds a transaction should use
 * applyPhase3MigrationBody instead.
 */
export function applyPhase3Migration(db) {
  db.exec('BEGIN')
  try {
    const applied = applyPhase3MigrationBody(db)
    db.exec('COMMIT')
    return applied
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* transaction already resolved */
    }
    throw error
  }
}

/**
 * Schema version 4: version-keyed live policy snapshots. Transaction-neutral,
 * like the three bodies above, so db.js can run all four inside its single
 * BEGIN IMMEDIATE.
 *
 * Strictly additive: three new tables, their indexes, four nullable columns on
 * `category_master` and one on `department_directory`. It reads no existing
 * row, rewrites no table, and changes nothing any existing query selects -
 * `SELECT *` in data/lookup.js keeps working because every new column is
 * nullable and data/lookup.js normalises by name, ignoring what it does not
 * know.
 *
 * The two column loops are skipped when their table is absent, exactly as the
 * `users` loop in Phase 1 is.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[],
 *            categoryColumnsAdded: string[], departmentColumnsAdded: string[]}}
 */
export function applyPhase4MigrationBody(db) {
  return createPolicySchema(db)
}

/**
 * Applies schema version 4 in a transaction of its own. Idempotent.
 *
 * The public entry point, mirroring the three above: a caller that already
 * holds a transaction should use applyPhase4MigrationBody instead.
 */
export function applyPhase4Migration(db) {
  db.exec('BEGIN')
  try {
    const applied = applyPhase4MigrationBody(db)
    db.exec('COMMIT')
    return applied
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* transaction already resolved */
    }
    throw error
  }
}

export function applyPhase1Migration(db) {
  db.exec('BEGIN')
  try {
    const applied = applyPhase1MigrationBody(db)
    db.exec('COMMIT')
    return applied
  } catch (error) {
    // Best-effort: if the rollback itself fails, the ORIGINAL error is what
    // explains the problem and must not be replaced.
    try {
      db.exec('ROLLBACK')
    } catch {
      /* transaction already resolved */
    }
    throw error
  }
}
