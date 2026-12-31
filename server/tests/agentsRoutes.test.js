import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// /api/agents - authorization, the ?limit clamp, and the POST /sla-sweep
// action, which is the only state-changing route on this router.
//
// The sweep is exercised with NO official lookups loaded, which is the
// deployed default. That makes the D1 observe-only guarantee - no escalation
// without trusted policy data - observable through the HTTP surface rather
// than only inside the pipeline.
//
// index.js is never imported. Temporary database only, established and
// verified by createTemporaryDatabase before anything below is imported.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'agentsroutes' })

const { db } = await openDatabase()
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { agentsRouter } = await import('../src/routes/agents.js')
const { createGrievance, recordAgentRun } = await import('../src/repository.js')
const { AGENT_NAMES } = await import('../src/constants.js')
const { getLookups } = await import('../src/data/lookupStore.js')
const { HttpError } = await import('../src/errors.js')
const { AGENT_REGISTRY } = await import('../src/agents/registry.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

// ---- the app, mounted as index.js:80 does ---------------------------------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/agents', requireAuth, requireAdmin, agentsRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({ error: error.message })
  })
  return app
}

async function withServer(fn) {
  const server = makeApp().listen(0, '127.0.0.1')
  openServers.add(server)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address()
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const NOW = '2026-12-13T10:30:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeUser(role) {
  const id = `u-${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare(
    'INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)',
  ).run(token, id, NOW, FUTURE)
  return { id, token }
}

const admin = makeUser('admin')
const citizen = makeUser('citizen')

const request = (base, url, { token, method = 'GET' } = {}) =>
  fetch(`${base}${url}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} })

// A long-overdue case: it would escalate immediately IF official policy data
// were loaded. It is here to prove that, without that data, nothing happens.
const OVERDUE = 'GRV-AG-0001'
createGrievance({
  id: OVERDUE,
  userId: null,
  title: 'Streetlight pole fault outage',
  description: 'The pole outside is faulty and dangerous at night.',
  citizen: 'Test Citizen',
  email: null,
  phone: null,
  category: 'Infrastructure',
  department: 'Public Works',
  location: 'Ward 1',
  status: 'open',
  priority: 'critical',
  channel: 'Web',
  createdAt: '2020-01-01T00:00:00.000Z',
  updatedAt: '2020-01-01T00:00:00.000Z',
  slaHours: 4,
  dueAt: '2020-01-01T04:00:00.000Z',
  sentiment: 'angry',
  aiSummary: 's',
  aiConfidence: 95,
  assignedAgent: 'Triage Agent',
  assignedTo: 'Unassigned',
  tags: [],
  timeline: [],
})

// 30 runs, so the limit clamp has something to clamp.
for (let i = 0; i < 30; i += 1) {
  recordAgentRun({
    agent: i % 2 === 0 ? AGENT_NAMES.triage : AGENT_NAMES.routing,
    grievanceId: OVERDUE,
    action: 'classified',
    detail: `run ${i}`,
    createdAt: new Date(Date.parse('2026-12-13T00:00:00.000Z') + i * 60_000).toISOString(),
  })
}

// ===========================================================================
// Authorization - including the state-changing route
// ===========================================================================

