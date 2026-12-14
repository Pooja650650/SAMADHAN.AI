import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { AuditValidationError } from '../src/policy/audit.js'
import {
  AUDIT_LOG_INDEXES,
  AUDIT_LOG_TABLE,
  AuditPersistenceError,
  appendAuditRecord,
  countAuditRecords,
  createAuditLogSchema,
  listAuditRecords,
  serialiseConfidence,
} from '../src/data/auditLog.js'

// ---------------------------------------------------------------------------
// In-memory databases only. data/auditLog.js takes an injected handle and
// never imports db.js, so the live database is never opened and no migration
// is executed against it.
// ---------------------------------------------------------------------------

const openDatabases = new Set()

function freshDb() {
  const db = new DatabaseSync(':memory:')
  openDatabases.add(db)
  createAuditLogSchema(db)
  return db
}

after(() => {
  for (const db of openDatabases) {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
})

const baseContext = (overrides = {}) => ({
  actor: 'AI_SYSTEM',
  at: '2026-12-13T10:30:00.000Z',
  action: 'CLASSIFY',
  decision: 'ALLOW',
  ruleId: 'G8',
  requiresHumanReview: false,
  anonymiseIdentity: false,
  ...overrides,
})

const rawRows = (db) => db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all()

// ===========================================================================
// Schema
// ===========================================================================

describe('auditLog: schema', () => {
  it('is a table separate from agent_runs', () => {
    assert.equal(AUDIT_LOG_TABLE.name, 'audit_log')
    assert.match(AUDIT_LOG_TABLE.sql, /CREATE TABLE IF NOT EXISTS audit_log/)
    assert.ok(!AUDIT_LOG_TABLE.sql.includes('agent_runs'))
  })

  it('creates the table and indexes, idempotently', () => {
    const db = freshDb()
    createAuditLogSchema(db)
    createAuditLogSchema(db)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_log'")
      .all()
    assert.equal(tables.length, 1)
    for (const index of AUDIT_LOG_INDEXES) {
      assert.ok(
        db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index.name),
        index.name,
      )
    }
  })

  it('carries the fields the official log format requires', () => {
    const db = freshDb()
    const columns = db.prepare('PRAGMA table_info(audit_log)').all().map((c) => c.name)
    for (const required of ['actor', 'model', 'confidence', 'at', 'reasoning', 'action',
      'decision', 'rule_id', 'grievance_id', 'agent_run_id']) {
      assert.ok(columns.includes(required), required)
    }
  })
})

describe('auditLog: the Phase 1 migration creates it', () => {
  it('applyPhase1Migration creates audit_log on a temporary database', async () => {
    const { applyPhase1Migration, NEW_TABLES, NEW_INDEXES } = await import(
      '../src/data/migrations.js'
    )
    const db = new DatabaseSync(':memory:')
    openDatabases.add(db)
    // The migration adds columns to `grievances`, so the base table must exist.
    db.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')

    const applied = applyPhase1Migration(db)
    assert.ok(applied.tablesCreated.includes('audit_log'))
    assert.ok(NEW_TABLES.some((t) => t.name === 'audit_log'))
    assert.ok(NEW_INDEXES.some((i) => i.name === 'idx_audit_log_grievance'))

    // Usable immediately, and idempotent.
    appendAuditRecord(db, baseContext(), { grievanceId: 'G1' })
    assert.equal(countAuditRecords(db), 1)
    applyPhase1Migration(db)
    assert.equal(countAuditRecords(db), 1, 're-running must not touch existing rows')
  })

  it('leaves agent_runs alone', () => {
    assert.ok(!AUDIT_LOG_TABLE.sql.includes('agent_runs'))
    assert.ok(!AUDIT_LOG_INDEXES.some((i) => i.sql.includes('agent_runs')))
  })
})

// ===========================================================================
// Append and read
// ===========================================================================

