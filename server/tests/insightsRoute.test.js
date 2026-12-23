import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// M3-T2: the supervisor insight endpoints.
//
// Real router behind the REAL guards, mounted exactly as index.js mounts it.
// index.js itself is never imported and no production server starts.
// Temporary database only, guarded before the first DB-dependent import.
//
// THE PROPERTIES UNDER TEST
//
//   1. An officer sees ONLY their own department; an admin sees every one.
//      A citizen cannot reach the router at all.
//   2. NO COMPLAINT TEXT AND NO CITIZEN DATA leaves these endpoints. An
//      at-risk list is a view of other people's open cases, so the projection
//      is asserted field by field rather than trusted.
//   3. A department with too little history is REPORTED as unjudgeable rather
//      than being dropped from the response or shown as low risk.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'insights' })

const { db } = await openDatabase()
const { ROLES, requireAuth, requireRole } = await import('../src/auth.js')
const { insightsRouter } = await import('../src/routes/insights.js')
const { HttpError } = await import('../src/errors.js')
const { createGrievance } = await import('../src/repository.js')

const openServers = new Set()
after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/insights', requireAuth, requireRole('admin', 'officer'), insightsRouter)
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
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const NOW = '2026-01-05T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeUser(role, departmentId = null) {
  const id = `u-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at,department_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW, departmentId)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token, id, NOW, FUTURE,
  )
  return { id, token }
}

// ---- history fixture -------------------------------------------------------
db.exec(`CREATE TABLE IF NOT EXISTS grievance_history (
  grievance_id TEXT PRIMARY KEY, complaint_text TEXT, category_id TEXT, category TEXT,
  subcategory TEXT, department_id TEXT, broad_location_taluka TEXT, broad_location_locality TEXT,
  submission_date TEXT, resolution_date TEXT, status TEXT, resolution_text TEXT,
  citizen_feedback TEXT, priority TEXT, sla_days INTEGER, sensitive INTEGER NOT NULL DEFAULT 0,
  identity_hiding INTEGER NOT NULL DEFAULT 0, resolution_actor TEXT,
  ai_auto_closed INTEGER NOT NULL DEFAULT 0, data_origin TEXT,
  source_file TEXT NOT NULL, loaded_at TEXT NOT NULL)`)

let hseq = 0
function addHistory(departmentId, days, slaDays) {
  hseq += 1
  const submission = '2026-10-01'
  const resolution = new Date(Date.parse(submission) + days * 86_400_000).toISOString().slice(0, 10)
  db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, department_id, broad_location_taluka,
        submission_date, resolution_date, sla_days, sensitive, source_file, loaded_at)
     VALUES (?,?,?,?,?,?,?,?,0,'fixture.csv',?)`,
  ).run(`H-${hseq}`, 'past complaint text', 'C003', departmentId, 'Nanded', submission, resolution, slaDays, NOW)
}

// D002 is slow: median 9 days against a 3-day window.
for (const d of [8, 9, 9, 10, 11, 9, 12, 9]) addHistory('D002', d, 3)
// D001 copes comfortably.
for (const d of [1, 1, 1, 2, 2, 1]) addHistory('D001', d, 5)
// D007 has two rows only - below the floor.
addHistory('D007', 1, 5)
addHistory('D007', 2, 5)

// ---- open grievances -------------------------------------------------------
let gseq = 0
function makeOpenCase(departmentId, { dueAt = FUTURE, status = 'open', location = 'House 14, Sector 7, Nanded' } = {}) {
  gseq += 1
  const id = `GRV-2026-${7000 + gseq}`
  createGrievance({
    id,
    userId: null,
    title: 'Water pipeline leakage on the street',
    description: 'A SECRET DESCRIPTION that must never appear in an insight response.',
    citizen: 'Rekha Sharma',
    email: 'rekha.sharma@example.invalid',
    phone: '+91 98765 43210',
    category: 'Water Supply',
    department: 'Water Supply Department',
    location,
    status,
    priority: 'high',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 72,
    dueAt,
    tags: [],
    timeline: [],
  })
  db.prepare('UPDATE grievances SET department_id = ?, category_id = ? WHERE id = ?').run(
    departmentId, 'C003', id,
  )
  return id
}

const slowCase = makeOpenCase('D002')
const fastCase = makeOpenCase('D001')
const unknownCase = makeOpenCase('D007')

const get = (base, path, token) =>
  fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })

// ===========================================================================
// 1. authorization and scope
// ===========================================================================

describe('M3-T2: who may see departmental performance', () => {
  it('an admin sees every department', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const res = await get(base, '/api/insights/departments', admin.token)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.meta.scope, 'all')
      const ids = [...body.data.ranked, ...body.data.unknown].map((d) => d.departmentId)
      assert.ok(ids.includes('D001') && ids.includes('D002'))
    })
  })

  it('an officer sees ONLY their own department', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D002')
    await withServer(async (base) => {
      const res = await get(base, '/api/insights/departments', officer.token)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.meta.scope, 'D002')
      const ids = [...body.data.ranked, ...body.data.unknown].map((d) => d.departmentId)
      assert.deepEqual(ids, ['D002'], 'another department must not appear')
    })
  })

  it('an officer with no department is refused', async () => {
    const unassigned = makeUser(ROLES.OFFICER, null)
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/insights/departments', unassigned.token)).status, 403)
      assert.equal((await get(base, '/api/insights/at-risk', unassigned.token)).status, 403)
    })
  })

  it('a CITIZEN cannot reach the router at all', async () => {
    const citizen = makeUser(ROLES.CITIZEN, null)
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/insights/departments', citizen.token)).status, 403)
      assert.equal((await get(base, '/api/insights/at-risk', citizen.token)).status, 403)
    })
  })

  it('an anonymous caller is refused', async () => {
    await withServer(async (base) => {
      assert.equal((await fetch(`${base}/api/insights/departments`)).status, 401)
    })
  })
})

