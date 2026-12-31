import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// ISSUE-LEVEL ROUTING OVER REAL HTTP (schema version 7).
//
// WHAT IS REAL. Real requests, the real routers behind their real auth guards,
// the real repository, against a temporary database. Every authorization claim
// below is proved by attempting the violation.
//
//   A CITIZEN SEES THEIR OWN COMPLAINT'S PARTS.          200
//   ANOTHER CITIZEN'S COMPLAINT IS NOT FOUND.            404
//   AN OFFICER HOLDING A TASK MAY READ THE CASE DRAWER.  200
//   AN OFFICER WITH NO TASK AND NO CASE MAY NOT.         403
//   ONLY AN ENTITLED OFFICER MAY RULE ON AN ISSUE.       403
//   A REJECTION WITHOUT A REASON IS REFUSED.             400
//
// Temporary database only. The live database is never opened.
// ---------------------------------------------------------------------------

const { dbPath: TEMP_DB, config, openDatabase } = await createTemporaryDatabase({
  label: 'issue-routes',
})
await openDatabase()
assert.equal(config.dbPath, TEMP_DB, 'every write in this suite goes to the temporary database')

const { requireAuth, requireRole, hashPassword, createSessionForUser } = await import(
  '../src/auth.js'
)
const { officerTasksRouter } = await import('../src/routes/tasks.js')
const { myRouter } = await import('../src/routes/my.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const {
  createGrievance,
  createIssue,
  createTask,
  createUser,
  getIssue,
  newTaskId,
  setGrievanceRouting,
  setIssue,
  updateGrievance,
} = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

const WATER = 'D002'
const ROADS = 'D001'
const POWER = 'D005'

const CATEGORY_SHAPES = Object.freeze({
  C001: { category: 'Roads', subcategory: 'Potholes', slaDays: 3, priority: 'MEDIUM' },
  C003: { category: 'Water Supply', subcategory: 'Pipeline leakage', slaDays: 1, priority: 'HIGH' },
})

/** One master row, with its markings overridable per test. */
function categoryRow(id, departmentId, over = {}) {
  const shape = CATEGORY_SHAPES[id]
  return {
    category_id: id,
    category: shape.category,
    subcategory: shape.subcategory,
    responsible_department_id: departmentId,
    sensitive: over.sensitive ?? false,
    identity_hiding: over.identityHiding ?? false,
    auto_resolution_allowed: true,
    sla_days: shape.slaDays,
    default_priority: shape.priority,
  }
}

const CATEGORIES = [categoryRow('C001', ROADS), categoryRow('C003', WATER)]
const DEPARTMENTS = [
  { department_id: ROADS, department_name: 'Public Works' },
  { department_id: WATER, department_name: 'Water Supply Department' },
  { department_id: POWER, department_name: 'Electricity Department' },
]

setLookups(buildLookupsFromRows({ categories: CATEGORIES, departments: DEPARTMENTS }))
after(() => resetLookups())

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), officerTasksRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message || 'Unexpected server error',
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

