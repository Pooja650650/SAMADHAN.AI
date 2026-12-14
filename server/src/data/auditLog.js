// ---------------------------------------------------------------------------
// Append-only audit log for AI actions.
//
// WHY A SEPARATE TABLE
//   agent_runs has six columns (agent, grievance_id, action, detail,
//   created_at, id) and is used for a human-readable activity feed. The
//   official problem statement requires a reserved AI_SYSTEM actor record
//   carrying model, confidence, timestamp and reasoning, and the dataset guide
//   section 4.8 adds the policy rule and affected record. Widening agent_runs
//   would change an existing read path; a dedicated table does not.
//
// APPEND-ONLY
//   This module exposes an insert and two reads. There is no update and no
//   delete, so audit history cannot be rewritten through the application. The
//   guarantee is behavioural, not a database constraint - SQLite cannot make a
//   table append-only without a trigger, and adding one is outside this step.
//
// CONFIDENCE SERIALISATION (decision D2)
//   Internally confidence is a percentage on 0-100, which is what the gate and
//   policy/confidence.js use. The official log format shows `confidence: 0.94`,
//   so the conversion to 0-1 happens HERE, at the serialisation boundary, and
//   nowhere else. An unusable confidence stays NULL; it is never replaced by a
//   default, and no value is ever invented.
//
// REASONING
//   The `reasoning` column stores the audit record's internally generated
//   summary - a concise explanation of what was decided and why, keyed to a
//   policy rule. A caller cannot supply it, so private model chain-of-thought
//   cannot reach this table by construction.
//
// The database handle is always injected. This module never imports db.js, so
// it can be exercised against a temporary database without opening the live
// one.
// ---------------------------------------------------------------------------

import { AuditValidationError, buildAuditRecord } from '../policy/audit.js'

/** DDL for the audit log. Idempotent, additive, no foreign key constraints. */
export const AUDIT_LOG_TABLE = Object.freeze({
  name: 'audit_log',
  sql: `
    CREATE TABLE IF NOT EXISTS audit_log (
      id                            INTEGER PRIMARY KEY AUTOINCREMENT,
      grievance_id                  TEXT,
      agent_run_id                  INTEGER,
      actor                         TEXT NOT NULL,
      at                            TEXT NOT NULL,
      action                        TEXT NOT NULL,
      decision                      TEXT NOT NULL,
      rule_id                       TEXT NOT NULL,
      reasoning                     TEXT NOT NULL,
      requires_human_review         INTEGER NOT NULL,
      anonymise_identity            INTEGER NOT NULL,
      agent                         TEXT,
      model                         TEXT,
      confidence                    REAL,
      category_id                   TEXT,
      record_id                     TEXT,
      trace_id                      TEXT,
      recipient_verified_asserted   INTEGER,
      recipient_verification_source TEXT,
      dropped_fields                TEXT NOT NULL DEFAULT '[]',
      unknown_field_count           INTEGER NOT NULL DEFAULT 0,
      created_at                    TEXT NOT NULL
    )`,
})

export const AUDIT_LOG_INDEXES = Object.freeze([
  {
    name: 'idx_audit_log_grievance',
    sql: 'CREATE INDEX IF NOT EXISTS idx_audit_log_grievance ON audit_log (grievance_id, id)',
  },
  {
    name: 'idx_audit_log_at',
    sql: 'CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log (at)',
  },
])

/** Raised when an audit record could not be persisted. Never swallowed. */
export class AuditPersistenceError extends Error {
  constructor(message, cause) {
    super(message)
    this.name = 'AuditPersistenceError'
    this.cause = cause
  }
}

/** Creates the table and indexes on the supplied database. Idempotent. */
export function createAuditLogSchema(db) {
  db.exec(AUDIT_LOG_TABLE.sql)
  for (const index of AUDIT_LOG_INDEXES) db.exec(index.sql)
}

/**
 * Convert an internal 0-100 confidence to the 0-1 form used in the log.
 * Anything unusable stays null - never a default, never invented.
 */
export function serialiseConfidence(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null
  if (percent < 0 || percent > 100) return null
  return percent / 100
}

