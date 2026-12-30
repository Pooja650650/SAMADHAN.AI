import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { config } from './config.js'
import { ALLOW_APP_DB_ENV, PROTECTED_DB_PATH, isProtectedDbPath } from './dbPath.js'
import {
  SCHEMA_VERSION,
  applyPhase1MigrationBody,
  applyPhase2MigrationBody,
  applyPhase3MigrationBody,
  applyPhase4MigrationBody,
  applyPhase5MigrationBody,
  applyPhase6MigrationBody,
  applyPhase7MigrationBody,
  readSchemaVersion,
  writeSchemaVersion,
} from './data/migrations.js'
import { isMigrationAuthorized, isMigrationCapability } from './migrationCapability.js'

// ---------------------------------------------------------------------------
// THE APPLICATION DATABASE - OPENED AND MIGRATED ONLY WHEN ASKED
//
// IMPORTING THIS MODULE DOES NOTHING. No file is created, no database is
// opened, no schema is written. Everything happens in initializeDatabase(),
// which a caller must invoke deliberately. That is the whole point: the
// previous design opened and migrated a database as a side effect of module
// evaluation, so any stray import - including two throwaway `node --eval`
// imports - altered the real database.
//
// TWO SEPARATE PERMISSIONS, deliberately not the same thing:
//
//   1. MAY OPEN  - the Phase 1 path guard. Refuses the protected application
//                  database unless SAMADHAN_ALLOW_APP_DB=1. An accident guard.
//   2. MAY MIGRATE - a capability token from migrationCapability.js, passed to
//                  initializeDatabase(). Normal startup has none, so
//                  `npm start` cannot change the schema; it refuses and tells
//                  the operator to run `npm run migrate`.
//
// Conflating the two is what let "start the server" silently mean "alter the
// schema", so they are kept apart.
//
// The path comparison lives in src/dbPath.js, so this guard and the test
// isolation helper can never drift apart. See that module for exactly what the
// comparison does and does not cover.
// ---------------------------------------------------------------------------

/**
 * How long a process waits for another process's migration transaction.
 *
 * Two servers starting at once both reach BEGIN IMMEDIATE. One wins; the other
 * must WAIT rather than fail immediately, then re-read the version and find
 * the work already done. Without a busy timeout SQLite returns SQLITE_BUSY at
 * once and the second process crashes on startup.
 */
export const MIGRATION_BUSY_TIMEOUT_MS = 10_000

/**
 * The live handle, or null before initializeDatabase() runs.
 *
 * Exported as a live binding so modules that capture it at call time - such as
 * duplicatePolicy.js's `database = db` default parameter - see the real handle
 * once initialization has happened.
 */
export let db = null

/**
 * The handle, or a clear error explaining what the caller forgot.
 *
 * Modules that prepare statements at import time use this instead of reading
 * `db` directly, so importing them too early fails with an actionable message
 * rather than "Cannot read properties of null".
 */
export function requireDatabase() {
  if (db === null) {
    throw new Error(
      'The database has not been initialized.\n' +
        '  - To run the server, use "npm start" or "npm run dev". Both go through ' +
        'src/boot.js, which calls initializeDatabase() before importing the app.\n' +
        '  - To apply a pending schema migration, run "npm run migrate".\n' +
        '  - In a test, use createTemporaryDatabase() from testing/dbIsolation.js ' +
        'and then await its openDatabase().\n' +
        'Importing repository.js, auth.js, a route or the pipeline before ' +
        'initialization lands here. Nothing was opened or modified.',
    )
  }
  return db
}

