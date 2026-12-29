// ---------------------------------------------------------------------------
// THE PERMANENT RECORD OF WHAT A CITIZEN ANSWERED (schema version 6).
//
// WHY A SECOND TABLE EXISTS. `grievances.answers_json` holds the CURRENT
// answer set, which is what every screen reads. That column alone cannot keep
// the promise the brief makes, because a later write - a follow-up answer, a
// correction - necessarily replaces it. This table is APPEND-ONLY and records
// every write verbatim, so "preserve the original answers, never silently
// delete an invalid one" is enforced by the shape of the storage rather than
// by the discipline of whoever edits the service next.
//
// IT IS ALSO THE EVIDENCE FOR RE-VALIDATION. The README requires that open
// cases be re-examined when a policy version is activated:
//
//     "Revalidate using the active field definitions."
//     "Preserve the original date, history, reference number and earlier
//      decisions."
//
// Those two sentences only coexist if re-validation changes the VERDICT and
// never the ANSWER. A REVALIDATED row here records the new verdict beside the
// version that produced it, leaving every earlier row untouched - so "this
// answer was acceptable under V3 and stopped being acceptable under V4" is a
// question the database can answer, with dates.
//
// WHAT A ROW MEANS. One row is one moment at which answers were examined:
// what was submitted (or already held), which policy version judged it, and
// what the judgement was. `answers_json` here is the RAW payload for that
// moment, not the merged envelope - the merged state lives on the grievance.
//
// THE FOREIGN KEY IS "NO ACTION", following data/evidenceStore.js: deleting a
// grievance that still has answer history FAILS rather than erasing the record
// of what a citizen told the government.
//
// NOTHING HERE IS UPDATED OR DELETED. There is no update statement and no
// delete statement in this module, and a test asserts that.
//
// The handle is INJECTED, never imported from db.js, so a test can pass a
// temporary database and this module can never reach the protected one.
// ---------------------------------------------------------------------------

/**
 * Why answers were written. Each value names WHO caused the row, because
 * "the citizen told us something new" and "a policy change re-judged what we
 * already had" must never be confused when reading a case back.
 */
export const ANSWER_EVENT_SOURCES = Object.freeze([
  /** Supplied with the original complaint. */
  'INTAKE',
  /** Supplied later, in response to a request for missing details. */
  'FOLLOW_UP',
  /** No new answer: an activated policy version re-judged the existing ones. */
  'REVALIDATION',
])

const quoted = (values) => values.map((value) => `'${value}'`).join(',')

export const ANSWER_TABLES = [
  {
    name: 'grievance_answer_events',
    sql: `
      CREATE TABLE IF NOT EXISTS grievance_answer_events (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        grievance_id   TEXT NOT NULL REFERENCES grievances(id),
        at             TEXT NOT NULL,
        source         TEXT NOT NULL,
        -- Which snapshot judged these answers. NULL when no policy version has
        -- ever been activated, which is the honest value for a case assessed
        -- against the original three-file dataset.
        policy_version TEXT,
        -- The RAW payload examined at this moment, exactly as it arrived.
        answers_json   TEXT NOT NULL,
        -- The verdict AT THIS MOMENT, as JSON: invalid entries and missing
        -- ids. Recomputed per row; never back-dated onto an earlier one.
        verdict_json   TEXT NOT NULL,
        -- Denormalised so "which cases still owe us an answer" is one indexed
        -- query rather than a JSON scan over every row.
        satisfied      INTEGER NOT NULL,

        CHECK (source IN (${quoted(ANSWER_EVENT_SOURCES)})),
        CHECK (satisfied IN (0, 1)),
        CHECK (length(answers_json) <= 8192),
        CHECK (length(verdict_json) <= 8192)
      )`,
  },
]

export const ANSWER_INDEXES = [
  {
    name: 'idx_answer_events_grievance',
    sql: `CREATE INDEX IF NOT EXISTS idx_answer_events_grievance
          ON grievance_answer_events (grievance_id, at)`,
  },
  {
    // The follow-up queue: cases whose required questions are still unanswered.
    name: 'idx_answer_events_satisfied',
    sql: `CREATE INDEX IF NOT EXISTS idx_answer_events_satisfied
          ON grievance_answer_events (satisfied, at)`,
  },
]

/**
 * Create the answer-history table and its indexes. Additive and idempotent.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[]}}
 */
export function createAnswerSchema(db) {
  const applied = { tablesCreated: [], indexesCreated: [] }

  for (const table of ANSWER_TABLES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(table.name)
    if (!existed) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const index of ANSWER_INDEXES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}
