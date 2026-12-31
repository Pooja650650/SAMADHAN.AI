import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// ACCEPTING A COMPLAINT, AND HANDING ONE BACK.
//
// THE CLAIMS THIS SUITE EXISTS TO DEFEND:
//
//   A RETURN CLOSES NOTHING. The complaint keeps its status, its reference
//   number, its deadline and its row. This is the claim that matters most:
//   policy/rules.js states that rejecting a citizen's complaint is not an
//   outcome this system produces, and an officer-facing "reject" button is
//   exactly where that rule would be broken by accident.
//
//   A DEPARTMENT ANSWERS ONLY FOR ITS OWN CASES. The scope is re-established
//   from the database on every request, so knowing an identifier is not
//   enough and nothing in the body can widen it.
//
//   AN ANSWER IS GIVEN ONCE. The second attempt is refused against the stored
//   record, not against whatever the browser believed.
//
//   A RETURN MUST SAY WHY, and the server is what enforces that.
//
//   NEITHER AN ADMIN NOR A CITIZEN CAN ANSWER FOR A DEPARTMENT.
//
// Routers are mounted exactly as index.js mounts them, with the same guards.
// index.js itself is never imported and no production server is started. The
// database is a temporary one, guarded before the first DB-dependent import.
//
// NO REAL CITIZEN DATA. Every name is invented; e-mail domains are .invalid.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'intake-decision' })

const { db } = await openDatabase()
const { requireAuth, requireRole, hashPassword, createSessionForUser, ROLES } = await import(
  '../src/auth.js'
)
const { authRouter } = await import('../src/routes/auth.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, getGrievance, listNotifications } = await import(
  '../src/repository.js'
)
const { DECISION_ACTIONS } = await import('../src/policy/intakeDecision.js')

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  // The SAME guards index.js uses, and the same ones only.
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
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

