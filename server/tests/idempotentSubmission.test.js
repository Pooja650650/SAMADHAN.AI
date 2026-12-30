import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 05: a retry produces ONE grievance and ONE reference number.
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF:
//
//   "If the connection drops, keep the submission pending and retry when the
//    device reconnects. A retry must produce only one grievance and one
//    reference number."
//
// WHAT IS REAL HERE. Real HTTP requests against the real citizen router with
// the real guards, through the real intake pipeline, against a temporary
// database. The retry is a genuine second POST, not a simulated one.
//
// THE TWO HALVES THAT MATTER:
//
//   A KEY IS HONOURED ON THE CITIZEN PATH, where `user_id` is always present
//   and the partial unique index can therefore do its job.
//
//   A KEY IS REFUSED ON THE ADMIN PATH, because an admin-created grievance has
//   a NULL user_id and SQLite treats NULLs as distinct - so the index CANNOT
//   deduplicate there. Accepting the field and silently not deduplicating
//   would be worse than refusing it.
//
// Temporary database only. No server is started by the application itself.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'idempotent-submission' })
await openDatabase()

const { requireAuth, requireRole, requireAdmin, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, countGrievances, listGrievances } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

setLookups(
  buildLookupsFromRows({
    categories: [
      { category_id: 'C001', category: 'Road', subcategory: 'Pothole', responsible_department_id: 'D001', sensitive: false, identity_hiding: false, auto_resolution_allowed: true, sla_days: 5, default_priority: 'MEDIUM' },
      { category_id: 'C002', category: 'Water', subcategory: 'Pipeline', responsible_department_id: 'D002', sensitive: false, identity_hiding: false, auto_resolution_allowed: true, sla_days: 3, default_priority: 'MEDIUM' },
      { category_id: 'C003', category: 'Sanitation', subcategory: 'Garbage', responsible_department_id: 'D003', sensitive: false, identity_hiding: false, auto_resolution_allowed: true, sla_days: 4, default_priority: 'MEDIUM' },
    ],
    departments: [
      { department_id: 'D001', department_name: 'Public Works' },
      { department_id: 'D002', department_name: 'Water' },
      { department_id: 'D003', department_name: 'Sanitation' },
    ],
  }),
)
after(() => resetLookups())

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message,
      ...(error.details?.code ? { code: error.details.code } : {}),
    })
  })
  return app
}

const openServers = new Set()
async function withServer(fn) {
  const server = makeApp().listen(0, '127.0.0.1')
  openServers.add(server)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}
after(async () => {
  for (const server of openServers) await new Promise((resolve) => server.close(resolve))
})

const now = new Date().toISOString()
let seq = 0
function account(role) {
  seq += 1
  const user = createUser({
    id: `USR-idem-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `idem.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId: null,
    createdAt: now,
    updatedAt: now,
  })
  return { user, token: createSessionForUser(user.id) }
}

const post = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })

const complaint = (over = {}) => ({
  title: 'Pothole on the main road',
  description: 'A deep pothole has opened on the main road near the market.',
  location: 'Ward 7',
  priority: 'medium',
  ...over,
})

