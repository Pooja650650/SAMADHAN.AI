import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3F Step 2D — what the retry must NOT change.
//
// The bridge now makes two outbound attempts for a transient failure. The
// property that matters for a citizen is that this is invisible: the grievance
// is still created exactly once, the rule engine still produces the
// classification, and no side effect is duplicated because the network was
// tried twice. A retry that quietly doubled an agent run or a timeline event
// would be a far worse bug than the transient failure it was added to survive.
//
// TEMPORARY DATABASE ONLY, guarded below before any repository import.
// src/index.js is never imported and no server is started. fetch is replaced
// for the whole file and always fails, so nothing reaches a provider.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-llmretry-'))
const TEMP_DB = path.join(TEMP_ROOT, 'retry.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
delete process.env.LANGFUSE_SECRET_KEY
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

// Every attempt fails transiently, so the retry path runs and then exhausts.
let fetchCalls = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const target = String(url)
  if (!target.endsWith('/chat/completions')) {
    throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
  }
  fetchCalls += 1
  return { ok: false, status: 503, headers: {}, json: async () => ({}) }
}

const { db, closeDatabase } = await import('../src/db.js')
const { getGrievance, getAuditRecords, listAgentRuns } = await import('../src/repository.js')
const { runIntake } = await import('../src/agents/pipeline.js')

const SYNTHETIC_KEY = 'sk-test-synthetic-never-sent'

after(() => {
  globalThis.fetch = realFetch
  config.llm.apiKey = ''
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

let counter = 0
const payload = (over = {}) => ({
  title: 'Pothole on the road surface',
  description: 'A deep pothole has formed in the road surface near the junction.',
  citizen: `Citizen ${++counter}`,
  email: null,
  phone: null,
  category: 'Infrastructure',
  location: 'Ward 1',
  channel: 'Web',
  ...over,
})

/** Run one intake with the bridge enabled, then disable it again. */
async function intakeWithLlm(over = {}) {
  config.llm.apiKey = SYNTHETIC_KEY
  try {
    return await runIntake(payload(over))
  } finally {
    config.llm.apiKey = ''
  }
}

describe('3F-2D: an exhausted retry still falls back cleanly', () => {
  it('the grievance is created exactly once despite two outbound attempts', async () => {
    const before = fetchCalls
    const grievance = await intakeWithLlm({ title: 'Retry exhaustion probe' })

    assert.equal(fetchCalls - before, 2, 'the bridge really did retry once')
    assert.ok(grievance.id, 'a reference number was still issued')

    const stored = getGrievance(grievance.id)
    assert.ok(stored, 'the grievance is persisted')
    assert.equal(stored.id, grievance.id, 'and it is the same one')

    // The decisive check: one intake, one of everything.
    const rows = db
      .prepare('SELECT COUNT(*) AS n FROM grievances WHERE citizen = ?')
      .get(grievance.citizen).n
    assert.equal(rows, 1, 'a retried network call must not create a second grievance')
  })

  it('the rule engine produced the classification, and nothing was lost', async () => {
    const grievance = await intakeWithLlm({ title: 'Rules fallback probe' })
    const stored = getGrievance(grievance.id)

    assert.ok(stored.category, 'a category was still assigned')
    assert.ok(stored.department, 'a department was still assigned')
    assert.ok(stored.aiSummary, 'a summary was still produced')
    assert.equal(stored.status, 'open', 'the status is untouched by the LLM failure')
    assert.ok(
      getAuditRecords(grievance.id).length >= 1,
      'the policy decision was still audited - an LLM failure must never lose the audit trail',
    )
  })

  it('no agent run or timeline event is duplicated by the retry', async () => {
    const grievance = await intakeWithLlm({ title: 'Duplicate side-effect probe' })

    const runs = listAgentRuns(200).filter((r) => r.grievanceId === grievance.id)
    const byAgent = {}
    for (const run of runs) byAgent[run.agent] = (byAgent[run.agent] ?? 0) + 1

    // NON-VACUITY GUARD. The loops below assert "not more than one"; with no
    // records at all they would assert nothing and pass while the pipeline had
    // stopped recording entirely. The expected rows are therefore required to
    // exist BEFORE their counts are checked.
    assert.ok(runs.length > 0, 'the intake must have recorded agent runs at all')
    assert.equal(byAgent['Triage Agent'], 1, 'exactly one Triage Agent run for one intake')
    assert.equal(byAgent['Routing Agent'], 1, 'exactly one Routing Agent run for one intake')

    for (const [agent, count] of Object.entries(byAgent)) {
      assert.equal(count, 1, `${agent} recorded ${count} runs for one intake`)
    }

    const timeline = db
      .prepare('SELECT actor, COUNT(*) AS n FROM timeline_events WHERE grievance_id = ? GROUP BY actor')
      .all(grievance.id)

    assert.ok(timeline.length > 0, 'the intake must have written timeline events at all')
    const actors = timeline.map((row) => row.actor)
    assert.ok(
      actors.includes('Triage Agent'),
      `expected a Triage Agent timeline event, saw: ${actors.join(', ') || 'none'}`,
    )

    const total = timeline.reduce((sum, row) => sum + row.n, 0)
    assert.ok(total > 0, 'timeline events were recorded')

    for (const row of timeline) {
      assert.ok(row.n <= 1, `${row.actor} wrote ${row.n} timeline events for one intake`)
    }

    const audits = getAuditRecords(grievance.id)
    assert.equal(audits.length, 1, 'exactly one audit record, not one per attempt')
  })

  it('two separate intakes stay separate - no merging, every reference preserved', async () => {
    const a = await intakeWithLlm({ title: 'First of two' })
    const b = await intakeWithLlm({ title: 'Second of two' })

    assert.notEqual(a.id, b.id, 'reference numbers are never reused')
    assert.ok(getGrievance(a.id), 'the first survives')
    assert.ok(getGrievance(b.id), 'the second survives')
  })

  it('nothing reached a real provider', () => {
    assert.ok(fetchCalls > 0, 'the bridge was genuinely exercised')
    assert.notEqual(globalThis.fetch, realFetch, 'the mock stayed installed for the whole file')
  })
})
