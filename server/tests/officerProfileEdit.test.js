import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EDITING AN OFFICER'S PROFILE - name, email, department.
//
// WHAT MAKES THE DEPARTMENT THE INTERESTING FIELD. An officer's department is
// the whole of their authorization: routes/myDepartment.js scopes every query
// with `department_id = ?` taken FROM THE SESSION (myDepartment.js:130-137),
// and requireAuth rebuilds req.user from a JOIN against `users` on EVERY
// request (repository.findSessionWithUser). So a department change takes
// effect on the officer's very next call - there is no window in which an old
// token still carries the old department.
//
// WHAT A TRANSFER MUST NOT TOUCH. No table links an officer ACCOUNT to a
// grievance: `assigned_to` is free text from a hardcoded demo pool, not a user
// id, and carries no foreign key. duplicate_decisions.decided_department_id is
// a SNAPSHOT written at decision time (duplicates.js:255) and is history. A
// transfer therefore updates one row in `users` and nothing else - which is
// asserted below rather than assumed.
//
// Real routers, real guards, mounted as index.js mounts them, against a
// TEMPORARY database. index.js is never imported.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'officeredit' })

const { db } = await openDatabase()
const { ROLES, createSessionForUser, hashPassword, requireAdmin, requireAuth, requireRole } =
  await import('../src/auth.js')
const { authRouter } = await import('../src/routes/auth.js')
const { officersRouter } = await import('../src/routes/officers.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { HttpError } = await import('../src/errors.js')
const { createGrievance, createUser, findUserById } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

const openServers = new Set()
after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  resetLookups()
})

// SYNTHETIC lookups. No official CSV is read, and the department ids below are
// the only ones that exist as far as validation is concerned.
setLookups(
  buildLookupsFromRows({
    categories: [
      {
        category_id: 'C001',
        category: 'Water Supply',
        subcategory: 'Pipeline leakage',
        responsible_department_id: 'D01',
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 5,
        default_priority: 'medium',
      },
    ],
    departments: [
      { department_id: 'D01', department_name: 'Public Works' },
      { department_id: 'D02', department_name: 'Water Board' },
    ],
  }),
)

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/officers', requireAuth, requireAdmin, officersRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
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

