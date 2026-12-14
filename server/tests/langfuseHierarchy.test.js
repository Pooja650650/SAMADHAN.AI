import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// H-1: the exported trace must be a real tree, not a flat list.
//
// Langfuse v4 reconstructs the observation hierarchy from OTel parent context
// and needs a root span to create the trace correctly. Before this fix the
// pipeline emitted three sibling roots and no observation for the intake
// itself; these tests pin the corrected shape.
//
// Offline: fake credentials, fake fetch, temporary database.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-lfhier-'))
const TEMP_DB = path.join(TEMP_ROOT, 'hierarchy.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
process.env.LANGFUSE_SECRET_KEY = 'sk-lf-fake-key-for-tests-only'
process.env.LANGFUSE_PROJECT_ID = 'test-project-id'
process.env.LANGFUSE_BASE_URL = 'https://cloud.langfuse.com'
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  return { ok: true, status: 207 }
}

const { closeDatabase } = await import('../src/db.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { getAuditRecords } = await import('../src/repository.js')
const { TRACE_ID_PATTERN, SPAN_ID_PATTERN } = await import('../src/observability/langfuse.js')

after(() => {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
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

const traceBatches = () => sent.filter((c) => c.url.includes('/otel/v1/traces'))
const lastSpans = () =>
  JSON.parse(traceBatches().at(-1).init.body).resourceSpans[0].scopeSpans[0].spans
const rootsOf = (spans) => spans.filter((s) => s.parentSpanId === undefined)

describe('H-1: exactly one root observation per intake', () => {
  it('a real intake produces exactly ONE root span, named grievance-intake', async () => {
    await runIntake(payload({ title: 'Root probe pole fault' }))
    await settle()

    const spans = lastSpans()
    const roots = rootsOf(spans)

    assert.equal(roots.length, 1, `expected 1 root, found ${roots.length}: ${roots.map((r) => r.name)}`)
    assert.equal(roots[0].name, 'grievance-intake')
  })

  it('the root has no parent', async () => {
    const root = rootsOf(lastSpans())[0]
    assert.equal(root.parentSpanId, undefined, 'the root must not declare a parent')
  })

  it('EVERY non-root span names the root as its parent', async () => {
    await runIntake(payload({ title: 'Parent probe pole fault' }))
    await settle()

    const spans = lastSpans()
    const root = rootsOf(spans)[0]
    const children = spans.filter((s) => s.spanId !== root.spanId)

    assert.ok(children.length >= 3, `expected >=3 children, found ${children.length}`)
    for (const child of children) {
      assert.equal(child.parentSpanId, root.spanId, `${child.name} is not parented to the root`)
      assert.match(child.parentSpanId, SPAN_ID_PATTERN)
    }
  })

  it('the hierarchy is exactly one level deep, with no orphan', async () => {
    const spans = lastSpans()
    const ids = new Set(spans.map((s) => s.spanId))
    for (const span of spans) {
      if (span.parentSpanId === undefined) continue
      assert.ok(ids.has(span.parentSpanId), `${span.name} points at a span not in this batch`)
    }
  })

  it('every span shares one trace id, and span ids are unique', async () => {
    const spans = lastSpans()
    const traceIds = new Set(spans.map((s) => s.traceId))
    assert.equal(traceIds.size, 1, 'all spans must share one trace id')
    assert.match([...traceIds][0], TRACE_ID_PATTERN)

    const spanIds = spans.map((s) => s.spanId)
    assert.equal(new Set(spanIds).size, spanIds.length, 'duplicate span id')
    for (const id of spanIds) assert.match(id, SPAN_ID_PATTERN)
  })

  it('the root duration covers every child', async () => {
    await runIntake(payload({ title: 'Duration probe pole fault' }))
    await settle()

    const spans = lastSpans()
    const root = rootsOf(spans)[0]
    const rootStart = Number(root.startTimeUnixNano)
    const rootEnd = Number(root.endTimeUnixNano)

    assert.ok(rootEnd >= rootStart, 'root ends before it starts')
    for (const child of spans.filter((s) => s.spanId !== root.spanId)) {
      assert.ok(Number(child.startTimeUnixNano) >= rootStart, `${child.name} starts before the root`)
      assert.ok(Number(child.endTimeUnixNano) <= rootEnd, `${child.name} ends after the root`)
    }
  })

  it('the root carries intake metadata, still redacted', async () => {
    const root = rootsOf(lastSpans())[0]
    const attrs = Object.fromEntries(root.attributes.map((a) => [a.key, Object.values(a.value)[0]]))
    assert.equal(attrs['langfuse.observation.type'], 'span')
    assert.equal(attrs['langfuse.trace.name'], 'grievance-intake')
    assert.equal(attrs['langfuse.observation.metadata.classificationSource'], 'rules')
  })

  it('the reference number is withheld because the gate anonymised the case', async () => {
    // With no official dataset loaded, every category is unknown, so the gate
    // cannot prove identity_hiding is false and returns anonymiseIdentity:true
    // (rule G4c). The pipeline propagates that to the trace, and redaction
    // then drops the reference number from EVERY span including the root.
    //
    // This is the fail-safe behaving correctly, not a missing attribute: an
    // un-assessable case must not have its reference number sent off-site.
    const spans = lastSpans()
    const raw = JSON.stringify(spans)
    assert.ok(!raw.includes('GRV-'), 'no reference number may leave while identity is hidden')

    // The decision that caused it is still visible, so the behaviour is
    // explainable from the trace itself.
    const gate = spans.find((s) => s.name === 'policy-gate')
    const gateAttrs = Object.fromEntries(gate.attributes.map((a) => [a.key, Object.values(a.value)[0]]))
    assert.equal(gateAttrs['langfuse.observation.metadata.anonymiseIdentity'], true)
    assert.equal(gateAttrs['langfuse.observation.metadata.ruleId'], 'G4c')
  })

  it('still exports exactly one batch per intake', async () => {
    const before = traceBatches().length
    await runIntake(payload({ title: 'Batch count probe pole fault' }))
    await settle()
    assert.equal(traceBatches().length, before + 1)
  })

  it('no span is fabricated for work that did not run', async () => {
    // No LLM is configured here, so no generation may appear.
    const names = lastSpans().map((s) => s.name)
    assert.ok(!names.includes('llm-triage'), 'a generation was faked')
    assert.deepEqual(
      [...names].sort(),
      ['audit-persist', 'grievance-intake', 'policy-gate', 'rule-engine-triage'],
    )
  })
})

describe('H-1: correlation and privacy survive the change', () => {
  it('the audit trace id still equals the exported trace id', async () => {
    const grievance = await runIntake(payload({ title: 'Correlation probe pole fault' }))
    await settle()
    const exported = [...new Set(lastSpans().map((s) => s.traceId))][0]
    assert.equal(getAuditRecords(grievance.id).at(-1).traceId, exported)
  })

  it('no PII appears anywhere in the tree, including the new root', async () => {
    await runIntake(payload({ title: 'PII probe pole fault' }))
    await settle()
    const raw = JSON.stringify(lastSpans())
    for (const probe of ['Rekha Sharma', 'rekha.sharma@example.invalid', '98765',
      'House 14', 'Sector 7', 'Nanded', 'faulty and dangerous', 'PII probe']) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
  })
})

describe('H-1: concurrency', () => {
  it('concurrent intakes share no trace id and no span id', async () => {
    const before = traceBatches().length
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => runIntake(payload({ title: `Concurrent probe ${i} pole fault` }))),
    )
    await settle()

    const batches = traceBatches().slice(before)
    assert.equal(batches.length, 8, 'one batch per intake')

    const traceIds = []
    const spanIds = []
    for (const batch of batches) {
      const spans = JSON.parse(batch.init.body).resourceSpans[0].scopeSpans[0].spans
      const ids = new Set(spans.map((s) => s.traceId))
      assert.equal(ids.size, 1, 'a batch mixed two traces')
      traceIds.push([...ids][0])
      spanIds.push(...spans.map((s) => s.spanId))

      // Each batch independently has exactly one root.
      assert.equal(rootsOf(spans).length, 1, 'a concurrent intake lost its single root')
    }

    assert.equal(new Set(traceIds).size, 8, 'trace ids collided across concurrent intakes')
    assert.equal(new Set(spanIds).size, spanIds.length, 'span ids collided across concurrent intakes')
  })
})

describe('H-1: a failing intake still produces a well-formed trace', () => {
  it('the root is exported, the error is rethrown, and children are not orphaned', async () => {
    const before = traceBatches().length

    // A payload that makes createGrievance fail: a duplicate primary key is
    // impossible to force here, so an invalid userId violates the FK instead.
    await assert.rejects(
      () => runIntake(payload({ title: 'Failure probe pole fault' }), { userId: 'no-such-user' }),
      'the intake must still fail loudly',
    )
    await settle()

    const batches = traceBatches().slice(before)
    assert.equal(batches.length, 1, 'a failed intake must still export its trace')

    const spans = JSON.parse(batches[0].init.body).resourceSpans[0].scopeSpans[0].spans
    const roots = rootsOf(spans)
    assert.equal(roots.length, 1, 'the failed trace must still have exactly one root')
    assert.equal(roots[0].name, 'grievance-intake')
    assert.equal(roots[0].status.code, 2, 'the root must be marked ERROR')

    // Whatever ran before the failure is parented to the root, never orphaned.
    for (const child of spans.filter((s) => s.spanId !== roots[0].spanId)) {
      assert.equal(child.parentSpanId, roots[0].spanId)
    }
  })

  it('the failure path leaks no PII and no raw error text', async () => {
    const raw = JSON.stringify(traceBatches().at(-1).init.body)
    for (const probe of ['Rekha Sharma', 'House 14', 'no-such-user', 'FOREIGN KEY', 'SQLITE']) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
  })
})
