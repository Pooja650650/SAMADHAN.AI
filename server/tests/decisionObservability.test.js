import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// M0-T1 end to end: can a judge actually reconstruct the decision?
//
// The unit tests prove the vocabulary and the boundary behave. They cannot
// prove that a REAL intake emits the codes, because nothing in them runs the
// pipeline. This suite runs the pipeline, captures the bytes that would have
// gone to Langfuse, and asks the two questions the problem statement asks:
//
//   1. Can the agent handoff and the policy decision be rebuilt from the
//      exported spans alone, with no access to this process?
//   2. Did anything about the citizen travel with them?
//
// Offline by construction: fixture credentials, a fake global fetch that
// records instead of sending, and a disposable temporary database. No real
// Langfuse, no real model, no application database.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({
  label: 'decobs',
  env: {
    LANGFUSE_SECRET_KEY: 'sk-lf-fake-key-for-tests-only',
    LANGFUSE_PROJECT_ID: 'test-project-id',
    LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
    // No model: classification falls to the rule engine, which is the
    // configuration this repository actually runs in today.
    LLM_API_KEY: undefined,
  },
})

const { config } = await import('../src/config.js')
if (!config.langfuse.secretKey.startsWith('sk-lf-fake')) {
  // Refuses to run against anything real, exactly as langfusePhase3e does.
  throw new Error('ABORT: a non-fixture Langfuse secret is configured.')
}

const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  return { ok: true, status: 207 }
}

await openDatabase()
const { runIntake, runReTriage } = await import('../src/agents/pipeline.js')
const {
  DECISION_RATIONALE_CODES,
  AGENTS,
  PIPELINE_STAGES,
  rationaleForRule,
} = await import('../src/observability/decisionEvents.js')
const { isLlmEnabled } = await import('../src/llm.js')

after(() => {
  globalThis.fetch = realFetch
})

// ---------------------------------------------------------------------------
// Fixture: every field below is deliberately real-looking personal data. The
// leakage tests assert that none of it reaches the wire.
// ---------------------------------------------------------------------------

const CITIZEN_NAME = 'Rekha Sharma'
const CITIZEN_EMAIL = 'rekha.sharma@example.invalid'
const CITIZEN_PHONE = '+91 98765 43210'
const CITIZEN_ADDRESS = 'House 14, Sector 7, Nanded'
const COMPLAINT_TITLE = 'Streetlight pole fault outside the clinic'
const COMPLAINT_TEXT = 'The streetlight pole outside House 14 is faulty and dangerous at night.'

const PII_PROBES = Object.freeze([
  CITIZEN_NAME,
  CITIZEN_EMAIL,
  CITIZEN_PHONE,
  '9876543210',
  CITIZEN_ADDRESS,
  COMPLAINT_TITLE,
  COMPLAINT_TEXT,
  'Sector 7',
])

const payload = (over = {}) => ({
  title: COMPLAINT_TITLE,
  description: COMPLAINT_TEXT,
  citizen: CITIZEN_NAME,
  email: CITIZEN_EMAIL,
  phone: CITIZEN_PHONE,
  location: CITIZEN_ADDRESS,
  category: 'Infrastructure',
  channel: 'Web',
  ...over,
})

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const traceBatches = () => sent.filter((c) => c.url.includes('/otel/v1/traces'))
const lastRawBody = () => traceBatches().at(-1).init.body
const lastSpans = () => JSON.parse(lastRawBody()).resourceSpans[0].scopeSpans[0].spans
const rootsOf = (spans) => spans.filter((s) => s.parentSpanId === undefined)

const METADATA_PREFIX = 'langfuse.observation.metadata.'

/** One span's business metadata, keyed by its real name with values unwrapped. */
const attrsOf = (span) =>
  Object.fromEntries(
    span.attributes
      .filter((a) => a.key.startsWith(METADATA_PREFIX))
      .map((a) => {
        const name = a.key.slice(METADATA_PREFIX.length)
        const value = a.value
        if (Object.hasOwn(value, 'stringValue')) return [name, value.stringValue]
        if (Object.hasOwn(value, 'boolValue')) return [name, value.boolValue]
        if (Object.hasOwn(value, 'intValue')) return [name, Number(value.intValue)]
        if (Object.hasOwn(value, 'doubleValue')) return [name, value.doubleValue]
        return [name, undefined]
      }),
  )

