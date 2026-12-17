// ---------------------------------------------------------------------------
// Persistence for AI-generated duplicate SUGGESTIONS.
//
// A suggestion is an observation, never a decision. This module stores what
// the detector found; it does not link, merge, confirm, dismiss or change
// anything about either complaint. No code here writes to `grievances`,
// `timeline_events`, `notifications` or `audit_log`.
//
// APPEND-ONLY
//   One insert and two reads. There is no UPDATE and no DELETE, so a
//   suggestion cannot be rewritten through the application. The same
//   behavioural guarantee `audit_log` gives, for the same reason.
//
// RETENTION, AND WHY THIS TABLE HAS FOREIGN KEYS WHEN audit_log DOES NOT
//   The two tables look similar and are deliberately different.
//
//   `audit_log.grievance_id` carries NO foreign key: an audit row is a
//   statement about something that happened, it must survive whatever becomes
//   of the subject, and it must never block an operation.
//
//   A suggestion row is different in kind - it is a RELATIONSHIP between two
//   live grievances, and it is meaningless the moment either side is gone. So
//   both columns are real foreign keys declared with NO ACTION (no ON DELETE
//   clause), which under `PRAGMA foreign_keys = ON` makes deleting a
//   referenced grievance FAIL rather than silently erase the relationship.
//
//   ON DELETE CASCADE was considered and rejected: it would quietly destroy
//   suggestion history as a side effect of an unrelated deletion, which is the
//   opposite of indefinite retention. Erasing a suggestion must be a
//   deliberate, visible act, not a consequence.
//
//   This blocks no existing behaviour: nothing in the application deletes a
//   grievance - there is no DELETE FROM grievances anywhere in src/ - so the
//   constraint can only ever fire during maintenance, which is exactly when a
//   human should be told that history is about to be lost.
//
// IDEMPOTENCY
//   `pair_key` is the two reference numbers sorted and joined, so the pair
//   {A,B} has ONE key whichever way round it is seen. A UNIQUE index on it
//   plus INSERT OR IGNORE means re-running an intake, or the reciprocal
//   direction ever being suggested, adds nothing. The directional columns are
//   kept because direction carries meaning: `grievance_id` is always the NEW
//   complaint and `candidate_id` the EARLIER one, which the search guarantees
//   with its `created_at <= ?` window.
//
// NO INVENTED VALUES
//   Every field is validated before it is bound. A candidate with an unusable
//   similarity, shared-term count or relevance is SKIPPED, never stored with a
//   substituted default - an invented score would misrepresent what the
//   detector actually found.
//
// The database handle is always injected. This module never imports db.js, so
// it can be exercised against a temporary database without opening the live
// one.
// ---------------------------------------------------------------------------

/** DDL. Idempotent and additive, like every other Phase 1 table. */
export const DUPLICATE_SUGGESTIONS_TABLE = Object.freeze({
  name: 'duplicate_suggestions',
  sql: `
    CREATE TABLE IF NOT EXISTS duplicate_suggestions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      grievance_id  TEXT NOT NULL REFERENCES grievances(id),
      candidate_id  TEXT NOT NULL REFERENCES grievances(id),
      pair_key      TEXT NOT NULL,
      similarity    REAL NOT NULL,
      shared_terms  INTEGER NOT NULL,
      relevance     REAL NOT NULL,
      category_id   TEXT,
      created_at    TEXT NOT NULL,
      CHECK (grievance_id <> candidate_id),
      CHECK (similarity >= 0 AND similarity <= 1),
      CHECK (shared_terms > 0)
    )`,
})

