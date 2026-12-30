// ---------------------------------------------------------------------------
// Schema version 3: citizen-attached evidence.
//
// WHAT A ROW IS. One photograph a citizen chose to attach to their own
// complaint, described by facts the SERVER established: where the bytes were
// put, what type they turned out to be, how many there were, their SHA-256,
// and when this system received them. Everything the uploading device merely
// CLAIMED - the capture time, the coordinates - lives in separate, nullable
// columns and is never mixed with the server's own record.
//
// WHAT A ROW IS NOT. It is not corroboration. Nothing in this table says a
// complaint is genuine, verified or trustworthy, and no column may be added
// that implies it: a photograph proves that a photograph exists. The officer
// screens that will read these rows are being given material to judge, not a
// judgement to accept.
//
// THE BYTES ARE NOT IN HERE, DELIBERATELY. This application uses node:sqlite's
// DatabaseSync, which is synchronous: every query blocks the event loop for
// every concurrent request, so reading a five-megabyte BLOB to answer one
// officer would stall everyone else behind it. The image lives in private
// storage under a server-generated key (src/evidence/storage.js) and this
// table holds the facts about it. `storage_key` is the only link, and it is
// UNIQUE so two rows can never claim the same file.
//
// WHY REAL FOREIGN KEYS, WITH NO ACTION. This follows duplicate_suggestions
// rather than audit_log. An evidence row is meaningless without the complaint
// it belongs to and the account that attached it, so both are declared
// references with no ON DELETE clause: under PRAGMA foreign_keys = ON, deleting
// a referenced grievance or user FAILS rather than silently orphaning or
// erasing the row. CASCADE was considered and rejected for the same reason it
// was rejected there - losing evidence as a side effect of an unrelated
// deletion is the opposite of what retention means. Nothing in src/ deletes a
// grievance today, so this constraint can only fire during maintenance, which
// is exactly when a person should be told what is about to be lost.
//
// WITHDRAWAL IS A STATUS, NOT A DELETE. A citizen who withdraws a photo sets
// `status = 'withdrawn'` and `withdrawn_at`; the row stays, the complaint is
// untouched, and the fact that something was once attached remains legible.
// Whether the file behind it is also removed from disk is a retention decision
// that is NOT made here and is not implied by this schema.
//
// THE CHECKS ARE THE LAST LINE, NOT THE FIRST. src/evidence/validate.js is
// where an upload is judged, and it is far more precise than SQL can be. These
// constraints exist so that a row which never passed that validator - written
// by a future caller, a script, or a mistake - cannot sit in the table looking
// exactly like one that did.
//
// NO HANDLE IS IMPORTED. Every function takes the database it is to act on, so
// this module can be exercised against a disposable database without the
// application one ever being opened.
// ---------------------------------------------------------------------------

/** Status vocabulary. Closed: a row is in exactly one of these three states. */
export const EVIDENCE_STATUS = Object.freeze({
  /** The file is present and may be served to an authorised reader. */
  STORED: 'stored',
  /** Held back from readers. Set by an operator, never by an uploader. */
  QUARANTINED: 'quarantined',
  /** The citizen withdrew it. The row survives; the complaint is unaffected. */
  WITHDRAWN: 'withdrawn',
})

export const EVIDENCE_STATUS_VALUES = Object.freeze(Object.values(EVIDENCE_STATUS))

/**
 * DDL. Idempotent and additive, like every other table in this schema.
 *
 * The literals inside the CHECK constraints intentionally repeat values that
 * src/evidence/validate.js also knows: the two are different enforcement
 * layers, and a constraint that imported its bounds from application code
 * would stop being a constraint on application code. evidenceSchema.test.js
 * asserts that the two agree, so they cannot drift silently.
 */