const NOW = new Date().toISOString()
let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-issue-${seq}`,
    name: `${role} ${seq}`,
    email: `issue.${role}.${seq}@example.invalid`,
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
/**
 * A complaint routed to ROADS that also contains a WATER issue with its own
 * task, plus one part nobody could place. This is the shape the whole feature
 * exists for.
 */
function splitComplaint(ownerUserId) {
  caseSeq += 1
  const id = `GRV-2026-${7000 + caseSeq}`
  createGrievance({
    id,
    userId: ownerUserId,
    title: 'Road and water problems',
    description: 'Potholes on the main street. A burst pipe near the market. Something else too.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 7',
    status: 'open',
    priority: 'high',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: NOW,
    tags: [],
    timeline: [],
  })
  updateGrievance(id, { departmentId: ROADS, categoryId: 'C001' })

  const roadIssue = createIssue({
    grievanceId: id,
    issueKey: `cat:C001|dept:${ROADS}|txt:${caseSeq}a`,
    reviewState: 'CONFIRMED',
    status: 'ready',
    issueText: 'Potholes on the main street',
    categoryId: 'C001',
    departmentId: ROADS,
    slaDays: 3,
    dueAt: NOW,
    createdAt: NOW,
  })
  const waterIssue = createIssue({
    grievanceId: id,
    issueKey: `cat:C003|dept:${WATER}|txt:${caseSeq}b`,
    reviewState: 'CONFIRMED',
    status: 'ready',
    issueText: 'A burst pipe near the market',
    categoryId: 'C003',
    departmentId: WATER,
    slaDays: 1,
    dueAt: NOW,
    createdAt: NOW,
  })
  const unplaced = createIssue({
    grievanceId: id,
    issueKey: `unresolved|txt:${caseSeq}c`,
    reviewState: 'NEEDS_REVIEW',
    status: 'pending_review',
    issueText: 'Something else too',
    ambiguous: true,
    resolutionReason: 'CATEGORY_UNRESOLVED|DEPARTMENT_UNRESOLVED',
    createdAt: NOW,
  })
  setGrievanceRouting(id, { routingMode: 'NEEDS_REVIEW', primaryIssueId: roadIssue.id })

  const task = (issue, departmentId, status) =>
    createTask(
      {
        id: newTaskId(),
        grievanceId: id,
        departmentId,
        title: `Work for ${departmentId}`,
        status,
        required: true,
        dueAt: NOW,
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )

  return {
    id,
    roadIssue,
    waterIssue,
    unplaced,
    roadTask: task(roadIssue, ROADS, 'done'),
    waterTask: task(waterIssue, WATER, 'ready'),
  }
}

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })
const post = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  })

// ===========================================================================
// 1. The citizen's view of their own complaint
// ===========================================================================

describe('a citizen sees every part of their own complaint', () => {
  it('returns one complaint with all its parts and a combined progress figure', async () => {
    const citizen = account('citizen')
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (
        await get(base, `/api/my/grievances/${complaint.id}/issues`, citizen.token)
      ).json()

      assert.equal(body.data.mode, 'NEEDS_REVIEW')
      assert.equal(body.data.needsReview, true)
      assert.equal(body.data.issues.length, 3, 'every part is shown, placed or not')

      const departments = body.data.issues.map((issue) => issue.department)
      assert.ok(departments.includes('Public Works'), 'the official department NAME, not a code')
      assert.ok(departments.includes('Water Supply Department'))
      assert.ok(
        departments.includes(null),
        'the part nobody could place says so instead of guessing',
      )

      // Combined progress across both departments' tasks: one of two done.
      assert.deepEqual(body.data.progress.total, 2)
      assert.deepEqual(body.data.progress.done, 1)
      assert.equal(body.data.progress.percentComplete, 50)
    })
  })

  it('carries no internal routing detail to the citizen', async () => {
    const citizen = account('citizen')
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (
        await get(base, `/api/my/grievances/${complaint.id}/issues`, citizen.token)
      ).json()

      for (const issue of body.data.issues) {
        assert.deepEqual(
          Object.keys(issue).sort(),
          ['category', 'department', 'dueAt', 'needsReview', 'state', 'stateLabel', 'issue'].sort(),
        )
      }
      const text = JSON.stringify(body)
      for (const forbidden of ['C001', 'C003', 'D001', 'D002', 'ISS-', 'CATEGORY_UNRESOLVED']) {
        assert.ok(!text.includes(forbidden), `${forbidden} must not reach a citizen`)
      }
    })
  })

  it('hangs the same block off the existing detail route without changing it', async () => {
    const citizen = account('citizen')
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (
        await get(base, `/api/my/grievances/${complaint.id}`, citizen.token)
      ).json()

      // The legacy projection is untouched, key for key.
      assert.deepEqual(Object.keys(body.data).sort(), [
        'adminResponse', 'category', 'channel', 'createdAt', 'department', 'description',
        'dueAt', 'escalated', 'escalatedAt', 'id', 'priority', 'resolutionDetails',
        'status', 'timeline', 'title', 'updatedAt',
      ])
      // And the new block rides beside it.
      assert.equal(body.routing.issues.length, 3)
      assert.equal(body.routing.mode, 'NEEDS_REVIEW')
    })
  })

  it('reports a legacy single-issue complaint as SINGLE with no parts', async () => {
    const citizen = account('citizen')
    const id = `GRV-2026-${8000 + ++caseSeq}`
    createGrievance({
      id,
      userId: citizen.user.id,
      title: 'One problem',
      description: 'A single pothole.',
      citizen: 'Test Citizen',
      category: 'Infrastructure',
      department: 'Public Works',
      location: 'Ward 7',
      status: 'open',
      priority: 'medium',
      channel: 'Web',
      createdAt: NOW,
      updatedAt: NOW,
      slaHours: 48,
      dueAt: NOW,
      tags: [],
      timeline: [],
    })

    await withServer(async (base) => {
      const body = await (await get(base, `/api/my/grievances/${id}/issues`, citizen.token)).json()
      assert.equal(body.data.mode, 'SINGLE')
      assert.deepEqual(body.data.issues, [])
      assert.equal(body.data.progress.total, 0)
      assert.equal(body.data.progress.percentComplete, null)
    })
  })

  it('refuses another citizen\u2019s complaint as if it did not exist', async () => {
    const owner = account('citizen')
    const stranger = account('citizen')
    const complaint = splitComplaint(owner.user.id)

    await withServer(async (base) => {
      const response = await get(base, `/api/my/grievances/${complaint.id}/issues`, stranger.token)
      assert.equal(response.status, 404, 'a reference number is never confirmed to a stranger')
    })
  })
})

// ===========================================================================
// 2. Officer access, scoped by department
// ===========================================================================

describe('an officer sees the case they hold work on, and no other', () => {
  it('lets the department holding a TASK read the case drawer', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      // The complaint itself is routed to ROADS; this officer is Water Supply
      // and is entitled only because they hold one of its tasks.
      const response = await get(
        base,
        `/api/my-department/grievances/${complaint.id}/tasks`,
        water.token,
      )
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.issues.length, 3)
      assert.equal(body.data.routingMode, 'NEEDS_REVIEW')
      assert.ok(
        body.data.tasks.some((task) => task.departmentId === WATER),
        'their own task is there',
      )
    })
  })

  it('refuses a department that holds neither the case nor any of its tasks', async () => {
    const citizen = account('citizen')
    const power = account('officer', POWER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await get(
        base,
        `/api/my-department/grievances/${complaint.id}/tasks`,
        power.token,
      )
      assert.equal(response.status, 403)
    })
  })

  it('gives the owning department its own issue in full', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (
        await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, water.token)
      ).json()
      const own = body.data.issues.find((row) => row.departmentId === WATER)
      assert.equal(own.withheld, null, 'their own work is not redacted')
      assert.equal(own.issue, 'A burst pipe near the market', 'the citizen\u2019s own words')
      assert.equal(own.categoryId, 'C003')
      assert.ok(own.reason !== undefined, 'and the internal reason, for staff')
    })
  })

  it('withholds another department\u2019s wording from a task-only officer', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (
        await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, water.token)
      ).json()

      // Water Supply is here only because it holds one task; the complaint
      // itself is routed to Roads.
      const theirs = body.data.issues.find((row) => row.departmentId === ROADS)
      assert.equal(theirs.withheld, 'OTHER_DEPARTMENT')
      assert.equal(theirs.issue, undefined, 'no citizen wording')
      assert.equal(theirs.reason, undefined, 'no internal reason')
      assert.equal(theirs.category, undefined, 'no category either')
      // Still enough to explain a blocked task.
      assert.equal(theirs.department, 'Public Works', 'whose it is, by name')
      assert.equal(theirs.reviewState, 'CONFIRMED')
      assert.ok('dueAt' in theirs)

      assert.ok(
        !JSON.stringify(body.data.issues).includes('Potholes on the main street'),
        'the other department\u2019s wording appears nowhere in the response',
      )
    })
  })

  it('gives the case-holding department the unplaced part in full, and others not at all', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      // Roads holds the complaint, and an unplaced part has no department of
      // its own to be entitled instead - they are the ones who must rule on
      // it, so they must be able to read it.
      const held = await (
        await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, roads.token)
      ).json()
      const unplacedForRoads = held.data.issues.find((row) => row.departmentId === null)
      assert.equal(unplacedForRoads.withheld, null)
      assert.equal(unplacedForRoads.issue, 'Something else too')

      // Water Supply holds only a task; the unplaced part is not theirs.
      const taskOnly = await (
        await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, water.token)
      ).json()
      const unplacedForWater = taskOnly.data.issues.find((row) => row.departmentId === null)
      assert.equal(unplacedForWater.withheld, 'OTHER_DEPARTMENT')
      assert.equal(unplacedForWater.issue, undefined)
    })
  })

  it('withholds a protected category from everyone but the department that owes it', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    // C003 is marked sensitive for this case only, exactly as the official
    // master would mark it. The Water issue is the one in that category.
    setLookups(
      buildLookupsFromRows({
        categories: [
          categoryRow('C001', ROADS, { sensitive: false }),
          categoryRow('C003', WATER, { sensitive: true }),
        ],
        departments: DEPARTMENTS,
      }),
    )
    try {
      await withServer(async (base) => {
        // The department that must act still reads it. Withholding the words
        // from the people doing the work would lose the report, not protect
        // anyone.
        const owner = await (
          await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, water.token)
        ).json()
        const ownIssue = owner.data.issues.find((row) => row.departmentId === WATER)
        assert.equal(ownIssue.withheld, null)
        assert.equal(ownIssue.issue, 'A burst pipe near the market')

        // The department holding the COMPLAINT does not, and is told why.
        const holder = await (
          await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, roads.token)
        ).json()
        const protectedIssue = holder.data.issues.find((row) => row.departmentId === WATER)
        assert.equal(protectedIssue.withheld, 'RESTRICTED_CATEGORY')
        assert.equal(protectedIssue.issue, undefined)
        assert.equal(protectedIssue.category, undefined, 'the category name is the sensitive fact')
        assert.ok(
          !JSON.stringify(holder.data.issues).includes('A burst pipe near the market'),
          'the protected wording appears nowhere in the response',
        )
      })
    } finally {
      setLookups(buildLookupsFromRows({ categories: CATEGORIES, departments: DEPARTMENTS }))
    }
  })

  it('fails closed when the official master cannot vouch for a category', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const complaint = splitComplaint(citizen.user.id)

    // The master no longer carries C003 at all. "I cannot check" must read as
    // "withhold", never as "not sensitive".
    setLookups(
      buildLookupsFromRows({ categories: [categoryRow('C001', ROADS)], departments: DEPARTMENTS }),
    )
    try {
      await withServer(async (base) => {
        const body = await (
          await get(base, `/api/my-department/grievances/${complaint.id}/tasks`, roads.token)
        ).json()
        const unknown = body.data.issues.find((row) => row.departmentId === WATER)
        assert.equal(unknown.withheld, 'RESTRICTED_CATEGORY')
        assert.equal(unknown.issue, undefined)
      })
    } finally {
      setLookups(buildLookupsFromRows({ categories: CATEGORIES, departments: DEPARTMENTS }))
    }
  })

  it('never shows an officer another department\u2019s task on their own board', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const body = await (await get(base, '/api/my-department/tasks', water.token)).json()
      assert.ok(body.data.length > 0, 'the board is not empty, so this is not vacuous')
      for (const task of body.data) {
        assert.equal(task.departmentId, WATER, 'the board is their department and nothing else')
      }
    })
  })
})

// ===========================================================================
// 3. Ruling on one part of a complaint
// ===========================================================================

describe('setting part of a complaint aside takes a named officer', () => {
  it('lets the owning department confirm its own issue', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.waterIssue.id}/review`,
        water.token,
        { decision: 'CONFIRM' },
      )
      assert.equal(response.status, 200)
      assert.equal(getIssue(complaint.waterIssue.id).reviewState, 'CONFIRMED')
    })
  })

  it('records WHO rejected a part and WHY', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.roadIssue.id}/review`,
        roads.token,
        { decision: 'REJECT', note: 'Already covered by an existing works order.' },
      )
      assert.equal(response.status, 200)

      const stored = getIssue(complaint.roadIssue.id)
      assert.equal(stored.reviewState, 'REJECTED')
      assert.equal(stored.status, 'rejected')
      assert.ok(stored.resolutionReason.includes(roads.user.id), 'the officer is named')
      assert.ok(stored.resolutionReason.includes('Already covered'), 'and so is their reason')
    })
  })

  it('refuses a rejection with no reason', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.roadIssue.id}/review`,
        roads.token,
        { decision: 'REJECT' },
      )
      assert.equal(response.status, 400)
      assert.equal((await response.json()).code, 'REASON_REQUIRED')
      assert.equal(getIssue(complaint.roadIssue.id).reviewState, 'CONFIRMED', 'nothing changed')
    })
  })

  it('refuses an officer of another department', async () => {
    const citizen = account('citizen')
    const power = account('officer', POWER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.waterIssue.id}/review`,
        power.token,
        { decision: 'REJECT', note: 'Not ours.' },
      )
      assert.equal(response.status, 403)
      assert.equal(getIssue(complaint.waterIssue.id).reviewState, 'CONFIRMED', 'nothing changed')
    })
  })

  it('lets the department holding the complaint place a part nobody could place', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      // The unplaced issue has no department of its own, so entitlement falls
      // to the department the complaint itself is routed to.
      const refused = await post(
        base,
        `/api/my-department/issues/${complaint.unplaced.id}/review`,
        water.token,
        { decision: 'REJECT', note: 'Not ours.' },
      )
      assert.equal(refused.status, 403)

      const allowed = await post(
        base,
        `/api/my-department/issues/${complaint.unplaced.id}/review`,
        roads.token,
        { decision: 'REJECT', note: 'Too vague to act on; asked the citizen for detail.' },
      )
      assert.equal(allowed.status, 200)
      assert.equal(getIssue(complaint.unplaced.id).reviewState, 'REJECTED')
    })
  })

  it('a repeated confirmation never moves an issue backwards', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const complaint = splitComplaint(citizen.user.id)

    // Nothing writes these statuses today, but the schema admits them and the
    // first feature that does must not find a second CONFIRM resetting work
    // in progress back to 'ready'.
    for (const advanced of ['in_progress', 'blocked', 'resolved']) {
      setIssue(complaint.waterIssue.id, { status: advanced, reviewState: 'CONFIRMED' })

      await withServer(async (base) => {
        const response = await post(
          base,
          `/api/my-department/issues/${complaint.waterIssue.id}/review`,
          water.token,
          { decision: 'CONFIRM' },
        )
        assert.equal(response.status, 200)
      })

      const stored = getIssue(complaint.waterIssue.id)
      assert.equal(stored.status, advanced, `a confirmation left '${advanced}' alone`)
      assert.equal(stored.reviewState, 'CONFIRMED', 'while still affirming the review state')
    }
  })

  it('a confirmation does place an issue that was still waiting', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const complaint = splitComplaint(citizen.user.id)

    assert.equal(getIssue(complaint.unplaced.id).status, 'pending_review')
    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.unplaced.id}/review`,
        roads.token,
        { decision: 'CONFIRM' },
      )
      assert.equal(response.status, 200)
    })
    assert.equal(getIssue(complaint.unplaced.id).status, 'ready', 'it moved into the working state')
  })

  it('refuses a decision it does not recognise', async () => {
    const citizen = account('citizen')
    const roads = account('officer', ROADS)
    const complaint = splitComplaint(citizen.user.id)

    await withServer(async (base) => {
      const response = await post(
        base,
        `/api/my-department/issues/${complaint.roadIssue.id}/review`,
        roads.token,
        { decision: 'DELETE' },
      )
      assert.equal(response.status, 400)
      assert.equal((await response.json()).code, 'UNKNOWN_DECISION')
    })
  })
})
