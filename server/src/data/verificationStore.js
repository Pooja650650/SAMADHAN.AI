// ---------------------------------------------------------------------------
// FIELD-VERIFICATION OUTCOMES (schema version 5, HackFusion extension 04).
//
// WHAT THIS RECORDS. What was COMPARED when an officer reported a repair, and
// what the comparison appeared to show. "Show the officer what matched, what
// looks suspicious and what remains uncertain. Send doubtful evidence to a
// human reviewer."
//
// THE VOCABULARY IS THE SAFETY CONTROL, AND THE OMISSION IS THE POINT.
//
//     MATCHED | SUSPICIOUS | UNCERTAIN
//
// There is no VERIFIED, no PROVEN, no CONFIRMED and no GENUINE, and the CHECK
// constraint makes writing one impossible rather than merely discouraged. The
// participant brief is explicit: "An AI assessment alone cannot prove that a
// repair happened", and "A missing timestamp or an unclear image is a reason
// to ask for more evidence. It does not prove that someone cheated." So
// MATCHED means the signals line up - never that the work was done - and
// SUSPICIOUS means a signal disagrees, never that a person lied.
//
// This follows the rule data/evidenceStore.js already states for its own
// columns, which tests/evidenceSchema.test.js enforces by name: nothing in the
// schema may claim a complaint is genuine. A table that could store "verified"
// would be read as corroboration by the officer screen that displays it.
//
// REVIEW DEFAULTS TO REQUIRED. `reviewer_required` is NOT NULL DEFAULT 1, so a
// row written without an explicit decision demands a person. The permissive
// direction has to be chosen deliberately, which is the correct way round for
// a control that governs whether a human looks at contested evidence.
//
// A REVIEW IS RECORDED WHOLE OR NOT AT ALL. The paired CHECK refuses a row
// carrying a reviewer without a time, or a time without a reviewer - the same
// discipline grievance_evidence applies to withdrawal.
//
// FINDINGS ARE DATA, NOT A VERDICT. `findings_json` holds the individual
// signals - hash reuse, a location delta, a missing timestamp - each with its
// own description. The outcome above is a summary of them, and both are shown.
//
// FOREIGN KEYS ARE "NO ACTION" throughout, so deleting a grievance, a task or
// an evidence row that a verification refers to FAILS rather than quietly
// erasing the record of what was checked.
//
// The handle is INJECTED, never imported from db.js.
// ---------------------------------------------------------------------------

/**
 * Every outcome a comparison may record.
 *
 * DO NOT ADD A POSITIVE-PROOF VALUE HERE. A test asserts this list, and the
 * reason is in the header above.
 */
export const VERIFICATION_OUTCOME_VALUES = Object.freeze([
  'MATCHED',
  'SUSPICIOUS',
  'UNCERTAIN',
])

const quoted = (values) => values.map((value) => `'${value}'`).join(',')

export const VERIFICATION_TABLES = [
  {
    name: 'evidence_verifications',
    sql: `
      CREATE TABLE IF NOT EXISTS evidence_verifications (
        id                 TEXT PRIMARY KEY,
        grievance_id       TEXT NOT NULL REFERENCES grievances(id),
        -- The repair task this comparison belongs to, when there is one.
        task_id            TEXT REFERENCES grievance_tasks(id),
        -- Both nullable: a comparison may be run with only one side present,
        -- which is itself a reason to ask for more evidence.
        before_evidence_id TEXT REFERENCES grievance_evidence(id),
        after_evidence_id  TEXT REFERENCES grievance_evidence(id),

        outcome            TEXT NOT NULL,
        -- Defaults to demanding a person. See the header.
        reviewer_required  INTEGER NOT NULL DEFAULT 1,
        -- The individual signals, as data. Never a verdict on its own.
        findings_json      TEXT NOT NULL,
        created_at         TEXT NOT NULL,

        -- The human decision, recorded whole or not at all.
        reviewed_by        TEXT REFERENCES users(id),
        reviewed_at        TEXT,

        CHECK (outcome IN (${quoted(VERIFICATION_OUTCOME_VALUES)})),
        CHECK (reviewer_required IN (0, 1)),
        CHECK (id GLOB 'VER-*'),
        -- A reviewer and a time arrive together or not at all.
        CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL))
      )`,
  },
]

export const VERIFICATION_INDEXES = [
  {
    name: 'idx_verifications_grievance',
    sql: `CREATE INDEX IF NOT EXISTS idx_verifications_grievance
          ON evidence_verifications (grievance_id, created_at)`,
  },
  {
    // The human-review queue: everything still awaiting a person.
    name: 'idx_verifications_pending',
    sql: `CREATE INDEX IF NOT EXISTS idx_verifications_pending
          ON evidence_verifications (reviewer_required, reviewed_at)`,
  },
  {
    name: 'idx_verifications_task',
    sql: `CREATE INDEX IF NOT EXISTS idx_verifications_task
          ON evidence_verifications (task_id)`,
  },
]

/**
 * Create the verification table and its indexes. Additive and idempotent.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[]}}
 */
export function createVerificationSchema(db) {
  const applied = { tablesCreated: [], indexesCreated: [] }

  for (const table of VERIFICATION_TABLES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(table.name)
    if (!existed) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const index of VERIFICATION_INDEXES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}
