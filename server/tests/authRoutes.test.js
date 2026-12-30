import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// /api/auth - registration, login, session lifetime, role enforcement and
// password change, over HTTP against the REAL router and the REAL requireAuth.
//
// index.js is never imported. Temporary database only, established and
// verified by createTemporaryDatabase before anything below is imported.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'authroutes' })

const { db } = await openDatabase()
const { requireAuth, requireRole, hashPassword } = await import('../src/auth.js')
const { authRouter } = await import('../src/routes/auth.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

// ---- the app, mounted as index.js:74 does, plus a guarded probe route ------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  // A minimal admin-only endpoint, so role enforcement can be observed through
  // a token issued by the real login route rather than asserted on a helper.
  app.get('/api/admin-only', requireAuth, requireRole('admin'), (req, res) =>
    res.json({ data: { ok: true, role: req.user.role } }),
  )
  app.get('/api/citizen-only', requireAuth, requireRole('citizen'), (req, res) =>
    res.json({ data: { ok: true, role: req.user.role } }),
  )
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
    const { port } = server.address()
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const request = (base, url, { token, method = 'GET', body } = {}) =>
  fetch(`${base}${url}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

const NOW = '2026-12-13T10:30:00.000Z'
const GOOD_PASSWORD = 'Samadhan@123'

// A pre-existing admin, created directly so no admin password is ever logged.
const ADMIN_EMAIL = 'admin-probe@example.invalid'
const ADMIN_PASSWORD = 'admin-probe-password-1'
const adminId = `u-admin-${crypto.randomUUID()}`
db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?)`,
).run(adminId, 'Admin Probe', ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD), 'admin', NOW, NOW)

// ===========================================================================
// Registration
// ===========================================================================

describe('auth routes: registration', () => {
  it('creates a citizen account and returns a usable token', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/register', {
        method: 'POST',
        body: { name: 'New Citizen', email: 'New.Citizen@Example.Invalid', password: GOOD_PASSWORD },
      })
      assert.equal(res.status, 201)
      const body = await res.json()
      assert.ok(body.data.token)
      assert.equal(body.data.user.role, 'citizen', 'registration must never grant admin')
      assert.equal(body.data.user.email, 'new.citizen@example.invalid', 'email is normalised')

      const me = await request(base, '/api/auth/me', { token: body.data.token })
      assert.equal(me.status, 200)
    })
  })

  it('never returns the password or its hash', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/register', {
        method: 'POST',
        body: { name: 'Hash Probe', email: 'hash.probe@example.invalid', password: GOOD_PASSWORD },
      })
      const raw = await res.text()
      assert.ok(!raw.includes(GOOD_PASSWORD), 'the password echoed back')
      assert.ok(!raw.includes('passwordHash'), 'the hash was exposed')
      assert.ok(!raw.includes('password_hash'))
    })
  })

  it('rejects passwords missing any requirement, a bad email and a duplicate account', async () => {
    await withServer(async (base) => {
      const invalidPasswords = ['samadhan123', 'SAMADHAN@123', 'Samadhan@', 'Sam@12']
      for (const [index, password] of invalidPasswords.entries()) {
        const invalid = await request(base, '/api/auth/register', {
          method: 'POST',
          body: { name: 'A', email: `invalid-password-${index}@example.invalid`, password },
        })
        assert.equal(invalid.status, 400, `${password} must be rejected`)
        assert.match((await invalid.json()).error, /Password must include/)
      }

      const bad = await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'A', email: 'not-an-email', password: GOOD_PASSWORD },
      })
      assert.equal(bad.status, 400)

      const dupe = await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Dupe', email: ADMIN_EMAIL, password: GOOD_PASSWORD },
      })
      assert.equal(dupe.status, 409)
    })
  })

  it('400 when required fields are missing', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/register', { method: 'POST', body: { name: 'X' } })
      assert.equal(res.status, 400)
    })
  })
})

// ===========================================================================
// Login
// ===========================================================================