export const DUPLICATE_SUGGESTIONS_INDEXES = Object.freeze([
  {
    name: 'idx_duplicate_suggestions_pair',
    // UNIQUE: this is the idempotency guarantee, enforced by the database
    // rather than by a caller remembering to check first.
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_duplicate_suggestions_pair
          ON duplicate_suggestions (pair_key)`,
  },
  {
    name: 'idx_duplicate_suggestions_grievance',
    sql: `CREATE INDEX IF NOT EXISTS idx_duplicate_suggestions_grievance
          ON duplicate_suggestions (grievance_id, id)`,
  },
  {
    name: 'idx_duplicate_suggestions_candidate',
    sql: `CREATE INDEX IF NOT EXISTS idx_duplicate_suggestions_candidate
          ON duplicate_suggestions (candidate_id, id)`,
  },
])

/** Why a candidate was not stored. Each one is a safe, silent skip. */
export const SKIP_REASONS = Object.freeze({
  INVALID_PAIR: 'INVALID_PAIR',
  INVALID_SIMILARITY: 'INVALID_SIMILARITY',
  INVALID_SHARED_TERMS: 'INVALID_SHARED_TERMS',
  INVALID_RELEVANCE: 'INVALID_RELEVANCE',
  INVALID_TIMESTAMP: 'INVALID_TIMESTAMP',
  ALREADY_SUGGESTED: 'ALREADY_SUGGESTED',
})

/** Creates the table and indexes on the supplied database. Idempotent. */
export function createDuplicateSuggestionSchema(db) {
  db.exec(DUPLICATE_SUGGESTIONS_TABLE.sql)
  for (const index of DUPLICATE_SUGGESTIONS_INDEXES) db.exec(index.sql)
}

/**
 * The canonical key for an unordered pair of reference numbers.
 *
 * Sorted, so {A,B} and {B,A} produce the same key and the UNIQUE index treats
 * a reciprocal suggestion as the one it already holds. The separator is a
 * character that cannot appear in a reference number, so two different pairs
 * can never collide into one key.
 *
 * @returns {string|null} null when either id is unusable
 */
export function pairKey(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string') return null
  const a = first.trim()
  const b = second.trim()
  if (a === '' || b === '' || a === b) return null
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate one candidate. Returns the row to bind, or a skip reason.
 * Nothing is defaulted: an unusable value disqualifies the row.
 */
function validate(grievanceId, candidate, categoryId, at) {
  const key = pairKey(grievanceId, candidate?.id)
  if (key === null) return { reason: SKIP_REASONS.INVALID_PAIR }

  if (!isFiniteNumber(candidate.similarity) || candidate.similarity < 0 || candidate.similarity > 1) {
    return { reason: SKIP_REASONS.INVALID_SIMILARITY }
  }
  if (!Number.isInteger(candidate.sharedTerms) || candidate.sharedTerms <= 0) {
    return { reason: SKIP_REASONS.INVALID_SHARED_TERMS }
  }
  if (!isFiniteNumber(candidate.relevance)) {
    return { reason: SKIP_REASONS.INVALID_RELEVANCE }
  }
  if (typeof at !== 'string' || at.trim() === '') {
    return { reason: SKIP_REASONS.INVALID_TIMESTAMP }
  }

  return {
    row: {
      grievanceId: grievanceId.trim(),
      candidateId: candidate.id.trim(),
      pairKey: key,
      similarity: candidate.similarity,
      sharedTerms: candidate.sharedTerms,
      relevance: candidate.relevance,
      categoryId: typeof categoryId === 'string' && categoryId.trim() !== '' ? categoryId.trim() : null,
      createdAt: at,
    },
  }
}

const INSERT_SQL = `
  INSERT OR IGNORE INTO duplicate_suggestions
    (grievance_id, candidate_id, pair_key, similarity, shared_terms, relevance, category_id, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`

/**
 * Store the suggestions produced for ONE intake.
 *
 * Every value is bound as a parameter; nothing is concatenated into SQL.
 * Rows are inserted inside a single transaction so an intake's suggestions
 * are stored together or not at all - but a transaction over THIS table only,
 * which cannot touch the grievance that was already committed.
 *
 * @param {object} db            an open handle; NEVER opened by this module
 * @param {object} input
 * @param {string} input.grievanceId  the NEW complaint
 * @param {Array}  input.candidates   as returned by findDuplicateCandidates
 * @param {string|null} [input.categoryId]
 * @param {string} input.at           ISO timestamp for the observation
 * @returns {Readonly<{inserted: number, skipped: ReadonlyArray<string>}>}
 */
export function recordDuplicateSuggestions(db, { grievanceId, candidates, categoryId = null, at }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('A database handle is required')
  }
  const list = Array.isArray(candidates) ? candidates : []
  if (list.length === 0) return Object.freeze({ inserted: 0, skipped: Object.freeze([]) })

  const skipped = []
  const rows = []
  for (const candidate of list) {
    const checked = validate(grievanceId, candidate, categoryId, at)
    if (checked.reason) skipped.push(checked.reason)
    else rows.push(checked.row)
  }

  if (rows.length === 0) return Object.freeze({ inserted: 0, skipped: Object.freeze(skipped) })

  const statement = db.prepare(INSERT_SQL)
  let inserted = 0

  db.exec('BEGIN')
  try {
    for (const row of rows) {
      const result = statement.run(
        row.grievanceId,
        row.candidateId,
        row.pairKey,
        row.similarity,
        row.sharedTerms,
        row.relevance,
        row.categoryId,
        row.createdAt,
      )
      // OR IGNORE: a pair already on record changes nothing and is not an
      // error. Counting the real inserts is what makes re-running an intake
      // observably idempotent.
      if (result.changes > 0) inserted += 1
      else skipped.push(SKIP_REASONS.ALREADY_SUGGESTED)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return Object.freeze({ inserted, skipped: Object.freeze(skipped) })
}

/** Suggestions recorded for one grievance, oldest first. Read-only. */
export function listDuplicateSuggestions(db, grievanceId, limit = 100) {
  return db
    .prepare(
      `SELECT * FROM duplicate_suggestions
       WHERE grievance_id = ? OR candidate_id = ?
       ORDER BY id ASC LIMIT ?`,
    )
    .all(grievanceId, grievanceId, limit)
    .map(mapSuggestionRow)
}

export function countDuplicateSuggestions(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM duplicate_suggestions').get().count
}

/**
 * Projection for later display.
 *
 * Carries reference numbers, two scores and a count - no complainant name,
 * e-mail, phone, address, location or complaint text, because none of those
 * is stored in the first place.
 */
function mapSuggestionRow(row) {
  return Object.freeze({
    id: row.id,
    grievanceId: row.grievance_id,
    candidateId: row.candidate_id,
    similarity: row.similarity,
    sharedTerms: row.shared_terms,
    relevance: row.relevance,
    categoryId: row.category_id,
    createdAt: row.created_at,
  })
}
