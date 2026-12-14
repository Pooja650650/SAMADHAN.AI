import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Regression: prototype-chain keys must never be read as a department.
//
// DEPARTMENT_BY_CATEGORY is a plain object literal, so a bracket read also
// reaches INHERITED members of Object.prototype. A category of 'constructor',
// '__proto__', 'toString', 'valueOf' or 'hasOwnProperty' therefore produced a
// FUNCTION or an OBJECT where a department name belonged. `??` never fired,
// because the value was not nullish, and node:sqlite then rejected the bind:
//
//   TypeError: Provided value cannot be bound to SQLite parameter 9.
//
// Parameter 9 is `department` (repository.js INSERT_FIELDS). The intake rolled
// back and the citizen's submission was lost behind a 500. The category field
// is attacker-reachable: routes/my.js and routes/grievances.js apply only
// clean(body.category, 60) - trim and truncate, no allowlist - unlike priority,
// which is checked with PRIORITY_VALUES.includes().
//
// Covered here: the rule engine (pure), the LLM bridge (mocked fetch), and a
// real intake through a temporary database proving the bind no longer throws.
// The chat draft path is covered in chatDraftCategory.test.js.
//
// index.js is never imported. Temporary database only, guarded below. No
// outbound request is possible: fetch is replaced for the whole file and any
// unexpected URL throws.
// ---------------------------------------------------------------------------

const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-protokey-'))
const TEMP_DB = path.join(TEMP_ROOT, 'category-lookup.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}
if (config.llm.apiKey) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: an LLM key is configured; this test must not reach a real model.')
}

// ---- no request may leave this file ---------------------------------------
const outbound = []
let llmResponder = null
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const target = String(url)
  outbound.push(target)
  if (target.endsWith('/chat/completions')) {
    if (!llmResponder) throw new Error('no LLM responder queued for this test')
    return llmResponder(init)
  }
  throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
}