export const GRIEVANCE_EVIDENCE_TABLE = Object.freeze({
  name: 'grievance_evidence',
  sql: `
    CREATE TABLE IF NOT EXISTS grievance_evidence (
      id             TEXT PRIMARY KEY,
      grievance_id   TEXT NOT NULL REFERENCES grievances(id),
      uploader_id    TEXT NOT NULL REFERENCES users(id),
      storage_key    TEXT NOT NULL UNIQUE,
      mime_type      TEXT NOT NULL,
      byte_size      INTEGER NOT NULL,
      sha256         TEXT NOT NULL,
      display_name   TEXT,
      created_at     TEXT NOT NULL,
      captured_at    TEXT,
      gps_latitude   REAL,
      gps_longitude  REAL,
      gps_accuracy_m REAL,
      gps_source     TEXT,
      status         TEXT NOT NULL DEFAULT 'stored',
      withdrawn_at   TEXT,

      -- Identifiers this application generated, not ones a caller chose.
      CHECK (length(id) = 36 AND id GLOB 'EVD-*'),

      -- The server-derived key must stay a relative path inside the storage
      -- root. The application decides the key; this refuses to record one that
      -- could not possibly have come from it.
      CHECK (
        storage_key NOT GLOB '/*'
        AND instr(storage_key, char(92)) = 0
        AND instr(storage_key, '..') = 0
        AND length(storage_key) BETWEEN 16 AND 255
      ),

      -- The three types this system stores, repeated from the validator.
      CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),

      -- A stored file always has bytes, and never more than 5 MiB of them.
      CHECK (byte_size > 0 AND byte_size <= 5242880),

      -- Exactly 64 lower-case hex digits: a SHA-256, not a truncation of one.
      CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),

      CHECK (status IN ('stored', 'quarantined', 'withdrawn')),

      -- A withdrawal has a time, and a time means a withdrawal. Neither half
      -- of that fact can be recorded without the other.
      CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL)),

      -- Half a coordinate is not a place.
      CHECK ((gps_latitude IS NULL) = (gps_longitude IS NULL)),
      CHECK (gps_latitude IS NULL OR (gps_latitude BETWEEN -90 AND 90)),
      CHECK (gps_longitude IS NULL OR (gps_longitude BETWEEN -180 AND 180)),

      -- An accuracy or a source without a position describes nothing.
      CHECK (gps_accuracy_m IS NULL OR gps_latitude IS NOT NULL),
      CHECK (gps_accuracy_m IS NULL OR (gps_accuracy_m >= 0 AND gps_accuracy_m <= 100000)),
      CHECK (gps_source IS NULL OR gps_latitude IS NOT NULL),
      CHECK (gps_source IS NULL OR gps_source IN ('device', 'manual'))
    )`,
})

export const GRIEVANCE_EVIDENCE_INDEXES = Object.freeze([
  {
    name: 'idx_grievance_evidence_grievance',
    // The query every reader makes: "what is attached to this complaint, that
    // I am allowed to see, newest first". Authorization is applied by the
    // route from the session; this index only makes the lookup cheap.
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_evidence_grievance
          ON grievance_evidence (grievance_id, status, created_at)`,
  },
  {
    name: 'idx_grievance_evidence_uploader',
    // Answers "what has this account attached", which is what a subject-access
    // or deletion request needs and what a per-account quota would read.
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_evidence_uploader
          ON grievance_evidence (uploader_id, created_at)`,
  },
])

/**
 * The columns, in the order the INSERT binds them.
 *
 * ONE ORDERED LIST, so the column list and the placeholder list are generated
 * from the same source and cannot drift - the pattern repository.js already
 * uses for `grievances`, and the classic failure when a hand-written
 * VALUES (?, ?, ...) is extended by hand.
 */
const INSERT_COLUMNS = Object.freeze([
  'id',
  'grievance_id',
  'uploader_id',
  'storage_key',
  'mime_type',
  'byte_size',
  'sha256',
  'display_name',
  'created_at',
  'captured_at',
  'gps_latitude',
  'gps_longitude',
  'gps_accuracy_m',
  'gps_source',
  'status',
  'withdrawn_at',
  // --- schema version 5, written from version 6 onward --------------------
  //
  // THESE EXISTED AS COLUMNS BEFORE ANYTHING COULD WRITE THEM. The v5
  // migration added `evidence_role` and `task_id` with their CHECK and
  // foreign key, but this INSERT did not list them, so every row stored
  // before this change carries NULL in both - which is why field
  // verification could never find a before/after pair on real data.
  //
  // BOTH REMAIN NULLABLE. NULL is still the honest value for a citizen's
  // ordinary attachment: it predates the before/after distinction and was
  // never claimed to be either.
  'evidence_role',
  'task_id',
])