describe('auditLog: append', () => {
  it('writes a validated record', () => {
    const db = freshDb()
    const record = appendAuditRecord(db, baseContext(), { grievanceId: 'GRV-2026-1001' })
    assert.ok(Number.isInteger(record.id))

    const [row] = rawRows(db)
    assert.equal(row.grievance_id, 'GRV-2026-1001')
    assert.equal(row.actor, 'AI_SYSTEM')
    assert.equal(row.action, 'CLASSIFY')
    assert.equal(row.decision, 'ALLOW')
    assert.equal(row.rule_id, 'G8')
    assert.equal(row.requires_human_review, 0)
    assert.equal(row.anonymise_identity, 0)
    assert.equal(row.at, '2026-12-13T10:30:00.000Z')
  })

  it('stores the internally generated summary as the reasoning', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({ ruleId: 'P1', decision: 'BLOCK',
      requiresHumanReview: true, action: 'AUTO_RESOLVE', categoryId: 'C018' }))
    const [row] = rawRows(db)
    assert.match(row.reasoning, /Automated resolution blocked/)
    assert.match(row.reasoning, /C018/)
  })

  it('cannot be made to store caller free text or chain-of-thought', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({
      reasoning: 'STEP 1 the model thought... STEP 2 ...',
      summary: 'injected summary',
      chainOfThought: 'private reasoning',
    }))
    const [row] = rawRows(db)
    assert.equal(row.reasoning, 'Allowed: no policy rule required intervention.')
    assert.ok(!row.reasoning.includes('STEP 1'))
    assert.ok(!JSON.stringify(row).includes('private reasoning'))
  })

  it('supports many records for one grievance and one run', () => {
    const db = freshDb()
    for (const [i, action] of ['CLASSIFY', 'ROUTE', 'NOTIFY', 'ESCALATE'].entries()) {
      appendAuditRecord(db, baseContext({ action, at: `2026-12-13T10:3${i}:00.000Z` }),
        { grievanceId: 'GRV-1', agentRunId: 7 })
    }
    const rows = listAuditRecords(db, 'GRV-1')
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.map((r) => r.action), ['CLASSIFY', 'ROUTE', 'NOTIFY', 'ESCALATE'])
    assert.ok(rows.every((r) => r.agentRunId === 7))
  })

  it('accepts a record with no grievance reference', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext())
    assert.equal(rawRows(db)[0].grievance_id, null)
  })
})

// ===========================================================================
// D2 — confidence serialisation
// ===========================================================================

describe('auditLog: D2 confidence serialisation', () => {
  it('converts 94 to 0.94 at the boundary', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({ confidence: 94 }))
    assert.equal(rawRows(db)[0].confidence, 0.94)
  })

  it('maps the range correctly', () => {
    assert.equal(serialiseConfidence(0), 0)
    assert.equal(serialiseConfidence(50), 0.5)
    assert.equal(serialiseConfidence(94), 0.94)
    assert.equal(serialiseConfidence(100), 1)
  })

  it('leaves an unusable confidence NULL and never invents one', () => {
    for (const bad of [null, undefined, NaN, Infinity, -1, 101, '94', true, {}]) {
      const db = freshDb()
      appendAuditRecord(db, baseContext({ confidence: bad }))
      assert.equal(rawRows(db)[0].confidence, null, String(bad))
      assert.equal(serialiseConfidence(bad), null)
    }
  })

  it('never writes an invented model name', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({ model: null }))
    assert.equal(rawRows(db)[0].model, null)

    const db2 = freshDb()
    appendAuditRecord(db2, baseContext({ model: 'not a valid model name!!' }))
    assert.equal(rawRows(db2)[0].model, null, 'an invalid model is dropped, not replaced')
  })

  it('keeps a valid model and agent', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({ model: 'gpt-4o-mini', agent: 'triage-agent' }))
    const [row] = rawRows(db)
    assert.equal(row.model, 'gpt-4o-mini')
    assert.equal(row.agent, 'triage-agent')
  })
})

// ===========================================================================
// Validation and failure reporting
// ===========================================================================

