import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// /api/my - ownership, citizen-safe projection and dashboard counts.
//
// Exercises the REAL router over HTTP behind the REAL requireAuth +
// requireRole('citizen'), mounted exactly as index.js mounts it. index.js
// itself is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-myroutes-'))
const TEMP_DB = path.join(TEMP_ROOT, 'my-routes.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireRole } = await import('../src/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { addTimelineEvent, createGrievance, createNotification } = await import('../src/repository.js')
const { AGENT_NAMES } = await import('../src/constants.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---- the app, mounted exactly as index.js:75 does --------------------------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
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

function makeUser(role, label) {
  const id = `u-${label}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, label, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare(
    'INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)',
  ).run(token, id, NOW, FUTURE)
  return { id, token }
}

const alice = makeUser('citizen', 'alice')
const bob = makeUser('citizen', 'bob')
const admin = makeUser('admin', 'admin')

const request = (base, url, { token, method = 'GET', body } = {}) =>
  fetch(`${base}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

// ---- fixtures --------------------------------------------------------------
// Distinct PII per owner, so a leak is attributable.
function seed(id, userId, over = {}) {
  createGrievance({
    id,
    userId,
    title: over.title ?? 'Streetlight outage on the main road',
    description: over.description ?? 'The pole outside is faulty.',
    citizen: over.citizen ?? 'Alice Example',
    email: over.email ?? 'alice@example.invalid',
    phone: over.phone ?? '+91 90000 00001',
    category: 'Infrastructure',
    department: 'Public Works',
    location: over.location ?? 'House 14, Sector 7, Nanded',
    status: over.status ?? 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-15T10:30:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'Internal AI summary that a citizen must never see.',
    aiConfidence: 93,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Officer Mehta',
    tags: [],
    timeline: [],
  })
  return id
}

// Alice: one plain open, one auto-escalated (status stays open), one resolved.
const A_PLAIN = seed('GRV-MY-A001', alice.id)
const A_ESCALATED = seed('GRV-MY-A002', alice.id)
const A_RESOLVED = seed('GRV-MY-A003', alice.id, { status: 'resolved' })
// Alice: a legacy row whose status really is 'escalated'.
const A_LEGACY = seed('GRV-MY-A004', alice.id, { status: 'escalated' })

// Bob's complaint, with PII that must never appear in any of Alice's responses.
const B_SECRET = seed('GRV-MY-B001', bob.id, {
  title: 'Bob private harassment report',
  description: 'Bob confidential description text',
  citizen: 'Bob Secret',
  email: 'bob.secret@example.invalid',
  phone: '+91 99999 88888',
  location: 'Bob House 99, Plot 404',
})

// An orphan grievance owned by nobody.
const ORPHAN = seed('GRV-MY-ORPH', null)

// The auto-escalation trace: status is deliberately NOT changed.
addTimelineEvent(A_ESCALATED, {
  at: '2026-12-16T00:00:00.000Z',
  actor: AGENT_NAMES.escalation,
  action: 'Escalated to ward officer',
  note: 'SLA breached.',
  type: 'ai',
})
// An internal AI note that must not reach the citizen timeline.
addTimelineEvent(A_PLAIN, {
  at: NOW,
  actor: 'Triage Agent',
  action: 'Internal classification note',
  note: 'INTERNAL-AI-ONLY',
  type: 'ai',
})

createNotification({
  userId: alice.id,
  grievanceId: A_PLAIN,
  title: 'Complaint registered',
  message: 'Registered.',
  type: 'submitted',
  createdAt: NOW,
})

// ===========================================================================
// Authorization at the mount
// ===========================================================================

describe('my routes: authorization', () => {
  it('401 without a token', async () => {
    await withServer(async (base) => {
      for (const url of ['/api/my/summary', '/api/my/grievances', `/api/my/grievances/${A_PLAIN}`]) {
        assert.equal((await request(base, url)).status, 401, url)
      }
    })
  })

  it('401 with an unknown token', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/my/summary', { token: 'not-a-session' })
      assert.equal(res.status, 401)
    })
  })

  it('403 for an admin - /api/my is citizen-only', async () => {
    await withServer(async (base) => {
      for (const url of ['/api/my/summary', '/api/my/grievances']) {
        assert.equal((await request(base, url, { token: admin.token })).status, 403, url)
      }
    })
  })

  it('401 once the session has expired', async () => {
    const expired = crypto.randomUUID()
    db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
      expired, alice.id, '2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z',
    )
    await withServer(async (base) => {
      const res = await request(base, '/api/my/summary', { token: expired })
      assert.equal(res.status, 401)
    })
  })
})