/**
 * The INSERT, GUARDED BY A COUNT IN THE SAME STATEMENT.
 *
 * WHY NOT A SEPARATE COUNT FIRST. The route does check the ceiling before it
 * accepts any bytes, and that check is worth keeping - it refuses a doomed
 * upload before a phone spends thirty seconds sending it. But a whole upload
 * happens between that count and this insert, so two requests racing for the
 * last slot both pass it and both store a file.
 *
 * Expressing the limit as a WHERE clause on the INSERT closes that: SQLite
 * evaluates the subquery and performs the insert as ONE statement, so exactly
 * one of two racing writers can succeed. A caller that gets zero changed rows
 * has lost the race and is told the complaint is full - the same answer the
 * early check gives, reached a moment later.
 */
const INSERT_SQL = `
  INSERT INTO grievance_evidence (${INSERT_COLUMNS.join(', ')})
  SELECT ${INSERT_COLUMNS.map(() => '?').join(', ')}
  WHERE (
    SELECT COUNT(*) FROM grievance_evidence
    WHERE grievance_id = ? AND status = '${EVIDENCE_STATUS.STORED}'
  ) < ?`

/**
 * Record one stored file.
 *
 * EVERY VALUE IS SUPPLIED BY THE SERVER. The caller is the upload route, which
 * takes the type, size and hash from evidence/storage.js - which in turn took
 * them from the bytes it actually wrote - and the identifiers from the session
 * and the complaint it already authorised. Nothing here is read from a request.
 *
 * The CHECK constraints refuse anything that did not come through that path,
 * so a future caller cannot insert a row that merely looks validated.
 *
 * `maxPerComplaint` is enforced INSIDE the statement - see INSERT_SQL - so two
 * uploads racing for the last slot cannot both take it.
 *
 * @returns {object|null} the stored row, read back so the caller reports what
 *          the database holds rather than what it hoped to write; null when the
 *          complaint was already at its ceiling.
 */
export function insertEvidence(db, record, { maxPerComplaint } = {}) {
  if (!Number.isInteger(maxPerComplaint) || maxPerComplaint < 1) {
    throw new TypeError('[evidenceStore] insertEvidence requires a positive maxPerComplaint')
  }

  const result = db.prepare(INSERT_SQL).run(
    record.id,
    record.grievanceId,
    record.uploaderId,
    record.storageKey,
    record.mimeType,
    record.byteSize,
    record.sha256,
    record.displayName ?? null,
    record.createdAt,
    record.capturedAt ?? null,
    record.gps?.latitude ?? null,
    record.gps?.longitude ?? null,
    record.gps?.accuracyM ?? null,
    record.gps?.source ?? null,
    EVIDENCE_STATUS.STORED,
    null,
    // The CHECK on the column refuses anything outside
    // complaint|before|after, so an invented role cannot be stored even if a
    // caller skipped the validator. NULL stays legal and is the default.
    record.evidenceRole ?? null,
    record.taskId ?? null,
    // The guard's own parameters: which complaint to count, and the ceiling.
    record.grievanceId,
    maxPerComplaint,
  )

  // Zero changed rows means the WHERE clause refused it: the complaint was
  // already full. The caller removes the file it had just written.
  if (result.changes === 0) return null
  return getEvidenceById(db, record.id)
}

/**
 * One row by id, or null. NO AUTHORIZATION IS APPLIED HERE.
 *
 * The caller must establish that the asker may read this complaint before
 * showing anything from the result. The row carries `grievance_id` precisely
 * so that check is possible, and the route performs it against the session.
 */
