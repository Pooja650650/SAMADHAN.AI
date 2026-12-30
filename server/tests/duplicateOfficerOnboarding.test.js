import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Stage 2B-3 - Officer onboarding (decision D-4).
//
// Exercises the REAL routers over HTTP behind the REAL guards, mounted exactly
// as index.js mounts them. index.js itself is never imported and no production
// server is started; each test opens an ephemeral listener on port 0 and
// closes it, as every existing route suite does.
//
// Temporary database only, guarded before the first DB-dependent import.
// Lookups are SYNTHETIC rows built in memory - no official dataset is read.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'officer' })

const { db } = await openDatabase()
const { ROLES, createSessionForUser, hashPassword, publicUser, requireAdmin, requireAuth, verifyPassword } =
  await import('../src/auth.js')
const { authRouter } = await import('../src/routes/auth.js')
const { officersRouter } = await import('../src/routes/officers.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, findUserByEmail, findUserById, updateUser } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { NEW_USER_COLUMNS, applyPhase1Migration } = await import('../src/data/migrations.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  resetLookups()
})

const LOOKUPS = buildLookupsFromRows({
  categories: [
    {
      category_id: 'C001',
      category: 'Road',
      subcategory: 'Pothole',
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
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/officers', requireAuth, requireAdmin, officersRouter)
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

let seq = 0
function makeUser(role, departmentId = null) {
  seq += 1
  const id = `USR-${role}-${seq}`
  const now = new Date().toISOString()
  createUser({
    id,
    name: `${role} ${seq}`,
    email: `${role}${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('correct-horse-battery'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  return { id, token: createSessionForUser(id) }
}

let admin
let citizen

beforeEach(() => {
  db.exec('DELETE FROM duplicate_decisions')
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM sessions')
  db.exec('DELETE FROM users')
  setLookups(LOOKUPS)
  admin = makeUser(ROLES.ADMIN)
  citizen = makeUser(ROLES.CITIZEN)
})

const OFFICER_BODY = {
  name: 'Department Officer',
  email: 'officer.new@example.invalid',
  password: 'Samadhan@123',
  departmentId: 'D01',
}

// ---------------------------------------------------------------------------

describe('migration: users.department_id is additive and idempotent', () => {
  it('the column and index exist after boot', () => {
    const columns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name)
    assert.ok(columns.includes('department_id'))
    assert.deepEqual(NEW_USER_COLUMNS.map((c) => c.name), ['department_id'])
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE name='idx_users_department'").get(),
      'the department index must exist',
    )
  })

  it('the column is NULLABLE and existing accounts keep NULL', () => {
    const info = db.prepare('PRAGMA table_info(users)').all().find((c) => c.name === 'department_id')
    assert.equal(info.notnull, 0, 'must be nullable')
    assert.equal(info.dflt_value, null, 'must have no default')
    assert.equal(findUserById(admin.id).departmentId, null, 'an admin has no department')
    assert.equal(findUserById(citizen.id).departmentId, null, 'a citizen has no department')
  })

  it('re-running the migration changes nothing', () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n
    const applied = applyPhase1Migration(db)
    assert.deepEqual(applied.userColumnsAdded, [], 'no user column may be added twice')
    assert.deepEqual(applied.columnsAdded, [])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)
    applyPhase1Migration(db)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)
  })
})

describe('public registration can never create an officer', () => {
  it('a role in the body is ignored - the account is a citizen', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/auth/register', {
        method: 'POST',
        body: {
          name: 'Sneaky',
          email: 'sneaky@example.invalid',
          password: 'Samadhan@123',
          role: 'officer',
          departmentId: 'D01',
        },
      })
      assert.equal(response.status, 201)
      const { data } = await response.json()
      assert.equal(data.user.role, ROLES.CITIZEN, 'a self-declared role must be ignored')
      assert.equal(data.user.departmentId, null, 'and so must a self-declared department')
      assert.equal(findUserByEmail('sneaky@example.invalid').role, ROLES.CITIZEN)
      assert.equal(findUserByEmail('sneaky@example.invalid').departmentId, null)
    })
  })

  it('the registration handler never reads a role or department from the body', () => {
    const source = fs.readFileSync(new URL('../src/routes/auth.js', import.meta.url), 'utf8')
    const register = source.slice(
      source.indexOf("authRouter.post('/register'"),
      source.indexOf("authRouter.post('/login'"),
    )
    assert.ok(!register.includes('body.role'), 'register must not read body.role')
    assert.ok(!register.includes('body.departmentId'), 'register must not read body.departmentId')
    assert.match(register, /role:\s*'citizen'/)
  })
})

describe('officer creation is admin-only', () => {
  it('unauthenticated is refused', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/officers', { method: 'POST', body: OFFICER_BODY })
      assert.equal(response.status, 401)
      assert.equal(findUserByEmail(OFFICER_BODY.email), null)
    })
  })

  it('a citizen is refused', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/officers', {
        method: 'POST',
        token: citizen.token,
        body: OFFICER_BODY,
      })
      assert.equal(response.status, 403)
      assert.equal(findUserByEmail(OFFICER_BODY.email), null)
    })
  })

  it('an officer cannot create another officer', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const response = await send(base, '/api/officers', {
        method: 'POST',
        token: officer.token,
        body: OFFICER_BODY,
      })
      assert.equal(response.status, 403, 'onboarding is an admin task, not an officer one')
      assert.equal(findUserByEmail(OFFICER_BODY.email), null)
    })
  })

  it('an admin creates an officer with a department', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: OFFICER_BODY,
      })
      assert.equal(response.status, 201)
      const { data } = await response.json()
      assert.equal(data.role, ROLES.OFFICER)
      assert.equal(data.departmentId, 'D01')
      assert.ok(data.id.startsWith('USR-'), 'every officer has a unique user id')

      const stored = findUserByEmail(OFFICER_BODY.email)
      assert.equal(stored.role, ROLES.OFFICER)
      assert.equal(stored.departmentId, 'D01')
    })
  })

  it('MULTIPLE OFFICERS MAY SHARE ONE DEPARTMENT', async () => {
    // A department is a team, not a seat. `users` is UNIQUE on email only
    // (src/db.js:89-91) and department_id carries no uniqueness constraint, so
    // nothing should refuse a second officer for the same department - and the
    // department-scoped queues, which key on department_id alone, serve both.
    await withServer(async (base) => {
      const first = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: OFFICER_BODY,
      })
      assert.equal(first.status, 201)

      const second = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        // Same department, different person.
        body: { ...OFFICER_BODY, name: 'Second Officer', email: 'second.officer@example.invalid' },
      })
      assert.equal(second.status, 201, 'a department may have more than one officer')

      const a = (await first.json()).data
      const b = (await second.json()).data
      assert.equal(a.departmentId, 'D01')
      assert.equal(b.departmentId, 'D01')
      assert.notEqual(a.id, b.id, 'each officer is a distinct account')
    })
  })

  it('no password hash or credential is ever returned', async () => {
    await withServer(async (base) => {
      const raw = await (
        await send(base, '/api/officers', { method: 'POST', token: admin.token, body: OFFICER_BODY })
      ).text()
      assert.ok(!raw.includes('passwordHash'))
      assert.ok(!raw.includes('password_hash'))
      assert.ok(!raw.includes(OFFICER_BODY.password), 'the plaintext password must not echo back')
    })
  })

  it('the password is hashed with the existing convention and verifies', async () => {
    await withServer(async (base) => {
      await send(base, '/api/officers', { method: 'POST', token: admin.token, body: OFFICER_BODY })
      const stored = findUserByEmail(OFFICER_BODY.email)
      assert.notEqual(stored.passwordHash, OFFICER_BODY.password, 'never stored in plaintext')
      assert.ok(verifyPassword(OFFICER_BODY.password, stored.passwordHash))
      assert.ok(!verifyPassword('wrong-password', stored.passwordHash))
    })
  })

  it('the new officer can sign in and receives a department in their session', async () => {
    await withServer(async (base) => {
      await send(base, '/api/officers', { method: 'POST', token: admin.token, body: OFFICER_BODY })
      const login = await send(base, '/api/auth/login', {
        method: 'POST',
        body: { email: OFFICER_BODY.email, password: OFFICER_BODY.password },
      })
      assert.equal(login.status, 200)
      const { data } = await login.json()
      assert.equal(data.user.role, ROLES.OFFICER)
      assert.equal(data.user.departmentId, 'D01')
      assert.ok(data.token)
    })
  })
})

describe('the department must exist in the authoritative directory', () => {
  it('an unknown department is rejected and nothing is created', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: { ...OFFICER_BODY, departmentId: 'D99' },
      })
      assert.equal(response.status, 400)
      assert.equal(findUserByEmail(OFFICER_BODY.email), null, 'no partial account may survive')
    })
  })

  it('a blank or missing department is rejected', async () => {
    await withServer(async (base) => {
      for (const departmentId of ['', '   ']) {
        const response = await send(base, '/api/officers', {
          method: 'POST',
          token: admin.token,
          body: { ...OFFICER_BODY, departmentId },
        })
        assert.equal(response.status, 400)
      }
      const missing = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: { name: 'x', email: 'x@example.invalid', password: 'Samadhan@123' },
      })
      assert.equal(missing.status, 400)
    })
  })

  it('creation fails closed when official data is not loaded', async () => {
    resetLookups()
    try {
      await withServer(async (base) => {
        const response = await send(base, '/api/officers', {
          method: 'POST',
          token: admin.token,
          body: OFFICER_BODY,
        })
        assert.equal(response.status, 503, 'never guess a department')
        assert.equal(findUserByEmail(OFFICER_BODY.email), null)
      })
    } finally {
      setLookups(LOOKUPS)
    }
  })

  it('weak or oversized passwords are refused, matching public registration', async () => {
    await withServer(async (base) => {
      for (const password of [
        '',
        'short',
        '1234567',
        'samadhan123',
        'SAMADHAN@123',
        'Samadhan@',
        'Sam@12',
      ]) {
        const response = await send(base, '/api/officers', {
          method: 'POST',
          token: admin.token,
          body: { ...OFFICER_BODY, password },
        })
        assert.equal(response.status, 400, `password ${JSON.stringify(password)}`)
        if (password === 'samadhan123') {
          assert.match((await response.json()).error, /Password must include/)
        }
      }
      const long = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: { ...OFFICER_BODY, password: 'a'.repeat(201) },
      })
      assert.equal(long.status, 400)
      assert.equal(findUserByEmail(OFFICER_BODY.email), null)
    })
  })

  it('a duplicate email is refused', async () => {
    await withServer(async (base) => {
      await send(base, '/api/officers', { method: 'POST', token: admin.token, body: OFFICER_BODY })
      const again = await send(base, '/api/officers', {
        method: 'POST',
        token: admin.token,
        body: OFFICER_BODY,
      })
      assert.equal(again.status, 409)
    })
  })
})

describe('an officer cannot change their own role or department', () => {
  it('PATCH /auth/profile ignores role and department entirely', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      const response = await send(base, '/api/auth/profile', {
        method: 'PATCH',
        token: officer.token,
        body: { name: 'Renamed', role: 'admin', departmentId: 'D02' },
      })
      assert.equal(response.status, 200)
      const stored = findUserById(officer.id)
      assert.equal(stored.name, 'Renamed', 'the permitted field did change')
      assert.equal(stored.role, ROLES.OFFICER, 'the role did not')
      assert.equal(stored.departmentId, 'D01', 'and neither did the department')
    })
  })

  it('the repository has no write path for role or department after creation', () => {
    // Structural, not behavioural: updateUser simply has no branch for either,
    // so no route can change them however it is called.
    const before = findUserById(makeUser(ROLES.OFFICER, 'D01').id)
    const after = updateUser(before.id, {
      role: 'admin',
      departmentId: 'D02',
      department_id: 'D02',
      updatedAt: new Date().toISOString(),
    })
    assert.equal(after.role, ROLES.OFFICER)
    assert.equal(after.departmentId, 'D01')

    const source = fs.readFileSync(new URL('../src/repository.js', import.meta.url), 'utf8')
    const updateFn = source.slice(
      source.indexOf('export function updateUser'),
      source.indexOf('export function', source.indexOf('export function updateUser') + 10),
    )
    assert.ok(!updateFn.includes('role'), 'updateUser must have no role branch')
    assert.ok(!updateFn.includes('department'), 'updateUser must have no department branch')
  })

  it('the officer roster is admin-only and carries no hashes', async () => {
    makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      assert.equal((await send(base, '/api/officers', { token: citizen.token })).status, 403)

      const response = await send(base, '/api/officers', { token: admin.token })
      assert.equal(response.status, 200)
      const raw = await response.text()
      assert.ok(!raw.includes('passwordHash') && !raw.includes('password_hash'))
      assert.ok(JSON.parse(raw).data.every((user) => user.role === ROLES.OFFICER))
    })
  })

  it('publicUser never carries a password hash', () => {
    const projected = publicUser(findUserById(makeUser(ROLES.OFFICER, 'D01').id))
    assert.ok(!('passwordHash' in projected))
    assert.equal(projected.departmentId, 'D01')
  })
})