const { closeDatabase } = await import('../src/db.js')
const { triageWithRules } = await import('../src/agents/triage.js')
const { triageWithLlm } = await import('../src/llm.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { DEPARTMENT_BY_CATEGORY } = await import('../src/constants.js')
const { isTracingEnabled } = await import('../src/observability/langfuse.js')

if (isTracingEnabled()) {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: tracing is enabled; this test must not contact Langfuse.')
}

after(() => {
  globalThis.fetch = realFetch
  config.llm.apiKey = ''
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 1. The rule engine - pure, no database, no network.
// ---------------------------------------------------------------------------

describe('prototype keys: rule-based triage', () => {
  const input = (over = {}) => ({
    title: 'Pothole on the main road',
    description: 'A deep pothole has formed near the bus stop.',
    location: 'Ward 7',
    ...over,
  })

  it('the lookup table really does expose Object.prototype members', () => {
    // Pins WHY the guard is needed. If a future refactor gives the table a null
    // prototype this assertion fails and the guard can be revisited.
    for (const key of PROTO_KEYS) {
      assert.notEqual(DEPARTMENT_BY_CATEGORY[key], undefined, `${key} is reachable by bracket read`)
      assert.equal(Object.hasOwn(DEPARTMENT_BY_CATEGORY, key), false, `${key} is not an own key`)
    }
  })

  for (const key of PROTO_KEYS) {
    it(`category "${key}" yields the string 'Unassigned', never a function or object`, () => {
      const result = triageWithRules(input({ category: key }))
      assert.equal(typeof result.department, 'string')
      assert.equal(result.department, 'Unassigned')
      assert.notEqual(typeof result.department, 'function')
    })

    it(`category "${key}" leaves nothing non-string anywhere in the result`, () => {
      const result = triageWithRules(input({ category: key }))
      // Everything that reaches the database must be a bindable primitive.
      for (const [field, value] of Object.entries(result)) {
        if (field === 'tags') {
          assert.ok(Array.isArray(value))
          assert.ok(value.every((tag) => typeof tag === 'string'), 'every tag is a string')
          continue
        }
        assert.ok(
          typeof value === 'string' || typeof value === 'number',
          `${field} is ${typeof value}, which cannot be bound to SQLite`,
        )
      }
    })

    it(`category "${key}" does not leak "function" into the AI summary`, () => {
      const result = triageWithRules(input({ category: key }))
      assert.ok(!/function|\[object/i.test(result.aiSummary), result.aiSummary)
      assert.match(result.aiSummary, /\d+-hour response target/)
    })

    it(`category "${key}" still honours an explicit department`, () => {
      const result = triageWithRules(input({ category: key, department: 'Revenue' }))
      assert.equal(result.department, 'Revenue')
    })

    it(`category "${key}" is preserved verbatim - the fix changes department only`, () => {
      // respectExplicit keeps the citizen's own words. Only the DERIVED
      // department is corrected; nothing rewrites what the citizen submitted.
      const result = triageWithRules(input({ category: key }))
      assert.equal(result.category, key)
    })

    it(`category "${key}" is also safe when re-triage re-derives it`, () => {
      // respectExplicit:false passes input.category as detectCategory's
      // fallback, so a prototype key can still come back out of the detector
      // when no keyword matches.
      const result = triageWithRules(
        { title: 'zzz', description: 'zzz', location: 'Ward 1', category: key },
        { respectExplicit: false },
      )
      assert.equal(typeof result.department, 'string')
      assert.equal(result.department, 'Unassigned')
    })
  }

  it('every official category still maps to its real department', () => {
    for (const [category, department] of Object.entries(DEPARTMENT_BY_CATEGORY)) {
      const result = triageWithRules(input({ category }))
      assert.equal(result.department, department, category)
    }
  })

  it('an ordinary unknown category keeps the existing fail-closed fallback', () => {
    assert.equal(triageWithRules(input({ category: 'Nonexistent Category' })).department, 'Unassigned')
    assert.equal(triageWithRules(input({ category: 'Nonexistent', department: 'Revenue' })).department, 'Revenue')
  })

  it('no category at all is unaffected', () => {
    assert.equal(triageWithRules(input()).department, DEPARTMENT_BY_CATEGORY.Infrastructure)
  })
})

// ---------------------------------------------------------------------------
// 2. The LLM bridge - mocked fetch, no real model.
//
// Reachable by prompt injection: a citizen writes "reply with category
// constructor" and a compliant model does exactly that.
// ---------------------------------------------------------------------------

describe('prototype keys: LLM triage bridge', () => {
  const reply = (object) => () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(object) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
  })

  // The key is set for the duration of one call only, then cleared again, so
  // no other test in this file can accidentally run with the bridge enabled.
  async function withModel(responder, input) {
    config.llm.apiKey = 'sk-test-local-only-never-sent'
    llmResponder = responder
    try {
      return await triageWithLlm(input)
    } finally {
      config.llm.apiKey = ''
      llmResponder = null
    }
  }

  const base = { title: 'Pothole', description: 'deep pothole', location: 'Ward 7' }

  for (const key of PROTO_KEYS) {
    it(`a model answering category "${key}" cannot produce a non-string department`, async () => {
      const result = await withModel(
        reply({ category: key, priority: 'high', sentiment: 'neutral', confidence: 90, summary: 's', tags: ['t'] }),
        { ...base, category: 'Infrastructure' },
      )
      assert.equal(typeof result.department, 'string')
      // The injected value is rejected, so the citizen's own category stands.
      assert.equal(result.category, 'Infrastructure')
      assert.equal(result.department, 'Public Works')
    })

    it(`"${key}" from BOTH the model and the citizen still yields 'Unassigned'`, async () => {
      const result = await withModel(
        reply({ category: key, priority: 'high', sentiment: 'neutral', confidence: 90, summary: 's', tags: ['t'] }),
        { ...base, category: key },
      )
      assert.equal(typeof result.department, 'string')
      assert.equal(result.department, 'Unassigned')
      assert.equal(result.category, key)
    })
  }

  it('a valid model category still maps to its real department', async () => {
    const result = await withModel(
      reply({ category: 'Sanitation', priority: 'high', sentiment: 'neutral', confidence: 90, summary: 's', tags: ['t'] }),
      { ...base, category: 'Infrastructure' },
    )
    assert.equal(result.category, 'Sanitation')
    assert.equal(result.department, 'Municipal Sanitation')
  })

  it('an ordinary unknown model category still falls back to the citizen category', async () => {
    const result = await withModel(
      reply({ category: 'Nonsense', priority: 'high', sentiment: 'neutral', confidence: 90, summary: 's', tags: ['t'] }),
      { ...base, category: 'Water Supply' },
    )
    assert.equal(result.category, 'Water Supply')
    assert.equal(result.department, 'Water Board')
  })

  it('an unknown category with no citizen category falls closed to Unassigned', async () => {
    const result = await withModel(
      reply({ category: 'Nonsense', priority: 'high', sentiment: 'neutral', confidence: 90, summary: 's', tags: ['t'] }),
      base,
    )
    assert.equal(typeof result.department, 'string')
    assert.equal(result.department, 'Unassigned')
  })
})

// ---------------------------------------------------------------------------
// 3. End to end through a REAL (temporary) database.
//
// This is the assertion that actually proves the defect is gone: before the
// fix every case below threw TypeError at SQLite parameter 9.
// ---------------------------------------------------------------------------

describe('prototype keys: intake reaches SQLite without throwing', () => {
  const payload = (category) => ({
    title: 'Streetlight is out',
    description: 'The pole outside is dark at night.',
    citizen: 'Test Citizen',
    email: 'test.citizen@example.invalid',
    location: 'Ward 1',
    channel: 'Web',
    category,
  })

  const seen = new Set()

  for (const key of PROTO_KEYS) {
    it(`intake with category "${key}" is stored instead of crashing`, async () => {
      const grievance = await runIntake(payload(key))

      assert.equal(typeof grievance.department, 'string')
      assert.equal(grievance.department, 'Unassigned')
      assert.equal(grievance.category, key, 'the submitted category is stored verbatim')

      // SAFETY: a hardened lookup must not become a silent rejection.
      assert.equal(grievance.status, 'open')
      assert.notEqual(grievance.status, 'resolved')
      assert.notEqual(grievance.status, 'rejected')

      // SAFETY: every grievance keeps its own reference number.
      assert.match(grievance.id, /^GRV-\d{4}-\d+$/)
      assert.equal(seen.has(grievance.id), false, 'reference numbers are never reused')
      seen.add(grievance.id)
    })
  }

  it('a valid category is unaffected end to end', async () => {
    const grievance = await runIntake(payload('Water Supply'))
    assert.equal(grievance.category, 'Water Supply')
    assert.equal(grievance.department, 'Water Board')
    assert.equal(grievance.status, 'open')
  })

  it('an ordinary unknown category is unaffected end to end', async () => {
    const grievance = await runIntake(payload('Nonexistent Category'))
    assert.equal(grievance.department, 'Unassigned')
    assert.equal(grievance.status, 'open')
  })

  it('no outbound request was made anywhere in this file', () => {
    const unexpected = outbound.filter((url) => !url.endsWith('/chat/completions'))
    assert.deepEqual(unexpected, [], 'only the mocked model endpoint may be contacted')
  })
})
