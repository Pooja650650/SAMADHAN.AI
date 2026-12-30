import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 06 END TO END: GET /api/insights/hotspots
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF:
//
//   "Compare several reports of one leak with separate leaks months apart.
//    Show why only the second pattern suggests a recurring problem."
//
// Both halves are loaded into a real grievance_history table here, each with
// its own locality, and the route is asked once. One appears as a hotspot
// with a proposal; the other does not appear at all.
//
// WHAT IS REAL: a temporary database, real history rows, the real router
// behind the real role guards, real HTTP. Nothing is stubbed except the
// official category lookups.
// ---------------------------------------------------------------------------

// THE HANDLE COMES FROM THE HARNESS, NOT FROM src/db.js.
//
// tests/testArchitecture.js forbids a suite importing the application's own
// database module: doing so is how a test ends up opening, or worse writing
// to, the real file. createTemporaryDatabase hands back the handle it opened
// against a temporary directory, which is the only handle this suite touches.
const { openDatabase } = await createTemporaryDatabase({ label: 'hotspots' })
const { db } = await openDatabase()

const { requireAuth, requireRole, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { insightsRouter } = await import('../src/routes/insights.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { PATTERN_KINDS, RECURRING_EPISODES } = await import('../src/policy/recurrencePattern.js')

setLookups(
  buildLookupsFromRows({
    categories: [
      {
        category_id: 'C002',
        category: 'Water',
        subcategory: 'Pipeline leakage',
        responsible_department_id: 'D002',
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 3,
        default_priority: 'MEDIUM',
      },
      {
        category_id: 'C001',
        category: 'Road',
        subcategory: 'Pothole',
        responsible_department_id: 'D001',
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 5,
        default_priority: 'MEDIUM',
      },
    ],
    departments: [
      { department_id: 'D001', department_name: 'Public Works' },
      { department_id: 'D002', department_name: 'Water' },
    ],
  }),
)
after(() => resetLookups())

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  // The REAL mount from index.js: admin and officer, never a citizen.
  app.use('/api/insights', requireAuth, requireRole('admin', 'officer'), insightsRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({ error: error.message })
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

const NOW = '2026-06-01T09:00:00.000Z'
let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-hot-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `hot.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: NOW,
    updatedAt: NOW,
  })
  return { user, token: createSessionForUser(user.id) }
}

/**
 * One row in the official history.
 *
 * `complaintText` is deliberately given something identifying, so the leak
 * assertions below are testing a real exclusion rather than an empty column.
 */
let historySeq = 0
function history({ categoryId, taluka, submitted, resolved = null, sensitive = 0 }) {
  historySeq += 1
  const id = `HIS-${historySeq}`
  db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, category, subcategory, department_id,
        broad_location_taluka, broad_location_locality, submission_date, resolution_date,
        status, resolution_text, citizen_feedback, priority, sla_days, sensitive,
        identity_hiding, resolution_actor, ai_auto_closed, data_origin, source_file, loaded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'TEST', 'test.csv', ?)`,
  ).run(
    id,
    'Water leaking outside Mrs Kulkarni house, phone 9999999999',
    categoryId,
    'Water',
    'Pipeline leakage',
    'D002',
    taluka,
    null,
    submitted,
    resolved,
    resolved ? 'resolved' : 'open',
    resolved ? 'pipe replaced by R Sharma' : null,
    'very bad service',
    'MEDIUM',
    3,
    sensitive,
    'OFFICER',
    NOW,
  )
  return id
}

let caseSeq = 0
function openCase({ categoryId = 'C002', departmentId = 'D002', location }) {
  caseSeq += 1
  const id = `GRV-HOT-${caseSeq}`
  createGrievance({
    id,
    userId: null,
    title: 'Water leak reported again',
    description: 'There is water on the road again near the junction.',
    citizen: 'Reporter',
    email: null,
    phone: null,
    category: 'Water',
    department: 'Water',
    departmentId,
    location,
    status: 'open',
    priority: 'medium',
    channel: 'web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 72,
    dueAt: '2026-06-04T09:00:00.000Z',
    sentiment: null,
    aiSummary: null,
    aiConfidence: null,
    assignedAgent: null,
    assignedTo: null,
    tags: [],
    categoryId,
  })
  return id
}

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })

// ---------------------------------------------------------------------------
// THE FIXTURE. Two localities, same category, SAME NUMBER OF REPORTS.
//
//   nanded   - three separate leaks, each repaired before the next appeared
//   latur    - three reports of one leak nobody has fixed
//
// The old count cannot tell these apart. That is the point of the comparison.
// ---------------------------------------------------------------------------

