import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// THE REAL UPLOAD PATH, END TO END (extension 04, priority 1).
//
// WHY THIS SUITE EXISTS, STATED PLAINLY. The first version of field
// verification passed all of its tests while being unusable, because those
// tests INSERTED EVIDENCE ROWS DIRECTLY with `evidence_role` already set. The
// upload route could not set a role at all, so on real data every photograph
// carried NULL, no before/after pair could ever be found, and every check
// returned UNCERTAIN. The fixtures had quietly supplied the one thing that was
// missing.
//
// SO NOTHING HERE TOUCHES grievance_evidence DIRECTLY. Every photograph in
// this file arrives as bytes over HTTP, through the same middleware, guards,
// validators and storage that a phone would use. The database is read only to
// confirm what the ROUTE stored. If the upload path stops carrying roles
// again, this suite fails and the verification suite alone would not.
//
// WHAT IS PROVED:
//
//   A CITIZEN MAY SEND 'complaint' AND 'before', AND NOT 'after'.
//   AN AUTHORISED OFFICER MAY SEND 'before' AND 'after'.
//   ANOTHER DEPARTMENT'S OFFICER MAY SEND NOTHING AND READ NOTHING.
//   AN INVENTED ROLE IS REFUSED BEFORE ANY BYTE IS READ.
//   OMITTING THE ROLE STILL WORKS, AND STILL MEANS NULL.
//   A REAL UPLOAD IS FOUND BY selectPair AND DRIVES A REAL VERIFICATION.
//
// Temporary database, temporary evidence root, invented people, and images
// that are a correct file signature followed by zero bytes.
// ---------------------------------------------------------------------------

const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-evidence-role-'))

const { openDatabase } = await createTemporaryDatabase({
  label: 'evidence-role-upload',
  // THE CEILING IS GENEROUS HERE ON PURPOSE. Field verification treats a file
  // under LOW_DETAIL_BYTES (24 KB) as too small to read anything from, so a
  // suite that is testing MATCHED has to send photographs a real phone could
  // have produced rather than the few hundred bytes the other evidence suites
  // use.
  env: { EVIDENCE_DIR: evidenceRoot, EVIDENCE_MAX_BYTES: '262144', EVIDENCE_MAX_PER_COMPLAINT: '6' },
})
const { db } = await openDatabase()