/** The handoff edges the exported trace describes, as "CALLER->CALLEE". */
const edgesOf = (spans) =>
  spans
    .map(attrsOf)
    .filter((a) => a.agentCaller && a.agentCallee)
    .map((a) => `${a.agentCaller}->${a.agentCallee}`)

const spanNamed = (spans, name) => spans.find((s) => s.name === name)

// ===========================================================================
// 1. POSITIVE - the handoff is reconstructible from the exported spans alone
// ===========================================================================

describe('M0-T1: a judge can rebuild the agent handoff from the trace', () => {
  it('a real intake exports the triage -> policy-gate conversation', async () => {
    await runIntake(payload())
    await settle()

    const edges = edgesOf(lastSpans())

    // The handoff the problem statement names explicitly.
    assert.ok(
      edges.includes('TRIAGE_AGENT->POLICY_GATE'),
      `the intake/policy handoff is missing; edges were: ${edges.join(', ')}`,
    )
  })

  it('the whole chain is present: classify, route, decide, audit', async () => {
    const edges = edgesOf(lastSpans())
    for (const expected of [
      'TRIAGE_AGENT->RULE_ENGINE', // no model configured, so the rule engine ran
      'PIPELINE->ROUTING_AGENT',
      'TRIAGE_AGENT->POLICY_GATE',
      'POLICY_GATE->AUDIT_LOG',
    ]) {
      assert.ok(edges.includes(expected), `missing edge ${expected}; have: ${edges.join(', ')}`)
    }
  })

  it('every caller and callee is a ROLE from the closed vocabulary', async () => {
    for (const attributes of lastSpans().map(attrsOf)) {
      if (attributes.agentCaller) assert.ok(AGENTS.includes(attributes.agentCaller))
      if (attributes.agentCallee) assert.ok(AGENTS.includes(attributes.agentCallee))
    }
  })

  it('the root says which pipeline stage it is', async () => {
    const root = rootsOf(lastSpans())[0]
    assert.equal(attrsOf(root).pipelineStage, 'INTAKE')
  })

  it('every stage value is a member of the closed vocabulary', async () => {
    for (const attributes of lastSpans().map(attrsOf)) {
      if (attributes.pipelineStage) {
        assert.ok(PIPELINE_STAGES.includes(attributes.pipelineStage), attributes.pipelineStage)
      }
    }
  })
})

// ===========================================================================
// 2. POSITIVE - the policy decision explains itself
// ===========================================================================