// Nanded: the problem keeps coming back after repairs.
history({ categoryId: 'C002', taluka: 'Nanded', submitted: '2025-01-10', resolved: '2025-01-20' })
history({ categoryId: 'C002', taluka: 'Nanded', submitted: '2025-06-14', resolved: '2025-06-25' })
history({ categoryId: 'C002', taluka: 'Nanded', submitted: '2025-11-02', resolved: '2025-11-15' })

// Latur: one leak, three neighbours, still open.
history({ categoryId: 'C002', taluka: 'Latur', submitted: '2026-05-02' })
history({ categoryId: 'C002', taluka: 'Latur', submitted: '2026-05-04' })
history({ categoryId: 'C002', taluka: 'Latur', submitted: '2026-05-06' })

// The open cases that make each locality worth asking about. A hotspot is
// only reported where there is a live case to act on.
openCase({ location: 'Nanded' })
openCase({ location: 'Latur' })

// ===========================================================================
// 1. THE DEMO CHECK
// ===========================================================================

describe('1. DEMO CHECK: only the returning problem is a hotspot', () => {
  it('LISTS NANDED AND NOT LATUR, FROM THE SAME NUMBER OF REPORTS', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const response = await get(base, '/api/insights/hotspots', admin.token)
      assert.equal(response.status, 200)
      const { data, meta } = await response.json()

      assert.equal(meta.historyAvailable, true)
      const places = data.map((row) => row.location)
      assert.ok(places.includes('Nanded'), 'the returning problem is reported')
      assert.ok(!places.includes('Latur'), 'the single incident is NOT reported')

      const nanded = data.find((row) => row.location === 'Nanded')
      assert.equal(nanded.kind, PATTERN_KINDS.RECURRING)
      assert.equal(nanded.episodes, 3, 'three separate incidents')
      assert.equal(nanded.reports, 3)
    })
  })

  it('CITES THE CASE IDS, THE DATES AND THE LOCATION', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const { data } = await (await get(base, '/api/insights/hotspots', admin.token)).json()
      const nanded = data.find((row) => row.location === 'Nanded')

      assert.equal(nanded.grievanceIds.length, 3)
      assert.equal(nanded.episodeDetail.length, 3)
      assert.equal(nanded.episodeDetail[0].firstReportAt.slice(0, 10), '2025-01-10')
      assert.equal(nanded.episodeDetail[0].resolvedAt.slice(0, 10), '2025-01-20')
      assert.equal(nanded.episodeDetail[2].firstReportAt.slice(0, 10), '2025-11-02')
      assert.equal(nanded.categoryId, 'C002')
      assert.ok(nanded.since, 'the window start is stated')
    })
  })

  it('PROPOSES A PREVENTIVE INSPECTION FOR OFFICER REVIEW, AND NOTHING MORE', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const { data } = await (await get(base, '/api/insights/hotspots', admin.token)).json()
      const { proposal } = data.find((row) => row.location === 'Nanded')

      assert.equal(proposal.action, 'PREVENTIVE_INSPECTION')
      assert.equal(proposal.requiresOfficerReview, true)
      assert.equal(proposal.locationKey, 'nanded')
      assert.match(proposal.rationale, /3 separate incidents/)
    })
  })

  it('EXPLAINS THE UNCERTAINTY AND DIAGNOSES NOTHING', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const response = await get(base, '/api/insights/hotspots', admin.token)
      const body = await response.text()
      const { data, meta } = JSON.parse(body)

      const nanded = data.find((row) => row.location === 'Nanded')
      assert.match(nanded.uncertainty, /not a diagnosed cause/)
      assert.match(meta.note, /records, not a diagnosed cause/)
      assert.equal(meta.recurringAt, RECURRING_EPISODES)

      for (const claim of ['damaged pipe', 'caused by', 'root cause']) {
        assert.ok(!body.toLowerCase().includes(claim), `must not assert "${claim}"`)
      }
    })
  })

  it('CREATES NO TASK, REOPENS NOTHING - it is read-only', async () => {
    const admin = account('admin')
    const before = {
      tasks: db.prepare('SELECT COUNT(*) AS n FROM grievance_tasks').get().n,
      timeline: db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n,
      notifications: db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n,
    }

    await withServer(async (base) => {
      assert.equal((await get(base, '/api/insights/hotspots', admin.token)).status, 200)
    })

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievance_tasks').get().n, before.tasks)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n, before.timeline)
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n,
      before.notifications,
    )
  })
})

// ===========================================================================
// 2. WHAT NEVER LEAVES
// ===========================================================================