export function getEvidenceById(db, evidenceId) {
  if (typeof evidenceId !== 'string' || evidenceId === '') return null
  return db.prepare('SELECT * FROM grievance_evidence WHERE id = ?').get(evidenceId) ?? null
}

/**
 * Everything attached to one complaint, newest first.
 *
 * WITHDRAWN ROWS ARE EXCLUDED BY DEFAULT. A citizen who withdrew a photo has
 * said they do not want it looked at; the row survives so the fact is legible
 * to an operator, but no ordinary reader is shown it.
 */
export function listEvidenceForGrievance(db, grievanceId, options = {}) {
  const { includeWithdrawn = false, limit = 50 } = options
  if (typeof grievanceId !== 'string' || grievanceId === '') return []

  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const sql = includeWithdrawn
    ? `SELECT * FROM grievance_evidence WHERE grievance_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`
    : `SELECT * FROM grievance_evidence WHERE grievance_id = ? AND status = 'stored'
       ORDER BY created_at DESC, id DESC LIMIT ?`
  return db.prepare(sql).all(grievanceId, bounded)
}

/** How many usable files one complaint already carries. Backs the per-case cap. */
export function countEvidenceForGrievance(db, grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return 0
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM grievance_evidence
       WHERE grievance_id = ? AND status = 'stored'`,
    )
    .get(grievanceId).n
}

/**
 * How many stored files anywhere already carry these exact bytes.
 *
 * A COUNT, NOT ROWS, AND THAT IS THE WHOLE POINT. The caller is deciding
 * whether an upload needs a human to look at it; handing it evidence records
 * from other complaints - possibly another department's - would answer a
 * question it did not ask and must not be able to ask. The number is enough.
 *
 * Withdrawn rows are excluded: a photograph a citizen took back is not
 * something a later upload should be measured against.
 *
 * Backed by idx_evidence_sha256, so this stays an index probe rather than a
 * scan of every photograph in the system.
 */
export function countEvidenceByHash(db, sha256) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return 0
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM grievance_evidence
       WHERE sha256 = ? AND status = 'stored'`,
    )
    .get(sha256).n
}

/**
 * Withdraw one stored row.
 *
 * A STATUS CHANGE, NOT A DELETE, AND NOT A FILE OPERATION. The row stays, the
 * complaint is untouched, and the file on disk is left alone: removing bytes
 * is a retention decision that nothing here is entitled to make. The WHERE
 * clause requires the current status to be 'stored', so a second withdrawal
 * changes nothing and reports it.
 *
 * @returns {boolean} true when this call performed the withdrawal
 */
export function withdrawEvidence(db, evidenceId, withdrawnAt) {
  if (typeof evidenceId !== 'string' || evidenceId === '') return false
  const result = db
    .prepare(
      `UPDATE grievance_evidence SET status = 'withdrawn', withdrawn_at = ?
       WHERE id = ? AND status = 'stored'`,
    )
    .run(withdrawnAt, evidenceId)
  return result.changes === 1
}

function hasTable(db, name) {
  return Boolean(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(name),
  )
}

function hasIndex(db, name) {
  return Boolean(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`).get(name),
  )
}

/**
 * Create the evidence schema. Idempotent, additive, transaction-neutral.
 *
 * Transaction-neutral so db.js can run it inside the single BEGIN IMMEDIATE it
 * already holds for the base schema and the earlier migrations - nesting a
 * BEGIN inside a BEGIN is not something SQLite supports.
 *
 * It creates one table and two indexes. It reads no existing row, alters no
 * existing table and writes to nothing that already contained data.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[]}}
 */
export function createEvidenceSchema(db) {
  const applied = { tablesCreated: [], indexesCreated: [] }

  if (!hasTable(db, GRIEVANCE_EVIDENCE_TABLE.name)) {
    applied.tablesCreated.push(GRIEVANCE_EVIDENCE_TABLE.name)
  }
  db.exec(GRIEVANCE_EVIDENCE_TABLE.sql)

  for (const index of GRIEVANCE_EVIDENCE_INDEXES) {
    if (!hasIndex(db, index.name)) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}