describe('auth routes: login', () => {
  it('succeeds with correct credentials', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.ok(body.data.token)
      assert.equal(body.data.user.role, 'admin')
      assert.equal(body.data.user.id, adminId)
    })
  })

  it('401 on a wrong password', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: 'wrong-password-entirely' },
      })
      assert.equal(res.status, 401)
    })
  })

  it('an unknown account and a wrong password are indistinguishable', async () => {
    await withServer(async (base) => {
      const unknown = await request(base, '/api/auth/login', {
        method: 'POST', body: { email: 'nobody@example.invalid', password: GOOD_PASSWORD },
      })
      const wrong = await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: 'wrong-password-entirely' },
      })
      assert.equal(unknown.status, wrong.status)
      assert.deepEqual(await unknown.json(), await wrong.json(), 'no account-enumeration oracle')
    })
  })

  it('each login issues a distinct token', async () => {
    await withServer(async (base) => {
      const one = await (await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })).json()
      const two = await (await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })).json()
      assert.notEqual(one.data.token, two.data.token)
      assert.ok(one.data.token.length >= 32, 'tokens must not be trivially short')
    })
  })
})

// ===========================================================================
// Session lifetime
// ===========================================================================

describe('auth routes: session lifetime', () => {
  it('401 for an expired session, and the row is purged', async () => {
    const expired = crypto.randomUUID()
    db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
      expired, adminId, '2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z',
    )
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/me', { token: expired })
      assert.equal(res.status, 401)
    })
    const row = db.prepare('SELECT COUNT(*) c FROM sessions WHERE token=?').get(expired)
    assert.equal(row.c, 0, 'an expired session must be deleted when used')
  })

  it('logout invalidates the token immediately', async () => {
    await withServer(async (base) => {
      const login = await (await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })).json()
      const token = login.data.token

      assert.equal((await request(base, '/api/auth/me', { token })).status, 200)
      assert.equal((await request(base, '/api/auth/logout', { token, method: 'POST' })).status, 200)
      assert.equal((await request(base, '/api/auth/me', { token })).status, 401, 'token still works after logout')
    })
  })

  it('logout requires a session of its own', async () => {
    await withServer(async (base) => {
      assert.equal((await request(base, '/api/auth/logout', { method: 'POST' })).status, 401)
    })
  })

  it('a malformed Authorization header is rejected', async () => {
    await withServer(async (base) => {
      for (const header of ['', 'Bearer', 'Basic abc', 'Bearer ', 'token abc']) {
        const res = await fetch(`${base}/api/auth/me`, { headers: { authorization: header } })
        assert.equal(res.status, 401, `header "${header}" was accepted`)
      }
    })
  })
})

// ===========================================================================
// Role enforcement, through a real issued token
// ===========================================================================

describe('auth routes: role enforcement', () => {
  it('a citizen token cannot reach an admin-only route, and vice versa', async () => {
    await withServer(async (base) => {
      const citizen = await (await request(base, '/api/auth/register', {
        method: 'POST',
        body: { name: 'Role Probe', email: 'role.probe@example.invalid', password: GOOD_PASSWORD },
      })).json()
      const admin = await (await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })).json()

      assert.equal((await request(base, '/api/admin-only', { token: citizen.data.token })).status, 403)
      assert.equal((await request(base, '/api/admin-only', { token: admin.data.token })).status, 200)
      assert.equal((await request(base, '/api/citizen-only', { token: admin.data.token })).status, 403)
      assert.equal((await request(base, '/api/citizen-only', { token: citizen.data.token })).status, 200)
    })
  })

  it('a citizen cannot promote themselves through registration or profile update', async () => {
    await withServer(async (base) => {
      const reg = await (await request(base, '/api/auth/register', {
        method: 'POST',
        body: {
          name: 'Escalation Probe', email: 'promote@example.invalid',
          password: GOOD_PASSWORD, role: 'admin', isAdmin: true,
        },
      })).json()
      assert.equal(reg.data.user.role, 'citizen', 'a role field in the body must be ignored')

      const patched = await request(base, '/api/auth/profile', {
        token: reg.data.token, method: 'PATCH',
        body: { name: 'Still A Citizen', role: 'admin' },
      })
      assert.equal(patched.status, 200)
      assert.equal((await patched.json()).data.role, 'citizen', 'profile update must not change role')
      assert.equal((await request(base, '/api/admin-only', { token: reg.data.token })).status, 403)
    })
  })
})