// ===========================================================================
// 2. the analysis itself
// ===========================================================================

describe('M3-T2: bottlenecks are ranked, and the unjudgeable are named', () => {
  it('the slow department is HIGH and carries its evidence', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/departments', admin.token)).json()
      const d002 = body.data.ranked.find((d) => d.departmentId === 'D002')
      assert.ok(d002, 'the slow department must be ranked')
      assert.equal(d002.level, 'HIGH')
      assert.equal(d002.slaDays, 3)
      assert.equal(d002.medianDays, 9)
      assert.equal(d002.sampleSize, 8)
      assert.equal(d002.breachRate, 1, 'every one of them missed its window')
    })
  })

  it('the coping department ranks below it', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/departments', admin.token)).json()
      const order = body.data.ranked.map((d) => d.departmentId)
      assert.ok(order.indexOf('D002') < order.indexOf('D001'))
      assert.equal(body.data.ranked.find((d) => d.departmentId === 'D001').level, 'LOW')
    })
  })

  it('A THIN-HISTORY DEPARTMENT IS REPORTED, NOT DROPPED AND NOT CALLED LOW', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/departments', admin.token)).json()
      assert.ok(
        !body.data.ranked.some((d) => d.departmentId === 'D007'),
        'it must not be ranked alongside judged departments',
      )
      const d007 = body.data.unknown.find((d) => d.departmentId === 'D007')
      assert.ok(d007, 'but it must still be visible')
      assert.equal(d007.level, 'INSUFFICIENT_DATA')
      assert.equal(d007.sampleSize, 2)
      assert.ok(body.meta.minSample >= 1, 'and the floor is stated')
    })
  })
})

describe('M3-T2: at-risk open cases', () => {
  it('a case in the slow department is listed BEFORE its deadline passes', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === slowCase)
      assert.ok(entry, 'the proactive case is the whole point of this endpoint')
      assert.equal(entry.risk.level, 'HIGH')
      assert.ok(entry.risk.hoursRemaining > 0, 'and it is not yet overdue')
      assert.equal(entry.risk.departmentMedianDays, 9)
    })
  })

  it('a case in a coping department carries NO breach risk of its own', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === fastCase)
      // It may still be listed - see the recurrence group below, which is a
      // SEPARATE ground - but its department is not the reason.
      if (entry) assert.equal(entry.risk.level, 'LOW')
    })
  })

  it('a case whose department cannot be judged is never listed FOR THAT REASON', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === unknownCase)
      if (entry) {
        assert.equal(entry.risk.level, 'INSUFFICIENT_DATA')
        assert.ok(
          entry.recurrence.level === 'HIGH' || entry.recurrence.level === 'ELEVATED',
          'if it is listed at all, recurrence must be why',
        )
      }
    })
  })

  it('an officer sees only their own department’s at-risk cases', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', officer.token)).json()
      assert.ok(!body.data.some((row) => row.id === slowCase), 'D002 is not theirs to see')
      assert.equal(body.meta.scope, 'D001')
    })
  })

  it('NO COMPLAINT TEXT OR CITIZEN DATA LEAVES THIS ENDPOINT', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const raw = await (await get(base, '/api/insights/at-risk', admin.token)).text()
      for (const probe of [
        'A SECRET DESCRIPTION',
        'Rekha Sharma',
        'rekha.sharma@example.invalid',
        '98765 43210',
        'House 14',
      ]) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })

  it('the projection carries exactly the agreed fields and no others', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === slowCase)
      assert.deepEqual(Object.keys(entry).sort(), [
        'createdAt', 'department', 'departmentId', 'dueAt', 'id', 'priority',
        'recurrence', 'risk', 'status', 'title',
      ])
      assert.equal(entry.location, undefined, 'the citizen’s address is not an insight')
    })
  })
})

// ===========================================================================
// 3. recurrence as a second, independent ground
// ===========================================================================

describe('M3-T2: recurrence is asked for every case, from the official place name', () => {
  it('a chronic local pattern is reported, with the OFFICIAL name resolved', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === slowCase)
      assert.ok(entry.recurrence, 'every listed case carries a recurrence answer')
      assert.equal(entry.recurrence.matchedOn, 'OFFICIAL_NAME')
      assert.equal(entry.recurrence.level, 'HIGH', '16 past C003 cases at Nanded is chronic')
      assert.equal(entry.recurrence.windowDays, 90)
    })
  })

  it('A CASE NAMING NO OFFICIAL PLACE IS NOT REPORTED AS HAVING NO REPEATS', async () => {
    // The whole point of the null-vs-zero distinction, at the HTTP boundary.
    const id = makeOpenCase('D001', { location: 'behind the big tree' })
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/at-risk', admin.token)).json()
      const entry = body.data.find((row) => row.id === id)
      // Not listed at all, because neither ground is serious - and crucially
      // it was NOT listed as LOW recurrence, which would claim the place was
      // checked and found clean.
      assert.equal(entry, undefined)
    })
  })

  it('the citizen’s own words never become the place name', async () => {
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const raw = await (await get(base, '/api/insights/at-risk', admin.token)).text()
      assert.ok(!raw.includes('House 14'), 'their address is not a district')
      assert.ok(!raw.includes('Sector 7'))
    })
  })
})
