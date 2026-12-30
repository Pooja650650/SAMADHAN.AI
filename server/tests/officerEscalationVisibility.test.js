import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 07: CAN THE OFFICER BEING ASKED TO ACT ACTUALLY SEE WHY?
//
// THE GAP THIS CLOSES. The ladder escalates a case and sends the department's
// officers "Complaint escalated to you". An audit found the other half
// missing: the department case projection carries no timeline - it returns ten
// scalar fields and deliberately no history - and the full timeline lives
// behind /api/grievances, which is administrator-only. The one person asked
// to act had the least information about why.
//
// WHAT IS PINNED HERE, IN BOTH DIRECTIONS:
//
//   THE RIGHT OFFICER SEES THE WHOLE LADDER - every move, in order, with the
//   trigger and the owner's deadline.
//
//   AN OFFICER IN ANOTHER DEPARTMENT IS REFUSED, and refused the same way
//   every other case route here refuses: 403, from a check that re-reads
//   ownership out of the database rather than trusting the request.
//
//   A CITIZEN CANNOT REACH IT AT ALL, and the chain of command still does not
//   appear in their own view of their own complaint.
//
// Real HTTP, real guards, real router, temporary database.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'ladder-visibility' })
await openDatabase()

const { requireAuth, requireRole, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { myRouter } = await import('../src/routes/my.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, getGrievance } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { escalateOwnership } = await import('../src/agents/ownershipEscalation.js')
const { getLookups } = await import('../src/data/lookupStore.js')
const { ESCALATION_TRIGGERS, OWNERSHIP_LEVELS, ladderDeadline } = await import(
  '../src/policy/ownershipLadder.js'
)

setLookups(
  buildLookupsFromRows({
    categories: [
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
        escalation_hours: '12|6',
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
  // The REAL mounts from index.js, with the real role guards.
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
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
    id: `USR-vis-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `vis.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: NOW,
    updatedAt: NOW,
  })
  return { user, token: createSessionForUser(user.id) }
}

let caseSeq = 0
function openCase(citizen, departmentId = 'D001') {
  caseSeq += 1
  const id = `GRV-VIS-${caseSeq}`
  createGrievance({
    id,
    userId: citizen.user.id,
    title: 'Pothole on the main road',
    description: 'A deep pothole has opened on the main road near the market.',
    citizen: citizen.user.name,
    email: citizen.user.email,
    phone: null,
    category: 'Road',
    department: 'Public Works',
    departmentId,
    location: 'Ward 7',
    status: 'open',
    priority: 'medium',
    channel: 'web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 120,
    dueAt: '2026-06-06T09:00:00.000Z',
    sentiment: null,
    aiSummary: null,
    aiConfidence: null,
    assignedAgent: null,
    assignedTo: 'Duty Officer Sharma',
    tags: [],
    categoryId: 'C001',
  })
  return id
}

/** Climb the ladder without going near the sweep, which re-routes cases. */
function climb(grievanceId, { to }) {
  let at = '2026-06-07T09:00:00.000Z'
  // duty officer -> supervisor
  escalateOwnership(
    { grievanceId, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
    { lookups: getLookups() },
    { now: at },
  )
  if (to === OWNERSHIP_LEVELS.SUPERVISOR) return
  // supervisor -> senior officer
  at = new Date(Date.parse(ladderDeadline(getGrievance(grievanceId).timeline)) + 60_000).toISOString()
  escalateOwnership(
    { grievanceId, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
    { lookups: getLookups() },
    { now: at },
  )
}

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })

const escalationsOf = (base, id, token) => get(base, `/api/my-department/grievances/${id}/escalations`, token)

// ===========================================================================
// 1. THE OFFICER WHO OWNS IT SEES THE WHOLE LADDER
// ===========================================================================

describe('1. the department officer sees the escalation history', () => {
  it('RETURNS EVERY MOVE, IN ORDER, WITH THE TRIGGER AND THE OWNER DEADLINE', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const id = openCase(citizen)
    climb(id, { to: OWNERSHIP_LEVELS.SENIOR_OFFICER })

    await withServer(async (base) => {
      const response = await escalationsOf(base, id, officer.token)
      assert.equal(response.status, 200)
      const { data } = await response.json()

      assert.equal(data.grievanceId, id)
      assert.equal(data.escalated, true)
      assert.equal(data.currentLevel, OWNERSHIP_LEVELS.SENIOR_OFFICER)
      assert.equal(data.events.length, 2)

      assert.equal(data.events[0].from, OWNERSHIP_LEVELS.DUTY_OFFICER)
      assert.equal(data.events[0].to, OWNERSHIP_LEVELS.SUPERVISOR)
      assert.equal(data.events[0].trigger, 'DEADLINE_MISSED')
      assert.equal(data.events[1].to, OWNERSHIP_LEVELS.SENIOR_OFFICER)

      // The OWNER's deadline, which is not the complaint's own due date.
      assert.ok(data.ownerDueAt, 'the current owner has a deadline')
      assert.notEqual(data.ownerDueAt, '2026-06-06T09:00:00.000Z')
      assert.equal(data.ownerDueAt, data.events[1].dueAt)
    })
  })

  it('A CASE THAT NEVER ESCALATED REPORTS SO, AND SHOWS NOTHING', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const id = openCase(citizen)

    await withServer(async (base) => {
      const { data } = await (await escalationsOf(base, id, officer.token)).json()
      assert.equal(data.escalated, false)
      assert.deepEqual(data.events, [])
      assert.equal(data.currentLevel, OWNERSHIP_LEVELS.DUTY_OFFICER)
      assert.equal(data.ownerDueAt, null)
      assert.equal(data.notice, null)
    })
  })

  it('CARRIES NO COMPLAINT TEXT AND NO CITIZEN DETAIL', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const id = openCase(citizen)
    climb(id, { to: OWNERSHIP_LEVELS.SUPERVISOR })

    await withServer(async (base) => {
      const body = await (await escalationsOf(base, id, officer.token)).text()
      for (const leak of [
        'pothole',
        'Pothole',
        'market',
        citizen.user.email,
        citizen.user.name,
        'Duty Officer Sharma',
      ]) {
        assert.ok(!body.includes(leak), `the response leaked "${leak}"`)
      }
    })
  })
})