const { requireAuth, requireRole, hashPassword, createSessionForUser } = await import('../src/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { verificationRouter } = await import('../src/routes/verification.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, createTask, newTaskId, listEvidence } = await import(
  '../src/repository.js'
)
const { receiveEvidence } = await import('../src/evidence/service.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

const WATER = 'D002'
const ROADS = 'D003'
const ORDINARY = 'C001'
const SENSITIVE = 'C900'

setLookups(
  buildLookupsFromRows({
    categories: [
      {
        category_id: ORDINARY,
        category: 'Infrastructure',
        subcategory: 'Water supply',
        responsible_department_id: WATER,
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 5,
        default_priority: 'MEDIUM',
      },
      {
        category_id: SENSITIVE,
        category: 'Infrastructure',
        subcategory: 'Protected',
        responsible_department_id: WATER,
        sensitive: true,
        identity_hiding: false,
        auto_resolution_allowed: false,
        sla_days: 5,
        default_priority: 'HIGH',
      },
    ],
    departments: [
      { department_id: WATER, department_name: 'Water Supply' },
      { department_id: ROADS, department_name: 'Public Works' },
    ],
  }),
)

after(() => {
  resetLookups()
  fs.rmSync(evidenceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), verificationRouter)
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

// ---- people and cases -----------------------------------------------------

let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-role-${seq}`,
    name: `${role} ${seq}`,
    email: `role.${role}.${seq}@example.invalid`,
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
const COMPLAINT_AT = '2026-12-01T09:00:00.000Z'
function complaint(userId, { departmentId = WATER, categoryId = ORDINARY } = {}) {
  caseSeq += 1
  const id = `GRV-2026-${String(5000 + caseSeq)}`
  createGrievance({
    categoryId,
    id,
    userId,
    title: `Burst pipe at ward ${caseSeq}`,
    description: 'Water has been flooding the lane since Tuesday.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Water Supply',
    location: `Ward ${caseSeq}`,
    status: 'open',
    priority: 'high',
    channel: 'Citizen Portal',
    createdAt: COMPLAINT_AT,
    updatedAt: COMPLAINT_AT,
    slaHours: 48,
    dueAt: COMPLAINT_AT,
    tags: [],
    departmentId,
  })
  return id
}

// ---- images ---------------------------------------------------------------

// A real minimal JPEG chain: start of image, then start of scan. The server
// walks the segments looking for camera metadata, so a plausible-looking
// four-byte prefix is not enough.
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]

/**
 * A distinct JPEG.
 *
 * SIZE IS THE ONLY THING THAT VARIES, which is exactly what makes each file's
 * SHA-256 different - and byte-identity is the signal extension 04 relies on.
 * Passing the same `size` twice deliberately produces the SAME photograph.
 */
const LEGIBLE = 32 * 1024
function jpeg(size = LEGIBLE) {
  const out = Buffer.alloc(Math.max(size, JPEG_HEAD.length))
  Buffer.from(JPEG_HEAD).copy(out, 0)
  return out
}

/** Upload one photograph through a real route, with real query metadata. */
function upload(base, prefix, token, grievanceId, body, query = {}) {
  const search = new URLSearchParams(
    Object.entries(query).filter(([, v]) => v !== undefined && v !== null),
  ).toString()
  return fetch(
    `${base}${prefix}/grievances/${grievanceId}/evidence${search ? `?${search}` : ''}`,
    {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg', Authorization: `Bearer ${token}` },
      body,
    },
  )
}

const citizenUpload = (base, token, id, body, query) => upload(base, '/api/my', token, id, body, query)
const officerUpload = (base, token, id, body, query) =>
  upload(base, '/api/my-department', token, id, body, query)

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })

/** Read back what the ROUTE actually stored. Read-only, and the whole point. */
const storedRoles = (grievanceId) =>
  db
    .prepare(
      'SELECT evidence_role, task_id FROM grievance_evidence WHERE grievance_id = ? ORDER BY created_at, id',
    )
    .all(grievanceId)

// ===========================================================================
// 1. A citizen's upload
// ===========================================================================

describe('a citizen attaches a photograph', () => {
  it('MAY DECLARE "complaint", AND THE ROLE REACHES THE DATABASE', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 512), { role: 'complaint' })
      assert.equal(response.status, 201)
      const data = (await response.json()).data
      assert.equal(data.role, 'complaint', 'the response says what it was stored as')

      const rows = storedRoles(id)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].evidence_role, 'complaint', 'THE COLUMN IS NO LONGER NULL')
    })
  })

  it('MAY DECLARE "before"', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 520), { role: 'before' })
      assert.equal(response.status, 201)
      assert.equal(storedRoles(id)[0].evidence_role, 'before')
    })
  })

  it('MAY NOT DECLARE "after" - that claim belongs to the department', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 530), { role: 'after' })
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /cannot be attached as "after"/)
      assert.equal(storedRoles(id).length, 0, 'AND NOTHING WAS STORED')
    })
  })

  it('AN INVENTED ROLE IS REFUSED, naming the three that exist', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 540), { role: 'verified' })
      assert.equal(response.status, 400)
      assert.match((await response.json()).error, /complaint, before, after/)
      assert.equal(storedRoles(id).length, 0)
    })
  })

  it('OMITTING THE ROLE STILL WORKS AND STILL MEANS NULL — backward compatible', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 550))
      assert.equal(response.status, 201)
      assert.equal((await response.json()).data.role, null)
      assert.equal(storedRoles(id)[0].evidence_role, null)
    })
  })

  it('a citizen cannot attach a photograph to a repair task', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 560), {
        role: 'before',
        taskId: `TSK-${'a'.repeat(32)}`,
      })
      assert.equal(response.status, 400)
      assert.equal(storedRoles(id).length, 0)
    })
  })

  it('a citizen cannot upload to someone else’s complaint', async () => {
    const owner = account('citizen')
    const stranger = account('citizen')
    const id = complaint(owner.user.id)
    await withServer(async (base) => {
      const response = await citizenUpload(base, stranger.token, id, jpeg(LEGIBLE + 570), { role: 'before' })
      assert.equal(response.status, 404, 'unknown and not-yours answer alike')
      assert.equal(storedRoles(id).length, 0)
    })
  })
})

// ===========================================================================
// 2. An officer's upload
// ===========================================================================

describe('an officer attaches the after photograph', () => {
  it('AN AUTHORISED OFFICER MAY UPLOAD "after"', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 600), { role: 'after' })
      assert.equal(response.status, 201)
      const data = (await response.json()).data
      assert.equal(data.role, 'after')
      assert.equal(data.grievanceId, id)
      assert.equal(storedRoles(id)[0].evidence_role, 'after', 'STORED, NOT JUST ECHOED')
    })
  })

  it('an officer may also record the state found on arrival', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      assert.equal((await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 610), { role: 'before' })).status, 201)
      assert.equal(storedRoles(id)[0].evidence_role, 'before')
    })
  })

  it('AN OFFICER MAY NOT SPEAK FOR THE CITIZEN - "complaint" is refused', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 620), { role: 'complaint' })
      assert.equal(response.status, 403)
      assert.equal(storedRoles(id).length, 0)
    })
  })

  it('ANOTHER DEPARTMENT CANNOT UPLOAD, AND CANNOT READ', async () => {
    const citizen = account('citizen')
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      const refused = await officerUpload(base, roads.token, id, jpeg(LEGIBLE + 630), { role: 'after' })
      assert.equal(refused.status, 403)
      assert.match((await refused.json()).error, /not in your department/i)
      assert.equal(storedRoles(id).length, 0, 'NOTHING REACHED THE TABLE')

      // And the department that does hold it is unaffected.
      assert.equal((await officerUpload(base, water.token, id, jpeg(LEGIBLE + 640), { role: 'after' })).status, 201)

      // Reading is refused for the same officer, separately.
      const list = await get(base, `/api/my-department/grievances/${id}/evidence`, roads.token)
      assert.equal(list.status, 403)
    })
  })

  it('an officer with no department is refused', async () => {
    const citizen = account('citizen')
    const orphan = account('officer', null)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await officerUpload(base, orphan.token, id, jpeg(LEGIBLE + 650), { role: 'after' })
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /not assigned to a department/i)
    })
  })

  it('A PROTECTED CASE REFUSES THE UPLOAD, as it refuses the read', async () => {
    // An officer who may not see the before photograph must not be asked to
    // supply half of a comparison they cannot look at.
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id, { categoryId: SENSITIVE })
    await withServer(async (base) => {
      const response = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 660), { role: 'after' })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).code, 'RESTRICTED_CATEGORY')
      assert.equal(storedRoles(id).length, 0)
    })
  })

  it('A CITIZEN CANNOT REACH THE OFFICER UPLOAD ROUTE AT ALL', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      assert.equal((await officerUpload(base, citizen.token, id, jpeg(LEGIBLE + 670), { role: 'after' })).status, 403)
    })
  })

  it('an unauthenticated upload is refused', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/my-department/grievances/${id}/evidence?role=after`, {
        method: 'POST',
        headers: { 'content-type': 'image/jpeg' },
        body: jpeg(LEGIBLE + 680),
      })
      assert.equal(response.status, 401)
    })
  })
})

