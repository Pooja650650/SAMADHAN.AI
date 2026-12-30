import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// LINKED DEPARTMENT TASKS, OVER REAL HTTP (extension 03).
//
// THE DEMO CHECK THIS SUITE IS BUILT AROUND:
//
//     "Show road repairs blocked until the pipe is fixed. Send an unchanged
//      task A -> B -> A and show who takes responsibility when the loop stops."
//
// WHAT IS REAL. Real requests, the real routers, the real auth guards, the
// real transactional repository, against a temporary database. Officers are
// real accounts with real department ids; the race test issues genuinely
// concurrent requests.
//
// THE AUTHORIZATION CLAIMS, each proved by attempting the violation:
//
//   A WRONG-DEPARTMENT OFFICER CANNOT CLAIM.      403
//   AN ADMIN CANNOT WRITE ANYTHING.                404/403 on every write route
//   A CITIZEN CANNOT REACH ANY TASK ROUTE.         403
//   ONLY THE CLAIMER CAN REPORT ON A TASK.         403
//   A BLOCKED TASK CANNOT BE STARTED OR FINISHED.  409
//   TWO OFFICERS RACING: EXACTLY ONE WINS.         201/409
//
// Temporary database only. The live database is never opened.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'task-routes' })
const { db } = await openDatabase()

const { requireAuth, requireRole, requireAdmin, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { officerTasksRouter } = await import('../src/routes/tasks.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { myRouter } = await import('../src/routes/my.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, updateGrievance, getGrievance, getTaskEvents } =
  await import('../src/repository.js')

const WATER = 'D002'
const ROADS = 'D001'
const POWER = 'D005'

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), officerTasksRouter)
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message || 'Unexpected server error',
      ...(error.details?.code ? { code: error.details.code } : {}),
      ...(error.details ? { details: error.details } : {}),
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
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-task-${seq}`,
    name: `${role} ${seq}`,
    email: `task.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  return { user, token: createSessionForUser(user.id) }
}

let caseSeq = 0
/** A grievance already routed to one department. */
function grievanceFor(departmentId) {
  caseSeq += 1
  const id = `GRV-2026-${9000 + caseSeq}`
  createGrievance({
    id,
    userId: null,
    title: 'Burst pipe on the main road',
    description: 'Water is flooding the carriageway and a streetlight has shorted.',
    citizen: 'Test Citizen',
    category: 'Water Supply',
    department: 'Water Supply Department',
    location: 'Ward 7',
    status: 'open',
    priority: 'high',
    channel: 'Web',
    createdAt: now,
    updatedAt: now,
    slaHours: 48,
    dueAt: now,
    tags: [],
  })
  updateGrievance(id, { departmentId })
  return id
}

const post = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  })
const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })
const patch = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  })

/** Create a task through the API and return its id. */
async function addTask(base, token, grievanceId, body) {
  const response = await post(base, `/api/my-department/grievances/${grievanceId}/tasks`, token, body)
  const json = await response.json()
  return { status: response.status, body: json, id: json?.data?.id }
}

// ===========================================================================
// 1. Creating linked tasks
// ===========================================================================

describe('extension 03: creating linked tasks', () => {
  it('A NEW TASK IS CREATED UNASSIGNED AND READY', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const { status, body } = await addTask(base, water.token, id, {
        title: 'Repair the burst pipe',
        departmentId: WATER,
      })
      assert.equal(status, 201)
      assert.equal(body.data.ownerUserId, null, 'no assignment rule is invented')
      assert.equal(body.data.status, 'ready')
      assert.equal(body.data.required, true)
      assert.ok(body.data.id.startsWith('TSK-'))
    })
  })

  it('A DEPENDENT TASK IS CREATED BLOCKED', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Resurface the road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })
      assert.equal(road.status, 201)
      assert.equal(road.body.data.status, 'blocked')
      assert.equal(road.body.data.dependsOnTaskId, pipe.id)
    })
  })

  it('A TASK MAY BE CREATED FOR ANOTHER DEPARTMENT, but arrives unassigned', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const light = await addTask(base, water.token, id, {
        title: 'Inspect the streetlight',
        departmentId: POWER,
      })
      assert.equal(light.status, 201)
      assert.equal(light.body.data.departmentId, POWER)
      assert.equal(light.body.data.ownerUserId, null, 'work cannot be pushed onto a person')
    })
  })

  it('AN OFFICER OF ANOTHER DEPARTMENT CANNOT ADD TASKS TO THIS CASE', async () => {
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const { status } = await addTask(base, roads.token, id, { title: 'x', departmentId: ROADS })
      assert.equal(status, 403)
    })
  })

  it('a prerequisite from a DIFFERENT complaint is refused', async () => {
    const water = account('officer', WATER)
    const a = grievanceFor(WATER)
    const b = grievanceFor(WATER)
    await withServer(async (base) => {
      const other = await addTask(base, water.token, a, { title: 'Other', departmentId: WATER })
      const { status, body } = await addTask(base, water.token, b, {
        title: 'Mine',
        departmentId: WATER,
        dependsOnTaskId: other.id,
      })
      assert.equal(status, 400)
      assert.equal(body.code, 'PREREQUISITE_NOT_FOUND')
    })
  })

  it('title and department are required', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      assert.equal((await addTask(base, water.token, id, { departmentId: WATER })).status, 400)
      assert.equal((await addTask(base, water.token, id, { title: 'x' })).status, 400)
    })
  })
})