const send = (base, route, { method = 'GET', token, body } = {}) =>
  fetch(`${base}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const body = async (response) => await response.json()

let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  return { user, token: createSessionForUser(user.id) }
}

const D002_OFFICER = account(ROLES.OFFICER, 'D002')
const D003_OFFICER = account(ROLES.OFFICER, 'D003')
const CITIZEN = account(ROLES.CITIZEN)
const ADMIN = account(ROLES.ADMIN)

let made = 0
/** A routed complaint with the Routing Agent event a real one would carry. */
function grievance({ departmentId = 'D002', status = 'open', routedAt = null } = {}) {
  made += 1
  const at = new Date(Date.parse('2026-12-01T00:00:00.000Z') + made * 60_000).toISOString()
  const row = createGrievance({
    id: `GRV-I-${String(made).padStart(4, '0')}`,
    userId: CITIZEN.user.id,
    title: 'Water pressure low in the ward',
    description: 'SECRET-DESCRIPTION-TEXT',
    citizen: 'Invented Person',
    email: 'invented.person@example.invalid',
    phone: '+91 00000 00000',
    category: 'Water Supply',
    department: 'Water Board',
    location: 'Ward 4',
    status,
    priority: 'medium',
    channel: 'Web',
    createdAt: at,
    updatedAt: at,
    slaHours: 72,
    dueAt: new Date(Date.parse(at) + 72 * 3_600_000).toISOString(),
    tags: [],
    timeline: [
      { at, actor: 'Citizen', action: 'Grievance submitted', note: null, type: 'citizen' },
      {
        at: routedAt ?? at,
        actor: 'Routing Agent',
        action: 'Routed to Water Board',
        note: null,
        type: 'system',
      },
    ],
  })
  if (departmentId !== undefined) {
    db.prepare('UPDATE grievances SET department_id = ? WHERE id = ?').run(departmentId, row.id)
  }
  return row.id
}

const route = (id) => `/api/my-department/grievances/${id}/intake-decision`

const decide = (base, id, payload, token = D002_OFFICER.token) =>
  send(base, route(id), { method: 'POST', token, body: payload })

// ===========================================================================

describe('reading the question changes nothing', () => {
  it('an open, unanswered case is reported as waiting for the department', async () => {
    const id = grievance()
    await withServer(async (base) => {
      const response = await send(base, route(id), { token: D002_OFFICER.token })
      assert.equal(response.status, 200)
      const { data } = await body(response)
      assert.equal(data.grievanceId, id)
      assert.equal(data.status, 'open')
      assert.equal(data.pending, true)
      assert.equal(data.decided, false)
      assert.equal(data.decision, null)
    })
    // READ-ONLY: the record is untouched by having been looked at.
    const after = getGrievance(id)
    assert.equal(after.status, 'open')
    assert.equal(after.timeline.length, 2)
  })

  it('ANOTHER DEPARTMENT IS REFUSED, and told it is a scope problem', async () => {
    const id = grievance({ departmentId: 'D002' })
    await withServer(async (base) => {
      const response = await send(base, route(id), { token: D003_OFFICER.token })
      assert.equal(response.status, 403)
      const payload = await body(response)
      assert.match(payload.error, /not in your department/i)
      // The complaint text never travels on a refusal.
      assert.ok(!JSON.stringify(payload).includes('SECRET-DESCRIPTION-TEXT'))
    })
  })

  it('an unrouted complaint belongs to no department queue', async () => {
    const id = grievance({ departmentId: null })
    await withServer(async (base) => {
      assert.equal((await send(base, route(id), { token: D002_OFFICER.token })).status, 403)
    })
  })
})

describe('accepting a complaint starts work on it', () => {
  it('the status moves Open -> In progress and BOTH events are written', async () => {
    const id = grievance()
    await withServer(async (base) => {
      const response = await decide(base, id, { decision: 'ACCEPTED' })
      assert.equal(response.status, 200)
      const { data } = await body(response)
      assert.equal(data.status, 'in-progress')
      assert.equal(data.decision, 'ACCEPTED')
      assert.equal(data.decided, true)
      assert.equal(data.pending, false)
    })

    const after = getGrievance(id)
    assert.equal(after.status, 'in-progress')

    const actions = after.timeline.map((event) => event.action)
    assert.ok(actions.includes(DECISION_ACTIONS.ACCEPTED), 'the decision is on the record')
    assert.ok(actions.includes('Status changed to In progress'), 'and so is the status change')
  })

  it('THE OFFICER IS NAMED ON THE DECISION AND NOT ON THE CITIZEN EVENT', async () => {
    const id = grievance()
    await withServer(async (base) => await decide(base, id, { decision: 'ACCEPTED' }))

    const timeline = getGrievance(id).timeline
    const decision = timeline.find((event) => event.action === DECISION_ACTIONS.ACCEPTED)
    const statusChange = timeline.find((event) => event.action === 'Status changed to In progress')

    assert.match(decision.note, new RegExp(D002_OFFICER.user.id))
    assert.match(decision.note, /D002/)
    // src/citizen.js shows the status-change event to the citizen, so the
    // internal user id and department code must not be in it.
    assert.ok(!statusChange.note.includes(D002_OFFICER.user.id))
    assert.ok(!statusChange.note.includes('D002'))
  })

  it('the citizen is told, in the sentence their browser can translate', async () => {
    const id = grievance()
    await withServer(async (base) => await decide(base, id, { decision: 'ACCEPTED' }))

    const notice = listNotifications(CITIZEN.user.id).find((row) => row.grievanceId === id)
    assert.ok(notice, 'the citizen was notified')
    assert.equal(notice.title, 'Complaint in progress')
    // src/user/notificationText.js keys on exactly this shape.
    assert.match(notice.message, new RegExp(`^Your complaint ${id} is now In progress\\.`))
  })

  it('an acceptance does not trouble the administrators', async () => {
    const before = listNotifications(ADMIN.user.id).length
    const id = grievance()
    await withServer(async (base) => await decide(base, id, { decision: 'ACCEPTED' }))
    assert.equal(listNotifications(ADMIN.user.id).length, before)
  })
})

describe('RETURNING A COMPLAINT CLOSES NOTHING', () => {
  it('the case keeps its status, its reference number and its deadline', async () => {
    const id = grievance()
    const before = getGrievance(id)

    await withServer(async (base) => {
      const response = await decide(base, id, {
        decision: 'REJECTED',
        reason: 'This is a drainage blockage, which Municipal Sanitation handles.',
      })
      assert.equal(response.status, 200)
      const { data } = await body(response)
      assert.equal(data.status, 'open', 'a return does not change the status')
      assert.equal(data.decision, 'REJECTED')
    })

    const after = getGrievance(id)
    assert.ok(after, 'the complaint still exists')
    assert.equal(after.id, before.id, 'the reference number is kept')
    assert.equal(after.status, 'open', 'it is still open')
    assert.equal(after.dueAt, before.dueAt, 'the deadline is untouched')
    assert.notEqual(after.status, 'resolved')
  })

  it('the reason is recorded against the officer who wrote it', async () => {
    const id = grievance()
    const reason = 'The pipeline on this road belongs to the Public Works department.'
    await withServer(async (base) => await decide(base, id, { decision: 'REJECTED', reason }))

    const event = getGrievance(id).timeline.find(
      (row) => row.action === DECISION_ACTIONS.REJECTED,
    )
    assert.ok(event)
    assert.match(event.note, new RegExp(D002_OFFICER.user.id))
    assert.match(event.note, /Public Works department/)
    assert.equal(event.type, 'human')
    assert.equal(event.actor, 'Officer')
  })

  it('THE ADMINISTRATORS ARE TOLD, because only they can re-route it', async () => {
    const id = grievance()
    await withServer(
      async (base) =>
        await decide(base, id, {
          decision: 'REJECTED',
          reason: 'This street light fault is for the State Electricity Board.',
        }),
    )

    const notice = listNotifications(ADMIN.user.id).find((row) => row.grievanceId === id)
    assert.ok(notice, 'an administrator was notified')
    assert.match(notice.message, /still open and needs re-routing/i)
    assert.match(notice.message, /State Electricity Board/)
  })

  it('and so is the citizen, in a sentence that does not say "rejected"', async () => {
    const id = grievance()
    await withServer(
      async (base) =>
        await decide(base, id, {
          decision: 'REJECTED',
          reason: 'This belongs to the Sanitation department.',
        }),
    )

    const notice = listNotifications(CITIZEN.user.id).find((row) => row.grievanceId === id)
    assert.ok(notice)
    assert.equal(notice.title, 'Complaint being re-checked')
    assert.match(notice.message, /remains open/i)
    assert.ok(!/reject/i.test(notice.message), 'a citizen is never told they were rejected')
    assert.ok(!/closed/i.test(notice.message))
  })

  it('A RETURN MUST SAY WHY, and the SERVER is what enforces it', async () => {
    const id = grievance()
    await withServer(async (base) => {
      for (const reason of [undefined, '', '   ', 'not ours', 'wrong dept']) {
        const response = await decide(base, id, { decision: 'REJECTED', reason })
        assert.equal(response.status, 400, String(reason))
        assert.equal((await body(response)).code, 'RETURN_REASON_REQUIRED')
      }
    })
    // Nothing was recorded by any of those attempts.
    const timeline = getGrievance(id).timeline
    assert.ok(!timeline.some((event) => event.action === DECISION_ACTIONS.REJECTED))
    assert.equal(getGrievance(id).status, 'open')
  })
})

describe('an answer is given once, and only by the department that holds the case', () => {
  it('the second answer is refused against the STORED record', async () => {
    const id = grievance()
    await withServer(async (base) => {
      const first = await decide(base, id, {
        decision: 'REJECTED',
        reason: 'This is a sanitation matter, not a water supply one.',
      })
      assert.equal(first.status, 200)

      const second = await decide(base, id, {
        decision: 'ACCEPTED',
      })
      assert.equal(second.status, 409)
      assert.equal((await body(second)).code, 'INTAKE_ALREADY_DECIDED')
    })
    assert.equal(getGrievance(id).status, 'open')
  })

  it('a case that is no longer open cannot be taken up', async () => {
    const id = grievance({ status: 'resolved' })
    await withServer(async (base) => {
      const response = await decide(base, id, { decision: 'ACCEPTED' })
      assert.equal(response.status, 409)
      assert.equal((await body(response)).code, 'INTAKE_ALREADY_DECIDED')
    })
    assert.equal(getGrievance(id).status, 'resolved')
  })

  it('ANOTHER DEPARTMENT CANNOT ANSWER, whatever it sends', async () => {
    const id = grievance({ departmentId: 'D002' })
    await withServer(async (base) => {
      const response = await decide(
        base,
        id,
        { decision: 'ACCEPTED', departmentId: 'D002' },
        D003_OFFICER.token,
      )
      assert.equal(response.status, 403)
    })
    assert.equal(getGrievance(id).status, 'open', 'nothing was recorded')
  })

  it('AN ADMIN AND A CITIZEN ARE BOTH REFUSED BY THE MOUNT', async () => {
    const id = grievance()
    await withServer(async (base) => {
      // `null`, not `undefined`: the helper's default parameter would hand the
      // call an officer token and quietly test nothing.
      for (const token of [ADMIN.token, CITIZEN.token, null]) {
        const response = await decide(base, id, { decision: 'ACCEPTED' }, token)
        assert.ok(response.status === 401 || response.status === 403, String(response.status))
      }
    })
    assert.equal(getGrievance(id).status, 'open')
  })

  it('an unrecognised decision is refused and records nothing', async () => {
    const id = grievance()
    await withServer(async (base) => {
      for (const decision of ['CLOSE', 'DELETE', 'RESOLVED', '', null, 42, { decision: 'x' }]) {
        const response = await decide(base, id, { decision, reason: 'a long enough sentence here' })
        assert.equal(response.status, 400, JSON.stringify(decision))
      }
    })
    const after = getGrievance(id)
    assert.equal(after.status, 'open')
    assert.equal(after.timeline.length, 2, 'nothing was appended')
  })
})

describe('a re-routed complaint is asked afresh', () => {
  it('the department it has just arrived in may answer, whatever the last one said', async () => {
    // D002 returns the case. An administrator re-triages it, which writes a
    // new Routing Agent event. The question now belongs to whoever holds it.
    const id = grievance()
    await withServer(async (base) => {
      await decide(base, id, {
        decision: 'REJECTED',
        reason: 'This is a sanitation matter and not a water supply one.',
      })
      const refused = await decide(base, id, { decision: 'ACCEPTED' })
      assert.equal(refused.status, 409, 'still answered, before any re-routing')
    })

    // The administrator's re-triage, as agents/routing.js writes it.
    db.prepare(
      `INSERT INTO timeline_events (grievance_id, at, actor, action, note, type)
       VALUES (?, ?, 'Routing Agent', 'Routed to Municipal Sanitation', NULL, 'system')`,
    ).run(id, new Date().toISOString())
    db.prepare('UPDATE grievances SET department_id = ? WHERE id = ?').run('D003', id)

    await withServer(async (base) => {
      const response = await send(base, route(id), { token: D003_OFFICER.token })
      const { data } = await body(response)
      assert.equal(data.pending, true, 'the new department is asked')
      assert.equal(data.decided, false)

      const accepted = await decide(base, id, { decision: 'ACCEPTED' }, D003_OFFICER.token)
      assert.equal(accepted.status, 200)
    })
    assert.equal(getGrievance(id).status, 'in-progress')
  })
})