describe('auditLog: validation and failure', () => {
  it('rejects a malformed record and writes nothing', () => {
    const db = freshDb()
    for (const bad of [
      baseContext({ actor: 'SUPERUSER' }),
      baseContext({ decision: 'REJECT' }),
      baseContext({ ruleId: 'G4b' }),
      baseContext({ at: '2026-02-30T00:00:00.000Z' }),
      baseContext({ at: '2026-12-13' }),
      baseContext({ requiresHumanReview: 'yes' }),
      null,
      'nope',
    ]) {
      assert.throws(() => appendAuditRecord(db, bad), AuditValidationError)
    }
    assert.equal(countAuditRecords(db), 0, 'no invalid record may be persisted')
  })

  it('reports a persistence failure instead of claiming success', () => {
    const db = new DatabaseSync(':memory:')
    openDatabases.add(db)
    // Schema deliberately not created.
    assert.throws(
      () => appendAuditRecord(db, baseContext()),
      AuditPersistenceError,
      'a missing table must surface as an error',
    )
  })

  it('a validation failure is distinguishable from a persistence failure', () => {
    const db = freshDb()
    try {
      appendAuditRecord(db, baseContext({ actor: 'SUPERUSER' }))
      assert.fail('should have thrown')
    } catch (error) {
      assert.ok(error instanceof AuditValidationError)
      assert.ok(!(error instanceof AuditPersistenceError))
    }
  })
})

// ===========================================================================
// Append-only
// ===========================================================================

describe('auditLog: append-only through the application', () => {
  it('exposes no update or delete', async () => {
    const module = await import('../src/data/auditLog.js')
    const names = Object.keys(module)
    for (const name of names) {
      assert.ok(!/update|delete|remove|clear|truncate/i.test(name), name)
    }
  })

  it('never rewrites an earlier record', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({ decision: 'ALLOW', ruleId: 'G8' }), { grievanceId: 'G1' })
    const first = rawRows(db)[0]

    appendAuditRecord(db, baseContext({ decision: 'BLOCK', ruleId: 'P1',
      requiresHumanReview: true, action: 'AUTO_RESOLVE' }), { grievanceId: 'G1' })

    const rows = rawRows(db)
    assert.equal(rows.length, 2, 'the second record is appended, not merged')
    assert.deepEqual(rows[0], first, 'the first record is byte-identical')
    assert.ok(rows[1].id > rows[0].id)
  })

  it('history grows monotonically across repeated writes', () => {
    const db = freshDb()
    for (let i = 0; i < 10; i += 1) {
      appendAuditRecord(db, baseContext(), { grievanceId: 'G1' })
      assert.equal(countAuditRecords(db), i + 1)
    }
    const ids = rawRows(db).map((r) => r.id)
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b))
  })
})

// ===========================================================================
// Projection safety
// ===========================================================================

describe('auditLog: projection carries no personal data', () => {
  it('drops every personal field before it can be stored', () => {
    const db = freshDb()
    appendAuditRecord(db, baseContext({
      citizen: 'Some Person',
      email: 'someone@example.com',
      phone: '+91 98765 43210',
      location: 'House 14, Sector 7',
      complaintText: 'the full complaint body',
      reasoning: 'private chain of thought',
    }), { grievanceId: 'G1' })

    const serialised = JSON.stringify(rawRows(db))
    for (const probe of ['Some Person', 'someone@example.com', '98765', 'House 14',
      'complaint body', 'private chain']) {
      assert.ok(!serialised.includes(probe), probe)
    }
    assert.equal(rawRows(db)[0].unknown_field_count, 6)
  })

  it('the read projection exposes only non-personal fields', () => {
    // Phase 2 added `traceId`: an opaque 32-hex pointer to the external trace
    // for the same execution. It carries no personal data and is NULL unless a
    // trace was genuinely created, so the projection stays non-personal.
    const ORIGINAL_15 = [
      'action', 'actor', 'agent', 'agentRunId', 'anonymiseIdentity', 'at', 'categoryId',
      'confidence', 'decision', 'grievanceId', 'id', 'model', 'reasoning',
      'requiresHumanReview', 'ruleId',
    ]
    const db = freshDb()
    appendAuditRecord(db, baseContext({ categoryId: 'C018' }), { grievanceId: 'G1' })
    const [row] = listAuditRecords(db, 'G1')

    for (const key of ORIGINAL_15) assert.ok(key in row, `${key} must still be present`)
    assert.deepEqual(Object.keys(row).sort(), [...ORIGINAL_15, 'traceId'].sort())
    assert.equal(row.traceId, null, 'absent unless a trace was actually created')
    assert.equal(Object.isFrozen(row), true)
  })

  it('a stored traceId round-trips through the projection', () => {
    const db = freshDb()
    const traceId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    appendAuditRecord(db, baseContext({ traceId }), { grievanceId: 'G2' })
    assert.equal(listAuditRecords(db, 'G2')[0].traceId, traceId)
  })
})