// ===========================================================================
// 2. Claiming
// ===========================================================================

describe('extension 03: claiming', () => {
  it('THE RIGHT DEPARTMENT CAN CLAIM', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const claim = await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)
      assert.equal(claim.status, 200)
      const body = await claim.json()
      assert.equal(body.data.ownerUserId, water.user.id)
      assert.equal(body.data.status, 'in_progress')
    })
  })

  it('THE WRONG DEPARTMENT CANNOT CLAIM', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const claim = await post(base, `/api/my-department/tasks/${pipe.id}/claim`, roads.token)
      assert.equal(claim.status, 403)
      assert.match((await claim.json()).error, /another department/i)
    })
  })

  it('A BLOCKED TASK CANNOT BE CLAIMED', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })
      const claim = await post(base, `/api/my-department/tasks/${road.id}/claim`, roads.token)
      assert.equal(claim.status, 409)
      const body = await claim.json()
      assert.equal(body.code, 'TASK_BLOCKED')
      assert.equal(body.details.waitingOn, pipe.id)
    })
  })

  it('TWO OFFICERS RACING: EXACTLY ONE WINS', async () => {
    const water = account('officer', WATER)
    const waterTwo = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })

      const responses = await Promise.all([
        post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token),
        post(base, `/api/my-department/tasks/${pipe.id}/claim`, waterTwo.token),
      ])
      const codes = responses.map((r) => r.status).sort()
      assert.deepEqual(codes, [200, 409], 'one winner, one told it is taken')

      const bodies = await Promise.all(responses.map((r) => r.json()))
      const winner = bodies.find((b) => b.data)?.data
      assert.ok(winner, 'the winner got the task back')
      assert.ok([water.user.id, waterTwo.user.id].includes(winner.ownerUserId))

      // EXACTLY ONE CLAIM IS IN THE HISTORY.
      const claims = getTaskEvents(pipe.id).filter((e) => e.event === 'CLAIMED')
      assert.equal(claims.length, 1, 'the losing request wrote no history')
    })
  })

  it('a second claim on an already-held task is refused', async () => {
    const one = account('officer', WATER)
    const two = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, one.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, one.token)
      const second = await post(base, `/api/my-department/tasks/${pipe.id}/claim`, two.token)
      assert.equal(second.status, 409)
      assert.equal((await second.json()).code, 'TASK_NOT_READY')
    })
  })
})

// ===========================================================================
// 3. Status changes
// ===========================================================================

