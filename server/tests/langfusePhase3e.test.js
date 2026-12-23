import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Phase 3E — tracing for runReTriage() and runEscalationSweep().
//
// Offline throughout: obviously fake credentials, a fake fetch that records
// the OTLP batch instead of sending it, a temporary database, and SYNTHETIC
// lookups built in memory. No official dataset file is read, nothing is
// loaded into any database, and index.js is never imported.
//
// The synthetic category master is deliberately tiny and distinctive so the
// Option D keyword tier resolves each fixture unambiguously.
// ---------------------------------------------------------------------------

const { config, cleanup, openDatabase } = await createTemporaryDatabase({
  label: 'phase3e',
  env: {
    LANGFUSE_SECRET_KEY: 'sk-lf-fake-key-for-tests-only',
    LANGFUSE_PROJECT_ID: 'test-project-id',
    LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
    LLM_API_KEY: undefined,
  },
})
if (!config.langfuse.secretKey.startsWith('sk-lf-fake')) {
  cleanup()
  throw new Error('ABORT: a non-fixture Langfuse secret is configured.')
}

// ---- the fake transport ---------------------------------------------------
const sent = []
let failExport = false
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  if (failExport) throw new TypeError('fetch failed')
  return { ok: true, status: 207 }
}

const { db } = await openDatabase()
const { createGrievance, getAuditRecords, listReviewQueue } = await import('../src/repository.js')
const { runReTriage, runEscalationSweep } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { TRACE_ID_PATTERN, isTracingEnabled } = await import('../src/observability/langfuse.js')

if (!isTracingEnabled()) {
  globalThis.fetch = realFetch
  cleanup()
  throw new Error('ABORT: this file requires tracing to be enabled.')
}

after(() => {
  globalThis.fetch = realFetch
  resetLookups()
})

// ---- synthetic category master -------------------------------------------
const cat = (id, name, sub, over = {}) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  ...over,
})

// C004 is identity_hiding WITHOUT sensitive, on purpose. The two flags are
// independent, and a `sensitive` row is deliberately excluded from the Option
// D keyword tier (U-2), so a sensitive category can never be resolved from
// citizen free text and therefore never becomes enforceable or escalates
// through this path. C004 is the only way to exercise identity hiding in a
// sweep - and it demonstrates the independence invariant at the same time.
const LOOKUPS = buildLookupsFromRows({
  categories: [
    cat('C001', 'Pothole', 'Road Surface'),
    cat('C002', 'Tanker', 'Drinking Water'),
    cat('C003', 'Harassment', 'Workplace Conduct', { sensitive: true, identity_hiding: true, auto_resolution_allowed: false }),
    cat('C004', 'Streetlight', 'Night Visibility', { identity_hiding: true }),
  ],
  departments: [{ department_id: 'D001', department_name: 'Public Works' }],
})
setLookups(LOOKUPS)

/** Text that resolves to C004 (identity hiding, not sensitive). */
const HIDDEN_FIXTURE = {
  title: 'Streetlight night visibility fault',
  description: 'The streetlight is out and night visibility on the lane is poor.',
}

// ---- fixtures -------------------------------------------------------------
const CREATED_AT = '2026-01-01T00:00:00.000Z'
const hoursAfter = (h) => new Date(CREATED_AT).getTime() + h * 3_600_000

