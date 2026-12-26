import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// /api/analytics - authorization and the live summary aggregates, with the
// derived escalation count as the focus.
//
// index.js is never imported. Temporary database only: createTemporaryDatabase
// establishes DATABASE_PATH, verifies the resolved path and registers the
// teardown before anything below is imported.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'analyticsroutes' })

const { db } = await openDatabase()
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { analyticsRouter } = await import('../src/routes/analytics.js')
const { addTimelineEvent, createGrievance, getGrievance } = await import('../src/repository.js')
const { AGENT_NAMES, STATUS_VALUES, PRIORITY_VALUES } = await import('../src/constants.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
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

// RESOLVED, AND ACTUALLY APPROVED BY AN OFFICER. The only case that should
// reach `autoResolved`. Note its assignedAgent is the default Triage Agent:
// the count must follow the decision, not the routing field.
const OFFICER_APPROVED = seed('GRV-AN-0007', {
  status: 'resolved',
  createdAt: '2026-12-13T00:00:00.000Z',
  updatedAt: '2026-12-13T02:00:00.000Z',
})
addTimelineEvent(OFFICER_APPROVED, {
  at: '2026-12-13T02:00:00.000Z',
  actor: 'Officer',
  action: 'Approved the proposed resolution',
  note: 'Approved by the department officer.',
  type: 'human',
})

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
      // Two: GRV-AN-0005 (routed to the Resolution Agent, never approved) and
      // GRV-AN-0007 (approved by an officer). Both are resolved; only one is
      // an officer-approved closure, which is the distinction autoResolved now
      // draws.
      assert.equal(data.byStatus.resolved, 2)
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

  it('AUTORESOLVED COUNTS THE APPROVAL, NOT THE ROUTING FIELD', async () => {
    // THIS ASSERTION USED TO PIN THE DEFECT. It counted
    // `assignedAgent === 'Resolution Agent'` and the dashboard labelled the
    // result "each one approved by an officer" - so GRV-AN-0005, which carries
    // that routing value and NO approval, was reported as officer-approved.
    // Measured on a real database where nobody had approved anything, the
    // admin screen still claimed three.
    //
    // Two resolved cases are seeded. Only GRV-AN-0007 was approved.
    await withServer(async (base) => {
      const data = await summary(base)
      assert.equal(data.resolved, 2, 'two resolved cases exist')
      assert.equal(data.autoResolved, 1, 'only the approved one counts')
      assert.ok(data.autoResolved <= data.resolved)
    })
  })

  it('a case merely ROUTED to the Resolution Agent is not counted', async () => {
    // GRV-AN-0005: status resolved, assignedAgent 'Resolution Agent', no
    // approval event anywhere. Under the old rule this alone made the count 1.
    await withServer(async (base) => {
      const data = await summary(base)
      const approved = getGrievance('GRV-AN-0005').timeline.filter(
        (event) => event.action === 'Approved the proposed resolution',
      )
      assert.equal(approved.length, 0, 'the fixture really has no approval')
      assert.equal(data.autoResolved, 1, 'and it is still not counted')
    })
  })

  it('and the approved case carries the event the count reads', () => {
    const events = getGrievance('GRV-AN-0007').timeline.filter(
      (event) => event.actor === 'Officer' && event.action === 'Approved the proposed resolution',
    )
    assert.equal(events.length, 1)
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
