import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// M2-T1 at the pipeline level: what a REAL intake does, and refuses to do.
//
// THE CENTRAL CLAIM UNDER TEST, stated so it can fail:
//
//     NO INTAKE PATH CLOSES A CITIZEN'S GRIEVANCE.
//
// It is checked by reading the status back out of the database after a full
// intake, not by inspecting the source for the absence of a call. A future
// edit that added one would fail here.
//
// NO MODEL IS CONFIGURED in this suite - config.js strips LLM_API_KEY under
// NODE_ENV=test and never loads .env - so proposeResolutionWithLlm returns
// null and the gate answers with rule G6. That is the production-safe default
// path and the one most installations will run, which makes it the right thing
// to pin here. The model-present branches are covered without a network in
// resolutionProposal.test.js.
//
// Offline: fixture Langfuse credentials, a fake fetch that records instead of
// sending, and a disposable temporary database.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({
  label: 'proposalintake',
  env: {
    LANGFUSE_SECRET_KEY: 'sk-lf-fake-key-for-tests-only',
    LANGFUSE_PROJECT_ID: 'test-project-id',
    LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
    LLM_API_KEY: undefined,
  },
})

const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  return { ok: true, status: 207 }
}

const { db } = await openDatabase()
const { runIntake } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { getGrievance, getProposalState } = await import('../src/repository.js')

after(() => {
  globalThis.fetch = realFetch
  resetLookups()
})

const category = (id, name, sub, over = {}) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  responsible_department_id: 'D001',
  ...over,
})

setLookups(
  buildLookupsFromRows({
    categories: [
      category('C001', 'Pothole', 'Road Surface'),
      category('C002', 'Tanker', 'Drinking Water'),
    ],
    departments: [{ department_id: 'D001', department_name: 'Public Works' }],
  }),
)

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}
const traceBatches = () => sent.filter((c) => c.url.includes('/otel/v1/traces'))
const lastSpans = () => JSON.parse(traceBatches().at(-1).init.body).resourceSpans[0].scopeSpans[0].spans
const P = 'langfuse.observation.metadata.'
const attrsOf = (span) =>
  Object.fromEntries(
    span.attributes
      .filter((a) => a.key.startsWith(P))
      .map((a) => {
        const name = a.key.slice(P.length)
        const v = a.value
        if (Object.hasOwn(v, 'stringValue')) return [name, v.stringValue]
        if (Object.hasOwn(v, 'boolValue')) return [name, v.boolValue]
        if (Object.hasOwn(v, 'intValue')) return [name, Number(v.intValue)]
        if (Object.hasOwn(v, 'doubleValue')) return [name, v.doubleValue]
        return [name, undefined]
      }),
  )

const POTHOLE = {
  title: 'Pothole on the road surface near the junction',
  description: 'A deep pothole has formed in the road surface and is dangerous.',
  citizen: 'Rekha Sharma',
  email: 'rekha.sharma@example.invalid',
  phone: '+91 98765 43210',
  location: 'House 14, Sector 7, Nanded',
  category: 'Infrastructure',
  channel: 'Web',
}

const auditActions = (id) =>
  db
    .prepare('SELECT action FROM audit_log WHERE grievance_id = ? ORDER BY id ASC')
    .all(id)
    .map((row) => row.action)

// ===========================================================================
// 1. the claim
// ===========================================================================

describe('M2-T1: no intake path closes a grievance', () => {
  it('a complete intake leaves the case OPEN', async () => {
    const created = await runIntake(POTHOLE)
    await settle()

    const stored = getGrievance(created.id)
    assert.equal(created.status, 'open', 'the returned record')
    assert.equal(stored.status, 'open', 'and the stored row')
    assert.equal(stored.resolvedAt ?? null, null)
  })

  it('no intake writes a resolved or closed status, over many cases', async () => {
    const ids = []
    for (const title of [
      'Pothole on the road surface by the market',
      'Pothole on the road surface near the school',
      'Drinking water tanker did not arrive',
    ]) {
      const created = await runIntake({ ...POTHOLE, title })
      ids.push(created.id)
    }
    await settle()

    const statuses = db
      .prepare('SELECT DISTINCT status FROM grievances')
      .all()
      .map((row) => row.status)
      .sort()
    assert.deepEqual(statuses, ['open'], 'intake must never produce any other status')
    assert.ok(ids.length === 3)
  })

  it('the one timeline actor that could close a case is absent from an intake', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, actors' })
    await settle()
    const actors = getGrievance(created.id).timeline.map((event) => event.actor)
    assert.ok(!actors.includes('Officer'), 'no intake may record an officer action')
    for (const event of getGrievance(created.id).timeline) {
      assert.notEqual(event.type, 'human', 'nothing an intake writes may be typed as human')
    }
  })
})

