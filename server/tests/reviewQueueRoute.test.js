import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// GET /api/grievances/review-queue - the "Needs Attention" queue.
//
// Temp database via DATABASE_PATH (guarded), the REAL requireAuth/requireAdmin
// and the REAL grievancesRouter, mounted exactly as index.js mounts them.
// index.js itself is never imported. Each app binds an ephemeral listener on
// 127.0.0.1 port 0, closed in a finally block.
//
// The fixtures below are the whole point: six grievances covering pending,
// discharged, stale history, a citizen reopen, a resolved case flagged after
// resolution, and a case that never demanded review at all.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-reviewq-'))
const TEMP_DB = path.join(TEMP_ROOT, 'review-queue.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { addTimelineEvent, appendAudit, createGrievance } = await import('../src/repository.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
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

const NOW = '2026-12-13T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'
const T = {
  t1: '2026-12-13T11:00:00.000Z',
  t2: '2026-12-13T12:00:00.000Z',
  t3: '2026-12-13T13:00:00.000Z',
}

function makeUser(role) {
  const id = `u-${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token, id, NOW, FUTURE,
  )
  return token
}

const adminToken = makeUser('admin')
const citizenToken = makeUser('citizen')

const get = (base, url, token) =>
  fetch(`${base}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

function seedGrievance(id, over = {}) {
  createGrievance({
    id,
    userId: null,
    title: over.title ?? 'Pothole near the clinic',
    description: 'The road outside House 14 is badly damaged.',
    citizen: 'Rekha Sharma',
    email: 'rekha.sharma@example.invalid',
    phone: '+91 98765 43210',
    category: over.category ?? 'Infrastructure',
    department: 'Public Works',
    location: 'House 14, Sector 7, Nanded',
    status: over.status ?? 'open',
    priority: over.priority ?? 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-15T10:00:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
  })
  return id
}

const audit = (grievanceId, at, over = {}) =>
  appendAudit(
    {
      actor: 'AI_SYSTEM',
      at,
      action: over.action ?? 'CLASSIFY',
      decision: over.decision ?? 'HUMAN_REVIEW',
      ruleId: over.ruleId ?? 'P4',
      requiresHumanReview: over.requiresHumanReview ?? true,
      anonymiseIdentity: over.anonymiseIdentity ?? false,
      agent: 'triage-agent',
      confidence: over.confidence ?? 72,
      categoryId: over.categoryId ?? 'C018',
    },
    { grievanceId },
  )

const officerEvent = (id, at, action = 'Internal note added') =>
  addTimelineEvent(id, { at, actor: 'Officer', action, note: 'n', type: 'human' })

const citizenEvent = (id, at) =>
  addTimelineEvent(id, { at, actor: 'Citizen', action: 'Case reopened by citizen', note: 'n', type: 'human' })

// ---- fixtures -------------------------------------------------------------

// 1. demand, nobody has acted -> PENDING
const PENDING = seedGrievance('GRV-RQ-0001')
audit(PENDING, T.t1)

// 2. demand then an officer note -> DISCHARGED
const DISCHARGED = seedGrievance('GRV-RQ-0002')
audit(DISCHARGED, T.t1)
officerEvent(DISCHARGED, T.t2)

// 3. ESCALATE demand, then a re-triage CLASSIFY with no demand -> STILL PENDING
const STALE = seedGrievance('GRV-RQ-0003')
audit(STALE, T.t1, { action: 'ESCALATE', ruleId: 'G8' })
audit(STALE, T.t2, { action: 'CLASSIFY', decision: 'ALLOW', ruleId: 'A1', requiresHumanReview: false })

// 4. demand then a CITIZEN reopen -> STILL PENDING
const CITIZEN_REOPEN = seedGrievance('GRV-RQ-0004')
audit(CITIZEN_REOPEN, T.t1)
citizenEvent(CITIZEN_REOPEN, T.t2)

// 5. officer resolved it, then a later demand -> PENDING, status stays resolved
const RESOLVED = seedGrievance('GRV-RQ-0005', { status: 'resolved' })
officerEvent(RESOLVED, T.t1, 'Status changed to Resolved')
audit(RESOLVED, T.t2)

// 6. no audit history at all -> never in the queue
const UNFLAGGED = seedGrievance('GRV-RQ-0006')

const queueOf = (body) => body.data.map((item) => item.id)

// ===========================================================================
// Authorization
// ===========================================================================

describe('reviewQueue: authorization', () => {
  it('401 without a token', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/grievances/review-queue')).status, 401)
    })
  })

  it('401 with an unknown token', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/grievances/review-queue', 'not-a-session')).status, 401)
    })
  })

  it('403 for a signed-in citizen', async () => {
    await withServer(async (base) => {
      const res = await get(base, '/api/grievances/review-queue', citizenToken)
      assert.equal(res.status, 403)
      assert.ok(!(await res.text()).includes('GRV-RQ-'), 'no case may leak in the refusal')
    })
  })

  it('200 for an admin', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/grievances/review-queue', adminToken)).status, 200)
    })
  })
})

// ===========================================================================
// Route ordering
// ===========================================================================

describe('reviewQueue: route is not shadowed by /:id', () => {
  it('returns the queue, not "Grievance not found"', async () => {
    // '/review-queue' is a single path segment, so a registration after
    // '/:id' would be captured as id='review-queue' and 404. This is the
    // regression guard for that ordering.
    await withServer(async (base) => {
      const res = await get(base, '/api/grievances/review-queue', adminToken)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.ok(Array.isArray(body.data), 'the queue must be an array, not a single grievance')
      assert.equal(body.data.find((item) => item.id === 'review-queue'), undefined)
    })
  })

  it('/:id still works for a real id and still 404s for an unknown one', async () => {
    await withServer(async (base) => {
      const ok = await get(base, `/api/grievances/${PENDING}`, adminToken)
      assert.equal(ok.status, 200)
      assert.equal((await ok.json()).data.id, PENDING)
      assert.equal((await get(base, '/api/grievances/GRV-NOPE', adminToken)).status, 404)
    })
  })
})