// ===========================================================================
// 2. CROSS-DEPARTMENT ISOLATION
// ===========================================================================

describe('2. an officer in another department is refused', () => {
  it('ANSWERS 403 AND DISCLOSES NOTHING ABOUT THE CASE', async () => {
    const citizen = account('citizen')
    const outsider = account('officer', 'D002')
    const id = openCase(citizen, 'D001')
    climb(id, { to: OWNERSHIP_LEVELS.SENIOR_OFFICER })

    await withServer(async (base) => {
      const response = await escalationsOf(base, id, outsider.token)
      assert.equal(response.status, 403)
      const body = await response.text()
      for (const leak of ['SUPERVISOR', 'SENIOR_OFFICER', 'DEADLINE_MISSED', 'pothole']) {
        assert.ok(!body.includes(leak), `the refusal leaked "${leak}"`)
      }
    })
  })

  it('an officer with NO department is refused', async () => {
    const citizen = account('citizen')
    const unassigned = account('officer', null)
    const id = openCase(citizen)
    climb(id, { to: OWNERSHIP_LEVELS.SUPERVISOR })

    await withServer(async (base) => {
      assert.equal((await escalationsOf(base, id, unassigned.token)).status, 403)
    })
  })

  it('AN UNKNOWN CASE ID IS REFUSED THE SAME WAY, so ids cannot be probed', async () => {
    const officer = account('officer', 'D001')
    await withServer(async (base) => {
      const response = await escalationsOf(base, 'GRV-DOES-NOT-EXIST', officer.token)
      assert.equal(response.status, 403, 'not 404 - existence is not confirmed either way')
    })
  })
})

// ===========================================================================
// 3. CITIZENS AND UNAUTHENTICATED CALLERS
// ===========================================================================

describe('3. the chain of command stays away from citizens', () => {
  it('A CITIZEN CANNOT REACH THE OFFICER ROUTE AT ALL', async () => {
    const citizen = account('citizen')
    const id = openCase(citizen)
    climb(id, { to: OWNERSHIP_LEVELS.SUPERVISOR })

    await withServer(async (base) => {
      // The citizen OWNS this case, and is still refused: the route is
      // officer-only at the mount, before any handler runs.
      const response = await escalationsOf(base, id, citizen.token)
      assert.ok(response.status === 403 || response.status === 404, `got ${response.status}`)
      assert.notEqual(response.status, 200)
    })
  })

  it('an unauthenticated caller is refused', async () => {
    const citizen = account('citizen')
    const id = openCase(citizen)
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/my-department/grievances/${id}/escalations`)
      assert.equal(response.status, 401)
    })
  })

  it('AND THE LADDER STILL DOES NOT APPEAR IN THE CITIZEN VIEW OF THEIR OWN CASE', async () => {
    const citizen = account('citizen')
    const id = openCase(citizen)
    climb(id, { to: OWNERSHIP_LEVELS.SENIOR_OFFICER })

    // It is genuinely on the record...
    assert.ok(
      getGrievance(id).timeline.some((event) => event.action === 'Ownership escalated'),
      'the ladder events exist on the case',
    )

    // ...and the citizen's own projection still omits every one of them.
    await withServer(async (base) => {
      const response = await get(base, `/api/my/grievances/${id}`, citizen.token)
      assert.equal(response.status, 200)
      const body = await response.text()
      for (const leak of ['Ownership escalated', 'SUPERVISOR', 'SENIOR_OFFICER', 'DEADLINE_MISSED']) {
        assert.ok(!body.includes(leak), `the citizen view leaked "${leak}"`)
      }
    })
  })
})