// ===========================================================================
// 2b. THE SERVICE FAILS CLOSED WHEN A ROUTE SAYS NOTHING
// ===========================================================================

describe('a route that does not state its role rule', () => {
  // receiveEvidence used to read an omitted `allowedRoles` as "every role is
  // fine", so a future route that forgot to pass one would silently let any
  // caller declare a photograph to be the proof that a repair was finished.
  // Exercised against the service directly, because the point is what happens
  // when a ROUTE forgets - which no existing route does.

  const requestFor = (query) => ({
    headers: { 'content-type': 'image/jpeg' },
    query,
    // The body is never reached: the role is refused before a byte is read.
    on: () => {},
    pipe: () => {},
  })

  it('AN OMITTED allowedRoles PERMITS NO ROLE AT ALL', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await assert.rejects(
      () =>
        receiveEvidence({
          req: requestFor({ role: 'after' }),
          grievance: { id },
          uploaderId: citizen.user.id,
        }),
      (error) => {
        assert.equal(error.status, 403)
        assert.match(error.message, /cannot be attached as "after"/)
        return true
      },
    )
    assert.equal(storedRoles(id).length, 0, 'and nothing was stored')
  })

  it('"before" and "complaint" are refused by silence too', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    for (const role of ['before', 'complaint']) {
      await assert.rejects(
        () =>
          receiveEvidence({
            req: requestFor({ role }),
            grievance: { id },
            uploaderId: citizen.user.id,
          }),
        (error) => error.status === 403,
      )
    }
  })

  it('A MALFORMED allowedRoles IS READ AS "NONE", not as "all"', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    for (const malformed of [null, 'after', { after: true }, 42]) {
      await assert.rejects(
        () =>
          receiveEvidence({
            req: requestFor({ role: 'after' }),
            grievance: { id },
            uploaderId: citizen.user.id,
            allowedRoles: malformed,
          }),
        (error) => error.status === 403,
        `allowedRoles=${JSON.stringify(malformed)} must refuse`,
      )
    }
  })

  it('AN UNLABELLED UPLOAD IS STILL FINE WITH NO ROLE RULE AT ALL', async () => {
    // Fail-closed applies to CLAIMING a role, never to omitting one: an
    // unlabelled attachment is the ordinary case and predates roles existing.
    // It reaches the type check rather than the role check, which is the proof
    // that the role gate let it past.
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await assert.rejects(
      () =>
        receiveEvidence({
          req: { headers: { 'content-type': 'text/plain' }, query: {} },
          grievance: { id },
          uploaderId: citizen.user.id,
        }),
      (error) => {
        assert.equal(error.status, 415, 'refused for its TYPE, not for its role')
        return true
      },
    )
  })
})