// ===========================================================================
// Derivation through the API
// ===========================================================================

describe('reviewQueue: which cases appear', () => {
  it('includes a case with an outstanding demand', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.ok(queueOf(body).includes(PENDING))
    })
  })

  it('excludes a case an officer has acted on since the demand', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.ok(!queueOf(body).includes(DISCHARGED))
    })
  })

  it('STALE HISTORY: a later no-demand re-triage does not clear an escalation', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.ok(queueOf(body).includes(STALE), 'an AI re-triage must not discharge human review')
      const entry = body.data.find((item) => item.id === STALE)
      assert.equal(entry.review.since, T.t1)
      assert.equal(entry.review.ruleId, 'G8')
    })
  })

  it('a citizen reopen does not discharge the demand', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.ok(queueOf(body).includes(CITIZEN_REOPEN))
    })
  })

  it('a resolved case with a later demand is included, with its real status', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      const entry = body.data.find((item) => item.id === RESOLVED)
      assert.ok(entry, 'resolution does not independently clear a demand')
      assert.equal(entry.status, 'resolved', 'the original status is shown, never rewritten')
      assert.equal(entry.review.since, T.t2)
    })
  })

  it('a case that never demanded review never appears', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.ok(!queueOf(body).includes(UNFLAGGED), 'the queue must not invent entries')
    })
  })

  it('each grievance appears at most once despite multiple audit rows', async () => {
    await withServer(async (base) => {
      const ids = queueOf(await (await get(base, '/api/grievances/review-queue', adminToken)).json())
      assert.equal(new Set(ids).size, ids.length, 'no duplicate rows from a multi-row history')
    })
  })

  it('the queue is exactly the four expected cases', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.deepEqual(queueOf(body).sort(), [PENDING, STALE, CITIZEN_REOPEN, RESOLVED].sort())
      assert.equal(body.meta.count, 4)
    })
  })
})

// ===========================================================================
// Response shape and privacy
// ===========================================================================

describe('reviewQueue: response shape', () => {
  it('carries meta.count matching the data length', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.equal(body.meta.count, body.data.length)
    })
  })

  it('every entry keeps the existing admin grievance projection', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      for (const entry of body.data) {
        for (const key of [
          'id', 'title', 'category', 'department', 'priority', 'status',
          'createdAt', 'updatedAt', 'escalated', 'escalatedAt', 'timeline',
        ]) {
          assert.ok(key in entry, `${key} must be present on ${entry.id}`)
        }
      }
    })
  })

  it('the review block exposes exactly the documented keys', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      for (const entry of body.data) {
        assert.deepEqual(Object.keys(entry.review).sort(), [
          'action', 'ambiguous', 'anonymiseIdentity', 'categoryId', 'confidence',
          'decision', 'lastOfficerActionAt', 'pending', 'ruleId', 'since',
        ])
        assert.equal(entry.review.pending, true, 'only pending cases are returned')
      }
    })
  })

  it('confidence stays on the 0-1 audit scale', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      const entry = body.data.find((item) => item.id === PENDING)
      assert.equal(entry.review.confidence, 0.72, 'internal 72 serialises to 0.72')
    })
  })

  it('exposes no traceId and no traceUrl', async () => {
    await withServer(async (base) => {
      const raw = await (await get(base, '/api/grievances/review-queue', adminToken)).text()
      assert.ok(!raw.includes('traceId'))
      assert.ok(!raw.includes('traceUrl'))
      assert.ok(!raw.includes('langfuse'))
    })
  })

  it('surfaces anonymiseIdentity as a flag without masking', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      for (const entry of body.data) {
        assert.equal(typeof entry.review.anonymiseIdentity, 'boolean')
      }
    })
  })
})

// ===========================================================================
// Safety
// ===========================================================================

describe('reviewQueue: safety', () => {
  it('reading the queue changes no grievance status and no reference', async () => {
    const before = db.prepare('SELECT id, status FROM grievances ORDER BY id').all()
    await withServer(async (base) => {
      await get(base, '/api/grievances/review-queue', adminToken)
    })
    const after_ = db.prepare('SELECT id, status FROM grievances ORDER BY id').all()
    assert.deepEqual(after_, before, 'the queue is read-only')
    assert.equal(after_.find((row) => row.id === RESOLVED).status, 'resolved')
  })

  it('reading the queue appends nothing to the audit log', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
    await withServer(async (base) => {
      await get(base, '/api/grievances/review-queue', adminToken)
      await get(base, '/api/grievances/review-queue', adminToken)
    })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, before)
  })

  it('reading the queue adds no timeline event', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n
    await withServer(async (base) => {
      await get(base, '/api/grievances/review-queue', adminToken)
    })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n, before)
  })

  it('is deterministic across repeated calls', async () => {
    await withServer(async (base) => {
      const a = queueOf(await (await get(base, '/api/grievances/review-queue', adminToken)).json())
      const b = queueOf(await (await get(base, '/api/grievances/review-queue', adminToken)).json())
      assert.deepEqual(a, b)
    })
  })

  it('no citizen-facing route exposes the queue', async () => {
    // /api/my is a different router and is not mounted on this app at all,
    // so the admin router is the only way in - and it refuses a citizen.
    await withServer(async (base) => {
      const res = await get(base, '/api/grievances/review-queue', citizenToken)
      assert.equal(res.status, 403)
    })
  })
})
