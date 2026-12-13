import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// /api/analytics - authorization and the live summary aggregates, with the
// derived escalation count as the focus.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-analyticsroutes-'))
const TEMP_DB = path.join(TEMP_ROOT, 'analytics-routes.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { analyticsRouter } = await import('../src/routes/analytics.js')
const { addTimelineEvent, createGrievance } = await import('../src/repository.js')
const { AGENT_NAMES, STATUS_VALUES, PRIORITY_VALUES } = await import('../src/constants.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---- the app, mounted as index.js:81 does ---------------------------------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/analytics', requireAuth, requireAdmin, analyticsRouter)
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

const get = (base, url, token) =>
  fetch(`${base}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

const summary = async (base) => (await (await get(base, '/api/analytics/summary', admin.token)).json()).data

function seed(id, over = {}) {
  createGrievance({
    id,
    userId: null,
    title: 'Case',
    description: 'Description',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: over.status ?? 'open',
    priority: over.priority ?? 'medium',
    channel: 'Web',
    createdAt: over.createdAt ?? NOW,
    updatedAt: over.updatedAt ?? NOW,
    slaHours: 48,
    dueAt: over.dueAt ?? FUTURE,
    sentiment: 'neutral',
    aiSummary: 's',
    aiConfidence: over.aiConfidence ?? 90,
    assignedAgent: over.assignedAgent ?? 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
  })
  return id
}

const escalate = (id, at = '2026-12-16T00:00:00.000Z') =>
  addTimelineEvent(id, {
    at, actor: AGENT_NAMES.escalation, action: 'Escalated to ward officer', note: 'SLA breached.', type: 'ai',
  })

// Fixture set, chosen so each count has a distinct expected value.
const OPEN_PLAIN = seed('GRV-AN-0001', { status: 'open' })
const OPEN_ESCALATED = seed('GRV-AN-0002', { status: 'open' })          // auto-escalated
const PROGRESS_ESCALATED = seed('GRV-AN-0003', { status: 'in-progress' }) // auto-escalated
// Seeded for their effect on the aggregates; their ids are never referenced.
seed('GRV-AN-0004', { status: 'escalated' })                              // legacy status
seed('GRV-AN-0005', {                                                     // auto-resolved
  status: 'resolved', assignedAgent: 'Resolution Agent',
  createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T02:00:00.000Z',
})
seed('GRV-AN-0006', { status: 'open', dueAt: '2020-01-01T00:00:00.000Z' }) // overdue

escalate(OPEN_ESCALATED)
escalate(PROGRESS_ESCALATED)

// ===========================================================================
// Authorization
// ===========================================================================

describe('analytics routes: authorization', () => {
  it('401 without a token', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/analytics/summary')).status, 401)
    })
  })

  it('401 with an unknown token', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/analytics/summary', 'not-a-session')).status, 401)
    })
  })

  it('403 for a signed-in citizen, and no figures leak in the error', async () => {
    await withServer(async (base) => {
      const res = await get(base, '/api/analytics/summary', citizen.token)
      assert.equal(res.status, 403)
      const raw = await res.text()
      for (const key of ['escalated', 'byStatus', 'avgAiConfidence', 'overdue']) {
        assert.ok(!raw.includes(key), `the error body leaked ${key}`)
      }
    })
  })

  it('200 for an admin', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/analytics/summary', admin.token)).status, 200)
    })
  })
})

// ===========================================================================
// The derived escalation count - the Step 10 fix, asserted over HTTP
// ===========================================================================

describe('analytics routes: escalation count', () => {
  it('counts escalated cases whose status is still open or in-progress', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      // Two auto-escalated (status open / in-progress) plus one legacy row.
      assert.equal(data.escalated, 3)
    })
  })

  it('the status breakdown is unchanged, proving status was never overwritten', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.equal(data.byStatus.open, 3, 'OPEN_PLAIN + OPEN_ESCALATED + OVERDUE')
      assert.equal(data.byStatus['in-progress'], 1)
      assert.equal(data.byStatus.resolved, 1)
      assert.equal(data.byStatus.escalated, 1, 'only the legacy row carries the status')
      assert.notEqual(data.escalated, data.byStatus.escalated,
        'the derived count must exceed the status count - that is the whole point')
    })
  })

  it('a newly escalated case raises the count without changing any status', async () => {
    const before = db.prepare('SELECT status FROM grievances WHERE id=?').get(OPEN_PLAIN).status
    await withServer(async (base) => {
      const start = (await summary(base)).escalated
      escalate(OPEN_PLAIN, '2026-12-17T00:00:00.000Z')
      const after = await summary(base)
      assert.equal(after.escalated, start + 1)
      assert.equal(after.byStatus.open, 3, 'the status breakdown must not shift')
    })
    assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(OPEN_PLAIN).status, before)
  })
})

// ===========================================================================
// The rest of the response contract
// ===========================================================================

describe('analytics routes: response contract', () => {
  it('returns exactly the documented keys', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.deepEqual(Object.keys(data).sort(), [
        'active', 'autoResolved', 'avgAiConfidence', 'avgResolutionHours', 'byPriority',
        'byStatus', 'escalated', 'overdue', 'resolved', 'total',
      ])
    })
  })

  it('total, active and resolved agree with the database', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      const rows = db.prepare('SELECT status FROM grievances').all()
      assert.equal(data.total, rows.length)
      assert.equal(data.resolved, rows.filter((r) => r.status === 'resolved').length)
      assert.equal(data.active, rows.length - data.resolved)
      assert.equal(data.active + data.resolved, data.total)
    })
  })

  it('byStatus and byPriority cover every declared value', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.deepEqual(Object.keys(data.byStatus).sort(), [...STATUS_VALUES].sort())
      assert.deepEqual(Object.keys(data.byPriority).sort(), [...PRIORITY_VALUES].sort())
      const statusTotal = Object.values(data.byStatus).reduce((a, b) => a + b, 0)
      assert.equal(statusTotal, data.total, 'every case lands in exactly one status bucket')
    })
  })

  it('overdue counts an active case past its due date', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.ok(data.overdue >= 1, `expected the overdue fixture to count, got ${data.overdue}`)
      assert.ok(data.overdue <= data.active, 'overdue can never exceed active')
    })
  })

  it('autoResolved counts only resolved cases closed by the Resolution Agent', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.equal(data.autoResolved, 1)
      assert.ok(data.autoResolved <= data.resolved)
    })
  })

  it('averages are finite numbers, not NaN', async () => {
    await withServer(async (base) => {
      const data = await summary(base)
      assert.ok(Number.isFinite(data.avgResolutionHours))
      assert.ok(Number.isFinite(data.avgAiConfidence))
      assert.equal(data.avgResolutionHours, 2, 'the single resolved case took two hours')
    })
  })

  it('exposes no citizen identity', async () => {
    await withServer(async (base) => {
      const raw = await (await get(base, '/api/analytics/summary', admin.token)).text()
      for (const probe of ['Test Citizen', 'Ward 1', 'GRV-AN-']) {
        assert.ok(!raw.includes(probe), `the aggregate leaked ${probe}`)
      }
    })
  })
})