// ===========================================================================
// 2c. THE PER-COMPLAINT CEILING
// ===========================================================================

describe('when the complaint is already full', () => {
  it('the officer can attach after/before evidence beyond the citizen cap', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      // EVIDENCE_MAX_PER_COMPLAINT is 6 for this suite.
      for (let i = 0; i < 6; i += 1) {
        const response = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 3000 + i))
        assert.equal(response.status, 201, `fill ${i}`)
      }

      const accepted = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 3100), {
        role: 'after',
      })
      assert.equal(accepted.status, 201, await accepted.text())
      assert.equal(storedRoles(id).length, 7)
      assert.equal(storedRoles(id).at(-1).evidence_role, 'after')
    })
  })

  it('the department before/after cap is separate and still enforced', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      for (let i = 0; i < 6; i += 1) {
        await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 5000 + i))
      }
      for (let i = 0; i < 6; i += 1) {
        const response = await officerUpload(
          base,
          officer.token,
          id,
          jpeg(LEGIBLE + 5100 + i),
          { role: i % 2 === 0 ? 'after' : 'before' },
        )
        assert.equal(response.status, 201, `department fill ${i}: ${await response.text()}`)
      }
      const refused = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 5200), {
        role: 'after',
      })
      assert.equal(refused.status, 409)
      const body = await refused.json()
      assert.equal(body.code, 'EVIDENCE_CAP_REACHED')
      assert.match(body.error, /departmental before\/after/i)
      assert.equal(storedRoles(id).length, 12)
    })
  })

  it('the citizen gets the sentence written for a citizen', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      for (let i = 0; i < 6; i += 1) {
        await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 4000 + i))
      }
      const refused = await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 4100))
      assert.equal(refused.status, 409)
      const body = await refused.json()
      assert.equal(body.code, 'EVIDENCE_CAP_REACHED')
      assert.match(body.error, /Withdraw one of your own photographs/i)
      assert.equal(storedRoles(id).length, 6)
    })
  })
})

