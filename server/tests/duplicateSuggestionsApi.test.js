import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Stage 2B-2 - GET /api/grievances/:id/duplicates, read-only and admin-only.
//
// Exercises the REAL router over HTTP behind the REAL requireAuth +
// requireAdmin, mounted exactly as index.js:79 mounts it. index.js itself is
// never imported and no production server is started; each test opens an
// ephemeral listener on port 0 and closes it, which is the established pattern
// in myRoutes/authRoutes/agentsRoutes.
//
// Temporary database only, guarded before the first DB-dependent import.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'dupapi' })

const { db } = await openDatabase()
const { requireAdmin, requireAuth, createSessionForUser, hashPassword } = await import(
  '../src/auth.js'
)
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { HttpError } = await import('../src/errors.js')
const { listReviewQueue } = await import('../src/repository.js')
const { recordDuplicateSuggestions } = await import('../src/data/duplicateSuggestions.js')
const { toCitizenGrievance } = await import('../src/citizen.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

// ---- the app, mounted exactly as index.js:79 does -------------------------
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

const get = (base, route, token) =>
  fetch(`${base}${route}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })

// ---- fixtures -------------------------------------------------------------

let userSeq = 0
function makeUser(role) {
  userSeq += 1
  const id = `USR-${role}-${userSeq}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(id, `${role} ${userSeq}`, `${role}${userSeq}@example.invalid`, hashPassword('x'), role, now, now)
  // createSessionForUser returns the token STRING, not a session object.
  return createSessionForUser(id)
}

const INSERT_GRIEVANCE = db.prepare(`
  INSERT INTO grievances (
    id, title, description, citizen, email, phone, category, department, location,
    status, priority, channel, created_at, updated_at, sla_hours, due_at, tags, category_id
  ) VALUES (?, ?, ?, ?, ?, ?, 'Road', 'Public Works', 'Ward 7', 'open', 'medium', 'Web', ?, ?, 48, ?, '[]', 'C001')
`)

const SECRET_TEXT = 'A large pothole has opened outside 14 Nehru Lane near the bus stop'
const AT = '2026-06-10T10:00:00.000Z'

function seedGrievance(id, over = {}) {
  const row = {
    title: 'Pothole report',
    description: SECRET_TEXT,
    citizen: 'Asha Patil',
    email: 'asha@example.invalid',
    phone: '+91 90000 00001',
    createdAt: AT,
    ...over,
  }
  INSERT_GRIEVANCE.run(
    id, row.title, row.description, row.citizen, row.email, row.phone,
    row.createdAt, row.createdAt, row.createdAt,
  )
  return id
}

function seedSuggestion(grievanceId, candidateId, over = {}) {
  return recordDuplicateSuggestions(db, {
    grievanceId,
    candidates: [{ id: candidateId, similarity: 0.82, sharedTerms: 7, relevance: 3.14, ...over }],
    categoryId: 'C001',
    at: AT,
  })
}

let adminToken
let citizenToken

beforeEach(() => {
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM timeline_events')
  db.exec('DELETE FROM audit_log')
  db.exec('DELETE FROM grievances')
  db.exec('DELETE FROM sessions')
  db.exec('DELETE FROM users')
  adminToken = makeUser('admin')
  citizenToken = makeUser('citizen')
})

// ---------------------------------------------------------------------------

describe('authorization is enforced server-side', () => {
  it('an unauthenticated request is refused', async () => {
    seedGrievance('GRV-A')
    await withServer(async (base) => {
      const response = await get(base, '/api/grievances/GRV-A/duplicates')
      assert.equal(response.status, 401)
      const body = await response.json()
      assert.ok(!('data' in body), 'no data may be returned to an anonymous caller')
    })
  })

  it('a bogus bearer token is refused', async () => {
    seedGrievance('GRV-A')
    await withServer(async (base) => {
      const response = await get(base, '/api/grievances/GRV-A/duplicates', 'not-a-real-token')
      assert.equal(response.status, 401)
    })
  })

  it('a CITIZEN is refused - 403, not an empty list', async () => {
    seedGrievance('GRV-A')
    seedGrievance('GRV-B', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-A', 'GRV-B')

    await withServer(async (base) => {
      const response = await get(base, '/api/grievances/GRV-A/duplicates', citizenToken)
      assert.equal(response.status, 403)
      const body = await response.json()
      assert.ok(!('data' in body))
      assert.ok(!JSON.stringify(body).includes('GRV-B'), 'not even a reference number leaks')
    })
  })

  it('an ADMIN succeeds', async () => {
    seedGrievance('GRV-A')
    await withServer(async (base) => {
      const response = await get(base, '/api/grievances/GRV-A/duplicates', adminToken)
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.deepEqual(body.data, [])
      assert.equal(body.meta.count, 0)
    })
  })

  it('there is no citizen-reachable equivalent of this route', async () => {
    // The router is mounted ONLY under the admin path in index.js. Mounting it
    // behind requireRole('citizen') - which is what /api/my uses - still gives
    // a citizen nothing, because requireAdmin is part of the admin mount.
    const source = fs.readFileSync(new URL('../src/routes/my.js', import.meta.url), 'utf8')
    assert.ok(!source.includes('duplicate'), '/api/my must not mention duplicates')
  })
})

describe('the response body', () => {
  it('an empty result is an empty array, not an error', async () => {
    seedGrievance('GRV-A')
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/GRV-A/duplicates', adminToken)).json()
      assert.deepEqual(body.data, [])
      assert.equal(body.meta.count, 0)
    })
  })

  it('an unknown grievance is 404', async () => {
    await withServer(async (base) => {
      const response = await get(base, '/api/grievances/GRV-NOPE/duplicates', adminToken)
      assert.equal(response.status, 404)
    })
  })

  it('multiple suggestions come back, each associated with the right pair', async () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD-1', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedGrievance('GRV-OLD-2', { createdAt: '2026-06-08T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD-1', { similarity: 0.9, sharedTerms: 9 })
    seedSuggestion('GRV-NEW', 'GRV-OLD-2', { similarity: 0.7, sharedTerms: 5 })

    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/GRV-NEW/duplicates', adminToken)).json()
      assert.equal(body.meta.count, 2)
      assert.deepEqual(
        body.data.map((row) => row.candidateId).sort(),
        ['GRV-OLD-1', 'GRV-OLD-2'],
      )
      for (const row of body.data) assert.equal(row.grievanceId, 'GRV-NEW')
      const byCandidate = new Map(body.data.map((row) => [row.candidateId, row]))
      assert.equal(byCandidate.get('GRV-OLD-1').similarity, 0.9)
      assert.equal(byCandidate.get('GRV-OLD-1').sharedTerms, 9)
      assert.equal(byCandidate.get('GRV-OLD-2').similarity, 0.7)
    })
  })

  it('the EARLIER complaint also sees the suggestion made against it', async () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD')

    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/GRV-OLD/duplicates', adminToken)).json()
      assert.equal(body.meta.count, 1)
      assert.equal(body.data[0].grievanceId, 'GRV-NEW', 'direction is preserved in the payload')
      assert.equal(body.data[0].candidateId, 'GRV-OLD')
    })
  })

  it('a suggestion for an unrelated case is not returned', async () => {
    seedGrievance('GRV-A')
    seedGrievance('GRV-B', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedGrievance('GRV-C')
    seedSuggestion('GRV-A', 'GRV-B')

    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/GRV-C/duplicates', adminToken)).json()
      assert.deepEqual(body.data, [])
    })
  })

  it('carries ONLY the approved fields - nothing else, and no relevance', async () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD')

    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/GRV-NEW/duplicates', adminToken)).json()
      assert.deepEqual(Object.keys(body.data[0]).sort(), [
        'candidateId',
        'categoryId',
        'createdAt',
        'grievanceId',
        'id',
        'sharedTerms',
        'similarity',
      ])
      assert.ok(
        !('relevance' in body.data[0]),
        'the internal BM25 artefact must not be published',
      )
    })
  })

  it('no complaint text, name, e-mail, phone or location appears anywhere', async () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD')

    await withServer(async (base) => {
      const raw = await (await get(base, '/api/grievances/GRV-NEW/duplicates', adminToken)).text()
      for (const secret of [
        'pothole',
        'Nehru Lane',
        'Asha Patil',
        'asha@example.invalid',
        '90000',
        'Ward 7',
        'Pothole report',
      ]) {
        assert.ok(!raw.includes(secret), `"${secret}" leaked into the response`)
      }
    })
  })
})