/** The base schema. Idempotent, and never run outside a transaction. */
function applyBaseSchema(handle) {
  // The schema is created with IF NOT EXISTS, so running the server twice is
  // safe and existing data is preserved.
  handle.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL COLLATE NOCASE UNIQUE,
    phone         TEXT,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'citizen',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_at);

  CREATE TABLE IF NOT EXISTS grievances (
    id             TEXT PRIMARY KEY,
    user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
    title          TEXT NOT NULL,
    description    TEXT NOT NULL,
    citizen        TEXT NOT NULL,
    email          TEXT,
    phone          TEXT,
    category       TEXT NOT NULL,
    department     TEXT NOT NULL,
    location       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open',
    priority       TEXT NOT NULL DEFAULT 'medium',
    channel        TEXT NOT NULL DEFAULT 'Web',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    sla_hours      INTEGER NOT NULL,
    due_at         TEXT NOT NULL,
    sentiment      TEXT,
    ai_summary     TEXT,
    ai_confidence  INTEGER,
    assigned_agent TEXT,
    assigned_to    TEXT,
    tags           TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS timeline_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    grievance_id TEXT NOT NULL REFERENCES grievances(id) ON DELETE CASCADE,
    at           TEXT NOT NULL,
    actor        TEXT NOT NULL,
    action       TEXT NOT NULL,
    note         TEXT,
    type         TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_timeline_grievance
    ON timeline_events (grievance_id, at);

  CREATE TABLE IF NOT EXISTS agent_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    agent        TEXT NOT NULL,
    grievance_id TEXT,
    action       TEXT NOT NULL,
    detail       TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    grievance_id TEXT,
    title        TEXT NOT NULL,
    message      TEXT NOT NULL,
    type         TEXT NOT NULL DEFAULT 'update',
    read_at      TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_user
    ON notifications (user_id, read_at, created_at);

  CREATE TABLE IF NOT EXISTS email_notifications (
    event_key      TEXT PRIMARY KEY,
    recipient_email TEXT NOT NULL,
    subject         TEXT NOT NULL,
    status         TEXT NOT NULL,
    attempts       INTEGER NOT NULL DEFAULT 1,
    error_code     TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
`)

  // Databases created before the citizen portal do not have grievances.user_id.
  // Adding the column in place preserves every existing admin record.
  const columns = handle.prepare('PRAGMA table_info(grievances)').all()
  if (!columns.some((item) => item.name === 'user_id')) {
    handle.exec(
      'ALTER TABLE grievances ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE SET NULL',
    )
  }
  handle.exec('CREATE INDEX IF NOT EXISTS idx_grievances_user ON grievances (user_id, created_at);')
}

/**
 * Brings the database to SCHEMA_VERSION, or refuses.
 *
 * ONE TRANSACTION for the base schema, the Phase 1 migration and the version
 * marker, so a failure can never leave a half-built database - the fault the
 * old design had, where the base schema was written outside any transaction
 * before the migration ran.
 *
 * BEGIN IMMEDIATE takes the write lock UP FRONT rather than on first write, so
 * two processes cannot both read version 0 and both decide to migrate. The
 * loser waits for MIGRATION_BUSY_TIMEOUT_MS, then re-reads the version inside
 * its own lock and finds the work already committed.
 */
function migrateIfNeeded(handle, capability, targetIsProtected) {
  // Outside the transaction: WAL is a persistent file-level setting, and
  // foreign_keys / busy_timeout are no-ops or ill-defined once a transaction
  // has started.
  //
  // BUSY TIMEOUT FIRST, BEFORE EVERYTHING ELSE. Switching a database into WAL
  // mode writes the header and needs a lock of its own. Arming the timeout
  // afterwards would leave that one statement with no timeout at all, so a
  // second process starting against a fresh file could fail outright instead
  // of waiting - the very failure the timeout exists to prevent.
  handle.exec(`PRAGMA busy_timeout = ${MIGRATION_BUSY_TIMEOUT_MS};`)
  handle.exec('PRAGMA journal_mode = WAL;')
  handle.exec('PRAGMA foreign_keys = ON;')

  handle.exec('BEGIN IMMEDIATE')
  let settled = false
  try {
    // Read ONLY after the lock is held. Reading first would be a race.
    const version = readSchemaVersion(handle)

    if (version > SCHEMA_VERSION) {
      throw new Error(
        `This database reports schema version ${version}, but this build only ` +
          `understands version ${SCHEMA_VERSION}. Refusing to touch it: a newer ` +
          'version may have changed tables this code still expects. Nothing was modified.',
      )
    }

    if (version === SCHEMA_VERSION) {
      handle.exec('COMMIT')
      settled = true
      return { migrated: false, version, applied: null }
    }

    if (!isMigrationAuthorized({ targetIsProtected, capability })) {
      // Settle FIRST, then roll back defensively. If the rollback itself
      // fails, the operator must still receive the actionable message below
      // rather than a bare SQLite error about a transaction they never saw.
      settled = true
      try {
        handle.exec('ROLLBACK')
      } catch {
        /* nothing was written; the transaction is already resolved */
      }

      const reason =
        targetIsProtected && isMigrationCapability(capability)
          ? 'Only the migration command may migrate the protected application database; ' +
            'the capability offered was not a production one.'
          : 'Ordinary startup does NOT carry migration authorization, so that ' +
            'starting the server can never silently change the schema.'

      throw new Error(
        `This database is at schema version ${version}; version ${SCHEMA_VERSION} is required.\n` +
          'No schema was created or modified. An empty database file may now exist ' +
          'at this path, because SQLite creates one when a connection is opened; it ' +
          'contains no tables.\n' +
          `  - Run "npm run migrate" from the server/ directory (or "npm run migrate" ` +
          'at the repository root, which forwards to it) to apply the pending ' +
          'migration deliberately.\n' +
          `  - ${reason}\n` +
          '  - A test should obtain its database from createTemporaryDatabase() ' +
          'in testing/dbIsolation.js, which supplies a capability for its own ' +
          'disposable file.',
      )
    }

    // Every version's body in order, all inside this one transaction. Each is
    // idempotent, so a database at 0 and a database at 1 both end at
    // SCHEMA_VERSION without any per-version branching.
    applyBaseSchema(handle)
    const applied = applyPhase1MigrationBody(handle)
    applied.knowledgeBase = applyPhase2MigrationBody(handle)
    // Version 3. Reported under its own key for the same reason the knowledge
    // base is: an operator should see WHICH part of the schema changed, not a
    // single merged list that hides it.
    applied.evidence = applyPhase3MigrationBody(handle)
    // Version 4, reported under its own key for the same reason: an operator
    // should see that the policy version store changed, not a merged list.
    applied.policy = applyPhase4MigrationBody(handle)
    // Version 5. Reported under its own key for the same reason: an operator
    // should see that tasks, verification and idempotent submission arrived,
    // not a single merged list that hides which part of the schema moved.
    applied.tasks = applyPhase5MigrationBody(handle)
    // Version 6. Dynamic intake answers and their permanent history, reported
    // under its own key for the same reason as the four above.
    applied.answers = applyPhase6MigrationBody(handle)
    applied.acceptance = applyPhase7MigrationBody(handle)
    writeSchemaVersion(handle, SCHEMA_VERSION)

    handle.exec('COMMIT')
    settled = true
    return { migrated: true, version: SCHEMA_VERSION, applied }
  } catch (error) {
    if (!settled) {
      // Best-effort: if the rollback fails too, the ORIGINAL error is what
      // explains the problem and must not be replaced.
      try {
        handle.exec('ROLLBACK')
      } catch {
        /* transaction already resolved */
      }
    }
    // Lets the migration command report transactional guarantees ONLY for
    // failures that actually happened inside a transaction.
    if (typeof error === 'object' && error !== null) {
      error.migrationTransactionStarted = true
    }
    throw error
  }
}

/** What the most recent initializeDatabase() did. Null before the first call. */
let lastMigration = null

/** Reports what the most recent initialization did to the schema. */
export function getMigrationStatus() {
  return lastMigration
}

/**
 * Opens the configured database, bringing it to SCHEMA_VERSION when authorized.
 *
 * Idempotent within a process: calling it again returns the existing handle
 * without reopening or re-migrating.
 *
 * @param {object} [options]
 * @param {object} [options.migrationCapability] A token from
 *   migrationCapability.js. Without one, a database that needs migrating is
 *   REFUSED rather than altered.
 * @returns {{
 *   db: DatabaseSync,
 *   migration: { migrated: boolean, version: number, applied: object|null },
 *   alreadyInitialized: boolean,
 * }} `migration` records what THIS PROCESS's initialization did, not what this
 *   particular call did. `alreadyInitialized` is false when this call performed
 *   the initialization, and true when the database was already initialized and
 *   the earlier result is being returned unchanged - which is what a caller
 *   must read to tell "I just migrated" from "it was already done".
 */
export function initializeDatabase(options = {}) {
  // A repeat call is a no-op that returns the existing handle. `migration`
  // still describes what THIS PROCESS's initialization did - it is a record,
  // not a report about this call - so `alreadyInitialized` is what a caller
  // must read to tell "I just migrated" from "it was already done".
  if (db !== null) return { db, migration: lastMigration, alreadyInitialized: true }

  const { migrationCapability = null } = options

  // Runs BEFORE mkdir and before DatabaseSync, so a refused path creates no
  // directory, no database file and no WAL/SHM sidecar.
  if (isProtectedDbPath(config.dbPath) && process.env[ALLOW_APP_DB_ENV] !== '1') {
    throw new Error(
      `Refusing to open the protected application database at ${PROTECTED_DB_PATH}.\n` +
        'Nothing was created, opened or modified.\n' +
        '  - To run the server, use "npm start" or "npm run dev". Both go through ' +
        'src/boot.js, the supported launcher. Running "node src/index.js" directly is ' +
        'not supported and lands here.\n' +
        '  - To run a test or a script, set DATABASE_PATH to a disposable temporary ' +
        'file BEFORE initializing the database.\n' +
        `  - ${ALLOW_APP_DB_ENV}=1 overrides this check. It exists for the launcher ` +
        'and prevents accidents only; it is not a security boundary.',
    )
  }

  // Make sure the data/ folder exists before SQLite tries to create the file.
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true })

  // Computed here, where the path is known, and passed in as a boolean so the
  // authorization rule itself stays pure and testable without a real path.
  const targetIsProtected = isProtectedDbPath(config.dbPath)

  const handle = new DatabaseSync(config.dbPath)
  let migration
  try {
    migration = migrateIfNeeded(handle, migrationCapability, targetIsProtected)
  } catch (error) {
    // Leave nothing open behind a refusal or a failed migration.
    try {
      handle.close()
    } catch {
      /* already closed */
    }
    throw error
  }

  db = handle
  lastMigration = migration
  return { db, migration, alreadyInitialized: false }
}

/**
 * Closes the handle, if one is open. Safe to call more than once.
 *
 * The migration status is cleared with it: once the handle is gone, "what the
 * last initialization did" describes a database this process no longer holds,
 * and reporting it would be stale.
 *
 * AFTER A CLOSE, initializeDatabase() WILL OPEN AGAIN. That is deliberate and
 * explicit: the module returns to its uninitialized state, so a second call
 * repeats the full sequence - path guard, authorization, version check - on
 * whatever config.dbPath resolves to now. It is not a cached no-op.
 */
export function closeDatabase() {
  if (db === null) return
  const handle = db
  db = null
  lastMigration = null
  handle.close()
}