// ===========================================================================
// 2. the attempt is recorded honestly
// ===========================================================================

describe('M2-T1: the attempt is audited whether it succeeds or not', () => {
  it('an eligible case records an AUTO_RESOLVE row alongside CLASSIFY', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, audit' })
    await settle()
    const actions = auditActions(created.id)
    assert.ok(actions.includes('CLASSIFY'))
    assert.ok(actions.includes('AUTO_RESOLVE'), 'the refusal is a decision and must be recorded')
    assert.equal(
      actions.indexOf('CLASSIFY') < actions.indexOf('AUTO_RESOLVE'),
      true,
      'classification governs the case and is written first',
    )
  })

  it('WITH NO MODEL CONFIGURED the gate answers G6, and names no model', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, G6' })
    await settle()
    const row = db
      .prepare(
        "SELECT decision, rule_id, model, confidence FROM audit_log WHERE grievance_id = ? AND action = 'AUTO_RESOLVE'",
      )
      .get(created.id)
    assert.equal(row.decision, 'HUMAN_REVIEW')
    assert.equal(row.rule_id, 'G6', 'absent confidence is what sent this to a person')
    assert.equal(row.model, null, 'a refusal for want of a model must not name one')
    assert.equal(row.confidence, null, 'and must not invent a score')
  })

  it('a refused proposal leaves NOTHING for an officer to approve', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, nothing' })
    await settle()
    const state = getProposalState(created.id)
    assert.ok(state, 'an attempt was made, so there is a state to report')
    assert.equal(state.offered, false)
    assert.equal(state.pending, false)
    assert.equal(state.proposedText, null)
  })

  it('no draft is written to the timeline when the gate refused', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, no draft' })
    await settle()
    const drafts = getGrievance(created.id).timeline.filter(
      (event) => event.actor === 'Resolution Agent',
    )
    assert.deepEqual(drafts, [], 'a refused draft must not reach the citizen’s timeline')
  })
})

// ===========================================================================
// 3. the trace
// ===========================================================================

describe('M2-T1: the trace reports the attempt without leaking it', () => {
  it('a resolution-proposal span appears, with the handoff named', async () => {
    await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, trace' })
    await settle()
    const span = lastSpans().find((s) => s.name === 'resolution-proposal')
    assert.ok(span, `no span; got ${lastSpans().map((s) => s.name).join(', ')}`)
    const a = attrsOf(span)
    assert.equal(a.agentCaller, 'PIPELINE')
    assert.equal(a.agentCallee, 'RESOLUTION_AGENT')
    assert.equal(a.pipelineStage, 'RESOLUTION_PROPOSAL')
  })

  it('autoResolutionOutcome finally reports something other than NOT_REQUESTED', async () => {
    const a = attrsOf(lastSpans().find((s) => s.name === 'resolution-proposal'))
    assert.equal(a.requestedAction, 'AUTO_RESOLVE')
    assert.notEqual(
      a.autoResolutionOutcome,
      'NOT_REQUESTED',
      'this path is the whole reason that attribute exists',
    )
    assert.equal(a.proposalOutcome, 'HUMAN_REVIEW')
    assert.equal(a.proposalReason, 'MODEL_UNAVAILABLE')
    assert.equal(a.proposalOffered, false)
  })

  it('the span carries no complaint text and no citizen data', async () => {
    const raw = traceBatches().at(-1).init.body
    for (const probe of [
      'Rekha Sharma',
      'rekha.sharma@example.invalid',
      '98765 43210',
      'House 14',
      'A deep pothole has formed',
      'ward crew',
    ]) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
  })

  it('the policy-gate span still reports its own CLASSIFY decision, unchanged', async () => {
    // The AUTO_RESOLVE evaluation must not overwrite the classification that
    // actually governs the case - a separate audit row, a separate span.
    const gate = attrsOf(lastSpans().find((s) => s.name === 'policy-gate'))
    assert.equal(gate.requestedAction, 'CLASSIFY')
    assert.equal(gate.autoResolutionOutcome, 'NOT_REQUESTED')
    assert.equal(gate.decision, 'ALLOW')
  })
})