// ===========================================================================
// Ownership
// ===========================================================================

describe('my routes: ownership', () => {
  it('a citizen sees only their own complaints in the list', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/my/grievances', { token: alice.token })).json()
      const ids = body.data.map((g) => g.id).sort()
      assert.deepEqual(ids, [A_PLAIN, A_ESCALATED, A_RESOLVED, A_LEGACY].sort())
      assert.equal(body.total, 4)
      assert.ok(!ids.includes(B_SECRET), "Bob's complaint must not appear")
      assert.ok(!ids.includes(ORPHAN), 'an unowned complaint must not appear')
    })
  })

  it("404 - not 403 - when reading another citizen's complaint by id", async () => {
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${B_SECRET}`, { token: alice.token })
      assert.equal(res.status, 404, 'must not be 403: that would confirm the ticket exists')
      const body = await res.json()
      assert.equal(body.error, 'Complaint not found.')
    })
  })

  it('an unknown id and a foreign id are indistinguishable', async () => {
    await withServer(async (base) => {
      const foreign = await request(base, `/api/my/grievances/${B_SECRET}`, { token: alice.token })
      const missing = await request(base, '/api/my/grievances/GRV-DOES-NOT-EXIST', { token: alice.token })
      assert.equal(foreign.status, missing.status)
      assert.deepEqual(await foreign.json(), await missing.json(), 'no enumeration oracle')
    })
  })

  it('an unowned (null userId) complaint is not readable by a citizen', async () => {
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${ORPHAN}`, { token: alice.token })
      assert.equal(res.status, 404)
    })
  })

  it("404 when reopening another citizen's complaint, and nothing is written", async () => {
    const before = db.prepare('SELECT status FROM grievances WHERE id=?').get(B_SECRET).status
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${B_SECRET}/reopen`, {
        token: alice.token, method: 'POST', body: { reason: 'let me in' },
      })
      assert.equal(res.status, 404)
    })
    assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(B_SECRET).status, before)
  })

  it("no part of Bob's record leaks into any of Alice's responses", async () => {
    await withServer(async (base) => {
      const raw = [
        await (await request(base, '/api/my/summary', { token: alice.token })).text(),
        await (await request(base, '/api/my/grievances', { token: alice.token })).text(),
        await (await request(base, `/api/my/grievances/${A_PLAIN}`, { token: alice.token })).text(),
        await (await request(base, `/api/my/grievances/${B_SECRET}`, { token: alice.token })).text(),
      ].join('\n')
      for (const probe of ['Bob Secret', 'bob.secret@example.invalid', '99999 88888',
        'Bob House 99', 'Plot 404', 'Bob confidential', 'Bob private harassment']) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })
})

// ===========================================================================
// Citizen projection - admin-only fields must be absent over HTTP
// ===========================================================================

describe('my routes: citizen projection', () => {
  const ADMIN_ONLY = [
    'categoryId', 'slaDays', 'policyDecision', 'policyReason',
    'assignedTo', 'assignedAgent', 'aiConfidence', 'aiSummary', 'sentiment',
    'citizen', 'email', 'phone', 'location', 'userId', 'slaHours', 'tags',
  ]

  it('the detail response carries no admin-only field', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, `/api/my/grievances/${A_PLAIN}`, { token: alice.token })).json()
      for (const key of ADMIN_ONLY) {
        assert.equal(body.data[key], undefined, `${key} must not reach a citizen`)
      }
      assert.deepEqual(Object.keys(body.data).sort(), [
        'adminResponse', 'category', 'channel', 'createdAt', 'department', 'description',
        'dueAt', 'escalated', 'escalatedAt', 'id', 'priority', 'resolutionDetails',
        'status', 'timeline', 'title', 'updatedAt',
      ])
    })
  })

  it('the list response carries no admin-only field on any row', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/my/grievances', { token: alice.token })).json()
      for (const row of body.data) {
        for (const key of ADMIN_ONLY) assert.equal(row[key], undefined, `${key} on ${row.id}`)
      }
    })
  })

  it('internal AI timeline notes are filtered out', async () => {
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${A_PLAIN}`, { token: alice.token })
      const raw = await res.text()
      assert.ok(!raw.includes('INTERNAL-AI-ONLY'), 'an internal AI note leaked')
      assert.ok(!raw.includes('Internal classification note'))
      assert.ok(!raw.includes('Internal AI summary'))
    })
  })

  it('the summary recent[] rows are the 9-key citizen summary', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/my/summary', { token: alice.token })).json()
      for (const row of body.data.recent) {
        assert.deepEqual(Object.keys(row).sort(), [
          'category', 'createdAt', 'department', 'escalated', 'id', 'priority',
          'status', 'title', 'updatedAt',
        ])
      }
    })
  })
})