describe('agents routes: authorization', () => {
  it('401 without a token on every route', async () => {
    await withServer(async (base) => {
      assert.equal((await request(base, '/api/agents')).status, 401)
      assert.equal((await request(base, '/api/agents/runs')).status, 401)
      assert.equal((await request(base, '/api/agents/sla-sweep', { method: 'POST' })).status, 401)
    })
  })

  it('403 for a signed-in citizen on every route', async () => {
    await withServer(async (base) => {
      assert.equal((await request(base, '/api/agents', { token: citizen.token })).status, 403)
      assert.equal((await request(base, '/api/agents/runs', { token: citizen.token })).status, 403)
      assert.equal(
        (await request(base, '/api/agents/sla-sweep', { token: citizen.token, method: 'POST' })).status,
        403,
        'a citizen must not be able to trigger the SLA sweep',
      )
    })
  })

  it('a citizen cannot cause any side effect by calling the sweep', async () => {
    const before = db.prepare('SELECT COUNT(*) c FROM timeline_events').get().c
    const statusBefore = db.prepare('SELECT status FROM grievances WHERE id=?').get(OVERDUE).status
    await withServer(async (base) => {
      await request(base, '/api/agents/sla-sweep', { token: citizen.token, method: 'POST' })
    })
    assert.equal(db.prepare('SELECT COUNT(*) c FROM timeline_events').get().c, before,
      'a rejected sweep must write nothing')
    assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(OVERDUE).status, statusBefore)
  })

  it('200 for an admin on every route', async () => {
    await withServer(async (base) => {
      assert.equal((await request(base, '/api/agents', { token: admin.token })).status, 200)
      assert.equal((await request(base, '/api/agents/runs', { token: admin.token })).status, 200)
      assert.equal(
        (await request(base, '/api/agents/sla-sweep', { token: admin.token, method: 'POST' })).status,
        200,
      )
    })
  })
})

// ===========================================================================
// GET /api/agents - roster
// ===========================================================================

