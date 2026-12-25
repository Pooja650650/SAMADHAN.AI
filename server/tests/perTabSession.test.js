import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Independent per-tab sessions.
//
// THE BEHAVIOUR THIS REPLACED. The bearer token lived in localStorage, which
// every tab of an origin shares in one browser profile. Signing in as an
// officer in a second tab did not create a second session - it overwrote the
// first. Worse, the second tab never showed a login form at all: AuthContext
// read the admin's token out of the shared store on mount, so Login.jsx saw a
// signed-in user and redirected straight to the admin dashboard.
//
// The fix is one of scope, not of authentication. sessionStorage belongs to a
// single browsing context, so three tabs can hold three roles at once.
//
// THIS FILE PINS BOTH HALVES, BECAUSE EITHER ALONE IS USELESS:
//
//   Part A, by reading the frontend source: the browser keeps the token and
//   the cached profile per tab, and the legacy shared keys are removed rather
//   than migrated.
//
//   Part B, over HTTP against the real router and the real requireAuth: the
//   server genuinely honours several concurrent sessions belonging to
//   different users with different roles, and signing out of one does not
//   disturb the others. Part A is only safe because Part B is true - without
//   it, three tabs would hold three tokens and the server would reject two.
//
// Temporary database only. index.js is never imported. No backend file is
// modified by this change; these tests observe behaviour that already existed
// but was never asserted.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'pertabsession' })

const { db } = await openDatabase()
const { requireAuth, requireRole, hashPassword } = await import('../src/auth.js')
const { authRouter } = await import('../src/routes/auth.js')
const { HttpError } = await import('../src/errors.js')

// ===========================================================================
// Part A - the browser keeps a session per tab
// ===========================================================================

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (...segments) => fs.readFileSync(path.join(frontend, ...segments), 'utf8')

