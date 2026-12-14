import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The ENABLED path, still entirely offline.
//
// Fake credentials turn tracing on so the correlation between an audit record
// and the exported trace can be asserted end to end. globalThis.fetch is
// replaced with a recorder, so the payload is captured and inspected instead
// of being sent anywhere. No real credential and no real request exist here.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-lfon-'))
const TEMP_DB = path.join(TEMP_ROOT, 'langfuse-enabled.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
process.env.LANGFUSE_SECRET_KEY = 'sk-lf-fake-key-for-tests-only'
process.env.LANGFUSE_PROJECT_ID = 'test-project-id'
process.env.LANGFUSE_BASE_URL = 'https://cloud.langfuse.com'
delete process.env.LLM_API_KEY // the rule engine runs; no model call is faked

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

// ---- capture every outbound request ---------------------------------------
const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  return { ok: true, status: 207 }
}

const { db, closeDatabase } = await import('../src/db.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { getAuditRecords } = await import('../src/repository.js')
const { TRACE_ID_PATTERN, isTracingEnabled, traceUrl } = await import('../src/observability/langfuse.js')

after(() => {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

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

const lastTracePayload = () => {
  const call = [...sent].reverse().find((c) => c.url.includes('/api/public/otel/v1/traces'))
  return call ? JSON.parse(call.init.body) : null
}
const spansOf = (body) => body.resourceSpans[0].scopeSpans[0].spans

describe('langfuse enabled: trace is produced for a real intake', () => {
  it('tracing is on with credentials present', () => {
    assert.equal(isTracingEnabled(), true)
  })

  it('a real intake exports exactly one trace batch to the v4 endpoint', async () => {
    const before = sent.length
    await runIntake(payload())
    await settle()

    const traceCalls = sent.slice(before).filter((c) => c.url.includes('/otel/v1/traces'))
    assert.equal(traceCalls.length, 1, 'exactly one batch per intake')
    assert.equal(traceCalls[0].url, 'https://cloud.langfuse.com/api/public/otel/v1/traces')
    assert.equal(traceCalls[0].init.headers['x-langfuse-ingestion-version'], '4')
  })

  it('REQUIREMENT: the audit trace id equals the id of the exported trace', async () => {
    const grievance = await runIntake(payload({ title: 'Correlation probe' }))
    await settle()

    const records = getAuditRecords(grievance.id)
    assert.ok(records.length >= 1)
    const auditTraceId = records.at(-1).traceId

    assert.match(auditTraceId, TRACE_ID_PATTERN, 'the audit must store a valid trace id')

    const body = lastTracePayload()
    const exportedIds = new Set(spansOf(body).map((s) => s.traceId))
    assert.equal(exportedIds.size, 1, 'all spans share one trace id')
    assert.equal(
      [...exportedIds][0],
      auditTraceId,
      'the exported trace and the audit record must name the same trace',
    )
  })

  it('the trace URL points at that same trace', async () => {
    const grievance = await runIntake(payload({ title: 'URL probe' }))
    await settle()
    const auditTraceId = getAuditRecords(grievance.id).at(-1).traceId
    const url = traceUrl(auditTraceId)
    assert.ok(url.endsWith(`/traces/${auditTraceId}`))
    assert.ok(!url.includes('sk-lf-'), 'no secret in the URL')
  })

  it('records only operations that genuinely ran', async () => {
    await runIntake(payload({ title: 'Span inventory probe' }))
    await settle()
    const names = spansOf(lastTracePayload()).map((s) => s.name).sort()

    // No LLM is configured in this file, so a generation must NOT appear.
    assert.ok(!names.includes('llm-triage'), 'no generation may be faked when no model ran')
    assert.ok(names.includes('rule-engine-triage'), 'the rule engine genuinely ran')
    assert.ok(names.includes('policy-gate'))
    assert.ok(names.includes('audit-persist'))
  })

  it('timings are real and ordered', async () => {
    await runIntake(payload({ title: 'Timing probe' }))
    await settle()
    for (const span of spansOf(lastTracePayload())) {
      const start = Number(span.startTimeUnixNano)
      const end = Number(span.endTimeUnixNano)
      assert.ok(Number.isFinite(start) && start > 0, span.name)
      assert.ok(end >= start, `${span.name}: end before start`)
      // Sanity: a nanosecond timestamp for "now" is ~1.7e18.
      assert.ok(start > 1.7e18 && start < 2.1e18, `${span.name}: implausible timestamp`)
    }
  })
})

describe('langfuse enabled: the exported payload carries no PII', () => {
  it('a full probe sweep over the real request body finds nothing', async () => {
    await runIntake(payload({ title: 'PII sweep probe' }))
    await settle()
    const raw = JSON.stringify(lastTracePayload())

    for (const probe of [
      'Rekha Sharma', 'rekha.sharma@example.invalid', '98765', '43210',
      'House 14', 'Sector 7', 'Nanded',
      'faulty and dangerous', 'Streetlight pole fault', 'PII sweep probe',
      'Infrastructure',
    ]) {
      assert.ok(!raw.includes(probe), `leaked into the trace payload: ${probe}`)
    }
  })

  it('the secret key never appears in the body, only in the header', async () => {
    await runIntake(payload({ title: 'Secret probe' }))
    await settle()
    const call = [...sent].reverse().find((c) => c.url.includes('/otel/v1/traces'))
    assert.ok(!call.init.body.includes('sk-lf-'), 'secret key leaked into the payload body')
    assert.match(call.init.headers.Authorization, /^Bearer sk-lf-/)
  })

  it('exports policy codes rather than prose', async () => {
    await runIntake(payload({ title: 'Attribute probe' }))
    await settle()
    const raw = JSON.stringify(lastTracePayload())
    // With no official dataset loaded the gate fails closed at G4c.
    assert.ok(raw.includes('HUMAN_REVIEW') || raw.includes('BLOCK'))
    assert.ok(raw.includes('langfuse.observation.metadata.decision'))
  })

  it('never sets observation input or output', async () => {
    await runIntake(payload({ title: 'Input output probe' }))
    await settle()
    const raw = JSON.stringify(lastTracePayload())
    assert.ok(!raw.includes('langfuse.observation.input'))
    assert.ok(!raw.includes('langfuse.observation.output'))
  })
})

describe('langfuse enabled: business behaviour is unchanged', () => {
  it('grievances, statuses and audits are written exactly as when disabled', async () => {
    const grievance = await runIntake(payload({ title: 'Invariance probe' }))
    await settle()

    assert.match(grievance.id, /^GRV-\d{4}-\d+$/)
    assert.equal(grievance.status, 'open')
    assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(grievance.id).status, 'open')

    const records = getAuditRecords(grievance.id)
    assert.ok(records.length >= 1)
    for (const record of records) {
      assert.notEqual(record.decision, 'ALLOW', 'unknown category still fails closed')
      assert.equal(record.requiresHumanReview, true)
    }
  })

  it('an export rejection still leaves the grievance intact', async () => {
    const previous = globalThis.fetch
    globalThis.fetch = async () => { throw new TypeError('fetch failed') }
    try {
      const grievance = await runIntake(payload({ title: 'Export failure probe' }))
      await settle()
      assert.ok(grievance.id)
      assert.equal(grievance.status, 'open')
      assert.ok(getAuditRecords(grievance.id).length >= 1)
      // The audit still records the trace id: the trace WAS created for this
      // execution; only its delivery failed.
      assert.match(getAuditRecords(grievance.id).at(-1).traceId, TRACE_ID_PATTERN)
    } finally {
      globalThis.fetch = previous
    }
  })
})