describe('agents routes: roster', () => {
  it('lists every registry agent with compatible fields and real run counts', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()

      // Envelope preserved.
      //
      // `ai` was added for AI capability reporting and is named here on
      // purpose: this list is the whole point of the assertion, so a field
      // reaches an admin only by being written down in two places.
      assert.deepEqual(Object.keys(body).sort(), ['ai', 'data', 'llmEnabled', 'recentRuns'])
      assert.ok(Array.isArray(body.data))

      // AND IT CARRIES NO SECRET, even on an admin-only route. A key, a base
      // URL or a filesystem path here would be a disclosure whoever is
      // reading the roster never asked for.
      const aiText = JSON.stringify(body.ai)
      for (const forbidden of ['apiKey', 'token', 'secret', 'http://', 'https://', 'Bearer', 'C:\\']) {
        assert.ok(!aiText.includes(forbidden), `the ai block leaked ${forbidden}`)
      }
      // The two reports of one fact must agree.
      assert.equal(body.ai.llm.status, body.llmEnabled ? 'ENABLED' : 'DISABLED')

      // L-2. The approved roster order, pinned independently of the registry.
      // The registry-derived check below cannot catch a reorder on its own,
      // because both sides of that comparison move together.
      assert.deepEqual(
        body.data.map((agent) => agent.id),
        // 'ownership-ladder' sits immediately after 'escalation' deliberately:
        // the two are read together, one answering whether a case is late and
        // the other who now has to answer for it.
        [
          'triage',
          'routing',
          'escalation',
          'ownership-ladder',
          // 'task-ownership-ladder' sits immediately after the ladder it
          // mirrors: same rungs, same triggers, but applied to one department
          // task of a multi-department complaint instead of to the complaint.
          'task-ownership-ladder',
          // 'citizen-follow-up' sits beside the ladder on purpose: the two
          // are what happens when nothing happens - one when the department
          // goes quiet, one when the citizen does.
          'citizen-follow-up',
          'resolution',
          'policy-gate',
          'insights',
        ],
        'the roster order is approved, not merely whatever the registry happens to say',
      )

      assert.deepEqual(
        body.data.map((a) => a.id),
        AGENT_REGISTRY.map((a) => a.id),
        'roster order and membership come from the registry (single source of truth)',
      )

      for (const agent of body.data) {
        // Existing field names preserved (plus descriptive metadata).
        assert.equal(typeof agent.id, 'string')
        assert.equal(typeof agent.name, 'string')
        assert.ok(Number.isInteger(agent.runs) && agent.runs >= 0)
        assert.equal(typeof agent.description, 'string')
        assert.ok(['executable', 'planned'].includes(agent.status))
        assert.ok(Array.isArray(agent.triggers))
        assert.ok(Array.isArray(agent.executionPaths))
        for (const key of ['id', 'name', 'runs', 'status', 'triggers', 'executionPaths', 'description']) {
          assert.ok(Object.hasOwn(agent, key), `missing ${key}`)
        }
      }

      const triage = body.data.find((a) => a.id === 'triage')
      assert.equal(triage.runs, 15, 'counts come from agent_runs, not a placeholder')
      assert.equal(triage.name, AGENT_NAMES.triage)
      const resolution = body.data.find((a) => a.id === 'resolution')
      assert.equal(resolution.runs, 0, 'an agent with no runs reports 0, never undefined')
    })
  })

  it('exposes registry metadata accurately without internal implementation details', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const byId = new Map(body.data.map((agent) => [agent.id, agent]))

      // All 6 entries present: 5 executable + planned Insights.
      assert.equal(body.data.length, AGENT_REGISTRY.length)
      assert.deepEqual(
        body.data.map((a) => ({ id: a.id, status: a.status })),
        AGENT_REGISTRY.map((a) => ({ id: a.id, status: a.status })),
      )

      // Triage is one logical agent with two execution paths.
      const triage = byId.get('triage')
      assert.equal(triage.name, 'Triage Agent')
      assert.equal(triage.status, 'executable')
      assert.deepEqual(triage.executionPaths.map((p) => p.id), ['rules', 'llm'])
      assert.equal(triage.executionPaths.find((p) => p.id === 'rules').default, true)
      assert.equal(triage.executionPaths.find((p) => p.id === 'llm').externalIo, true)

      // Insights is planned, not executable, and inert.
      const insights = byId.get('insights')
      assert.equal(insights.name, 'Insights Agent')
      assert.equal(insights.status, 'planned')
      assert.deepEqual(insights.executionPaths, [])
      assert.deepEqual(insights.triggers, [])

      // Policy Gate and exact names preserved.
      assert.equal(byId.get('policy-gate').name, 'Policy Gate')
      assert.equal(byId.get('escalation').name, 'Escalation Agent')
      assert.equal(byId.get('routing').name, 'Routing Agent')
      assert.equal(byId.get('resolution').name, 'Resolution Agent')

      // No internal filesystem/implementation details leaked.
      const forbidden = ['module', 'entryPoint', 'invokedFrom', 'handler', 'code', 'function']
      for (const agent of body.data) {
        for (const key of forbidden) {
          assert.equal(Object.hasOwn(agent, key), false, `agent ${agent.id} must not expose ${key}`)
        }
        for (const p of agent.executionPaths) {
          for (const key of forbidden) {
            assert.equal(Object.hasOwn(p, key), false, `path ${agent.id}/${p.id} must not expose ${key}`)
          }
        }
      }

      // Runs are still derived per agent name from agent_runs (not hardcoded metadata).
      for (const agent of body.data) {
        const registryAgent = AGENT_REGISTRY.find((a) => a.id === agent.id)
        assert.equal(agent.name, registryAgent.name)
      }
    })
  })

  it('reports llmEnabled as a real boolean and caps recentRuns at 10', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      assert.equal(typeof body.llmEnabled, 'boolean')
      assert.equal(body.recentRuns.length, 10)
    })
  })

  it('recentRuns are newest first', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const times = body.recentRuns.map((r) => Date.parse(r.createdAt))
      assert.deepEqual(times, [...times].sort((a, b) => b - a))
    })
  })
})

// ===========================================================================
// GET /api/agents - L-1: API-facing text carries no internal implementation
// detail, while the registry keeps its maintainer-facing prose untouched.
// ===========================================================================