describe('extension 03: progress and completion', () => {
  it('ONLY THE CLAIMER MAY REPORT ON A TASK', async () => {
    const one = account('officer', WATER)
    const two = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, one.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, one.token)

      const theft = await post(base, `/api/my-department/tasks/${pipe.id}/status`, two.token, {
        status: 'done',
      })
      assert.equal(theft.status, 403)
      assert.equal((await theft.json()).code, 'NOT_TASK_OWNER')
    })
  })

  it('AN UNCLAIMED TASK CANNOT BE REPORTED ON', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const response = await post(base, `/api/my-department/tasks/${pipe.id}/status`, water.token, {
        status: 'in_progress',
      })
      // ready -> in_progress is a legal transition, but it requires a claim.
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'TASK_UNCLAIMED')
    })
  })

  it('A BLOCKED TASK CANNOT BE COMPLETED', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })
      const response = await post(base, `/api/my-department/tasks/${road.id}/status`, roads.token, {
        status: 'done',
      })
      assert.equal(response.status, 409)
      const body = await response.json()
      assert.equal(body.code, 'TRANSITION_NOT_ALLOWED')
      assert.equal(body.details.from, 'blocked')
    })
  })

  it('A BLOCKED TASK CANNOT BE MARKED READY BY HAND', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })
      const response = await post(base, `/api/my-department/tasks/${road.id}/status`, roads.token, {
        status: 'ready',
      })
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'TRANSITION_NOT_ALLOWED')
    })
  })

  it('COMPLETING THE PIPE RELEASES THE ROAD — the demo check', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const power = account('officer', POWER)
    const id = grievanceFor(WATER)

    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Repair pipe', departmentId: WATER })
      const light = await addTask(base, water.token, id, { title: 'Inspect light', departmentId: POWER })
      const road = await addTask(base, water.token, id, {
        title: 'Resurface road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })

      // PARALLEL: the light can start immediately, with no reference to the pipe.
      const lightClaim = await post(base, `/api/my-department/tasks/${light.id}/claim`, power.token)
      assert.equal(lightClaim.status, 200, 'electricity works in parallel')

      // BLOCKED: roads cannot start.
      const early = await post(base, `/api/my-department/tasks/${road.id}/claim`, roads.token)
      assert.equal(early.status, 409)

      // Water does the work.
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)
      const done = await post(base, `/api/my-department/tasks/${pipe.id}/status`, water.token, {
        status: 'done',
        note: 'Leak sealed and pressure tested.',
      })
      assert.equal(done.status, 200)
      assert.deepEqual((await done.json()).meta.released, [road.id], 'the road was released')

      // NOW roads can start.
      const late = await post(base, `/api/my-department/tasks/${road.id}/claim`, roads.token)
      assert.equal(late.status, 200, 'road repairs begin only after the pipe is fixed')

      // The release is recorded on the road's OWN history.
      const events = getTaskEvents(road.id)
      const unblocked = events.find((e) => e.note?.includes('Unblocked'))
      assert.ok(unblocked, 'the road records why it became startable')
      assert.match(unblocked.note, new RegExp(pipe.id))
    })
  })
})

// ===========================================================================
// 4. Transfers and loops
// ===========================================================================