describe('extension 05: a retry creates exactly one grievance', () => {
  it('A REPEATED SUBMISSION RETURNS THE SAME REFERENCE NUMBER', async () => {
    const citizen = account('citizen')
    const before = countGrievances()

    await withServer(async (base) => {
      const first = await post(base, '/api/my/grievances', citizen.token,
        complaint({ clientSubmissionId: 'retry-001' }))
      assert.equal(first.status, 201, 'the first submission creates')
      const firstBody = await first.json()
      assert.ok(firstBody.data.id.startsWith('GRV-'))

      // The connection dropped; the device reconnects and sends it again.
      const second = await post(base, '/api/my/grievances', citizen.token,
        complaint({ clientSubmissionId: 'retry-001' }))
      assert.equal(second.status, 200, 'a replay is not a creation')
      const secondBody = await second.json()

      assert.equal(secondBody.data.id, firstBody.data.id, 'ONE reference number')
      assert.equal(secondBody.replayed, true, 'and it says so')
    })

    assert.equal(countGrievances(), before + 1, 'exactly ONE grievance exists')
  })

  it('THREE MORE RETRIES STILL CREATE NOTHING', async () => {
    const citizen = account('citizen')
    const before = countGrievances()
    await withServer(async (base) => {
      const ids = []
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const response = await post(base, '/api/my/grievances', citizen.token,
          complaint({ clientSubmissionId: 'retry-002' }))
        ids.push((await response.json()).data.id)
      }
      assert.equal(new Set(ids).size, 1, 'every attempt answered with the same ticket')
    })
    assert.equal(countGrievances(), before + 1)
  })

  it('CONCURRENT RETRIES RESOLVE TO ONE GRIEVANCE', async () => {
    // The race the pre-read cannot win on its own: both requests look, both
    // find nothing, one is refused by the unique index and must still answer
    // with the ticket the other created.
    const citizen = account('citizen')
    const before = countGrievances()
    await withServer(async (base) => {
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          post(base, '/api/my/grievances', citizen.token,
            complaint({ clientSubmissionId: 'retry-concurrent' })),
        ),
      )
      const bodies = await Promise.all(responses.map((r) => r.json()))
      const ids = bodies.map((b) => b.data?.id)
      assert.ok(ids.every((id) => typeof id === 'string'), `every reply carried a ticket: ${JSON.stringify(bodies)}`)
      assert.equal(new Set(ids).size, 1, 'all four answered with the SAME ticket')
    })
    assert.equal(countGrievances(), before + 1, 'exactly one grievance was created')
  })

  it('A DIFFERENT KEY IS A DIFFERENT COMPLAINT', async () => {
    const citizen = account('citizen')
    const before = countGrievances()
    await withServer(async (base) => {
      const a = await post(base, '/api/my/grievances', citizen.token, complaint({ clientSubmissionId: 'key-a' }))
      const b = await post(base, '/api/my/grievances', citizen.token, complaint({ clientSubmissionId: 'key-b' }))
      assert.equal(a.status, 201)
      assert.equal(b.status, 201)
      assert.notEqual((await a.json()).data.id, (await b.json()).data.id)
    })
    assert.equal(countGrievances(), before + 2)
  })

  it('TWO CITIZENS MAY USE THE SAME KEY WITHOUT COLLIDING', async () => {
    const one = account('citizen')
    const two = account('citizen')
    const before = countGrievances()
    await withServer(async (base) => {
      const a = await post(base, '/api/my/grievances', one.token, complaint({ clientSubmissionId: 'shared' }))
      const b = await post(base, '/api/my/grievances', two.token, complaint({ clientSubmissionId: 'shared' }))
      assert.equal(a.status, 201)
      assert.equal(b.status, 201, 'a key identifies a submission only with its account')
      assert.notEqual((await a.json()).data.id, (await b.json()).data.id)
    })
    assert.equal(countGrievances(), before + 2)
  })

  it('WITHOUT A KEY, BEHAVIOUR IS EXACTLY AS IT ALWAYS WAS', async () => {
    const citizen = account('citizen')
    const before = countGrievances()
    await withServer(async (base) => {
      const a = await post(base, '/api/my/grievances', citizen.token, complaint())
      const b = await post(base, '/api/my/grievances', citizen.token, complaint())
      assert.equal(a.status, 201)
      assert.equal(b.status, 201)
      const bodyA = await a.json()
      const bodyB = await b.json()
      assert.notEqual(bodyA.data.id, bodyB.data.id, 'two identical complaints, two tickets')
      assert.equal(bodyA.replayed, undefined, 'nothing claims a replay happened')
    })
    assert.equal(countGrievances(), before + 2)
  })

  it('a replayed reply carries the citizen projection, not an internal one', async () => {
    const citizen = account('citizen')
    await withServer(async (base) => {
      await post(base, '/api/my/grievances', citizen.token, complaint({ clientSubmissionId: 'shape' }))
      const replay = await post(base, '/api/my/grievances', citizen.token, complaint({ clientSubmissionId: 'shape' }))
      const text = await replay.text()
      for (const internal of ['policy_decision', 'policyDecision', 'client_submission_id', 'broadLocationTaluka']) {
        assert.equal(text.includes(internal), false, `a citizen must not see ${internal}`)
      }
    })
  })
})

describe('extension 05: the admin path refuses a submission key', () => {
  it('AN ADMIN CREATION CARRYING clientSubmissionId IS REFUSED', async () => {
    const admin = account('admin')
    const before = countGrievances()
    await withServer(async (base) => {
      const response = await post(base, '/api/grievances', admin.token, {
        title: 'Reported by phone',
        description: 'A citizen called the office about a pothole.',
        citizen: 'Walk-in Citizen',
        location: 'Ward 7',
        clientSubmissionId: 'admin-key',
      })
      assert.equal(response.status, 400)
      const body = await response.json()
      assert.equal(body.code, 'CLIENT_SUBMISSION_ID_NOT_ALLOWED')
    })
    assert.equal(countGrievances(), before, 'nothing was created')
  })

  it('an admin creation WITHOUT the field still works', async () => {
    const admin = account('admin')
    const before = countGrievances()
    await withServer(async (base) => {
      const response = await post(base, '/api/grievances', admin.token, {
        title: 'Reported by phone',
        description: 'A citizen called the office about a pothole.',
        citizen: 'Walk-in Citizen',
        location: 'Ward 7',
      })
      assert.equal(response.status, 201, 'the existing admin path is unchanged')
    })
    assert.equal(countGrievances(), before + 1)
  })

  it('EVEN AN EMPTY clientSubmissionId IS REFUSED, not silently ignored', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const response = await post(base, '/api/grievances', admin.token, {
        title: 'x', description: 'y', citizen: 'z', location: 'Ward 7',
        clientSubmissionId: '',
      })
      assert.equal(response.status, 400, 'presence of the field is what is refused')
    })
  })

  it('A CITIZEN CANNOT REACH THE ADMIN CREATION ROUTE AT ALL', async () => {
    const citizen = account('citizen')
    await withServer(async (base) => {
      const response = await post(base, '/api/grievances', citizen.token, {
        title: 'x', description: 'y', citizen: 'z', location: 'Ward 7',
      })
      assert.equal(response.status, 403, 'role separation is unchanged')
    })
  })
})

describe('extension 05: the stored key', () => {
  it('is written once and is not exposed in any listing', async () => {
    const citizen = account('citizen')
    await withServer(async (base) => {
      await post(base, '/api/my/grievances', citizen.token, complaint({ clientSubmissionId: 'stored-key' }))
    })
    // The admin projection is pinned at 30 keys and must not have grown.
    const rows = listGrievances()
    assert.ok(rows.length > 0)
    for (const row of rows) {
      assert.equal(Object.hasOwn(row, 'clientSubmissionId'), false, 'not in the API shape')
      assert.equal(Object.hasOwn(row, 'client_submission_id'), false)
    }
  })
})