// The SHAPES a code reference takes, so a new leak is caught without having to
// be enumerated first. Deliberately excludes plain snake_case domain nouns
// such as agent_runs, which name data this endpoint already surfaces.
const CODE_REFERENCE_SHAPES = [
  [/\.(?:js|mjs|cjs|jsx|ts|tsx|json|sql|db)\b/, 'a source filename or path'],
  [/`/, 'a quoted code span'],
  [/\(\s*\)/, 'a call expression'],
  [/\b[A-Z][A-Z0-9_]{2,}\.[A-Za-z_$]/, 'a dotted code constant'],
  [/\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*)+\b/, 'a camelCase identifier'],
]

// The specific references the Step 2C review found, plus their neighbours.
const KNOWN_INTERNAL_STRINGS = [
  'src/llm.js',
  'llm.js',
  'escalationClock.js',
  'escalationClock',
  'repository.js',
  'src/agents/insights.js',
  'insights.js',
  'src/agents/',
  'src/policy/',
  'src/routes/',
  'AGENT_NAMES.escalation',
  'AGENT_NAMES',
  'assessGrievance',
  'isLlmEnabled',
  'buildEscalationEvent',
  'triageWithRules',
  'evaluatePolicy',
  'draftResolution',
  'routeGrievance',
  '`now`',
]

const WITHHELD_DESCRIPTION = 'Description withheld: it referenced internal implementation details.'
const WITHHELD_CONDITION = 'Condition withheld: it referenced internal implementation details.'

// Every free-text value the endpoint can emit, each labelled so a failure
// names the exact field rather than just "somewhere in the response".
function apiTexts(body) {
  const out = []
  for (const agent of body.data) {
    out.push([`${agent.id}.description`, agent.description])
    out.push([`${agent.id}.deterministicWhen`, agent.deterministicWhen])
    agent.triggers.forEach((value, i) => out.push([`${agent.id}.triggers[${i}]`, value]))
    for (const p of agent.executionPaths) {
      out.push([`${agent.id}/${p.id}.conditional`, p.conditional])
      out.push([`${agent.id}/${p.id}.deterministicWhen`, p.deterministicWhen])
    }
  }
  return out.filter(([, value]) => typeof value === 'string')
}

function everyKey(value, found = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) everyKey(item, found)
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      found.add(key)
      everyKey(child, found)
    }
  }
  return found
}

describe('agents routes: roster text carries no internal detail (L-1)', () => {
  it('no API-facing text matches the shape of a code reference', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const texts = apiTexts(body)
      assert.ok(texts.length >= 10, 'this check is worthless if the roster carries no text')

      for (const [field, value] of texts) {
        for (const [shape, label] of CODE_REFERENCE_SHAPES) {
          assert.equal(
            shape.test(value),
            false,
            `${field} exposes ${label}: ${JSON.stringify(value)}`,
          )
        }
      }
    })
  })

  it('the exact internal references the review found are absent from the response', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const serialised = JSON.stringify(body)
      for (const needle of KNOWN_INTERNAL_STRINGS) {
        assert.equal(serialised.includes(needle), false, `the response still contains ${needle}`)
      }
    })
  })

  it('the registry itself still holds those references: filtering is at the API boundary', () => {
    // If this ever fails the registry was edited for presentation, which is
    // exactly what the fix was required NOT to do.
    const llmPath = AGENT_REGISTRY.find((a) => a.id === 'triage').executionPaths.find(
      (p) => p.id === 'llm',
    )
    assert.ok(llmPath.conditional.includes('src/llm.js'))
    assert.ok(
      AGENT_REGISTRY.find((a) => a.id === 'escalation').description.includes(
        'AGENT_NAMES.escalation',
      ),
    )
    assert.ok(
      AGENT_REGISTRY.find((a) => a.id === 'insights').description.includes(
        'src/agents/insights.js',
      ),
    )
    assert.equal(Object.isFrozen(AGENT_REGISTRY), true)
    assert.ok(AGENT_REGISTRY.every((a) => Object.isFrozen(a)))
  })

  it('public descriptions survive redaction and stay meaningful', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const byId = new Map(body.data.map((agent) => [agent.id, agent]))

      // Nothing was withheld wholesale: the fallback is the fail-closed path,
      // not the normal one.
      for (const [field, value] of apiTexts(body)) {
        assert.notEqual(value, WITHHELD_DESCRIPTION, `${field} fell back instead of redacting`)
        assert.notEqual(value, WITHHELD_CONDITION, `${field} fell back instead of redacting`)
      }

      for (const agent of body.data) {
        assert.ok(
          agent.description.length >= 80,
          `${agent.id} lost its description: ${JSON.stringify(agent.description)}`,
        )
      }

      // The public meaning of each description is still there.
      assert.ok(byId.get('triage').description.includes('category'))
      assert.ok(byId.get('triage').description.includes('priority'))
      assert.ok(byId.get('routing').description.includes('officer'))
      assert.ok(byId.get('escalation').description.includes('timeline event'))
      assert.ok(byId.get('escalation').description.includes('idempotency'))
      assert.ok(byId.get('resolution').description.includes('draft'))
      assert.ok(byId.get('policy-gate').description.includes('human review'))
      assert.ok(byId.get('policy-gate').description.includes('ALLOW / REVIEW / BLOCK'))
      assert.ok(byId.get('insights').description.startsWith('PLANNED.'))

      // Text that never referenced code is passed through untouched, so the
      // redactor cannot be accused of quietly rewriting the roster.
      for (const id of ['triage', 'routing', 'resolution']) {
        assert.equal(
          byId.get(id).description,
          AGENT_REGISTRY.find((a) => a.id === id).description,
          `${id} has no code reference and must be forwarded verbatim`,
        )
      }
    })
  })

  it('determinism and conditional metadata keep their values and their meaning', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const byId = new Map(body.data.map((agent) => [agent.id, agent]))

      for (const entry of AGENT_REGISTRY) {
        const agent = byId.get(entry.id)
        assert.equal(agent.status, entry.status, `${entry.id}.status`)
        assert.equal(agent.mode, entry.mode, `${entry.id}.mode`)
        assert.equal(agent.externalIo, entry.externalIo, `${entry.id}.externalIo`)
        assert.equal(agent.deterministic, entry.deterministic, `${entry.id}.deterministic`)
        // A qualified claim must stay qualified: redaction may change the
        // wording of the condition, never whether there is one.
        assert.equal(
          agent.deterministicWhen === null,
          entry.deterministicWhen === null,
          `${entry.id}.deterministicWhen changed from qualified to unqualified or back`,
        )

        assert.equal(agent.executionPaths.length, entry.executionPaths.length)
        for (const [i, path] of entry.executionPaths.entries()) {
          const served = agent.executionPaths[i]
          assert.equal(served.id, path.id)
          assert.equal(served.mode, path.mode)
          assert.equal(served.externalIo, path.externalIo)
          assert.equal(served.default, path.default)
          assert.equal(served.deterministic, path.deterministic)
          assert.equal(served.conditional === null, path.conditional === null)
          assert.equal(served.deterministicWhen === null, path.deterministicWhen === null)
        }
      }

      // The two conditions that carry real meaning still carry it.
      const escalation = byId.get('escalation')
      assert.ok(escalation.deterministicWhen.includes('explicitly'))
      assert.ok(escalation.deterministicWhen.includes('wall clock'))
      assert.ok(escalation.executionPaths[0].deterministicWhen.includes('wall clock'))

      const llm = byId.get('triage').executionPaths.find((p) => p.id === 'llm')
      assert.ok(llm.conditional.includes('credentials'))
      assert.equal(llm.externalIo, true)
      assert.equal(llm.deterministic, false)
    })
  })

  it('no internal structural field appears anywhere in the roster payload', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      const keys = everyKey(body.data)
      for (const forbidden of ['module', 'entryPoint', 'invokedFrom', 'handler', 'code', 'fn']) {
        assert.equal(keys.has(forbidden), false, `the payload exposes the key ${forbidden}`)
      }
      assert.deepEqual(
        [...keys].sort(),
        [
          'conditional',
          'default',
          'description',
          'deterministic',
          'deterministicWhen',
          'executionPaths',
          'externalIo',
          'id',
          'mode',
          'name',
          'runs',
          'status',
          'triggers',
        ],
        'the roster key set is an allowlist and must change deliberately',
      )
    })
  })
})

// ===========================================================================
// GET /api/agents/runs - the ?limit clamp
// ===========================================================================

describe('agents routes: runs limit clamp', () => {
  const count = async (base, query) =>
    (await (await request(base, `/api/agents/runs${query}`, { token: admin.token })).json()).data.length

  it('defaults to 25', async () => {
    await withServer(async (base) => {
      assert.equal(await count(base, ''), 25)
    })
  })

  it('honours a valid limit', async () => {
    await withServer(async (base) => {
      assert.equal(await count(base, '?limit=5'), 5)
      assert.equal(await count(base, '?limit=1'), 1)
    })
  })

  it('clamps an oversized limit to 100 rather than rejecting it', async () => {
    await withServer(async (base) => {
      // Only 30 runs exist, so the clamp is observable as "all of them".
      assert.equal(await count(base, '?limit=100000'), 30)
      const res = await request(base, '/api/agents/runs?limit=100000', { token: admin.token })
      assert.equal(res.status, 200, 'an oversized limit must not 400')
    })
  })

  it('coerces zero, negative and non-numeric limits to a safe value', async () => {
    await withServer(async (base) => {
      // Number(0)||25 -> 25; Number('abc')||25 -> 25; max(1, -5) -> 1.
      assert.equal(await count(base, '?limit=0'), 25)
      assert.equal(await count(base, '?limit=abc'), 25)
      assert.equal(await count(base, '?limit='), 25)
      assert.equal(await count(base, '?limit=-5'), 1)
    })
  })

  it('never returns a negative or unbounded page', async () => {
    await withServer(async (base) => {
      for (const q of ['?limit=-1', '?limit=-99999', '?limit=NaN', '?limit=1e9']) {
        const n = await count(base, q)
        assert.ok(n >= 1 && n <= 30, `${q} produced ${n}`)
      }
    })
  })
})

// ===========================================================================
// POST /api/agents/sla-sweep - D1 observe-only, through the route
// ===========================================================================

describe('agents routes: sla-sweep', () => {
  it('the fixture is genuinely overdue and lookups are genuinely unloaded', () => {
    assert.equal(getLookups().ready, false, 'this suite must run with no official data loaded')
    assert.ok(Date.parse('2020-01-01T04:00:00.000Z') < Date.now(), 'the fixture must be past due')
  })

  it('escalates nothing while official policy data is unavailable (D1)', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/agents/sla-sweep', { token: admin.token, method: 'POST' })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.deepEqual(body.data.escalated, [], 'no escalation without trusted policy data')
      assert.equal(body.data.count, 0)
      assert.deepEqual(Object.keys(body.data).sort(), ['count', 'escalated'])
    })
  })

  it('leaves the overdue case completely untouched', async () => {
    const before = db.prepare('SELECT * FROM grievances WHERE id=?').get(OVERDUE)
    await withServer(async (base) => {
      await request(base, '/api/agents/sla-sweep', { token: admin.token, method: 'POST' })
    })
    const after = db.prepare('SELECT * FROM grievances WHERE id=?').get(OVERDUE)
    assert.equal(after.status, 'open', 'status must never be rewritten')
    assert.deepEqual(after, before, 'the row must be byte-identical')
  })

  it('is repeatable without accumulating timeline events', async () => {
    const before = db.prepare('SELECT COUNT(*) c FROM timeline_events').get().c
    await withServer(async (base) => {
      for (let i = 0; i < 3; i += 1) {
        const body = await (await request(base, '/api/agents/sla-sweep', {
          token: admin.token, method: 'POST',
        })).json()
        assert.equal(body.data.count, 0, `sweep ${i + 1} escalated something`)
      }
    })
    assert.equal(db.prepare('SELECT COUNT(*) c FROM timeline_events').get().c, before)
  })

  it('count always matches the length of escalated[]', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents/sla-sweep', {
        token: admin.token, method: 'POST',
      })).json()
      assert.equal(body.data.count, body.data.escalated.length)
    })
  })
})