// ===========================================================================
// Password change
// ===========================================================================

describe('auth routes: password change', () => {
  it('401 without a session', async () => {
    await withServer(async (base) => {
      const res = await request(base, '/api/auth/password', {
        method: 'PATCH', body: { currentPassword: GOOD_PASSWORD, newPassword: 'Another-Good1!' },
      })
      assert.equal(res.status, 401)
    })
  })

  it('400 when the current password is wrong, and the password is unchanged', async () => {
    await withServer(async (base) => {
      const user = await (await request(base, '/api/auth/register', {
        method: 'POST',
        body: { name: 'Pw Probe', email: 'pw.wrong@example.invalid', password: GOOD_PASSWORD },
      })).json()

      const res = await request(base, '/api/auth/password', {
        token: user.data.token, method: 'PATCH',
        body: { currentPassword: 'not-the-current-one', newPassword: 'Brand-New1!' },
      })
      assert.equal(res.status, 400)

      const login = await request(base, '/api/auth/login', {
        method: 'POST', body: { email: 'pw.wrong@example.invalid', password: GOOD_PASSWORD },
      })
      assert.equal(login.status, 200, 'the original password must still work')
    })
  })

  it('rejects every invalid password when changing a password', async () => {
    await withServer(async (base) => {
      const user = await (await request(base, '/api/auth/register', {
        method: 'POST',
        body: { name: 'Pw Short', email: 'pw.short@example.invalid', password: GOOD_PASSWORD },
      })).json()
      const invalidPasswords = ['samadhan123', 'SAMADHAN@123', 'Samadhan@', 'Sam@12']
      for (const password of invalidPasswords) {
        const res = await request(base, '/api/auth/password', {
          token: user.data.token, method: 'PATCH',
          body: { currentPassword: GOOD_PASSWORD, newPassword: password },
        })
        assert.equal(res.status, 400, `${password} must be rejected`)
        assert.match((await res.json()).error, /New password must include/)
      }
    })
  })

  it('changes the password: the new one works and the old one stops working', async () => {
    const email = 'pw.rotate@example.invalid'
    const NEXT = 'A-brand-new-password-2!'
    await withServer(async (base) => {
      const user = await (await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Pw Rotate', email, password: GOOD_PASSWORD },
      })).json()

      const changed = await request(base, '/api/auth/password', {
        token: user.data.token, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })
      assert.equal(changed.status, 200)

      assert.equal((await request(base, '/api/auth/login', {
        method: 'POST', body: { email, password: GOOD_PASSWORD },
      })).status, 401, 'the old password must stop working')

      assert.equal((await request(base, '/api/auth/login', {
        method: 'POST', body: { email, password: NEXT },
      })).status, 200, 'the new password must work')
    })
  })

  it('issues a replacement token and reports how many sessions it revoked', async () => {
    const email = 'pw.rotate.contract@example.invalid'
    const NEXT = 'Replacement-password-9!'
    await withServer(async (base) => {
      const reg = await (await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Contract', email, password: GOOD_PASSWORD },
      })).json()

      const res = await request(base, '/api/auth/password', {
        token: reg.data.token, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })
      assert.equal(res.status, 200)
      const body = await res.json()

      assert.equal(body.data.ok, true, 'the original `ok` contract is preserved')
      assert.ok(typeof body.data.token === 'string' && body.data.token.length >= 32)
      assert.notEqual(body.data.token, reg.data.token, 'the token must actually be new')
      assert.equal(body.data.revokedSessions, 1)
      assert.ok(!JSON.stringify(body).includes(NEXT), 'the new password must not be echoed')
    })
  })

  it('a stored hash is salted: two accounts with the same password differ', async () => {
    await withServer(async (base) => {
      for (const email of ['salt.a@example.invalid', 'salt.b@example.invalid']) {
        await request(base, '/api/auth/register', {
          method: 'POST', body: { name: 'Salt', email, password: GOOD_PASSWORD },
        })
      }
    })
    const rows = db
      .prepare("SELECT password_hash h FROM users WHERE email IN ('salt.a@example.invalid','salt.b@example.invalid')")
      .all()
    assert.equal(rows.length, 2)
    assert.notEqual(rows[0].h, rows[1].h, 'identical passwords must not produce identical hashes')
    assert.ok(!rows[0].h.includes(GOOD_PASSWORD), 'the password must not be stored in clear')
  })
})