describe('failure handling', () => {
  it('an unreadable table returns a clean 503 without leaking SQL detail', async () => {
    seedGrievance('GRV-A')
    db.exec('ALTER TABLE duplicate_suggestions RENAME TO duplicate_suggestions_parked')
    try {
      await withServer(async (base) => {
        const response = await get(base, '/api/grievances/GRV-A/duplicates', adminToken)
        assert.equal(response.status, 503)
        const body = await response.json()
        assert.equal(body.error, 'Duplicate suggestions are currently unavailable.')
        const raw = JSON.stringify(body).toLowerCase()
        assert.ok(!raw.includes('sql'), 'no SQL text may reach the client')
        assert.ok(!raw.includes('no such table'), 'no schema detail may reach the client')
        assert.ok(!raw.includes('duplicate_suggestions'), 'not even the table name')
      })
    } finally {
      db.exec('ALTER TABLE duplicate_suggestions_parked RENAME TO duplicate_suggestions')
    }
  })

  it('the failure does not disturb the grievance itself', async () => {
    seedGrievance('GRV-A')
    db.exec('ALTER TABLE duplicate_suggestions RENAME TO duplicate_suggestions_parked')
    try {
      await withServer(async (base) => {
        await get(base, '/api/grievances/GRV-A/duplicates', adminToken)
        const response = await get(base, '/api/grievances/GRV-A', adminToken)
        assert.equal(response.status, 200)
        assert.equal((await response.json()).data.status, 'open')
      })
    } finally {
      db.exec('ALTER TABLE duplicate_suggestions_parked RENAME TO duplicate_suggestions')
    }
  })
})