// ===========================================================================
// Summary counts and the derived escalation indicator
// ===========================================================================

describe('my routes: summary counts', () => {
  it('counts the derived escalation, including a case still marked open', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/my/summary', { token: alice.token })).json()
      const d = body.data
      assert.equal(d.total, 4, "only Alice's complaints are counted")
      assert.equal(d.pending, 2, 'A001 open + A002 open (escalated but still open)')
      assert.equal(d.resolved, 1)
      assert.equal(d.inProgress, 0)
      // A002 (auto-escalated, status open) AND A004 (legacy status escalated).
      assert.equal(d.escalated, 2, 'the status column alone would have reported 1')
    })
  })

  it('the auto-escalated complaint keeps status open while reporting escalated', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, `/api/my/grievances/${A_ESCALATED}`, { token: alice.token })).json()
      assert.equal(body.data.status, 'open', 'status must not be overwritten')
      assert.equal(body.data.escalated, true)
      assert.equal(body.data.escalatedAt, '2026-12-16T00:00:00.000Z')
    })
  })

  it('a never-escalated complaint reports false, not undefined', async () => {
    await withServer(async (base) => {
      const body = await (await request(base, `/api/my/grievances/${A_PLAIN}`, { token: alice.token })).json()
      assert.equal(body.data.escalated, false)
      assert.equal(body.data.escalatedAt, null)
    })
  })

  it("another citizen's counts are independent", async () => {
    await withServer(async (base) => {
      const body = await (await request(base, '/api/my/summary', { token: bob.token })).json()
      assert.equal(body.data.total, 1)
      assert.equal(body.data.escalated, 0)
    })
  })
})

// ===========================================================================
// Reopen - behaviour preserved
// ===========================================================================

// ===========================================================================
// ?status= filtering, and the derived escalation case in particular.
//
// Automatic escalation preserves the real status (D3), so filtering the status
// column alone missed every automatically escalated complaint while the
// dashboard banner reported it. These assert the API now agrees with the UI.
// ===========================================================================