/** Source with comments stripped, so prose about the old behaviour never matches. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

const client = read('api', 'client.js')
const authContext = read('context', 'AuthContext.jsx')

describe('per-tab sessions: the token is scoped to the tab', () => {
  it('THE TOKEN IS READ, WRITTEN AND CLEARED IN sessionStorage', () => {
    const source = code(client)
    assert.match(source, /sessionStorage\.getItem\(TOKEN_KEY\)/)
    assert.match(source, /sessionStorage\.setItem\(TOKEN_KEY, token\)/)
    assert.match(source, /sessionStorage\.removeItem\(TOKEN_KEY\)/)
  })

  it('the cached profile follows it, so a tab cannot show another role', () => {
    // If the profile stayed shared, a tab signed in as an officer would paint
    // the admin's name and role until me() returned and corrected it.
    const source = code(authContext)
    assert.match(source, /sessionStorage\.getItem\(USER_KEY\)/)
    assert.match(source, /sessionStorage\.setItem\(USER_KEY, JSON\.stringify\(user\)\)/)
    assert.match(source, /sessionStorage\.removeItem\(USER_KEY\)/)
  })

  it('NO AUTH VALUE IS LEFT IN localStorage ANYWHERE IN THE FRONTEND', () => {
    // The only permitted mention is the one-time cleanup in client.js. Any
    // other localStorage call that touches a token or a profile puts the
    // shared session back.
    const offenders = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(jsx|js)$/.test(entry.name)) {
          const source = code(fs.readFileSync(full, 'utf8'))
          const calls = source.match(/localStorage\.\w+\([^)]*\)/g) ?? []
          for (const call of calls) {
            const isCleanup =
              path.basename(full) === 'client.js' &&
              /removeItem\('samadhan\.(token|user)'\)/.test(call)
            if (!isCleanup) offenders.push(`${path.relative(frontend, full)}: ${call}`)
          }
        }
      }
    }
    walk(frontend)
    assert.deepEqual(offenders, [], `localStorage still used for auth:\n  ${offenders.join('\n  ')}`)
  })

  it('the legacy keys are REMOVED, never adopted', () => {
    const source = code(client)
    assert.match(source, /localStorage\.removeItem\('samadhan\.token'\)/)
    assert.match(source, /localStorage\.removeItem\('samadhan\.user'\)/)
    // Adopting an old token would hand the same session to every tab opened
    // that day - exactly the behaviour being removed.
    assert.ok(
      !/localStorage\.getItem/.test(source),
      'nothing may be read back out of the old shared store',
    )
  })

  it('and nothing else in localStorage is touched', () => {
    const source = code(client)
    const calls = source.match(/localStorage\.\w+\([^)]*\)/g) ?? []
    assert.deepEqual(
      calls.sort(),
      ["localStorage.removeItem('samadhan.token')", "localStorage.removeItem('samadhan.user')"],
      'the cleanup must be limited to the two keys this app wrote',
    )
  })

  it('every request reads the token fresh, so a tab never sends another tab’s', () => {
    // Read inside request(), not captured once at module scope - otherwise the
    // first token loaded would be sent for the lifetime of the page.
    const source = code(client)
    const requestBody = source.slice(source.indexOf('async function request'))
    assert.match(requestBody, /const token = getStoredToken\(\)/)
    assert.match(requestBody, /headers\.Authorization = `Bearer \$\{token\}`/)
  })

  it('a 401 clears only the tab it happened in', () => {
    // clearStoredToken now empties this tab's sessionStorage, and the event is
    // dispatched on window, which is per-tab. Neither reaches a sibling.
    const source = code(client)
    assert.match(source, /clearStoredToken\(\)/)
    assert.match(source, /window\.dispatchEvent\(new Event\('samadhan:auth-expired'\)\)/)
    assert.match(code(authContext), /window\.addEventListener\('samadhan:auth-expired'/)
  })

  it('the revalidation and sign-out logic is unchanged', () => {
    const source = code(authContext)
    assert.match(source, /api\s*\.me\(\)/)
    assert.match(source, /\.catch\(\(\) => \{[\s\S]{0,80}clearSession\(\)/)
    assert.match(source, /await api\.logout\(\)/)
    // changePassword still adopts the replacement token the server issues.
    assert.match(source, /if \(result\?\.token\) \{[\s\S]{0,120}storeToken\(result\.token\)/)
  })
})

// ===========================================================================
// Part B - the server really does hold several sessions at once
// ===========================================================================

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.get('/api/admin-only', requireAuth, requireRole('admin'), (req, res) =>
    res.json({ data: { role: req.user.role } }),
  )
  app.get('/api/officer-only', requireAuth, requireRole('officer'), (req, res) =>
    res.json({ data: { role: req.user.role, departmentId: req.user.departmentId } }),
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

const NOW = '2026-12-24T10:30:00.000Z'
const PASSWORD = 'per-tab-probe-password'

// Three accounts, inserted directly so no password reaches a log. These stand
// for the three tabs a demonstrator opens at once.
const ACCOUNTS = {
  admin: { email: 'pertab-admin@example.invalid', role: 'admin', departmentId: null },
  officer: { email: 'pertab-officer@example.invalid', role: 'officer', departmentId: 'D002' },
  citizen: { email: 'pertab-citizen@example.invalid', role: 'citizen', departmentId: null },
}

for (const [label, account] of Object.entries(ACCOUNTS)) {
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,department_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    `u-pertab-${label}-${crypto.randomUUID()}`,
    `Per-tab ${label}`,
    account.email,
    hashPassword(PASSWORD),
    account.role,
    account.departmentId,
    NOW,
    NOW,
  )
}

const signIn = async (base, email) => {
  const response = await request(base, '/api/auth/login', {
    method: 'POST',
    body: { email, password: PASSWORD },
  })
  assert.equal(response.status, 200, `${email} must be able to sign in`)
  return (await response.json()).data.token
}

describe('per-tab sessions: the server honours three at once', () => {
  it('THREE ROLES HOLD THREE LIVE SESSIONS SIMULTANEOUSLY', async () => {
    // The property the whole design rests on. If the server kept only the
    // newest session per browser, per-tab storage would simply fail.
    await withServer(async (base) => {
      const admin = await signIn(base, ACCOUNTS.admin.email)
      const officer = await signIn(base, ACCOUNTS.officer.email)
      const citizen = await signIn(base, ACCOUNTS.citizen.email)

      assert.equal(new Set([admin, officer, citizen]).size, 3, 'three distinct tokens')

      for (const [label, token] of [['admin', admin], ['officer', officer], ['citizen', citizen]]) {
        const me = await request(base, '/api/auth/me', { token })
        assert.equal(me.status, 200, `${label}'s session must still be live`)
        assert.equal((await me.json()).data.role, ACCOUNTS[label].role)
      }
    })
  })

  it('each token resolves its OWN role, not the most recent sign-in', async () => {
    await withServer(async (base) => {
      const admin = await signIn(base, ACCOUNTS.admin.email)
      const officer = await signIn(base, ACCOUNTS.officer.email)

      assert.equal((await request(base, '/api/admin-only', { token: admin })).status, 200)
      assert.equal((await request(base, '/api/officer-only', { token: officer })).status, 200)

      // And neither may borrow the other's authority.
      assert.equal((await request(base, '/api/admin-only', { token: officer })).status, 403)
      assert.equal((await request(base, '/api/officer-only', { token: admin })).status, 403)
    })
  })

  it("the officer's department travels with their own session", async () => {
    await withServer(async (base) => {
      const officer = await signIn(base, ACCOUNTS.officer.email)
      await signIn(base, ACCOUNTS.admin.email) // a later sign-in must not disturb it
      const response = await request(base, '/api/officer-only', { token: officer })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).data.departmentId, 'D002')
    })
  })

  it('SIGNING OUT OF ONE TAB LEAVES THE OTHER TWO SIGNED IN', async () => {
    await withServer(async (base) => {
      const admin = await signIn(base, ACCOUNTS.admin.email)
      const officer = await signIn(base, ACCOUNTS.officer.email)
      const citizen = await signIn(base, ACCOUNTS.citizen.email)

      assert.equal((await request(base, '/api/auth/logout', { token: officer, method: 'POST' })).status, 200)

      assert.equal((await request(base, '/api/auth/me', { token: officer })).status, 401, 'the signed-out tab')
      assert.equal((await request(base, '/api/auth/me', { token: admin })).status, 200, 'admin must survive')
      assert.equal((await request(base, '/api/auth/me', { token: citizen })).status, 200, 'citizen must survive')
    })
  })

  it('one account signed in twice keeps both sessions, and loses only the one it ends', async () => {
    // A demonstrator opening the same role in two tabs. Not the headline case,
    // but it fails in exactly the same way if the server revoked on login.
    await withServer(async (base) => {
      const first = await signIn(base, ACCOUNTS.citizen.email)
      const second = await signIn(base, ACCOUNTS.citizen.email)
      assert.notEqual(first, second)

      assert.equal((await request(base, '/api/auth/logout', { token: first, method: 'POST' })).status, 200)
      assert.equal((await request(base, '/api/auth/me', { token: first })).status, 401)
      assert.equal((await request(base, '/api/auth/me', { token: second })).status, 200)
    })
  })

  it('a later sign-in never revokes an earlier one', async () => {
    await withServer(async (base) => {
      const admin = await signIn(base, ACCOUNTS.admin.email)
      await signIn(base, ACCOUNTS.officer.email)
      await signIn(base, ACCOUNTS.citizen.email)
      assert.equal(
        (await request(base, '/api/auth/me', { token: admin })).status,
        200,
        'the first tab must not be signed out by the third',
      )
    })
  })
})