describe('reading suggestions changes nothing', () => {
  it('status, timeline, audit, notifications and the review queue are untouched', async () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD')

    const before = {
      rows: db.prepare('SELECT * FROM grievances ORDER BY id').all().map((r) => ({ ...r })),
      timeline: db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n,
      audit: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
      notifications: db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n,
      queue: listReviewQueue().length,
      suggestions: db.prepare('SELECT COUNT(*) AS n FROM duplicate_suggestions').get().n,
    }

    await withServer(async (base) => {
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await get(base, '/api/grievances/GRV-NEW/duplicates', adminToken)).status, 200)
        assert.equal((await get(base, '/api/grievances/GRV-OLD/duplicates', adminToken)).status, 200)
      }
    })

    assert.deepEqual(
      db.prepare('SELECT * FROM grievances ORDER BY id').all().map((r) => ({ ...r })),
      before.rows,
      'not one grievance column may change',
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n, before.timeline)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, before.audit)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, before.notifications)
    assert.equal(listReviewQueue().length, before.queue)
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM duplicate_suggestions').get().n,
      before.suggestions,
      'reading must not create, delete or rewrite a suggestion',
    )
  })

  it('the citizen projection still carries nothing about duplicates', () => {
    seedGrievance('GRV-NEW')
    seedGrievance('GRV-OLD', { createdAt: '2026-06-09T10:00:00.000Z' })
    seedSuggestion('GRV-NEW', 'GRV-OLD')

    const row = db.prepare('SELECT * FROM grievances WHERE id = ?').get('GRV-NEW')
    const projected = toCitizenGrievance({
      ...row,
      id: row.id,
      timeline: [],
      tags: [],
    })
    const serialised = JSON.stringify(projected)
    assert.ok(!serialised.includes('GRV-OLD'), 'no candidate reference may reach a citizen')
    assert.ok(!/duplicate/i.test(serialised), 'no duplicate field may reach a citizen')
  })

  it('no write route for duplicates exists on the admin router', () => {
    const source = fs.readFileSync(new URL('../src/routes/grievances.js', import.meta.url), 'utf8')
    for (const verb of ['post', 'patch', 'put', 'delete']) {
      const pattern = new RegExp(`grievancesRouter\\.${verb}\\([^)]*duplicate`, 'i')
      assert.ok(!pattern.test(source), `a ${verb.toUpperCase()} duplicate route must not exist`)
    }
    // And the handler itself mutates nothing. Sliced from its own registration
    // to the next route so only executable code is examined - grepping the
    // surrounding prose would match the comment that explains the rule.
    const start = source.indexOf("grievancesRouter.get('/:id/duplicates'")
    assert.ok(start > 0, 'the duplicates route must exist')
    const next = source.indexOf('grievancesRouter.', start + 20)
    const handler = source.slice(start, next > 0 ? next : undefined)

    for (const mutation of [
      'updateGrievance',
      'addTimelineEvent',
      'createNotification',
      'notifyWithPolicy',
      'appendAudit',
      'recordAgentRun',
      'INSERT',
      'UPDATE',
      'DELETE',
    ]) {
      assert.ok(!handler.includes(mutation), `the handler must not call ${mutation}`)
    }
  })
})