// ===========================================================================
// 3. The task reference
// ===========================================================================

describe('attaching a photograph to a repair task', () => {
  const task = (grievanceId, departmentId, actorUserId) => {
    const id = newTaskId()
    createTask(
      {
        id,
        grievanceId,
        departmentId,
        title: 'Replace the burst section',
        status: 'ready',
        dependsOnTaskId: null,
        required: true,
        dueAt: null,
        createdAt: COMPLAINT_AT,
        updatedAt: COMPLAINT_AT,
      },
      { actorUserId },
    )
    return id
  }

  it('A TASK ON THIS COMPLAINT IS ACCEPTED AND RECORDED', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    const taskId = task(id, WATER, officer.user.id)

    await withServer(async (base) => {
      const response = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 700), { role: 'after', taskId })
      assert.equal(response.status, 201)
      assert.equal((await response.json()).data.taskId, taskId)
      assert.equal(storedRoles(id)[0].task_id, taskId)
    })
  })

  it('A TASK FROM ANOTHER COMPLAINT IS REFUSED', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const mine = complaint(citizen.user.id)
    const other = complaint(citizen.user.id)
    const foreignTask = task(other, WATER, officer.user.id)

    await withServer(async (base) => {
      const response = await officerUpload(base, officer.token, mine, jpeg(LEGIBLE + 710), {
        role: 'after',
        taskId: foreignTask,
      })
      assert.equal(response.status, 404)
      assert.match((await response.json()).error, /not on this complaint/i)
      assert.equal(storedRoles(mine).length, 0)
    })
  })

  it('an unknown task is refused, and a malformed one never reaches the lookup', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const unknown = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 720), {
        role: 'after',
        taskId: `TSK-${'f'.repeat(32)}`,
      })
      assert.equal(unknown.status, 404)

      const malformed = await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 730), {
        role: 'after',
        taskId: 'DROP TABLE grievance_tasks',
      })
      assert.equal(malformed.status, 400)
      assert.equal(storedRoles(id).length, 0)
    })
  })
})

// ===========================================================================
// 4. REAL UPLOAD -> REAL VERIFICATION. The gap that was missed.
// ===========================================================================

