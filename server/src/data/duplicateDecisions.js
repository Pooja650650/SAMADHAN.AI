// ---------------------------------------------------------------------------
// Append-only history of HUMAN duplicate decisions.
//
// A decision is a statement that a person, whose identity was authenticated,
// judged two complaints to describe the same problem - or judged that they do
// not. It links nothing automatically, merges nothing, closes nothing and
// changes no grievance. The relationship IS this row; neither complaint is
// written to, so both reference numbers survive by construction.
//
// WHY A SEPARATE TABLE (decision D-2)
//   The existing `audit_log` cannot carry this. Its `action` must be a member
//   of policy/rules.js ACTIONS, and CONFIRM_DUPLICATE / DISMISS_DUPLICATE /
//   LINK_DUPLICATE are all rejected by buildAuditRecord - verified by running
//   it. Widening that vocabulary would mean editing the policy rules, which is
//   explicitly out of scope. So human decisions live here and the AI audit log
//   is left exactly as it is.
//
// APPEND-ONLY
//   One insert and three reads. There is no UPDATE and no DELETE, so a
//   decision cannot be rewritten or erased through the application. Current
//   state is DERIVED from history, never stored as a mutable column - the same
//   shape policy/reviewState.js uses for review demands.
//
// IDENTITY IS A USER ID, NEVER A NAME (decision D-8)
//   `decided_by` is a real `users.id`. The display names in
//   OFFICERS_BY_DEPARTMENT are assignment labels with no account behind them
//   and are never written here.
//
// DEPARTMENT IS SNAPSHOTTED
//   `decided_department_id` records the department the officer held AT THE
//   MOMENT OF THE DECISION. If they later move, or the directory is reloaded,
//   history still says who was entitled to decide and on what basis. Deriving
//   it at read time would silently rewrite the past.
//
// NO FREE TEXT (decision D-7)
//   There is no reason or note column. Every column is an identifier, an
//   enumerated value or a timestamp, so a complaint narrative, a name, an
//   e-mail address, a telephone number or a location cannot be stored here
//   even by accident.
//
// FOREIGN KEYS ARE NO ACTION
//   Declared without an ON DELETE clause, so under `PRAGMA foreign_keys = ON`
//   deleting a referenced suggestion or user FAILS rather than silently
//   erasing decision history. CASCADE was rejected for the same reason it was
//   rejected on duplicate_suggestions: erasing a human decision must be a
//   deliberate act, never a side effect.
//
// The database handle is always injected. This module never imports db.js, so
// it can be exercised against a temporary database without opening the live
// one.
// ---------------------------------------------------------------------------

/** The only two outcomes a human may record. */
export const DECISIONS = Object.freeze({
  CONFIRMED: 'CONFIRMED',
  DISMISSED: 'DISMISSED',
})

export const DECISION_VALUES = Object.freeze(Object.values(DECISIONS))

export function isDecision(value) {
  return typeof value === 'string' && DECISION_VALUES.includes(value)
}

/** DDL. Idempotent and additive, like every other Phase 1 table. */
export const DUPLICATE_DECISIONS_TABLE = Object.freeze({
  name: 'duplicate_decisions',
  sql: `
    CREATE TABLE IF NOT EXISTS duplicate_decisions (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      suggestion_id         INTEGER NOT NULL REFERENCES duplicate_suggestions(id),
      decision              TEXT NOT NULL,
      decided_by            TEXT NOT NULL REFERENCES users(id),
      decided_role          TEXT NOT NULL,
      decided_department_id TEXT NOT NULL,
      decided_at            TEXT NOT NULL,
      request_key           TEXT NOT NULL,
      CHECK (decision IN ('CONFIRMED', 'DISMISSED')),
      CHECK (length(decided_department_id) > 0),
      CHECK (length(request_key) > 0)
    )`,
})