/**
 * Validate and append one audit record.
 *
 * The record is validated by policy/audit.js first, so a malformed mandatory
 * field throws AuditValidationError and NOTHING is written. A database failure
 * throws AuditPersistenceError. Neither is reported as success.
 *
 * @param {object} db      an open database handle
 * @param {object} context the audit context, as accepted by buildAuditRecord
 * @param {object} [refs]
 * @param {string|null} [refs.grievanceId]
 * @param {number|null} [refs.agentRunId]
 * @returns {Readonly<object>} the validated record, plus its row id
 */
export function appendAuditRecord(db, context, refs = {}) {
  // Throws AuditValidationError on any invalid mandatory field. Deliberately
  // not caught: an unvalidated audit record must never be persisted, and a
  // caller must not be told the action was recorded when it was not.
  const record = buildAuditRecord(context)

  const grievanceId = typeof refs.grievanceId === 'string' ? refs.grievanceId : null
  const agentRunId = Number.isInteger(refs.agentRunId) ? refs.agentRunId : null

  let result
  try {
    result = db
      .prepare(
        `INSERT INTO audit_log (
           grievance_id, agent_run_id, actor, at, action, decision, rule_id, reasoning,
           requires_human_review, anonymise_identity, agent, model, confidence,
           category_id, record_id, trace_id, recipient_verified_asserted,
           recipient_verification_source, dropped_fields, unknown_field_count, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grievanceId,
        agentRunId,
        record.actor,
        record.at,
        record.action,
        record.decision,
        record.ruleId,
        // The internally generated summary IS the concise reasoning. A caller
        // cannot supply free text here, so chain-of-thought cannot be stored.
        record.summary,
        record.requiresHumanReview ? 1 : 0,
        record.anonymiseIdentity ? 1 : 0,
        record.agent,
        record.model,
        serialiseConfidence(record.confidence),
        record.categoryId,
        record.recordId,
        record.traceId,
        record.recipientVerifiedAsserted === null ? null : record.recipientVerifiedAsserted ? 1 : 0,
        record.recipientVerificationSource,
        JSON.stringify(record.droppedFields),
        record.unknownFieldCount,
        record.at,
      )
  } catch (error) {
    throw new AuditPersistenceError('Audit record could not be persisted', error)
  }

  return Object.freeze({ ...record, id: Number(result.lastInsertRowid) })
}

/** Rows for one grievance, oldest first. Read-only. */
export function listAuditRecords(db, grievanceId, limit = 100) {
  return db
    .prepare('SELECT * FROM audit_log WHERE grievance_id = ? ORDER BY id ASC LIMIT ?')
    .all(grievanceId, limit)
    .map(mapAuditRow)
}

export function countAuditRecords(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count
}

/**
 * Projection for display.
 *
 * Carries no complainant name, e-mail, phone, address or precise location:
 * the audit record itself is built from an 18-key allowlist that excludes all
 * of them, so there is nothing personal to leak here.
 */
function mapAuditRow(row) {
  return Object.freeze({
    id: row.id,
    grievanceId: row.grievance_id,
    agentRunId: row.agent_run_id,
    actor: row.actor,
    at: row.at,
    action: row.action,
    decision: row.decision,
    ruleId: row.rule_id,
    reasoning: row.reasoning,
    requiresHumanReview: row.requires_human_review === 1,
    anonymiseIdentity: row.anonymise_identity === 1,
    agent: row.agent,
    model: row.model,
    confidence: row.confidence,
    categoryId: row.category_id,
    // The external trace for the same execution, when one was created.
    //
    // ADMIN-ONLY BY MOUNT, not by this projection: the only route that returns
    // these records is GET /api/grievances/:id/audit, behind requireAuth +
    // requireAdmin. No citizen projection reads audit rows at all.
    //
    // NULL for every record written before tracing existed, and whenever
    // tracing is disabled - which keeps older rows fully compatible. It is an
    // opaque 32-character hex identifier: it carries no personal data, and it
    // is validated by policy/audit.js before it is ever stored.
    traceId: row.trace_id ?? null,
  })
}

export { AuditValidationError }