describe('the whole workflow, with no fixture rows at all', () => {
  it('A CITIZEN BEFORE PHOTO AND AN OFFICER AFTER PHOTO READ AS MATCHED', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      assert.equal(
        (
          await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 800), {
            role: 'before',
            capturedAt: '2026-12-01T10:00:00.000Z',
            lat: '19.1383',
            lng: '77.3210',
            accuracy: '12',
            source: 'device',
          })
        ).status,
        201,
      )
      assert.equal(
        (
          await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 900), {
            role: 'after',
            capturedAt: '2026-12-03T14:00:00.000Z',
            lat: '19.1384',
            lng: '77.3211',
            accuracy: '10',
            source: 'device',
          })
        ).status,
        201,
      )

      const preview = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data

      // selectPair found them. This is the exact assertion that would have
      // failed before the upload path could carry a role.
      assert.notEqual(preview.pair.beforeId, null, 'THE BEFORE PHOTO WAS FOUND')
      assert.notEqual(preview.pair.afterId, null, 'THE AFTER PHOTO WAS FOUND')
      assert.equal(preview.preview.outcome, 'MATCHED')
      assert.equal(preview.preview.reviewerRequired, true, 'and a person still decides')
      assert.ok(
        !preview.preview.reasons.some((r) => r.code === 'MISSING_BEFORE' || r.code === 'MISSING_AFTER'),
        'neither half is missing any more',
      )
    })
  })

  it('THE SAME PHOTOGRAPH SENT TWICE IS SUSPICIOUS, through real uploads', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    const identical = jpeg(LEGIBLE + 1024)

    await withServer(async (base) => {
      await citizenUpload(base, citizen.token, id, identical, {
        role: 'before',
        capturedAt: '2026-12-01T10:00:00.000Z',
      })
      await officerUpload(base, officer.token, id, identical, {
        role: 'after',
        capturedAt: '2026-12-03T14:00:00.000Z',
      })

      const finding = (
        await fetch(`${base}/api/my-department/grievances/${id}/verification`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${officer.token}` },
          body: '{}',
        }).then((r) => r.json())
      ).data

      assert.equal(finding.outcome, 'SUSPICIOUS')
      assert.ok(finding.findings.reasons.some((r) => r.code === 'IDENTICAL_TO_BEFORE'))
      assert.match(finding.summary, /does not mean anyone acted dishonestly/i)
    })
  })

  it('REAL UPLOADS WITH NO METADATA ARE UNCERTAIN, NEVER SUSPICIOUS', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1100), { role: 'before' })
      await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 1200), { role: 'after' })

      const preview = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data

      assert.equal(preview.preview.outcome, 'UNCERTAIN')
      assert.equal(preview.preview.signals.conflicting.length, 0, 'missing data accuses nobody')
      assert.ok(preview.preview.reasons.some((r) => r.code === 'NO_CAPTURE_TIME'))
    })
  })

  it('A ROLELESS UPLOAD IS STILL UNCERTAIN - the old behaviour, unchanged', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1300))
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1400))

      const preview = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data
      assert.equal(preview.preview.outcome, 'UNCERTAIN')
      assert.equal(preview.pair.beforeId, null)
      assert.equal(preview.pair.afterId, null)
      // AND THE PHOTOGRAPHS ARE STILL THERE. An unlabelled attachment is a
      // normal attachment; it simply cannot be compared.
      assert.equal(preview.evidence.length, 2)
    })
  })

  it('EXISTING NULL-ROLE RECORDS SURVIVE A LATER LABELLED UPLOAD', async () => {
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1500)) // the old world
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1600), { role: 'before' })
      await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 1700), { role: 'after' })

      const rows = storedRoles(id)
      assert.equal(rows.length, 3)
      assert.deepEqual(
        rows.map((r) => r.evidence_role),
        [null, 'before', 'after'],
        'THE UNLABELLED ROW IS UNTOUCHED',
      )
      assert.equal(listEvidence(id).length, 3, 'and all three are still listed')
    })
  })

  it('A CITIZEN CANNOT WITHDRAW THE DEPARTMENT’S AFTER PHOTOGRAPH', async () => {
    // THE DEFECT THIS DEFENDS AGAINST, STATED PLAINLY.
    //
    // Before officers could upload, every row on a complaint had been attached
    // by that complaint's own citizen, so "the complaint is yours" and "the
    // photograph is yours" were the same sentence and one check did both jobs.
    // Extension 04 broke that equivalence, and for a while the citizen could
    // call DELETE on the department's after photograph: the row would be
    // marked withdrawn, selectPair excludes withdrawn rows, and the finding
    // would fall back to UNCERTAIN with the after photograph "missing".
    //
    // THE SUBJECT OF A VERIFICATION COULD HAVE DELETED THE HALF THEY DID NOT
    // WRITE. That is what the assertions below exist to stop.
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)

    await withServer(async (base) => {
      // A complete, healthy pair, so the test can show that a MATCHED
      // verification survives the attempt intact rather than merely that one
      // already-UNCERTAIN finding stayed UNCERTAIN.
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 2000), {
        role: 'before',
        capturedAt: '2026-12-01T10:00:00.000Z',
        lat: '19.1383',
        lng: '77.3210',
        accuracy: '12',
        source: 'device',
      })
      const after = (
        await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 2100), {
          role: 'after',
          capturedAt: '2026-12-03T14:00:00.000Z',
          lat: '19.1384',
          lng: '77.3211',
          accuracy: '10',
          source: 'device',
        }).then((r) => r.json())
      ).data

      const before = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then(
          (r) => r.json(),
        )
      ).data
      assert.equal(before.preview.outcome, 'MATCHED', 'precondition: the comparison is healthy')

      const refused = await fetch(`${base}/api/my/evidence/${after.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${citizen.token}` },
      })
      assert.equal(refused.status, 403)
      const body = await refused.json()
      assert.match(body.error, /attached by the department/i)

      // IT NAMES NO OFFICER, NO ACCOUNT AND NO DEPARTMENT ID.
      const serialised = JSON.stringify(body)
      assert.equal(serialised.includes(officer.user.id), false, 'no uploader id')
      assert.equal(serialised.includes(officer.user.name), false, 'no uploader name')
      assert.equal(serialised.includes(officer.user.email), false, 'no uploader e-mail')
      assert.equal(serialised.includes(WATER), false, 'no department id')

      // THE STATUS DID NOT CHANGE.
      const row = db.prepare('SELECT status, withdrawn_at FROM grievance_evidence WHERE id = ?').get(after.id)
      assert.equal(row.status, 'stored')
      assert.equal(row.withdrawn_at, null)

      // AND THE VERIFICATION IS UNCHANGED - the pair is still complete.
      const preview = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data
      assert.equal(preview.pair.afterId, after.id, 'the after photograph is still the after photograph')
      assert.equal(preview.preview.outcome, 'MATCHED', 'and the verification is exactly as it was')
      assert.ok(
        !preview.preview.reasons.some((r) => r.code === 'MISSING_AFTER'),
        'the half the citizen tried to remove is still there',
      )
    })
  })

  it('A CITIZEN STILL WITHDRAWS THEIR OWN PHOTOGRAPH, exactly as before', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const mine = (
        await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 2200), { role: 'before' }).then(
          (r) => r.json(),
        )
      ).data

      const response = await fetch(`${base}/api/my/evidence/${mine.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${citizen.token}` },
      })
      assert.equal(response.status, 200)
      assert.equal(
        db.prepare('SELECT status FROM grievance_evidence WHERE id = ?').get(mine.id).status,
        'withdrawn',
      )
    })
  })

  it('an unlabelled photograph the citizen uploaded is still theirs to withdraw', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      const mine = (
        await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 2300)).then((r) => r.json())
      ).data
      const response = await fetch(`${base}/api/my/evidence/${mine.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${citizen.token}` },
      })
      assert.equal(response.status, 200)
    })
  })

  it('A STRANGER STILL GETS 404, NOT 403 - the leak guard is unchanged', async () => {
    // The 403 above is only for a photograph on the caller's OWN complaint.
    // Someone else's complaint must still be indistinguishable from one that
    // does not exist.
    const owner = account('citizen')
    const stranger = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(owner.user.id)
    await withServer(async (base) => {
      const theirs = (
        await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 2400), { role: 'after' }).then(
          (r) => r.json(),
        )
      ).data
      const response = await fetch(`${base}/api/my/evidence/${theirs.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${stranger.token}` },
      })
      assert.equal(response.status, 404)
      assert.equal(
        db.prepare('SELECT status FROM grievance_evidence WHERE id = ?').get(theirs.id).status,
        'stored',
      )
    })
  })

  it('the citizen may still SEE the department’s photograph on their own case', async () => {
    // Withdrawing it is not theirs to do; knowing it exists is. Hiding the
    // department's record of the repair from the person whose complaint it is
    // would be a worse answer than the defect this replaced.
    const citizen = account('citizen')
    const officer = account('officer', WATER)
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      await officerUpload(base, officer.token, id, jpeg(LEGIBLE + 2500), { role: 'after' })
      const list = (
        await get(base, `/api/my/grievances/${id}/evidence`, citizen.token).then((r) => r.json())
      ).data
      assert.equal(list.length, 1)
      assert.equal(list[0].role, 'after')
    })
  })

  it('the citizen sees their own photographs with the role they chose', async () => {
    const citizen = account('citizen')
    const id = complaint(citizen.user.id)
    await withServer(async (base) => {
      await citizenUpload(base, citizen.token, id, jpeg(LEGIBLE + 1800), { role: 'before' })
      const list = (await get(base, `/api/my/grievances/${id}/evidence`, citizen.token).then((r) =>
        r.json(),
      )).data
      assert.equal(list.length, 1)
      assert.equal(list[0].role, 'before')
      // AND STILL NO STORAGE LOCATION, which roles did not change.
      assert.equal(Object.hasOwn(list[0], 'storageKey'), false)
    })
  })
})