db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES ('u3e','U','u3e@example.invalid','x','citizen',?,?)`,
).run(CREATED_AT, CREATED_AT)

let counter = 0
function makeGrievance(over = {}) {
  const id = `GRV-3E-${String(++counter).padStart(4, '0')}`
  createGrievance({
    id,
    userId: 'u3e',
    title: over.title ?? 'Pothole on the road surface',
    description: over.description ?? 'A deep pothole has formed in the road surface near the junction.',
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
    ...over.fields,
  })
  return id
}

// ---- payload helpers ------------------------------------------------------
const traceBatches = () => sent.filter((c) => c.url.includes('/otel/v1/traces'))
const lastBody = () => JSON.parse(traceBatches().at(-1).init.body)
const lastSpans = () => lastBody().resourceSpans[0].scopeSpans[0].spans
const rootsOf = (spans) => spans.filter((s) => s.parentSpanId === undefined)
// Application attributes are exported as OTLP keys prefixed with
// `langfuse.observation.metadata.`. Reading `a.key` raw therefore yields the
// PREFIXED name, and any lookup by business name silently returns undefined -
// which would make an absence assertion pass whether or not the attribute was
// there. These helpers exist so no test can be hollow in that way.
const METADATA_PREFIX = 'langfuse.observation.metadata.'

/**
 * Structural attributes the exporter adds itself (langfuse.js buildSpan).
 * They are NOT application metadata and are not subject to the allowlist.
 * Anything outside this set and outside the metadata prefix is unexpected and
 * must fail a test rather than be skipped.
 */
const STRUCTURAL_ATTRIBUTES = new Set([
  'langfuse.observation.type',
  'langfuse.trace.name',
  'langfuse.environment',
  'langfuse.release',
  'langfuse.observation.level',
  'langfuse.observation.model.name',
  'langfuse.observation.usage_details',
  'gen_ai.request.model',
])

/** Business metadata of one span, keyed by its real name, OTLP value kept. */
const attrsOf = (span) =>
  Object.fromEntries(
    span.attributes
      .filter((a) => a.key.startsWith(METADATA_PREFIX))
      .map((a) => [a.key.slice(METADATA_PREFIX.length), a.value]),
  )
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}
const batchCount = () => traceBatches().length

// ===========================================================================
// 1 & 3 — re-triage root and child structure
// ===========================================================================

describe('3E: runReTriage produces a well-formed trace', () => {
  it('exports exactly one root span, named grievance-retriage', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()

    const roots = rootsOf(lastSpans())
    assert.equal(roots.length, 1, `expected 1 root, found ${roots.map((r) => r.name)}`)
    assert.equal(roots[0].name, 'grievance-retriage')
    assert.equal(roots[0].parentSpanId, undefined, 'the root must declare no parent')
  })

  it('every non-root span names the root as its parent', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()

    const spans = lastSpans()
    const root = rootsOf(spans)[0]
    const children = spans.filter((s) => s.spanId !== root.spanId)
    assert.ok(children.length >= 2, `expected children, found ${children.length}`)
    for (const child of children) {
      assert.equal(child.parentSpanId, root.spanId, `${child.name} is not parented to the root`)
    }
  })

  it('the children are the expected work, and no LLM generation is invented', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()

    const names = lastSpans().map((s) => s.name).sort()
    assert.ok(names.includes('grievance-retriage'))
    assert.ok(names.includes('rule-engine-triage'), 'the rule engine ran, so it is traced')
    assert.ok(names.includes('policy-gate'))
    assert.ok(!names.includes('llm-triage'), 'no model is configured, so none may appear')
  })

  it('all spans share one trace id', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()

    const ids = new Set(lastSpans().map((s) => s.traceId))
    assert.equal(ids.size, 1)
    assert.match([...ids][0], TRACE_ID_PATTERN)
  })

  it('a missing grievance traces nothing at all', async () => {
    const before = batchCount()
    assert.equal(await runReTriage('GRV-DOES-NOT-EXIST'), null)
    await settle()
    assert.equal(batchCount(), before, 'a 404 must not export an empty trace')
  })
})

// ===========================================================================
// 2 & 3 — escalation sweep root and child structure
// ===========================================================================

describe('3E: runEscalationSweep produces a well-formed trace', () => {
  it('exports one root named escalation-sweep when a case escalates', async () => {
    makeGrievance()
    const escalated = runEscalationSweep(hoursAfter(50))
    await settle()
    assert.ok(escalated.length > 0, 'the fixture must actually escalate')

    const roots = rootsOf(lastSpans())
    assert.equal(roots.length, 1)
    assert.equal(roots[0].name, 'escalation-sweep')
    assert.equal(roots[0].parentSpanId, undefined)
  })

  it('each escalated case gets a child escalation-decision span', async () => {
    makeGrievance()
    makeGrievance()
    const escalated = runEscalationSweep(hoursAfter(51))
    await settle()

    const spans = lastSpans()
    const root = rootsOf(spans)[0]
    const decisions = spans.filter((s) => s.name === 'escalation-decision')
    assert.equal(decisions.length, escalated.length, 'one decision span per escalated case')
    for (const span of decisions) {
      assert.equal(span.parentSpanId, root.spanId)
    }
  })

  it('the audit-persist child is parented to its own case span, not the root', async () => {
    makeGrievance()
    runEscalationSweep(hoursAfter(52))
    await settle()

    const spans = lastSpans()
    const root = rootsOf(spans)[0]
    const decision = spans.find((s) => s.name === 'escalation-decision')
    const persist = spans.find((s) => s.name === 'audit-persist')
    assert.ok(decision && persist)
    assert.equal(persist.parentSpanId, decision.spanId, 'the tree must be two levels deep')
    assert.notEqual(persist.parentSpanId, root.spanId)
  })

  it('AN IDLE SWEEP EXPORTS NOTHING', async () => {
    // The sweep runs every 60 seconds. Exporting an empty trace each time
    // would bury the ones that matter.
    runEscalationSweep(hoursAfter(53)) // settle any pending work first
    await settle()
    const before = batchCount()
    runEscalationSweep(hoursAfter(54)) // nothing new is eligible
    await settle()
    assert.equal(batchCount(), before, 'a sweep that escalates nothing must not export')
  })
})

// ===========================================================================
// 4 & 10 — correlation and audit independence
// ===========================================================================

describe('3E: trace correlation and audit independence', () => {
  it('re-triage: the audit row names the exported trace', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()

    const exported = [...new Set(lastSpans().map((s) => s.traceId))][0]
    const record = getAuditRecords(id).at(-1)
    assert.match(record.traceId, TRACE_ID_PATTERN)
    assert.equal(record.traceId, exported, 'audit and trace must name the same execution')
  })

  it('sweep: the assessment audit row names the sweep trace', async () => {
    const id = makeGrievance()
    runEscalationSweep(hoursAfter(55))
    await settle()

    const exported = [...new Set(lastSpans().map((s) => s.traceId))][0]
    // The LAST row for this grievance is the Phase 3D NOTIFY decision, which
    // carries no trace id by design. The assessment row is the traced one.
    const record = getAuditRecords(id).filter((r) => r.action !== 'NOTIFY').at(-1)
    assert.match(record.traceId, TRACE_ID_PATTERN)
    assert.equal(record.traceId, exported)
  })

  it('the Phase 3D NOTIFY audit row is unchanged and still carries no trace id', async () => {
    const id = makeGrievance()
    runEscalationSweep(hoursAfter(55.5))
    await settle()
    const notify = getAuditRecords(id).find((r) => r.action === 'NOTIFY')
    assert.ok(notify, 'the sweep still records its NOTIFY decision')
    assert.equal(notify.traceId, null, 'Phase 3E does not alter Phase 3D audit content')
  })

  it('the audit record itself is unchanged in shape by tracing', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()
    const record = getAuditRecords(id).at(-1)
    assert.equal(record.actor, 'AI_SYSTEM')
    assert.equal(record.agent, 'triage-agent')
    assert.ok(['ALLOW', 'HUMAN_REVIEW', 'BLOCK'].includes(record.decision))
    assert.ok(record.confidence === null || (record.confidence >= 0 && record.confidence <= 1))
  })
})

// ===========================================================================
// 6 & 7 — failure isolation
// ===========================================================================

describe('3E: export failure never fails the workflow', () => {
  it('re-triage completes and still writes its audit row when export throws', async () => {
    failExport = true
    try {
      const id = makeGrievance()
      const result = await runReTriage(id)
      await settle()
      assert.ok(result, 're-triage must return the grievance')
      assert.equal(result.id, id)
      assert.ok(getAuditRecords(id).length > 0, 'the audit row survives a failed export')
    } finally {
      failExport = false
    }
  })

  it('the sweep still escalates when export throws', async () => {
    failExport = true
    try {
      const id = makeGrievance()
      const escalated = runEscalationSweep(hoursAfter(56))
      await settle()
      assert.ok(escalated.includes(id), 'escalation must not depend on Langfuse')
      const timeline = db
        .prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id=? AND actor='Escalation Agent'")
        .get(id).n
      assert.equal(timeline, 1, 'the escalation event is written regardless')
      assert.ok(getAuditRecords(id).length > 0)
    } finally {
      failExport = false
    }
  })

  it('a transport that returns an error status does not fail either workflow', async () => {
    const previous = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), init })
      return { ok: false, status: 500 }
    }
    try {
      const id = makeGrievance()
      assert.ok(await runReTriage(id))
      assert.doesNotThrow(() => runEscalationSweep(hoursAfter(57)))
      await settle()
    } finally {
      globalThis.fetch = previous
    }
  })
})

// ===========================================================================
// 8 & 9 — privacy
// ===========================================================================

describe('3E: no PII and no input/output fields reach the trace', () => {
  const PII = [
    'Rekha Sharma',
    'rekha.sharma@example.invalid',
    '+91 98765 43210',
    '98765',
    'House 14',
    'Sector 7',
    'Nanded',
    'deep pothole has formed',
    'near the junction',
  ]

  it('re-triage: the exported batch contains no complainant data', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    await settle()
    const raw = traceBatches().at(-1).init.body
    for (const probe of PII) assert.ok(!raw.includes(probe), `leaked: ${probe}`)
  })

  it('sweep: the exported batch contains no complainant data', async () => {
    makeGrievance()
    runEscalationSweep(hoursAfter(58))
    await settle()
    const raw = traceBatches().at(-1).init.body
    for (const probe of PII) assert.ok(!raw.includes(probe), `leaked: ${probe}`)
  })

  it('no observation carries an input or output field', async () => {
    const id = makeGrievance()
    await runReTriage(id)
    runEscalationSweep(hoursAfter(59))
    await settle()
    for (const batch of traceBatches()) {
      assert.ok(!batch.init.body.includes('langfuse.observation.input'))
      assert.ok(!batch.init.body.includes('langfuse.observation.output'))
    }
  })

  it('every exported attribute key is on the existing allowlist', async () => {
    const { ALLOWED_ATTRIBUTES } = await import('../src/observability/redact.js')

    // 33 before M0-T1; 44 after; 47 after M2-T1. Both widenings were
    // deliberate and both are recorded here:
    //
    //   M0-T1  +11  decision-event attributes, so judges can reconstruct the
    //              agent handoff and the policy decision, which the official
    //              problem statement makes mandatory.
    //   M2-T1  +3   proposalOutcome, proposalReason, proposalOffered - what
    //              became of an automated-resolution attempt and why. All
    //              three are CLOSED VOCABULARIES of upper-case codes. The
    //              drafted resolution itself is deliberately NOT here and has
    //              no attribute anywhere: it is prose about one citizen's
    //              case, it belongs in their access-controlled timeline, and
    //              langfuseRedaction.test.js asserts it cannot be exported
    //              under any key name.
    //
    // The count is pinned rather than relaxed to a lower bound because its
    // whole job is to make the next addition a conscious act. Anyone raising
    // it owes an entry in this comment and an adversarial test in
    // langfuseRedaction.test.js.
    assert.equal(ALLOWED_ATTRIBUTES.length, 47, 'the allowlist was widened without a decision')

    // And the widening is EXACTLY the decision-event set - nothing else crept
    // in alongside it.
    const decisionEventKeys = [
      'agentCallee',
      'agentCaller',
      'autoResolutionOutcome',
      'confidenceAvailable',
      'confidenceSource',
      'decisionRationale',
      'pipelineStage',
      'retrievalMode',
      'retrievedChunkIds',
      'retrievedCount',
      'retrievedDocumentIds',
    ]
    const missing = decisionEventKeys.filter((key) => !ALLOWED_ATTRIBUTES.includes(key))
    assert.deepEqual(missing, [], `the decision-event attributes are incomplete: ${missing}`)

    const id = makeGrievance()
    await runReTriage(id)
    runEscalationSweep(hoursAfter(60))
    await settle()

    let checked = 0
    for (const batch of traceBatches()) {
      for (const span of JSON.parse(batch.init.body).resourceSpans[0].scopeSpans[0].spans) {
        for (const attr of span.attributes) {
          if (attr.key.startsWith(METADATA_PREFIX)) {
            const name = attr.key.slice(METADATA_PREFIX.length)
            assert.notEqual(name, '', `${span.name} exported a malformed metadata key: ${attr.key}`)
            assert.ok(
              ALLOWED_ATTRIBUTES.includes(name),
              `${span.name} exported a non-allowlisted attribute: ${name}`,
            )
            checked += 1
            continue
          }
          // Not metadata: it must be one of the exporter's own structural
          // attributes. An unrecognised prefix is a failure, never a skip -
          // that silent skip is exactly what made this test vacuous before.
          assert.ok(
            STRUCTURAL_ATTRIBUTES.has(attr.key),
            `${span.name} exported an unexpected attribute key: ${attr.key}`,
          )
        }
      }
    }

    // The guard against a hollow test: if the loop above checked nothing,
    // the assertions proved nothing.
    assert.ok(checked > 0, 'no metadata attribute was examined - the assertion would be vacuous')
  })

  it('CONTROL: attrsOf really reads metadata, so an absence check means something', async () => {
    // If attrsOf returned an empty object the next test would pass whatever
    // the payload contained. This proves it resolves a known attribute.
    makeGrievance()
    runEscalationSweep(hoursAfter(60.5))
    await settle()
    const decision = lastSpans().find((s) => s.name === 'escalation-decision')
    assert.ok(decision)
    const attrs = attrsOf(decision)
    assert.ok(Object.keys(attrs).length > 0, 'attrsOf must return the span metadata')
    assert.equal(attrs.escalationLevel?.stringValue, 'PRE_BREACH', 'a known value is readable')
    assert.equal(attrs.shouldEscalate?.boolValue, true)
    assert.ok(
      decision.attributes.some((a) => a.key === `${METADATA_PREFIX}escalationLevel`),
      'and the raw payload really uses the prefixed key',
    )
  })

  it('the sweep decision span carries NO reference number', async () => {
    // One sweep covers many citizens and identity hiding is per trace, so the
    // spans this sweep writes deliberately omit grievanceId.
    makeGrievance()
    runEscalationSweep(hoursAfter(61))
    await settle()
    const decision = lastSpans().find((s) => s.name === 'escalation-decision')
    assert.ok(decision)

    const attrs = attrsOf(decision)
    // Non-vacuous: the span demonstrably HAS metadata, and grievanceId is
    // absent from it. The raw payload is checked too, so neither a helper bug
    // nor a prefix change can make this pass by accident.
    assert.ok(Object.keys(attrs).length > 0, 'the span must carry metadata to make this meaningful')
    assert.equal(attrs.grievanceId, undefined)
    assert.ok(
      !decision.attributes.some((a) => a.key === `${METADATA_PREFIX}grievanceId`),
      'no grievanceId attribute may appear on the sweep decision span',
    )
  })

  it('an identity-hidden case hides reference numbers across the whole sweep', async () => {
    const hidden = makeGrievance(HIDDEN_FIXTURE)
    const escalated = runEscalationSweep(hoursAfter(62))
    await settle()
    assert.ok(escalated.includes(hidden), 'the identity-hiding fixture must escalate')
    const raw = traceBatches().at(-1).init.body
    assert.ok(!raw.includes(hidden), 'the identity-hidden reference number must not be exported')
    assert.ok(
      !/GRV-3E-\d{4}/.test(raw),
      'identity hiding is per trace, so no reference number survives in this sweep',
    )
  })

  it('identity hiding and sensitive remain independent', async () => {
    // C004 hides identity but is NOT sensitive, and it still escalates - a
    // sensitive row could not, because U-2 excludes it from the keyword tier.
    const id = makeGrievance(HIDDEN_FIXTURE)
    const escalated = runEscalationSweep(hoursAfter(62.5))
    await settle()
    assert.ok(escalated.includes(id))
    const record = getAuditRecords(id).filter((r) => r.action !== 'NOTIFY').at(-1)
    assert.equal(record.anonymiseIdentity, true)
    assert.equal(record.requiresHumanReview, false, 'identity hiding alone does not demand review')
  })
})

// ===========================================================================
// 11 — behaviour that must not change
// ===========================================================================

describe('3E: observability-only — behaviour is unchanged', () => {
  it('re-triage still returns the updated grievance and preserves its id', async () => {
    const id = makeGrievance()
    const result = await runReTriage(id)
    assert.equal(result.id, id, 'the reference number is preserved')
    assert.ok(['open', 'in-progress', 'resolved', 'escalated'].includes(result.status))
  })

  it('the sweep preserves the original status (D3)', async () => {
    const id = makeGrievance()
    runEscalationSweep(hoursAfter(63))
    await settle()
    const row = db.prepare('SELECT status FROM grievances WHERE id=?').get(id)
    assert.equal(row.status, 'open', 'escalation never overwrites the real status')
  })

  it('the sweep still notifies the owner exactly once', async () => {
    const id = makeGrievance()
    runEscalationSweep(hoursAfter(64))
    await settle()
    const n = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE grievance_id=?').get(id).n
    assert.equal(n, 1, 'tracing must not add or remove a notification')
  })

  it('sweep idempotency is unaffected: a repeat sweep escalates nothing new', async () => {
    const id = makeGrievance()
    const first = runEscalationSweep(hoursAfter(65))
    const second = runEscalationSweep(hoursAfter(65))
    await settle()
    assert.ok(first.includes(id))
    assert.ok(!second.includes(id), 'the level is still recorded at most once')
  })

  it('the review queue still derives from audit history, not from traces', async () => {
    // Low confidence puts the gate below threshold, which is what raises the
    // review demand. Tracing plays no part in the derivation.
    const id = makeGrievance({ fields: { aiConfidence: 40 } })
    runEscalationSweep(hoursAfter(66))
    await settle()
    const entry = listReviewQueue().find((item) => item.id === id)
    assert.ok(entry, 'a below-threshold escalation still demands review')
    assert.equal(entry.review.pending, true)
    assert.equal(entry.status, 'open', 'and the status is still untouched')
  })

  it('only the mocked OTLP endpoint was ever contacted', () => {
    assert.ok(sent.length > 0)
    for (const call of sent) {
      assert.equal(call.url, 'https://cloud.langfuse.com/api/public/otel/v1/traces')
    }
  })
})