export const DUPLICATE_DECISIONS_INDEXES = Object.freeze([
  {
    name: 'idx_duplicate_decisions_request',
    // UNIQUE: this is the idempotency guarantee, enforced by the database
    // rather than by a caller remembering to look first.
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_duplicate_decisions_request
          ON duplicate_decisions (request_key)`,
  },
  {
    name: 'idx_duplicate_decisions_suggestion',
    sql: `CREATE INDEX IF NOT EXISTS idx_duplicate_decisions_suggestion
          ON duplicate_decisions (suggestion_id, id)`,
  },
  {
    name: 'idx_duplicate_decisions_actor',
    sql: `CREATE INDEX IF NOT EXISTS idx_duplicate_decisions_actor
          ON duplicate_decisions (decided_by, id)`,
  },
])

/** Raised when a decision could not be recorded. Never swallowed silently. */
export class DuplicateDecisionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DuplicateDecisionError'
    this.code = code
  }
}

export function createDuplicateDecisionSchema(db) {
  db.exec(DUPLICATE_DECISIONS_TABLE.sql)
  for (const index of DUPLICATE_DECISIONS_INDEXES) db.exec(index.sql)
}

function mapDecisionRow(row) {
  return Object.freeze({
    id: row.id,
    suggestionId: row.suggestion_id,
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedRole: row.decided_role,
    decidedDepartmentId: row.decided_department_id,
    decidedAt: row.decided_at,
    requestKey: row.request_key,
  })
}

/** Every decision ever recorded for one suggestion, oldest first. */
export function listDecisionHistory(db, suggestionId, limit = 100) {
  return db
    .prepare(
      `SELECT * FROM duplicate_decisions
       WHERE suggestion_id = ? ORDER BY id ASC LIMIT ?`,
    )
    .all(suggestionId, limit)
    .map(mapDecisionRow)
}

/**
 * The decision in force for one suggestion, or null when none was ever made.
 *
 * DERIVED, NEVER STORED. The newest row wins, and the older rows stay exactly
 * as they were written.
 */
export function currentDecision(db, suggestionId) {
  const row = db
    .prepare(
      `SELECT * FROM duplicate_decisions
       WHERE suggestion_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(suggestionId)
  return row ? mapDecisionRow(row) : null
}

/** Current decisions for many suggestions at once, as a Map. One query. */
export function currentDecisionsFor(db, suggestionIds) {
  const ids = [...new Set(suggestionIds.filter((id) => Number.isInteger(id)))]
  if (ids.length === 0) return new Map()

  const placeholders = ids.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT d.* FROM duplicate_decisions d
       JOIN (
         SELECT suggestion_id, MAX(id) AS newest
         FROM duplicate_decisions
         WHERE suggestion_id IN (${placeholders})
         GROUP BY suggestion_id
       ) latest ON latest.newest = d.id`,
    )
    .all(...ids)

  return new Map(rows.map((row) => [row.suggestion_id, mapDecisionRow(row)]))
}

const INSERT_SQL = `
  INSERT INTO duplicate_decisions
    (suggestion_id, decision, decided_by, decided_role, decided_department_id, decided_at, request_key)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`

/**
 * Record one human decision, exactly once.
 *
 * CONCURRENCY AND IDEMPOTENCY, IN ONE TRANSACTION.
 *
 *   1. A row already carrying this `request_key` means the caller retried.
 *      The existing record is returned unchanged and nothing is written -
 *      a replayed request can never add history.
 *
 *   2. A DIFFERENT decision already in force is REFUSED with ALREADY_DECIDED.
 *      Changing a recorded human judgement is a re-decision, and re-decision
 *      semantics are deliberately NOT implemented here - see the note in
 *      routes/duplicates.js. Refusing is the reversible choice; inventing a
 *      reversal rule would not be.
 *
 *   3. The SAME decision already in force under a different request key is
 *      also returned as a no-op rather than duplicated, so a double-click
 *      from two tabs cannot write the same judgement twice.
 *
 * The UNIQUE index on request_key is the real guarantee; the read inside the
 * transaction is what turns a race into a clean answer instead of a crash.
 *
 * @returns {{record: object, created: boolean}}
 * @throws {DuplicateDecisionError} code 'ALREADY_DECIDED' or 'INVALID_INPUT'
 */
export function recordDuplicateDecision(db, input) {
  const { suggestionId, decision, decidedBy, decidedRole, decidedDepartmentId, decidedAt, requestKey } =
    input ?? {}

  if (!Number.isInteger(suggestionId) || suggestionId <= 0) {
    throw new DuplicateDecisionError('INVALID_INPUT', 'suggestionId must be a positive integer')
  }
  if (!isDecision(decision)) {
    throw new DuplicateDecisionError('INVALID_INPUT', 'decision is not an accepted value')
  }
  for (const [field, value] of [
    ['decidedBy', decidedBy],
    ['decidedRole', decidedRole],
    ['decidedDepartmentId', decidedDepartmentId],
    ['decidedAt', decidedAt],
    ['requestKey', requestKey],
  ]) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new DuplicateDecisionError('INVALID_INPUT', `${field} is required`)
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const replay = db
      .prepare('SELECT * FROM duplicate_decisions WHERE request_key = ?')
      .get(requestKey.trim())
    if (replay) {
      db.exec('COMMIT')
      return { record: mapDecisionRow(replay), created: false }
    }

    const inForce = db
      .prepare(
        `SELECT * FROM duplicate_decisions
         WHERE suggestion_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(suggestionId)

    if (inForce && inForce.decision === decision) {
      db.exec('COMMIT')
      return { record: mapDecisionRow(inForce), created: false }
    }
    if (inForce) {
      db.exec('ROLLBACK')
      throw new DuplicateDecisionError(
        'ALREADY_DECIDED',
        'This suggestion already carries a different decision.',
      )
    }

    const result = db
      .prepare(INSERT_SQL)
      .run(
        suggestionId,
        decision,
        decidedBy.trim(),
        decidedRole.trim(),
        decidedDepartmentId.trim(),
        decidedAt.trim(),
        requestKey.trim(),
      )
    const record = db
      .prepare('SELECT * FROM duplicate_decisions WHERE id = ?')
      .get(Number(result.lastInsertRowid))
    db.exec('COMMIT')
    return { record: mapDecisionRow(record), created: true }
  } catch (error) {
    // A ROLLBACK already happened on the ALREADY_DECIDED path; rolling back a
    // closed transaction would throw over the real error.
    try {
      db.exec('ROLLBACK')
    } catch {
      // No transaction open. Nothing to undo.
    }
    throw error
  }
}

export function countDuplicateDecisions(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM duplicate_decisions').get().count
}