// ===========================================================================
// Session revocation on password change.
//
// Changing a password is how someone locks out an intruder. If the tokens
// issued before the change keep working, the intruder keeps their access
// until the TTL lapses and the change achieves nothing.
// ===========================================================================

describe('auth routes: password change revokes sessions', () => {
  /** Signs the same account in `count` times, as separate devices would. */
  async function signInTwice(base, email, password) {
    const tokens = []
    for (let i = 0; i < 2; i += 1) {
      const res = await request(base, '/api/auth/login', { method: 'POST', body: { email, password } })
      assert.equal(res.status, 200)
      tokens.push((await res.json()).data.token)
    }
    assert.notEqual(tokens[0], tokens[1], 'the two sessions must be distinct')
    return tokens
  }

  it('every token issued before the change stops working', async () => {
    const email = 'revoke.all@example.invalid'
    const NEXT = 'Rotated-password-A1!'
    await withServer(async (base) => {
      await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Revoke All', email, password: GOOD_PASSWORD },
      })
      // Three live sessions: two fresh logins plus the registration token.
      const [deviceA, deviceB] = await signInTwice(base, email, GOOD_PASSWORD)
      for (const token of [deviceA, deviceB]) {
        assert.equal((await request(base, '/api/auth/me', { token })).status, 200)
      }

      const changed = await (await request(base, '/api/auth/password', {
        token: deviceA, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })).json()

      assert.equal((await request(base, '/api/auth/me', { token: deviceA })).status, 401,
        'the token that performed the change must also be revoked')
      assert.equal((await request(base, '/api/auth/me', { token: deviceB })).status, 401,
        'the other device must be signed out')
      assert.equal((await request(base, '/api/auth/me', { token: changed.data.token })).status, 200,
        'the replacement token must work')
    })
  })

  it('the replacement token is a full session, usable for a guarded route', async () => {
    const email = 'revoke.usable@example.invalid'
    const NEXT = 'Rotated-password-B1!'
    await withServer(async (base) => {
      const reg = await (await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Usable', email, password: GOOD_PASSWORD },
      })).json()
      const changed = await (await request(base, '/api/auth/password', {
        token: reg.data.token, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })).json()

      const probe = await request(base, '/api/citizen-only', { token: changed.data.token })
      assert.equal(probe.status, 200)
      assert.equal((await probe.json()).data.role, 'citizen', 'the role must be carried over')

      // And it can itself be used to change the password again.
      const again = await request(base, '/api/auth/password', {
        token: changed.data.token, method: 'PATCH',
        body: { currentPassword: NEXT, newPassword: 'Rotated-password-C1!' },
      })
      assert.equal(again.status, 200)
    })
  })

  it('only that user is affected: another account keeps its sessions', async () => {
    const victim = 'revoke.victim@example.invalid'
    const bystander = 'revoke.bystander@example.invalid'
    await withServer(async (base) => {
      for (const email of [victim, bystander]) {
        await request(base, '/api/auth/register', {
          method: 'POST', body: { name: 'U', email, password: GOOD_PASSWORD },
        })
      }
      const [victimA] = await signInTwice(base, victim, GOOD_PASSWORD)
      const [otherA, otherB] = await signInTwice(base, bystander, GOOD_PASSWORD)

      await request(base, '/api/auth/password', {
        token: victimA, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: 'Rotated-password-D1!' },
      })

      assert.equal((await request(base, '/api/auth/me', { token: victimA })).status, 401)
      for (const token of [otherA, otherB]) {
        assert.equal((await request(base, '/api/auth/me', { token })).status, 200,
          "another user's session must survive")
      }
      // The admin seeded at module scope must be untouched too.
      const adminToken = (await (await request(base, '/api/auth/login', {
        method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      })).json()).data.token
      assert.equal((await request(base, '/api/auth/me', { token: adminToken })).status, 200)
    })
  })

  it('a wrong current password revokes nothing', async () => {
    const email = 'revoke.wrongpw@example.invalid'
    await withServer(async (base) => {
      await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Wrong', email, password: GOOD_PASSWORD },
      })
      const [deviceA, deviceB] = await signInTwice(base, email, GOOD_PASSWORD)

      const res = await request(base, '/api/auth/password', {
        token: deviceA, method: 'PATCH',
        body: { currentPassword: 'definitely-not-it', newPassword: 'Rotated-password-E1!' },
      })
      assert.equal(res.status, 400)
      assert.equal((await res.json()).data, undefined, 'a failure must not issue a token')

      for (const token of [deviceA, deviceB]) {
        assert.equal((await request(base, '/api/auth/me', { token })).status, 200,
          'a failed attempt must leave every session valid')
      }
      assert.equal((await request(base, '/api/auth/login', {
        method: 'POST', body: { email, password: GOOD_PASSWORD },
      })).status, 200, 'and must leave the password unchanged')
    })
  })

  it('a rejected new password revokes nothing and rotates nothing', async () => {
    const email = 'revoke.shortpw@example.invalid'
    await withServer(async (base) => {
      await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Short', email, password: GOOD_PASSWORD },
      })
      const [deviceA, deviceB] = await signInTwice(base, email, GOOD_PASSWORD)
      const before = db.prepare(
        'SELECT COUNT(*) c FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)',
      ).get(email).c

      const res = await request(base, '/api/auth/password', {
        token: deviceA, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: 'short' },
      })
      assert.equal(res.status, 400)

      const after = db.prepare(
        'SELECT COUNT(*) c FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)',
      ).get(email).c
      assert.equal(after, before, 'the session count must be unchanged')
      for (const token of [deviceA, deviceB]) {
        assert.equal((await request(base, '/api/auth/me', { token })).status, 200)
      }
    })
  })

  it('an unauthenticated attempt revokes nothing', async () => {
    const email = 'revoke.noauth@example.invalid'
    await withServer(async (base) => {
      await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'NoAuth', email, password: GOOD_PASSWORD },
      })
      const [deviceA, deviceB] = await signInTwice(base, email, GOOD_PASSWORD)

      const res = await request(base, '/api/auth/password', {
        method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: 'Rotated-password-F1!' },
      })
      assert.equal(res.status, 401)
      for (const token of [deviceA, deviceB]) {
        assert.equal((await request(base, '/api/auth/me', { token })).status, 200)
      }
    })
  })

  it('exactly one session row survives, and it is the new one', async () => {
    const email = 'revoke.rowcount@example.invalid'
    const NEXT = 'Rotated-password-G1!'
    await withServer(async (base) => {
      await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Rows', email, password: GOOD_PASSWORD },
      })
      const [deviceA] = await signInTwice(base, email, GOOD_PASSWORD)
      const userId = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id
      assert.equal(
        db.prepare('SELECT COUNT(*) c FROM sessions WHERE user_id = ?').get(userId).c, 3,
        'registration + two logins',
      )

      const changed = await (await request(base, '/api/auth/password', {
        token: deviceA, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })).json()

      const rows = db.prepare('SELECT token FROM sessions WHERE user_id = ?').all(userId)
      assert.equal(rows.length, 1, 'every prior session row must be deleted')
      assert.equal(rows[0].token, changed.data.token)
    })
  })

  it('the old password cannot be used to sign in again afterwards', async () => {
    const email = 'revoke.oldpw@example.invalid'
    const NEXT = 'Rotated-password-H1!'
    await withServer(async (base) => {
      const reg = await (await request(base, '/api/auth/register', {
        method: 'POST', body: { name: 'Old', email, password: GOOD_PASSWORD },
      })).json()
      await request(base, '/api/auth/password', {
        token: reg.data.token, method: 'PATCH',
        body: { currentPassword: GOOD_PASSWORD, newPassword: NEXT },
      })
      assert.equal((await request(base, '/api/auth/login', {
        method: 'POST', body: { email, password: GOOD_PASSWORD },
      })).status, 401)
      assert.equal((await request(base, '/api/auth/login', {
        method: 'POST', body: { email, password: NEXT },
      })).status, 200)
    })
  })
})
