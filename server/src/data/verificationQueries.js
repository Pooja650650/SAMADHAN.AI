// ---------------------------------------------------------------------------
// READING AND WRITING VERIFICATION FINDINGS (HackFusion extension 04).
//
// SEPARATE FROM data/verificationStore.js, for the same reason taskQueries.js
// is separate from taskStore.js: that module is the SCHEMA the migration runs,
// and tests/schemaV5.test.js asserts by name that it contains no UPDATE,
// DELETE, DROP or ALTER. Keeping that assertion literal is worth more than the
// convenience of one file.
//
// APPEND-ONLY IN PRACTICE. A finding is INSERTed and never replaced; the only
// UPDATE here records a HUMAN's review decision on an existing row, which is
// the one mutation the table is designed for (`reviewed_by` / `reviewed_at`,
// paired by a CHECK). Re-running a verification writes a NEW row, so the
// history of what the system thought, and when, survives intact.
//
// Every function takes an INJECTED handle, like evidenceStore.js.
// ---------------------------------------------------------------------------

const COLUMNS = `id, grievance_id, task_id, before_evidence_id, after_evidence_id,
  outcome, reviewer_required, findings_json, created_at, reviewed_by, reviewed_at`

export function mapVerificationRow(row) {
  if (!row) return null
  let findings = null
  try {
    findings = JSON.parse(row.findings_json)
  } catch {
    // A row written by hand or truncated must not make a case unreadable.
    findings = { unreadable: true }
  }
  return {
    id: row.id,
    grievanceId: row.grievance_id,
    taskId: row.task_id,
    beforeEvidenceId: row.before_evidence_id,
    afterEvidenceId: row.after_evidence_id,
    outcome: row.outcome,
    reviewerRequired: row.reviewer_required === 1,
    findings,
    createdAt: row.created_at,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
  }
}

export function insertVerification(db, record) {
  db.prepare(
    `INSERT INTO evidence_verifications
       (id, grievance_id, task_id, before_evidence_id, after_evidence_id,
        outcome, reviewer_required, findings_json, created_at, reviewed_by, reviewed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(
    record.id,
    record.grievanceId,
    record.taskId ?? null,
    record.beforeEvidenceId ?? null,
    record.afterEvidenceId ?? null,
    record.outcome,
    record.reviewerRequired === false ? 0 : 1,
    record.findingsJson,
    record.createdAt,
  )
  return getVerification(db, record.id)
}

export function getVerification(db, id) {
  if (typeof id !== 'string' || id === '') return null
  return mapVerificationRow(
    db.prepare(`SELECT ${COLUMNS} FROM evidence_verifications WHERE id = ?`).get(id),
  )
}

/** Every finding for one grievance, newest first. */
export function listVerifications(db, grievanceId, limit = 100) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return []
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM evidence_verifications
       WHERE grievance_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(grievanceId, limit)
    .map(mapVerificationRow)
}

/**
 * Record a HUMAN's decision on an existing finding.
 *
 * GUARDED ON NOT-YET-REVIEWED, so two officers deciding at once cannot both
 * write - the second is told the first got there, exactly as a task claim
 * behaves. The CHECK on the table pairs reviewer and time; this supplies both
 * or neither.
 *
 * THE OUTCOME IS NOT CHANGED. A reviewer records that they looked and what
 * they concluded in their own note; they do not rewrite what the system
 * observed. Overwriting SUSPICIOUS with MATCHED would erase the finding that
 * prompted the review.
 *
 * @returns {boolean} true when THIS caller recorded the review
 */
export function recordReview(db, id, { reviewedBy, reviewedAt }) {
  const result = db
    .prepare(
      `UPDATE evidence_verifications
          SET reviewed_by = ?, reviewed_at = ?, reviewer_required = 0
        WHERE id = ? AND reviewed_by IS NULL`,
    )
    .run(reviewedBy, reviewedAt, id)
  return result.changes === 1
}

/**
 * Which other grievances carry these exact bytes.
 *
 * THE CROSS-GRIEVANCE REUSE CHECK, and the reason it returns ids rather than
 * rows: an officer scoped to one department must be able to learn THAT a
 * photograph is reused without being handed another department's evidence
 * record. The caller decides what to show.
 *
 * Withdrawn evidence is excluded: a photograph a citizen took back is not
 * evidence of reuse.
 */
export function findHashReuse(db, grievanceId, hashes) {
  const list = [...new Set((hashes ?? []).filter((h) => typeof h === 'string' && h !== ''))]
  if (list.length === 0 || typeof grievanceId !== 'string') return []
  const placeholders = list.map(() => '?').join(',')
  const rows = db
    .prepare(
      `SELECT sha256, grievance_id FROM grievance_evidence
        WHERE sha256 IN (${placeholders})
          AND grievance_id <> ?
          AND status <> 'withdrawn'`,
    )
    .all(...list, grievanceId)

  const byHash = new Map()
  for (const row of rows) {
    if (!byHash.has(row.sha256)) byHash.set(row.sha256, new Set())
    byHash.get(row.sha256).add(row.grievance_id)
  }
  return [...byHash.entries()].map(([sha256, ids]) => ({
    sha256,
    grievanceIds: [...ids],
  }))
}