describe('2. no complaint text and no citizen detail', () => {
  it('CARRIES IDS, DATES AND A PLACE - nothing a citizen wrote', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const body = await (await get(base, '/api/insights/hotspots', admin.token)).text()
      for (const leak of [
        'Kulkarni',
        '9999999999',
        'very bad service',
        'R Sharma',
        'pipe replaced',
        'Water leaking outside',
      ]) {
        assert.ok(!body.includes(leak), `the response leaked "${leak}"`)
      }
    })
  })

  it('A SENSITIVE HISTORY ROW IS NEVER COUNTED', async () => {
    // Same exclusion the recurrence count already makes: a count at a small
    // place is where re-identification risk lives.
    history({ categoryId: 'C001', taluka: 'Udgir', submitted: '2025-01-10', resolved: '2025-01-20', sensitive: 1 })
    history({ categoryId: 'C001', taluka: 'Udgir', submitted: '2025-06-14', resolved: '2025-06-25', sensitive: 1 })
    history({ categoryId: 'C001', taluka: 'Udgir', submitted: '2025-11-02', resolved: '2025-11-15', sensitive: 1 })
    openCase({ categoryId: 'C001', departmentId: 'D001', location: 'Udgir' })

    const admin = account('admin')
    await withServer(async (base) => {
      const { data } = await (await get(base, '/api/insights/hotspots', admin.token)).json()
      assert.ok(
        !data.some((row) => row.location === 'Udgir'),
        'three sensitive repeats must not surface as a hotspot',
      )
    })
  })
})

// ===========================================================================
// 3. AUTHORISATION AND SCOPE
// ===========================================================================

describe('3. who may ask, and about what', () => {
  it('AN OFFICER SEES ONLY THEIR OWN DEPARTMENT', async () => {
    const water = account('officer', 'D002')
    const roads = account('officer', 'D001')

    await withServer(async (base) => {
      const mine = await (await get(base, '/api/insights/hotspots', water.token)).json()
      assert.ok(
        mine.data.every((row) => row.departmentId === 'D002'),
        'every row is the water department',
      )
      assert.equal(mine.meta.scope, 'D002')

      // The roads officer sees the same water hotspot nowhere.
      const theirs = await (await get(base, '/api/insights/hotspots', roads.token)).json()
      assert.ok(
        !theirs.data.some((row) => row.location === 'Nanded' && row.categoryId === 'C002'),
        'another department is not disclosed',
      )
      assert.equal(theirs.meta.scope, 'D001')
    })
  })

  it('an officer with no department is refused', async () => {
    const unassigned = account('officer', null)
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/insights/hotspots', unassigned.token)).status, 403)
    })
  })

  it('A CITIZEN CANNOT REACH IT AT ALL', async () => {
    const citizen = account('citizen')
    await withServer(async (base) => {
      const response = await get(base, '/api/insights/hotspots', citizen.token)
      assert.notEqual(response.status, 200)
      assert.ok(response.status === 403 || response.status === 401, `got ${response.status}`)
    })
  })

  it('an unauthenticated caller is refused', async () => {
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/insights/hotspots`)
      assert.equal(response.status, 401)
    })
  })
})

// ===========================================================================
// 4. THE WINDOW
// ===========================================================================

describe('4. how far back it looks', () => {
  it('DEFAULTS TO TWO YEARS, not the ninety days the SLA clock uses', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const { meta, data } = await (await get(base, '/api/insights/hotspots', admin.token)).json()
      assert.equal(meta.windowDays, 730)
      assert.ok(data.some((row) => row.location === 'Nanded'))
    })
  })

  it('A NINETY-DAY WINDOW HIDES A PATTERN THAT TOOK A YEAR', async () => {
    // Not a bug - a stated limit. The Nanded leaks span January to November,
    // so a quarter cannot see them, and the route says which window it used.
    const admin = account('admin')
    await withServer(async (base) => {
      const { data, meta } = await (
        await get(base, '/api/insights/hotspots?windowDays=90', admin.token)
      ).json()
      assert.equal(meta.windowDays, 90)
      assert.ok(!data.some((row) => row.location === 'Nanded'))
    })
  })

  it('the window is clamped, so no caller can ask for an unbounded scan', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      for (const [asked, expected] of [['999999', 1095], ['1', 30], ['nonsense', 730], ['-5', 30]]) {
        const { meta } = await (
          await get(base, `/api/insights/hotspots?windowDays=${asked}`, admin.token)
        ).json()
        assert.equal(meta.windowDays, expected, `windowDays=${asked}`)
      }
    })
  })
})
