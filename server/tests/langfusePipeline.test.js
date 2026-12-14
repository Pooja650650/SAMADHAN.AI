import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Tracing inside the real intake pipeline, against a TEMPORARY database.
//
// NO LANGFUSE CREDENTIALS ARE SET HERE. That is the point of most of this
// file: the deployed default is "unconfigured", and in that state the system
// must behave exactly as it did before Phase 2 and must make no network call
// whatsoever.
//
// globalThis.fetch is replaced with a recorder for the whole file, so any
// outbound request - from tracing or anything else - is caught and asserted
// against rather than actually sent.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-lfpipe-'))
const TEMP_DB = path.join(TEMP_ROOT, 'langfuse-pipeline.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
// Explicitly absent: this file tests the unconfigured default.
delete process.env.LANGFUSE_SECRET_KEY
delete process.env.LANGFUSE_PROJECT_ID
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

// ---- global fetch recorder, installed before anything can call out --------
const networkCalls = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  networkCalls.push({ url: String(url), init })
  throw new TypeError('fetch failed') // nothing may actually reach the network
}

const { db, closeDatabase } = await import('../src/db.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { getAuditRecords } = await import('../src/repository.js')
const { isTracingEnabled, TRACE_ID_PATTERN } = await import('../src/observability/langfuse.js')
const { toAuditContext } = await import('../src/agents/assessment.js')

after(() => {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const settle = () => new Promise((resolve) => setImmediate(resolve))

const payload = (over = {}) => ({
  title: 'Streetlight pole fault outage on the main road',
  description: 'The streetlight pole outside is faulty and dangerous at night.',
  citizen: 'Rekha Sharma',
  email: 'rekha.sharma@example.invalid',
  phone: '+91 98765 43210',
  location: 'House 14, Sector 7, Nanded',
  category: 'Infrastructure',
  channel: 'Web',
  ...over,
})

// ===========================================================================
// Unconfigured is the default, and it is silent
// ===========================================================================

describe('langfuse pipeline: disabled without credentials', () => {
  it('tracing reports itself disabled', () => {
    assert.equal(isTracingEnabled(), false)
    assert.equal(config.langfuse.secretKey, '')
    assert.equal(config.langfuse.projectId, '')
  })

  it('a real intake makes ZERO network requests', async () => {
    const before = networkCalls.length
    const grievance = await runIntake(payload())
    await settle()
    await settle()

    assert.ok(grievance.id, 'the grievance was still created')
    assert.equal(networkCalls.length, before, 'no outbound request may be made when unconfigured')
  })

  it('the grievance is complete and audited exactly as before', async () => {
    const grievance = await runIntake(payload())
    await settle()

    assert.match(grievance.id, /^GRV-\d{4}-\d+$/)
    assert.equal(grievance.status, 'open')
    assert.ok(grievance.timeline.length >= 2)
    assert.ok(getAuditRecords(grievance.id).length >= 1, 'audit still written')
  })

  it('the audit traceId is null when tracing is off - never invented', async () => {
    const grievance = await runIntake(payload())
    await settle()
    for (const record of getAuditRecords(grievance.id)) {
      assert.equal(record.traceId, null, 'no trace id may be fabricated while disabled')
    }
  })
})

// ===========================================================================
// Audit correlation contract
// ===========================================================================

describe('langfuse pipeline: audit correlation', () => {
  it('toAuditContext carries the traceId through unchanged', () => {
    const assessment = {
      requestedAction: 'CLASSIFY', decision: 'ALLOW', ruleId: 'G8',
      requiresHumanReview: false, anonymiseIdentity: false,
      confidence: 93, categoryId: 'C001',
    }
    const traceId = 'a'.repeat(32)
    const context = toAuditContext(assessment, { at: '2026-12-14T10:00:00.000Z', traceId })
    assert.equal(context.traceId, traceId)
    assert.match(context.traceId, TRACE_ID_PATTERN)
  })

  it('toAuditContext defaults traceId to null, preserving the old call shape', () => {
    const assessment = {
      requestedAction: 'CLASSIFY', decision: 'ALLOW', ruleId: 'G8',
      requiresHumanReview: false, anonymiseIdentity: false,
      confidence: 93, categoryId: 'C001',
    }
    // Exactly how every pre-Phase-2 caller invoked it.
    const context = toAuditContext(assessment, { at: '2026-12-14T10:00:00.000Z', agent: 'triage-agent' })
    assert.equal(context.traceId, null)
    assert.equal(context.decision, 'ALLOW', 'existing audit semantics unchanged')
    assert.equal(context.ruleId, 'G8')
    assert.equal(context.actor, 'AI_SYSTEM')
  })

  it('the admin audit projection exposes traceId, and older rows stay compatible', async () => {
    const grievance = await runIntake(payload())
    await settle()
    for (const record of getAuditRecords(grievance.id)) {
      assert.ok('traceId' in record, 'the projection must expose the key')
      assert.equal(record.traceId, null, 'a row written without a trace stays usable')
      // The pre-existing safe projection is otherwise untouched.
      for (const key of ['id', 'grievanceId', 'actor', 'at', 'action', 'decision',
        'ruleId', 'reasoning', 'requiresHumanReview', 'anonymiseIdentity',
        'agent', 'model', 'confidence', 'categoryId']) {
        assert.ok(key in record, `${key} must still be present`)
      }
    }
  })

  it('the audit projection still carries no PII', async () => {
    const grievance = await runIntake(payload())
    await settle()
    const raw = JSON.stringify(getAuditRecords(grievance.id))
    for (const probe of ['Rekha Sharma', 'rekha.sharma@example.invalid', '98765',
      'House 14', 'Sector 7', 'Nanded', 'faulty and dangerous']) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
  })
})

// ===========================================================================
// Observability must never affect the business outcome
// ===========================================================================

describe('langfuse pipeline: observability is non-fatal', () => {
  it('a failing network does not break grievance creation', async () => {
    // globalThis.fetch throws for every call in this file.
    const grievance = await runIntake(payload({ title: 'Network failure probe' }))
    await settle()
    await settle()

    assert.ok(grievance.id)
    assert.equal(grievance.status, 'open')
    assert.ok(getAuditRecords(grievance.id).length >= 1)
  })

  it('policy decisions are identical with tracing present', async () => {
    // With no official lookups loaded the gate must fail closed (G4c), exactly
    // as it did before tracing existed.
    const grievance = await runIntake(payload({ title: 'Policy invariance probe' }))
    await settle()
    const records = getAuditRecords(grievance.id)
    assert.ok(records.length >= 1)
    for (const record of records) {
      assert.notEqual(record.decision, 'ALLOW', 'unknown category must still fail closed')
      assert.equal(record.requiresHumanReview, true)
      assert.ok(['ALLOW', 'HUMAN_REVIEW', 'BLOCK'].includes(record.decision))
    }
  })

  it('no stored grievance status was influenced by tracing', async () => {
    const before = db.prepare('SELECT id, status FROM grievances ORDER BY id').all()
    await runIntake(payload({ title: 'Status invariance probe' }))
    await settle()
    const after = db.prepare('SELECT id, status FROM grievances ORDER BY id').all()

    // Only the new row appears; no existing status changed.
    assert.equal(after.length, before.length + 1)
    for (const row of before) {
      const match = after.find((r) => r.id === row.id)
      assert.equal(match.status, row.status, `${row.id} status changed`)
    }
    assert.equal(after.at(-1).status, 'open')
  })

  it('every intake in this file still produced a reference number', () => {
    const rows = db.prepare('SELECT id FROM grievances').all()
    assert.ok(rows.length >= 5, `expected several intakes, found ${rows.length}`)
    for (const row of rows) assert.match(row.id, /^GRV-\d{4}-\d+$/)
  })
})