const send = (base, route, { method = 'GET', token, body } = {}) =>
  fetch(`${base}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const NOW = '2026-12-21T09:00:00.000Z'
let seq = 0

function makeUser(role, departmentId = null) {
  seq += 1
  const id = `USR-${role}-${seq}`
  const email = `${role}${seq}@example.invalid`
  createUser({
    id,
    name: `${role} ${seq}`,
    email,
    phone: null,
    passwordHash: hashPassword('correct-horse-battery'),
    role,
    departmentId,
    createdAt: NOW,
    updatedAt: NOW,
  })
  return { id, email, token: createSessionForUser(id) }
}

const admin = makeUser(ROLES.ADMIN)
const citizen = makeUser(ROLES.CITIZEN)

function seedGrievance(id, departmentId) {
  createGrievance({
    id,
    userId: null,
    title: 'Pipeline leakage',
    description: 'Water on the road.',
    citizen: 'Someone',
    email: null,
    phone: null,
    category: 'Water Supply',
    department: 'Water Board',
    departmentId,
    location: 'Ward 5',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-23T09:00:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'x',
    aiConfidence: 50,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Duty Officer',
    tags: [],
    timeline: [],
  })
  return id
}

const patch = (base, id, body, token) =>
  send(base, `/api/officers/${id}`, { method: 'PATCH', token, body })

// ===========================================================================
// Editing the simple fields
// ===========================================================================

describe('an admin can edit an officer name and email', () => {
  it('CHANGES THE NAME', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { name: 'Priya Desai' }, admin.token)
      const raw = await res.text()
      assert.equal(res.status, 200, raw)
      assert.equal(JSON.parse(raw).data.name, 'Priya Desai')
    })
    assert.equal(findUserById(officer.id).name, 'Priya Desai')
  })

  it('CHANGES THE EMAIL', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { email: 'Priya.New@Example.Invalid' }, admin.token)
      assert.equal(res.status, 200)
      const body = await res.json()
      // Normalised the same way registration normalises it.
      assert.equal(body.data.email, 'priya.new@example.invalid')
    })
  })

  it('and the new email is the one they sign in with', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      await patch(base, officer.id, { email: 'moved@example.invalid' }, admin.token)
      const login = await send(base, '/api/auth/login', {
        method: 'POST',
        body: { email: 'moved@example.invalid', password: 'correct-horse-battery' },
      })
      assert.equal(login.status, 200)
    })
  })

  it('REJECTS AN EMAIL ANOTHER ACCOUNT ALREADY HAS', async () => {
    const taken = makeUser(ROLES.OFFICER, 'D01')
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { email: taken.email }, admin.token)
      assert.equal(res.status, 409)
      const body = await res.json()
      assert.match(body.error, /email/i)
    })
    assert.equal(findUserById(officer.id).email, officer.email, 'unchanged')
  })

  it('but re-saving an officer OWN email is not a clash', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { email: officer.email, name: 'Same Email' }, admin.token)
      assert.equal(res.status, 200)
    })
  })

  it('rejects an empty name, a malformed email and an empty request', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    const before = findUserById(officer.id)
    await withServer(async (base) => {
      assert.equal((await patch(base, officer.id, { name: '   ' }, admin.token)).status, 400)
      assert.equal((await patch(base, officer.id, { email: 'not-an-email' }, admin.token)).status, 400)
      assert.equal((await patch(base, officer.id, {}, admin.token)).status, 400)
    })
    // A refused edit changes nothing, not even updated_at.
    assert.deepEqual(findUserById(officer.id), before)
  })
})

// ===========================================================================
// Department transfer
// ===========================================================================

describe('an admin can transfer an officer to another department', () => {
  it('CHANGES THE DEPARTMENT, VALIDATED AGAINST THE OFFICIAL DIRECTORY', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { departmentId: 'D02' }, admin.token)
      assert.equal(res.status, 200, await res.text())
    })
    assert.equal(findUserById(officer.id).departmentId, 'D02')
  })

  it('REFUSES A DEPARTMENT THAT IS NOT IN THE DIRECTORY', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const res = await patch(base, officer.id, { departmentId: 'D99' }, admin.token)
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.match(body.error, /department/i)
    })
    assert.equal(findUserById(officer.id).departmentId, 'D01', 'unchanged')
  })

  it('THE TRANSFER TAKES EFFECT ON THE VERY NEXT REQUEST, WITH NO RE-LOGIN', async () => {
    // requireAuth rebuilds req.user from a JOIN against `users`, so the token
    // the officer is already holding carries the NEW department immediately.
    const officer = makeUser(ROLES.OFFICER, 'D01')
    seedGrievance('GRV-2026-9101', 'D01')
    seedGrievance('GRV-2026-9102', 'D02')

    await withServer(async (base) => {
      const before = await (
        await send(base, '/api/my-department/grievances', { token: officer.token })
      ).json()
      const beforeIds = (before.data ?? []).map((row) => row.id)
      assert.ok(beforeIds.includes('GRV-2026-9101'), 'sees D01 before')
      assert.ok(!beforeIds.includes('GRV-2026-9102'), 'does not see D02 before')

      await patch(base, officer.id, { departmentId: 'D02' }, admin.token)

      const after = await (
        await send(base, '/api/my-department/grievances', { token: officer.token })
      ).json()
      const afterIds = (after.data ?? []).map((row) => row.id)
      assert.ok(afterIds.includes('GRV-2026-9102'), 'sees D02 after')
      assert.ok(
        !afterIds.includes('GRV-2026-9101'),
        'MUST NOT still reach the old department',
      )
    })
  })

  it('AND NOT ONE COMPLAINT IS MOVED, REWRITTEN OR DELETED', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    seedGrievance('GRV-2026-9111', 'D01')
    seedGrievance('GRV-2026-9112', 'D02')

    const before = db.prepare('SELECT id, department_id, status, assigned_to, updated_at FROM grievances ORDER BY id').all()
    const timelineBefore = db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n

    await withServer(async (base) => {
      await patch(base, officer.id, { departmentId: 'D02' }, admin.token)
    })

    const after = db.prepare('SELECT id, department_id, status, assigned_to, updated_at FROM grievances ORDER BY id').all()
    assert.deepEqual(after, before, 'the grievance table must be byte-for-byte unchanged')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n, timelineBefore)
  })

  it('and a decision already recorded keeps the department it was made in', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    const a = seedGrievance('GRV-2026-9121', 'D01')
    const b = seedGrievance('GRV-2026-9122', 'D01')
    const suggestion = db
      .prepare(
        `INSERT INTO duplicate_suggestions
           (grievance_id, candidate_id, pair_key, similarity, shared_terms, relevance, category_id, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(a, b, `${a}|${b}`, 0.9, 3, 0.9, 'C001', NOW)
    db.prepare(
      `INSERT INTO duplicate_decisions
         (suggestion_id, decision, decided_by, decided_role, decided_department_id, decided_at, request_key)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(suggestion.lastInsertRowid, 'CONFIRMED', officer.id, 'officer', 'D01', NOW, 'rk-edit-1')

    const before = db.prepare('SELECT * FROM duplicate_decisions WHERE request_key = ?').get('rk-edit-1')

    await withServer(async (base) => {
      await patch(base, officer.id, { departmentId: 'D02' }, admin.token)
    })

    const after = db.prepare('SELECT * FROM duplicate_decisions WHERE request_key = ?').get('rk-edit-1')
    assert.deepEqual(after, before, 'history is a snapshot, never rewritten')
    assert.equal(after.decided_department_id, 'D01', 'it was decided in D01 and always will have been')
  })
})

// ===========================================================================
// Authorisation and scope
// ===========================================================================

describe('only an admin, and only officer accounts', () => {
  it('an officer cannot edit anyone, including themselves', async () => {
    const victim = makeUser(ROLES.OFFICER, 'D01')
    const actor = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      assert.equal((await patch(base, victim.id, { name: 'X' }, actor.token)).status, 403)
      assert.equal((await patch(base, actor.id, { name: 'X' }, actor.token)).status, 403)
    })
    assert.notEqual(findUserById(victim.id).name, 'X')
  })

  it('a citizen cannot, and an anonymous caller cannot', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      assert.equal((await patch(base, officer.id, { name: 'X' }, citizen.token)).status, 403)
      assert.equal((await patch(base, officer.id, { name: 'X' }, undefined)).status, 401)
    })
    assert.notEqual(findUserById(officer.id).name, 'X')
  })

  it('A CITIZEN ACCOUNT CANNOT BE EDITED THROUGH THIS ENDPOINT', async () => {
    const target = makeUser(ROLES.CITIZEN)
    const before = findUserById(target.id)
    await withServer(async (base) => {
      const res = await patch(base, target.id, { name: 'Hijacked' }, admin.token)
      assert.ok([403, 404].includes(res.status), `unexpected ${res.status}`)
    })
    assert.deepEqual(findUserById(target.id), before, 'the citizen row must be untouched')
  })

  it('AND NEITHER CAN AN ADMIN ACCOUNT, INCLUDING THEIR OWN', async () => {
    const other = makeUser(ROLES.ADMIN)
    await withServer(async (base) => {
      assert.ok([403, 404].includes((await patch(base, admin.id, { name: 'X' }, admin.token)).status))
      assert.ok([403, 404].includes((await patch(base, other.id, { name: 'X' }, admin.token)).status))
    })
    assert.notEqual(findUserById(admin.id).name, 'X')
    assert.notEqual(findUserById(other.id).name, 'X')
  })

  it('an unknown id is a 404', async () => {
    await withServer(async (base) => {
      assert.equal((await patch(base, 'USR-nope', { name: 'X' }, admin.token)).status, 404)
    })
  })
})

describe('what this endpoint will never change', () => {
  it('ROLE, ID AND PASSWORD ARE IGNORED HOWEVER THEY ARE SENT', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    const before = findUserById(officer.id)

    await withServer(async (base) => {
      await patch(
        base,
        officer.id,
        {
          name: 'Legit Change',
          role: 'admin',
          id: 'USR-hijack',
          password: 'new-password-123',
          passwordHash: 'x',
          createdAt: '1999-01-01T00:00:00.000Z',
        },
        admin.token,
      )
    })

    const after = findUserById(officer.id)
    assert.equal(after.name, 'Legit Change', 'the allowed field did change')
    assert.equal(after.role, 'officer', 'role is not a field a caller may set')
    assert.equal(after.id, before.id)
    assert.equal(after.passwordHash, before.passwordHash, 'the password is untouched')
    assert.equal(after.createdAt, before.createdAt)
  })

  it('and the officer can still sign in with their original password', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      await patch(base, officer.id, { name: 'Renamed', password: 'hacked' }, admin.token)
      const login = await send(base, '/api/auth/login', {
        method: 'POST',
        body: { email: officer.email, password: 'correct-horse-battery' },
      })
      assert.equal(login.status, 200)
    })
  })

  it('no password hash is ever returned', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const raw = await (await patch(base, officer.id, { name: 'Clean' }, admin.token)).text()
      assert.ok(!raw.includes('passwordHash'))
      assert.ok(!raw.includes('password_hash'))
    })
  })
})

describe('creation and listing still work', () => {
  it('an admin can still create an officer and see the roster', async () => {
    await withServer(async (base) => {
      const created = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: {
          name: 'Fresh Officer',
          email: 'fresh.officer@example.invalid',
          password: 'correct-horse-battery',
          departmentId: 'D02',
        },
      })
      assert.equal(created.status, 201, await created.text())

      const roster = await send(base, '/api/officers', { token: admin.token })
      assert.equal(roster.status, 200)
      const body = await roster.json()
      assert.ok(body.data.some((row) => row.email === 'fresh.officer@example.invalid'))
    })
  })
})
