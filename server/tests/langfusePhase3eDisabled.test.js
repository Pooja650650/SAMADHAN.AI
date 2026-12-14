import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3E with tracing DISABLED — the production default for this project.
//
// The Langfuse key was revoked, so this is the configuration the system
// actually runs in. Re-triage and the escalation sweep must behave exactly as
// they did before Phase 3E: no outbound request, no invented trace id, and no
// change to any grievance, audit row, notification or queue entry.
//
// globalThis.fetch is replaced with a recorder that THROWS, so any attempt to
// export would both be counted and fail loudly. Temporary database only,
// guarded below. index.js is never imported.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-3e-off-'))
const TEMP_DB = path.join(TEMP_ROOT, 'phase3e-off.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
delete process.env.LANGFUSE_SECRET_KEY
delete process.env.LANGFUSE_PROJECT_ID
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

let outbound = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  outbound += 1
  throw new Error(`BLOCKED: tracing is disabled, nothing may be sent (${String(url)})`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { createGrievance, getAuditRecords, listReviewQueue } = await import('../src/repository.js')
const { runReTriage, runEscalationSweep } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { isTracingEnabled, traceUrl } = await import('../src/observability/langfuse.js')

if (isTracingEnabled()) {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: this file requires tracing to be DISABLED.')
}

after(() => {
  globalThis.fetch = realFetch
  resetLookups()
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const cat = (id, name, sub) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
})

setLookups(
  buildLookupsFromRows({
    categories: [cat('C001', 'Pothole', 'Road Surface'), cat('C002', 'Tanker', 'Drinking Water')],
    departments: [{ department_id: 'D001', department_name: 'Public Works' }],
  }),
)

const CREATED_AT = '2026-01-01T00:00:00.000Z'
const hoursAfter = (h) => new Date(CREATED_AT).getTime() + h * 3_600_000

db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES ('uoff','U','uoff@example.invalid','x','citizen',?,?)`,
).run(CREATED_AT, CREATED_AT)

let counter = 0
function makeGrievance() {
  const id = `GRV-OFF-${String(++counter).padStart(4, '0')}`
  createGrievance({
    id,
    userId: 'uoff',
    title: 'Pothole on the road surface',
    description: 'A deep pothole has formed in the road surface near the junction.',
    citizen: 'Rekha Sharma',
    email: 'rekha.sharma@example.invalid',
    phone: '+91 98765 43210',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'House 14, Sector 7, Nanded',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    slaHours: 48,
    dueAt: new Date(hoursAfter(48)).toISOString(),
    sentiment: 'neutral',
    aiSummary: 'summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
  })
  return id
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

describe('3E disabled: no trace id is ever invented', () => {
  it('re-triage writes a NULL audit traceId', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()
    const record = getAuditRecords(id).filter((r) => r.action !== 'NOTIFY').at(-1)
    assert.ok(record, 're-triage still audits')
    assert.equal(record.traceId, null, 'a trace that will never exist must not be referenced')
  })

  it('the escalation sweep writes a NULL audit traceId', async () => {
    const id = makeGrievance()
    const escalated = runEscalationSweep(hoursAfter(50))
    await settle()
    assert.ok(escalated.includes(id))
    const record = getAuditRecords(id).filter((r) => r.action !== 'NOTIFY').at(-1)
    assert.equal(record.traceId, null)
  })

  it('traceUrl invents nothing either', () => {
    assert.equal(traceUrl('a'.repeat(32)), null)
  })
})

describe('3E disabled: nothing is sent', () => {
  it('neither workflow makes an outbound request', async () => {
    const before = outbound
    const id = makeGrievance()
    await runReTriage(id)
    runEscalationSweep(hoursAfter(51))
    await settle()
    assert.equal(outbound, before, 'a disabled exporter must not call fetch at all')
  })
})

describe('3E disabled: behaviour is identical to before Phase 3E', () => {
  it('re-triage returns the grievance and preserves its reference number', async () => {
    const id = makeGrievance()
    const result = await runReTriage(id)
    assert.ok(result)
    assert.equal(result.id, id)
    assert.ok(getAuditRecords(id).length > 0, 'the audit row is written regardless')
  })

  it('a missing grievance still returns null', async () => {
    assert.equal(await runReTriage('GRV-NOPE'), null)
  })

  it('the sweep escalates, preserves status (D3) and notifies once', async () => {
    const id = makeGrievance()
    const escalated = runEscalationSweep(hoursAfter(52))
    await settle()
    assert.ok(escalated.includes(id))
    assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status, 'open')
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE grievance_id=?').get(id).n,
      1,
    )
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id=? AND actor='Escalation Agent'")
        .get(id).n,
      1,
    )
  })

  it('sweep idempotency is unchanged', async () => {
    const id = makeGrievance()
    const first = runEscalationSweep(hoursAfter(53))
    const second = runEscalationSweep(hoursAfter(53))
    await settle()
    assert.ok(first.includes(id))
    assert.ok(!second.includes(id))
  })

  it('an idle sweep is harmless and silent', async () => {
    const before = outbound
    assert.deepEqual(runEscalationSweep(hoursAfter(54)), [])
    await settle()
    assert.equal(outbound, before)
  })

  it('the review queue still works with tracing off', async () => {
    const id = makeGrievance()
    db.prepare('UPDATE grievances SET ai_confidence = 40 WHERE id = ?').run(id)
    runEscalationSweep(hoursAfter(55))
    await settle()
    const entry = listReviewQueue().find((item) => item.id === id)
    assert.ok(entry, 'a below-threshold escalation still demands review')
    assert.equal(entry.review.pending, true)
  })
})