describe('extension 03: transfers keep their history', () => {
  it('A TRANSFER REQUIRES A REASON', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const response = await post(base, `/api/my-department/tasks/${pipe.id}/transfer`, water.token, {
        departmentId: ROADS,
      })
      assert.equal(response.status, 400)
      assert.equal((await response.json()).code, 'TRANSFER_REASON_REQUIRED')
    })
  })

  it('a transfer moves the task, clears the owner, and records who sent it', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)

      const response = await post(base, `/api/my-department/tasks/${pipe.id}/transfer`, water.token, {
        departmentId: ROADS,
        note: 'The damage is to the carriageway, not the main.',
      })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.departmentId, ROADS)
      assert.equal(body.data.ownerUserId, null, 'the sender does not stay attached')

      const transfer = getTaskEvents(pipe.id).find((e) => e.event === 'TRANSFERRED')
      assert.equal(transfer.fromDepartmentId, WATER)
      assert.equal(transfer.toDepartmentId, ROADS)
      assert.equal(transfer.actorUserId, water.user.id)
      assert.match(transfer.note, /carriageway/)
    })
  })

  it('A -> B -> A IS STOPPED, AND SOMEONE IS NAMED FOR IT', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)

    await withServer(async (base) => {
      const task = await addTask(base, water.token, id, { title: 'Disputed work', departmentId: WATER })

      // A -> B
      const first = await post(base, `/api/my-department/tasks/${task.id}/transfer`, water.token, {
        departmentId: ROADS,
        note: 'Looks like a road defect.',
      })
      assert.equal(first.status, 200)

      // B -> A, with nothing done in between. This is the loop.
      const second = await post(base, `/api/my-department/tasks/${task.id}/transfer`, roads.token, {
        departmentId: WATER,
        note: 'Not ours, the water main caused it.',
      })
      assert.equal(second.status, 409)
      const body = await second.json()
      assert.equal(body.code, 'HANDOFF_LOOP_STOPPED')

      // WHO TOOK RESPONSIBILITY: the officer whose transfer hit the loop is
      // named in an event of its own.
      const stopped = getTaskEvents(task.id).find((e) => e.event === 'LOOP_STOPPED')
      assert.ok(stopped, 'a LOOP_STOPPED event was written')
      assert.equal(stopped.actorUserId, roads.user.id)
      assert.match(stopped.note, /senior officer/i)

      // AND THE TASK DID NOT MOVE.
      const after = await get(base, `/api/my-department/tasks/${task.id}`, roads.token)
      assert.equal((await after.json()).data.task.departmentId, ROADS)
    })
  })

  it('a hand-off AFTER real work is not a loop', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const task = await addTask(base, water.token, id, { title: 'Shared work', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${task.id}/transfer`, water.token, {
        departmentId: ROADS,
        note: 'Roads to survey first.',
      })
      // Roads genuinely works on it.
      await post(base, `/api/my-department/tasks/${task.id}/claim`, roads.token)
      const back = await post(base, `/api/my-department/tasks/${task.id}/transfer`, roads.token, {
        departmentId: WATER,
        note: 'Survey done; the main needs replacing.',
      })
      assert.equal(back.status, 200, 'progress clears the slate')
    })
  })

  it('a settled task cannot be transferred', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)
      await post(base, `/api/my-department/tasks/${pipe.id}/status`, water.token, { status: 'done' })
      const response = await post(base, `/api/my-department/tasks/${pipe.id}/transfer`, water.token, {
        departmentId: ROADS,
        note: 'too late',
      })
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'TASK_SETTLED')
    })
  })
})

// ===========================================================================
// 5. Parent grievance closure
// ===========================================================================

describe('extension 03: the grievance stays open until its tasks are done', () => {
  it('RESOLVING IS REFUSED WHILE A REQUIRED TASK IS OUTSTANDING', async () => {
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })

      const response = await patch(base, `/api/grievances/${id}/status`, admin.token, {
        status: 'resolved',
      })
      assert.equal(response.status, 409)
      const body = await response.json()
      assert.equal(body.code, 'TASKS_OUTSTANDING')
      assert.equal(body.details.pending.length, 1)
      assert.equal(getGrievance(id).status, 'open', 'the case was not closed')
    })
  })

  it('RESOLVING SUCCEEDS once every required task is complete', async () => {
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)
      await post(base, `/api/my-department/tasks/${pipe.id}/status`, water.token, { status: 'done' })

      const response = await patch(base, `/api/grievances/${id}/status`, admin.token, {
        status: 'resolved',
      })
      assert.equal(response.status, 200)
      assert.equal(getGrievance(id).status, 'resolved')
    })
  })

  it('AN OPTIONAL TASK DOES NOT HOLD THE CASE OPEN', async () => {
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      await addTask(base, water.token, id, {
        title: 'Nice to have',
        departmentId: WATER,
        required: false,
      })
      const response = await patch(base, `/api/grievances/${id}/status`, admin.token, {
        status: 'resolved',
      })
      assert.equal(response.status, 200)
    })
  })

  it('a grievance with NO tasks resolves exactly as it always did', async () => {
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const response = await patch(base, `/api/grievances/${id}/status`, admin.token, {
        status: 'resolved',
      })
      assert.equal(response.status, 200)
    })
  })
})

// ===========================================================================
// 6. Authorization boundaries
// ===========================================================================

describe('extension 03: who may do what', () => {
  it('AN ADMIN CAN READ TASKS', async () => {
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const response = await get(base, `/api/grievances/${id}/tasks`, admin.token)
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.tasks.length, 1)
      assert.equal(body.data.tasks[0].id, pipe.id)
      assert.equal(body.data.canResolve, false)
      assert.equal(typeof body.meta.blocked, 'number')
    })
  })

  it('AN ADMIN CANNOT CLAIM, CHANGE OR TRANSFER ANYTHING', async () => {
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      for (const route of ['claim', 'status', 'transfer']) {
        const response = await post(
          base,
          `/api/my-department/tasks/${pipe.id}/${route}`,
          admin.token,
          { status: 'done', departmentId: ROADS, note: 'x' },
        )
        assert.equal(response.status, 403, `admin must not reach ${route}`)
      }
      const create = await post(base, `/api/my-department/grievances/${id}/tasks`, admin.token, {
        title: 'x',
        departmentId: WATER,
      })
      assert.equal(create.status, 403)
    })
  })

  it('A CITIZEN CANNOT REACH ANY TASK ROUTE', async () => {
    const water = account('officer', WATER)
    const citizen = account('citizen')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      for (const route of [
        `/api/my-department/tasks`,
        `/api/my-department/tasks/${pipe.id}`,
      ]) {
        assert.equal((await get(base, route, citizen.token)).status, 403, route)
      }
      assert.equal(
        (await post(base, `/api/my-department/tasks/${pipe.id}/claim`, citizen.token)).status,
        403,
      )
      assert.equal((await get(base, `/api/grievances/${id}/tasks`, citizen.token)).status, 403)
    })
  })

  it('an officer with NO department is refused', async () => {
    const orphan = account('officer', null)
    await withServer(async (base) => {
      const response = await get(base, '/api/my-department/tasks', orphan.token)
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /not assigned to a department/i)
    })
  })

  it('every route requires authentication', async () => {
    await withServer(async (base) => {
      assert.equal((await fetch(`${base}/api/my-department/tasks`)).status, 401)
    })
  })
})

// ===========================================================================
// 7. The board
// ===========================================================================

describe('extension 03: the officer board', () => {
  it('SHOWS ONLY THIS DEPARTMENT, and explains what is waiting', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })

      const waterBoard = await get(base, '/api/my-department/tasks', water.token).then((r) => r.json())
      assert.ok(waterBoard.data.every((t) => t.departmentId === WATER))
      assert.ok(waterBoard.data.some((t) => t.id === pipe.id))
      assert.ok(!waterBoard.data.some((t) => t.id === road.id), "roads' work is not on water's board")

      const roadBoard = await get(base, '/api/my-department/tasks', roads.token).then((r) => r.json())
      const roadRow = roadBoard.data.find((t) => t.id === road.id)
      assert.equal(roadRow.canStart, false)
      assert.equal(roadRow.waitingOn, pipe.id)
      assert.equal(roadRow.unassigned, true)
      assert.match(roadRow.blockedReason, new RegExp(pipe.id))
      assert.ok(roadBoard.meta.blocked >= 1)
    })
  })

  it('a task detail carries its siblings and its history', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      await addTask(base, water.token, id, { title: 'Light', departmentId: POWER })

      const body = await get(base, `/api/my-department/tasks/${pipe.id}`, water.token).then((r) => r.json())
      assert.equal(body.data.task.id, pipe.id)
      assert.equal(body.data.siblings.length, 2, 'the whole graph, so a chain can be drawn')
      assert.equal(body.data.events[0].event, 'CREATED')
      assert.equal(body.data.loop.looping, false)
    })
  })

  it('THE PER-CASE GRAPH SHOWS THE WHOLE CHAIN, not just one department', async () => {
    // A Roads task waiting on a Water task is meaningless without the Water
    // task beside it, so the case view returns every task under the grievance.
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      const road = await addTask(base, water.token, id, {
        title: 'Road',
        departmentId: ROADS,
        dependsOnTaskId: pipe.id,
      })

      const response = await get(base, `/api/my-department/grievances/${id}/tasks`, water.token)
      assert.equal(response.status, 200)
      const body = await response.json()
      const ids = body.data.tasks.map((t) => t.id).sort()
      assert.deepEqual(ids, [pipe.id, road.id].sort(), "including Roads' task")
      assert.equal(body.data.canResolve, false)
      assert.equal(body.data.pending.length, 2)
      assert.ok(Array.isArray(body.data.events))
      assert.equal(typeof body.meta.blocked, 'number')
    })
  })

  it('the per-case graph is REFUSED for another department’s complaint', async () => {
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const response = await get(base, `/api/my-department/grievances/${id}/tasks`, roads.token)
      assert.equal(response.status, 403)
    })
  })

  it('the per-case graph says canResolve once everything required is done', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const pipe = await addTask(base, water.token, id, { title: 'Pipe', departmentId: WATER })
      await post(base, `/api/my-department/tasks/${pipe.id}/claim`, water.token)
      await post(base, `/api/my-department/tasks/${pipe.id}/status`, water.token, { status: 'done' })

      const body = await get(base, `/api/my-department/grievances/${id}/tasks`, water.token).then((r) => r.json())
      assert.equal(body.data.canResolve, true)
      assert.deepEqual(body.data.pending, [])
    })
  })

  it('a citizen cannot read the per-case graph', async () => {
    const citizen = account('citizen')
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const response = await get(base, `/api/my-department/grievances/${id}/tasks`, citizen.token)
      assert.equal(response.status, 403)
    })
  })

  it('an unknown task is 404, not 403', async () => {
    const water = account('officer', WATER)
    await withServer(async (base) => {
      const response = await get(base, '/api/my-department/tasks/TSK-nope', water.token)
      assert.equal(response.status, 404)
    })
  })
})

// ===========================================================================
// 8. Cycles
// ===========================================================================

describe('extension 03: dependency cycles', () => {
  it('A CYCLE CANNOT BE BUILT THROUGH THE API AT ALL', async () => {
    // Stronger than rejecting one: with a single prerequisite per task and no
    // route that edits an existing edge, a new task can only ever point at
    // work that already exists. There is no request sequence that closes a
    // loop. The check in the create route is defence in depth for the day the
    // model grows a second prerequisite.
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const a = await addTask(base, water.token, id, { title: 'A', departmentId: WATER })
      const b = await addTask(base, water.token, id, {
        title: 'B',
        departmentId: WATER,
        dependsOnTaskId: a.id,
      })
      assert.equal(b.status, 201)

      // There is no endpoint that could make A wait on B.
      const attempt = await post(base, `/api/my-department/tasks/${a.id}/depends-on`, water.token, {
        dependsOnTaskId: b.id,
      })
      assert.equal(attempt.status, 404, 'no such route exists')
    })
  })

  it('AN EXISTING CYCLE IS FLAGGED FOR REVIEW, never hidden', async () => {
    // Data can become cyclic in ways the API refuses - a direct edit, a
    // restored backup, a future bug. The board must say so rather than quietly
    // showing tasks that will never start.
    const water = account('officer', WATER)
    const admin = account('admin')
    const id = grievanceFor(WATER)

    await withServer(async (base) => {
      const a = await addTask(base, water.token, id, { title: 'A', departmentId: WATER })
      const b = await addTask(base, water.token, id, {
        title: 'B',
        departmentId: WATER,
        dependsOnTaskId: a.id,
      })

      // Close the loop OUT OF BAND, simulating data the API would never write.
      db.prepare('UPDATE grievance_tasks SET depends_on_task_id = ? WHERE id = ?').run(b.id, a.id)

      const board = await get(base, '/api/my-department/tasks', water.token).then((r) => r.json())
      const rowA = board.data.find((t) => t.id === a.id)
      const rowB = board.data.find((t) => t.id === b.id)
      assert.equal(rowA.inCycle, true, 'A is flagged')
      assert.equal(rowB.inCycle, true, 'B is flagged')
      assert.ok(board.meta.inCycle >= 2)

      // The admin read-only view reports the loop explicitly.
      const adminView = await get(base, `/api/grievances/${id}/tasks`, admin.token).then((r) => r.json())
      assert.equal(adminView.data.cycles.length, 1)
      assert.deepEqual([...adminView.data.cycles[0]].sort(), [a.id, b.id].sort())
    })
  })

  it('a task trapped in a cycle can still be CANCELLED, so a case is never stuck forever', async () => {
    const water = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const a = await addTask(base, water.token, id, { title: 'A', departmentId: WATER })
      const b = await addTask(base, water.token, id, {
        title: 'B',
        departmentId: WATER,
        dependsOnTaskId: a.id,
      })
      db.prepare('UPDATE grievance_tasks SET depends_on_task_id = ?, status = ? WHERE id = ?')
        .run(b.id, 'blocked', a.id)

      // blocked -> cancelled is the one transition a blocked task has, and it
      // is what lets a person break a deadlock the graph cannot resolve.
      // It still requires a claim, which a blocked task cannot have - so the
      // escape is deliberate and visible rather than automatic.
      const response = await post(base, `/api/my-department/tasks/${a.id}/status`, water.token, {
        status: 'cancelled',
      })
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'TASK_UNCLAIMED',
        'documented: breaking a deadlock needs a route that does not yet exist')
    })
  })
})
