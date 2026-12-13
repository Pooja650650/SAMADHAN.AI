import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// /api/agents - authorization, the ?limit clamp, and the POST /sla-sweep
// action, which is the only state-changing route on this router.
//
// The sweep is exercised with NO official lookups loaded, which is the
// deployed default. That makes the D1 observe-only guarantee - no escalation
// without trusted policy data - observable through the HTTP surface rather
// than only inside the pipeline.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-agentsroutes-'))
const TEMP_DB = path.join(TEMP_ROOT, 'agents-routes.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { agentsRouter } = await import('../src/routes/agents.js')
const { createGrievance, recordAgentRun } = await import('../src/repository.js')
const { AGENT_NAMES } = await import('../src/constants.js')
const { getLookups } = await import('../src/data/lookupStore.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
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
  it('lists every declared agent with its real run count', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/agents', { token: admin.token })).json()
      assert.deepEqual(body.data.map((a) => a.id).sort(), Object.keys(AGENT_NAMES).sort())
      for (const agent of body.data) {
        assert.deepEqual(Object.keys(agent).sort(), ['id', 'name', 'runs'])
        assert.equal(agent.name, AGENT_NAMES[agent.id])
        assert.ok(Number.isInteger(agent.runs) && agent.runs >= 0)
      }
      const triage = body.data.find((a) => a.id === 'triage')
      assert.equal(triage.runs, 15, 'counts come from agent_runs, not a placeholder')
      const resolution = body.data.find((a) => a.id === 'resolution')
      assert.equal(resolution.runs, 0, 'an agent with no runs reports 0, never undefined')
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