describe('my routes: status filter', () => {
  const ids = async (base, query, token = alice.token) => {
    const res = await request(base, `/api/my/grievances${query}`, { token })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.total, body.data.length, 'total must match the returned rows')
    return body.data.map((g) => g.id)
  }

  it('status=escalated finds an auto-escalated complaint still marked open', async () => {
    await withServer(async (base) => {
      const found = await ids(base, '?status=escalated')
      assert.ok(found.includes(A_ESCALATED), 'the auto-escalated open case must appear')
      assert.equal(
        db.prepare('SELECT status FROM grievances WHERE id=?').get(A_ESCALATED).status,
        'open',
        'and its stored status really is still open',
      )
    })
  })

  it('status=escalated finds an auto-escalated complaint marked in-progress', async () => {
    const id = seed('GRV-MY-A005', alice.id, { status: 'in-progress' })
    addTimelineEvent(id, {
      at: '2026-12-18T00:00:00.000Z',
      actor: AGENT_NAMES.escalation,
      action: 'Escalated to ward officer',
      note: 'SLA breached.',
      type: 'ai',
    })
    await withServer(async (base) => {
      assert.ok((await ids(base, '?status=escalated')).includes(id))
      assert.equal(
        db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status,
        'in-progress',
        'status must not have been rewritten',
      )
    })
  })

  it('status=escalated still finds a legacy row whose status really is escalated', async () => {
    await withServer(async (base) => {
      assert.ok((await ids(base, '?status=escalated')).includes(A_LEGACY))
    })
  })

  it('status=escalated excludes complaints that were never escalated', async () => {
    await withServer(async (base) => {
      const found = await ids(base, '?status=escalated')
      assert.ok(!found.includes(A_PLAIN), 'a plain open case must not appear')
      assert.ok(!found.includes(A_RESOLVED), 'a resolved case must not appear')
    })
  })

  it('the other status filters are unchanged and stay status-column based', async () => {
    await withServer(async (base) => {
      const open = await ids(base, '?status=open')
      // A_ESCALATED genuinely IS open, so it correctly appears here too.
      assert.ok(open.includes(A_PLAIN) && open.includes(A_ESCALATED))
      assert.ok(!open.includes(A_RESOLVED) && !open.includes(A_LEGACY))

      assert.deepEqual(await ids(base, '?status=resolved'), [A_RESOLVED])

      const inProgress = await ids(base, '?status=in-progress')
      for (const id of inProgress) {
        assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status, 'in-progress')
      }
      assert.deepEqual(await ids(base, '?status=nonsense'), [], 'an unknown status matches nothing')
    })
  })

  it('ownership still holds: the filter cannot widen the result set', async () => {
    await withServer(async (base) => {
      const all = await ids(base, '')
      for (const query of ['?status=escalated', '?status=open', '?status=resolved']) {
        const filtered = await ids(base, query)
        for (const id of filtered) {
          assert.ok(all.includes(id), `${query} returned ${id}, which is outside Alice's own rows`)
        }
      }
      // Bob's escalated view must not contain any of Alice's complaints.
      const bobEscalated = await ids(base, '?status=escalated', bob.token)
      for (const id of bobEscalated) assert.ok(!all.includes(id))
    })
  })

  it("another citizen's escalated complaint never appears", async () => {
    addTimelineEvent(B_SECRET, {
      at: '2026-12-19T00:00:00.000Z',
      actor: AGENT_NAMES.escalation,
      action: 'Escalated to ward officer',
      note: 'SLA breached.',
      type: 'ai',
    })
    await withServer(async (base) => {
      const alices = await ids(base, '?status=escalated')
      assert.ok(!alices.includes(B_SECRET), "Bob's escalated complaint leaked into Alice's filter")

      const bobs = await ids(base, '?status=escalated', bob.token)
      assert.deepEqual(bobs, [B_SECRET], 'Bob sees exactly his own')
    })
  })

  it('ordering is preserved: newest first, same as the unfiltered list', async () => {
    await withServer(async (base) => {
      const escalated = await ids(base, '?status=escalated')
      const all = await ids(base, '')
      const expectedOrder = all.filter((id) => escalated.includes(id))
      assert.deepEqual(escalated, expectedOrder, 'the filter must not reorder rows')

      const res = await request(base, '/api/my/grievances?status=escalated', { token: alice.token })
      const rows = (await res.json()).data
      const times = rows.map((r) => Date.parse(r.createdAt))
      assert.deepEqual(times, [...times].sort((a, b) => b - a), 'created_at DESC must hold')
    })
  })

  it('the response contract and citizen projection are unchanged', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/my/grievances?status=escalated', { token: alice.token })
      const body = await res.json()
      assert.deepEqual(Object.keys(body).sort(), ['data', 'total'])
      for (const row of body.data) {
        assert.equal(row.escalated, true, 'every returned row is genuinely escalated')
        for (const key of ['email', 'phone', 'citizen', 'location', 'userId',
          'categoryId', 'policyDecision', 'aiConfidence', 'assignedTo']) {
          assert.equal(row[key], undefined, `${key} must not reach a citizen`)
        }
      }
    })
  })

  it('no stored status was changed by any filtered read', async () => {
    const before = db.prepare('SELECT id, status FROM grievances ORDER BY id').all()
    await withServer(async (base) => {
      for (const q of ['', '?status=escalated', '?status=open', '?status=in-progress',
        '?status=resolved', '?priority=medium', '?status=escalated&priority=medium']) {
        await request(base, `/api/my/grievances${q}`, { token: alice.token })
      }
    })
    assert.deepEqual(
      db.prepare('SELECT id, status FROM grievances ORDER BY id').all(),
      before,
      'reading must never write a status',
    )
  })

  it('combines with the priority filter without losing either condition', async () => {
    await withServer(async (base) => {
      const both = await ids(base, '?status=escalated&priority=medium')
      const escalated = await ids(base, '?status=escalated')
      for (const id of both) {
        assert.ok(escalated.includes(id), `${id} is not escalated`)
        assert.equal(db.prepare('SELECT priority FROM grievances WHERE id=?').get(id).priority, 'medium')
      }
      assert.deepEqual(await ids(base, '?status=escalated&priority=critical'), [],
        'a non-matching priority must narrow to nothing')
    })
  })
})

describe('my routes: reopen', () => {
  it('400 when the complaint is not resolved', async () => {
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${A_PLAIN}/reopen`, {
        token: alice.token, method: 'POST', body: { reason: 'still broken' },
      })
      assert.equal(res.status, 400)
    })
  })

  it('reopens the citizen\'s own resolved complaint', async () => {
    await withServer(async (base) => {
      const res = await request(base, `/api/my/grievances/${A_RESOLVED}/reopen`, {
        token: alice.token, method: 'POST', body: { reason: 'not actually fixed' },
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.data.status, 'open')
      assert.equal(db.prepare('SELECT status FROM grievances WHERE id=?').get(A_RESOLVED).status, 'open')
    })
  })
})