describe('M0-T1: the policy decision is explained, not just reported', () => {
  it('the policy-gate span carries a rationale code', async () => {
    const gate = attrsOf(spanNamed(lastSpans(), 'policy-gate'))
    assert.ok(
      DECISION_RATIONALE_CODES.includes(gate.decisionRationale),
      `rationale was ${gate.decisionRationale}`,
    )
  })

  it('THE RATIONALE ALWAYS MATCHES THE RULE ID IT TRAVELS WITH', async () => {
    // The invariant that makes the rationale trustworthy rather than
    // decorative: a reader can check it against the rule id on the same span
    // and the two can never disagree, whatever the gate decided.
    const mismatches = []
    for (const attributes of lastSpans().map(attrsOf)) {
      if (!attributes.ruleId && !attributes.decisionRationale) continue
      const expected = rationaleForRule(attributes.ruleId)
      if (attributes.decisionRationale !== expected) {
        mismatches.push(`${attributes.ruleId} -> ${attributes.decisionRationale}`)
      }
    }
    assert.deepEqual(mismatches, [], mismatches.join(', '))
  })

  it('says plainly what happened to automated resolution', async () => {
    const gate = attrsOf(spanNamed(lastSpans(), 'policy-gate'))
    // Intake requests CLASSIFY, so automated resolution was never asked for.
    // Reporting an approval here would be an invented claim.
    assert.equal(gate.autoResolutionOutcome, 'NOT_REQUESTED')
  })

  it('reports confidence availability and provenance together', async () => {
    const gate = attrsOf(spanNamed(lastSpans(), 'policy-gate'))
    assert.equal(typeof gate.confidenceAvailable, 'boolean')
    if (gate.confidenceAvailable === true) {
      // No model is configured in this suite, so a usable confidence can only
      // have come from the rule engine - and the trace must say so rather than
      // implying a model produced it.
      assert.equal(gate.confidenceSource, 'RULE_ENGINE')
    } else {
      assert.equal(gate.confidenceSource, 'ABSENT')
    }
  })

  // -------------------------------------------------------------------------
  // A-3: a COVERAGE LIMITATION, recorded rather than papered over.
  //
  // `confidenceSource: 'MODEL'` is the one branch of confidence provenance
  // that NO in-process test can reach. config.js deletes LLM_API_KEY
  // unconditionally under test context - deliberately, so that a rule-engine
  // test can never become a billed model call - which means isLlmEnabled() is
  // false in every suite and the model path never runs.
  //
  // So the MODEL branch is covered in two weaker ways and no stronger one:
  //
  //   * behaviourally, at unit level, by confidenceProvenanceFor() in
  //     decisionEvents.test.js, which is a pure function and needs no model;
  //   * by SOURCE ASSERTION below, that the pipeline really does pass 'llm'
  //     when the triage result came from the model.
  //
  // It is NOT covered end to end, and will not be until a model is configured
  // in a real deployment. This is the same class of limitation as the
  // TIER_CONTAMINATION branch in retrievalSecurity.test.js and the externalIo
  // paths in agentRegistry.test.js, and it is written here - in the suite that
  // would otherwise look as though it covered provenance completely - so that
  // a later reader cannot mistake silence for coverage.
  // -------------------------------------------------------------------------
  it('A-3 LIMITATION: the MODEL provenance branch cannot be reached in-process', () => {
    assert.equal(config.llm.apiKey, '', 'a model credential must never survive into a test')
    assert.equal(isLlmEnabled(), false, 'no suite may reach the model path')
  })

  it('A-3: the MODEL wiring is therefore asserted from source, not executed', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = fs.readFileSync(
      path.join(here, '..', 'src', 'agents', 'pipeline.js'),
      'utf8',
    )
    // Both classification sites must pick 'llm' when the model answered, and
    // hand that to the derivation point. If this shape changes, the
    // source-asserted half of the coverage above is gone and must be redone.
    const wiring = source.match(/triage\.source === 'llm' \? 'llm' : 'rules'/g) ?? []
    assert.equal(wiring.length, 2, 'intake and re-triage must both carry the origin')
    assert.match(source, /classificationSource,/, 'and pass it into decisionAttributes')
  })

  it('the decision, the rule and the rationale all sit on the SAME span', async () => {
    // Split across siblings they would be far harder to read in a trace UI and
    // trivial to mis-correlate.
    const gate = attrsOf(spanNamed(lastSpans(), 'policy-gate'))
    for (const key of ['decision', 'ruleId', 'decisionRationale', 'autoResolutionOutcome']) {
      assert.ok(Object.hasOwn(gate, key), `policy-gate is missing ${key}`)
    }
  })

  it('a re-triage is distinguishable from an intake by stage alone', async () => {
    const created = await runIntake(payload({ title: 'Retriage probe pole fault' }))
    await settle()
    await runReTriage(created.id)
    await settle()

    const root = rootsOf(lastSpans())[0]
    assert.equal(attrsOf(root).pipelineStage, 'RETRIAGE')
    assert.ok(edgesOf(lastSpans()).includes('TRIAGE_AGENT->POLICY_GATE'))
  })
})

// ===========================================================================
// 3. LEAKAGE - nothing about the citizen travelled with any of it
// ===========================================================================

describe('M0-T1: the decision path carries no personal data', () => {
  it('the raw exported body contains no name, e-mail, phone, address or complaint text', async () => {
    await runIntake(payload({ title: 'Leakage probe pole fault outage' }))
    await settle()

    const raw = lastRawBody()
    const found = PII_PROBES.filter((probe) => raw.includes(probe))
    assert.deepEqual(found, [], `these leaked into the trace: ${found.join(' | ')}`)
  })

  it('no observation input or output field is set, on any span', async () => {
    const raw = lastRawBody()
    assert.ok(!raw.includes('langfuse.observation.input'))
    assert.ok(!raw.includes('langfuse.observation.output'))
  })

  it('no span carries a reasoning, prompt or evidence attribute', async () => {
    const forbidden = [
      'reasoning',
      'rationale',
      'chainOfThought',
      'thought',
      'prompt',
      'completion',
      'evidence',
      'retrievedText',
      'summary',
      'aiSummary',
      'title',
      'description',
      'citizen',
      'email',
      'phone',
      'location',
      'assignedTo',
    ]
    const offenders = []
    for (const span of lastSpans()) {
      for (const key of Object.keys(attrsOf(span))) {
        if (forbidden.includes(key)) offenders.push(`${span.name}.${key}`)
      }
    }
    assert.deepEqual(offenders, [], offenders.join(', '))
  })

  it('every exported string value is a code, an id or a digit list - never prose', async () => {
    // Behavioural rather than name-based: whatever the attribute is called, its
    // VALUE must not look like a sentence.
    const prose = []
    for (const span of lastSpans()) {
      for (const [key, value] of Object.entries(attrsOf(span))) {
        if (typeof value !== 'string') continue
        if (/\s/.test(value)) prose.push(`${span.name}.${key} = "${value}"`)
      }
    }
    assert.deepEqual(prose, [], `whitespace-bearing values found: ${prose.join(' | ')}`)
  })

  it('a retrieval attribute is claimed ONLY by a real retrieval span', async () => {
    // This replaced a test that asserted no retrieval attribute appeared at
    // all, which was correct while agents/pipeline.js did not consult
    // data/rag.js. M1-T1 wired it, so the rule changed shape rather than
    // disappearing: retrieval provenance may exist, but only on the span that
    // actually performed a retrieval, never bolted onto a policy or audit span.
    const retrievalKeys = ['retrievalMode', 'retrievedChunkIds', 'retrievedDocumentIds', 'retrievedCount']
    const misplaced = []
    for (const span of lastSpans()) {
      if (span.name === 'knowledge-retrieval') continue
      for (const key of Object.keys(attrsOf(span))) {
        if (retrievalKeys.includes(key)) misplaced.push(`${span.name}.${key}`)
      }
    }
    assert.deepEqual(misplaced, [], 'only knowledge-retrieval may carry retrieval provenance')
  })

  it('retrieval never claims a chunk it did not retrieve', async () => {
    // In this suite the knowledge base is empty and no department resolves, so
    // consultKnowledgeSafely returns before searching. The trace must then say
    // nothing about retrieval rather than reporting an empty success.
    const span = lastSpans().find((s) => s.name === 'knowledge-retrieval')
    if (!span) return // nothing ran, which is the honest outcome here
    const attributes = attrsOf(span)
    if (attributes.retrievedChunkIds !== undefined) {
      assert.match(attributes.retrievedChunkIds, /^[a-z]\d+(,[a-z]\d+)*$/)
    }
  })
})

// ===========================================================================
// 4. REGRESSION - the pipeline itself is unchanged
// ===========================================================================

describe('M0-T1: grievance handling is untouched by the added observability', () => {
  it('an intake still returns a complete grievance', async () => {
    const created = await runIntake(payload({ title: 'Behaviour probe pole fault' }))
    assert.match(created.id, /^GRV-\d{4}-/)
    assert.equal(created.status, 'open')
    assert.equal(created.title, 'Behaviour probe pole fault')
    // The citizen's own data is still stored locally - it is only the EXPORT
    // that is restricted.
    assert.equal(created.citizen, CITIZEN_NAME)
    assert.ok(created.timeline.length >= 2)
  })

  it('the trace is still fire-and-forget: one batch per intake, never awaited', async () => {
    const before = traceBatches().length
    await runIntake(payload({ title: 'Batch probe pole fault outage' }))
    await settle()
    assert.equal(traceBatches().length, before + 1)
  })

  it('a span tree is still exported: exactly one root, every child parented', async () => {
    const spans = lastSpans()
    const roots = rootsOf(spans)
    assert.equal(roots.length, 1, `expected 1 root, found ${roots.length}`)
    for (const span of spans) {
      if (span.spanId === roots[0].spanId) continue
      assert.equal(typeof span.parentSpanId, 'string', `${span.name} is orphaned`)
    }
  })
})
