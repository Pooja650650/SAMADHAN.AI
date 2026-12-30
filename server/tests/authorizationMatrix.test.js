import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EVERY MOUNT, EVERY ROLE, ONE TABLE.
//
// WHY THIS EXISTS. Authorisation is asserted in twenty-four separate test
// files, each covering the surface it happens to be about. That proves each
// route behaves, and proves nothing about the route somebody adds next week.
// A mount registered without a role check would pass the entire suite.
//
// WHAT IT CANNOT DO, STATED UP FRONT. src/index.js calls app.listen() at
// module scope, so no test may import it and no test can observe the real
// Express layer stack. This file therefore REPLICATES the mount table - and
// the replication is itself checked: the first test reads index.js as text,
// extracts every `/api/...` mount with its middleware, and fails if the set
// does not match the table below. Adding a mount without adding a row here is
// a test failure rather than a silent gap.
//
// Isolated temporary database. index.js is never imported. No live database,
// no network, no real accounts.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'authmatrix' })

const { db } = await openDatabase()
const { requireAuth, requireRole, requireAdmin, hashPassword } = await import('../src/auth.js')
const { HttpError } = await import('../src/errors.js')

const { agentsRouter } = await import('../src/routes/agents.js')
const { analyticsRouter } = await import('../src/routes/analytics.js')
const { authRouter } = await import('../src/routes/auth.js')
const { chatRouter } = await import('../src/routes/chat.js')
const { duplicatesRouter } = await import('../src/routes/duplicates.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { knowledgeRouter } = await import('../src/routes/knowledge.js')
const { insightsRouter } = await import('../src/routes/insights.js')
const { proposalsRouter } = await import('../src/routes/proposals.js')
const { myRouter } = await import('../src/routes/my.js')
const { notificationsRouter } = await import('../src/routes/notifications.js')
const { officerChatRouter } = await import('../src/routes/officerChat.js')
const { officersRouter } = await import('../src/routes/officers.js')
const { createMasterRouters } = await import('../src/routes/master.js')
const { createPolicyRouter } = await import('../src/routes/policy.js')
const { getLookups } = await import('../src/data/lookupStore.js')

// Built exactly as index.js builds them: the temporary database handle and the
// shared lookup store. This file is about WHO may reach each router, so the
// lookups may legitimately be empty - an unloaded dataset answers 503, which
// is neither 401 nor 403 and is accepted below.
const masters = createMasterRouters({ db, getLookups })

// Live policy administration, built the same way. The policy directory is
// deliberately a path that does not exist: this file is about WHO may reach
// the router, and the probe below reads the database rather than the disk. A
// refresh that returns the current snapshot is enough here - nothing in this
// suite activates anything.
const policyRouter = createPolicyRouter({
  db,
  policyDir: path.join(path.dirname(fileURLToPath(import.meta.url)), 'no-policy-dir-here'),
  refreshLookups: getLookups,
  getLookups,
})

/**
 * The mount table, in index.js order.
 *
 * `allow` lists the roles that must reach the router. Everyone else must be
 * refused: 403 when signed in as the wrong role, 401 when not signed in.
 */
const MOUNTS = [
  { base: '/api/notifications', probe: '/', allow: ['citizen', 'officer', 'admin'] },
  { base: '/api/my', probe: '/summary', allow: ['citizen'] },
  { base: '/api/chat', probe: '/status', allow: ['citizen'] },
  { base: '/api/officer-chat', probe: '/status', allow: ['officer'] },
  // The officer's own department case list. OFFICER ONLY - an admin is refused
  // here on purpose and uses /api/grievances, which has no department limit.
  { base: '/api/my-department', probe: '/grievances', allow: ['officer'] },
  { base: '/api/grievances', probe: '/', allow: ['admin'] },
  { base: '/api/agents', probe: '/', allow: ['admin'] },
  { base: '/api/analytics', probe: '/summary', allow: ['admin'] },
  { base: '/api/officers', probe: '/', allow: ['admin'] },
  { base: '/api/duplicates', probe: '/pending', allow: ['admin', 'officer'] },
  { base: '/api/proposals', probe: '/', allow: ['admin', 'officer'] },
  { base: '/api/insights', probe: '/at-risk', allow: ['admin', 'officer'] },
  { base: '/api/knowledge', probe: '/status', allow: ['officer'] },
  // Reference data: any signed-in role, no role restriction by design.
  { base: '/api/categories', probe: '/', allow: ['citizen', 'officer', 'admin'] },
  { base: '/api/departments', probe: '/', allow: ['citizen', 'officer', 'admin'] },
  { base: '/api/history', probe: '/status', allow: ['admin'] },
  { base: '/api/datasets', probe: '/status', allow: ['admin'] },
  // Live policy versions. ADMIN ONLY: activating a snapshot replaces the
  // official category master and department directory for every role in the
  // system, so it is the most privileged write this server accepts.
  { base: '/api/policy', probe: '/active', allow: ['admin'] },
]

const ROUTERS = {
  '/api/notifications': notificationsRouter,
  '/api/my': myRouter,
  '/api/chat': chatRouter,
  '/api/officer-chat': officerChatRouter,
  '/api/my-department': myDepartmentRouter,
  '/api/grievances': grievancesRouter,
  '/api/agents': agentsRouter,
  '/api/analytics': analyticsRouter,
  '/api/officers': officersRouter,
  '/api/duplicates': duplicatesRouter,
  '/api/proposals': proposalsRouter,
  '/api/insights': insightsRouter,
  '/api/knowledge': knowledgeRouter,
  '/api/categories': masters.categoriesRouter,
  '/api/departments': masters.departmentsRouter,
  '/api/history': masters.historyRouter,
  '/api/datasets': masters.datasetsRouter,
  '/api/policy': policyRouter,
}

const GUARDS = {
  '/api/notifications': [requireAuth],
  '/api/my': [requireAuth, requireRole('citizen')],
  '/api/chat': [requireAuth, requireRole('citizen')],
  '/api/officer-chat': [requireAuth, requireRole('officer')],
  '/api/my-department': [requireAuth, requireRole('officer')],
  '/api/grievances': [requireAuth, requireAdmin],
  '/api/agents': [requireAuth, requireAdmin],
  '/api/analytics': [requireAuth, requireAdmin],
  '/api/officers': [requireAuth, requireAdmin],
  '/api/duplicates': [requireAuth, requireRole('admin', 'officer')],
  '/api/proposals': [requireAuth, requireRole('admin', 'officer')],
  '/api/insights': [requireAuth, requireRole('admin', 'officer')],
  '/api/knowledge': [requireAuth, requireRole('officer')],
  '/api/categories': [requireAuth],
  '/api/departments': [requireAuth],
  '/api/history': [requireAuth, requireAdmin],
  '/api/datasets': [requireAuth, requireAdmin],
  '/api/policy': [requireAuth, requireAdmin],
}

// ===========================================================================
// The replication is checked against the real file
// ===========================================================================

describe('authorization matrix: the table matches src/index.js', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(path.join(here, '..', 'src', 'index.js'), 'utf8')

  /**
   * Every `app.use('/api/...', <middleware...>, <router>)` in the real file.
   *
   * Matched to end-of-line rather than to the first ')', because the guards
   * themselves contain brackets - `requireRole('admin', 'officer')` - and a
   * lazy match stops inside them. Rate limiters are excluded by requiring the
   * last argument to be a router.
   */
  const realMounts = [...source.matchAll(/^app\.use\('(\/api\/[^']+)',(.*)\)\s*$/gm)]
    .map((match) => ({ base: match[1], tail: match[2].trim() }))
    .filter((mount) => /Router$/.test(mount.tail))

  it('EVERY ROUTER MOUNT IN index.js HAS A ROW HERE', () => {
    // The drift alarm. A new mount without a row fails this, which is the
    // entire reason the table is allowed to be a copy.
    const covered = new Set(MOUNTS.map((m) => m.base))
    const missing = realMounts
      .map((m) => m.base)
      // /api/auth is the sign-in surface and is deliberately unguarded.
      .filter((base) => base !== '/api/auth')
      .filter((base) => !covered.has(base))
    assert.deepEqual(missing, [], 'mounts in index.js with no row in MOUNTS')
  })

  it('and no row here describes a mount that no longer exists', () => {
    const real = new Set(realMounts.map((m) => m.base))
    const stale = MOUNTS.map((m) => m.base).filter((base) => !real.has(base))
    assert.deepEqual(stale, [], 'rows describing mounts index.js no longer has')
  })

  it('THE GUARDS IN THIS FILE MATCH THE GUARDS IN index.js', () => {
    // Not just that a mount exists - that it is protected by the same thing.
    for (const mount of realMounts) {
      if (mount.base === '/api/auth') continue
      const row = MOUNTS.find((m) => m.base === mount.base)
      assert.ok(row, `${mount.base} has no row`)

      const declaresAuth = mount.tail.includes('requireAuth')
      assert.ok(declaresAuth, `${mount.base} is mounted without requireAuth`)

      if (mount.tail.includes('requireAdmin')) {
        assert.deepEqual(row.allow, ['admin'], `${mount.base} is admin-only in index.js`)
      } else if (mount.tail.includes('requireRole(')) {
        const roles = [...mount.tail.matchAll(/'(\w+)'/g)].map((m) => m[1])
        assert.deepEqual(
          [...row.allow].sort(),
          roles.sort(),
          `${mount.base} roles disagree with index.js`,
        )
      } else {
        // requireAuth only: every signed-in role.
        assert.deepEqual(
          [...row.allow].sort(),
          ['admin', 'citizen', 'officer'],
          `${mount.base} is requireAuth-only in index.js`,
        )
      }
    }
  })

  it('NO /api MOUNT IS REGISTERED WITHOUT requireAuth', () => {
    // The single property that matters most. Rate limiters are mounted with
    // bare paths and are excluded by the router-ending pattern above; this
    // re-checks the whole file for a router mount that skipped the guard.
    for (const mount of realMounts) {
      if (mount.base === '/api/auth') continue
      assert.match(mount.tail, /requireAuth/, `${mount.base} mounted without requireAuth`)
    }
  })
})

// ===========================================================================
// The behavioural matrix
// ===========================================================================

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  for (const { base } of MOUNTS) {
    app.use(base, ...GUARDS[base], ROUTERS[base])
  }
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

const NOW = '2026-12-25T12:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makePrincipal(role, departmentId = null) {
  const id = `u-${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,department_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, `matrix ${role}`, `${id}@example.invalid`, hashPassword('x'), role, departmentId, NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token,
    id,
    NOW,
    FUTURE,
  )
  return { id, role, token }
}

const PRINCIPALS = {
  citizen: makePrincipal('citizen'),
  officer: makePrincipal('officer', 'D002'),
  admin: makePrincipal('admin'),
}

const call = (base, url, token) =>
  fetch(`${base}${url}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })

describe('authorization matrix: anonymous is refused everywhere', () => {
  it('EVERY GUARDED MOUNT ANSWERS 401 WITHOUT A TOKEN', async () => {
    await withServer(async (base) => {
      for (const mount of MOUNTS) {
        const response = await call(base, `${mount.base}${mount.probe}`, null)
        assert.equal(response.status, 401, `${mount.base}${mount.probe} without a token`)
      }
    })
  })

  it('and an invalid token is refused the same way', async () => {
    await withServer(async (base) => {
      for (const mount of MOUNTS) {
        const response = await call(base, `${mount.base}${mount.probe}`, 'not-a-real-token')
        assert.equal(response.status, 401, `${mount.base}${mount.probe} with a bad token`)
      }
    })
  })
})

describe('authorization matrix: the wrong role is refused with 403', () => {
  for (const role of ['citizen', 'officer', 'admin']) {
    it(`a ${role} is refused every mount it is not allowed`, async () => {
      await withServer(async (base) => {
        for (const mount of MOUNTS) {
          if (mount.allow.includes(role)) continue
          const response = await call(base, `${mount.base}${mount.probe}`, PRINCIPALS[role].token)
          assert.equal(
            response.status,
            403,
            `${role} reached ${mount.base}${mount.probe} (expected 403)`,
          )
        }
      })
    })
  }

  it('A CITIZEN REACHES NO OFFICER OR ADMIN SURFACE', async () => {
    // Stated separately because it is the property a demo most depends on.
    const forbidden = MOUNTS.filter((m) => !m.allow.includes('citizen'))
    assert.ok(forbidden.length >= 10, 'most of the API is closed to a citizen')
    await withServer(async (base) => {
      for (const mount of forbidden) {
        const response = await call(base, `${mount.base}${mount.probe}`, PRINCIPALS.citizen.token)
        assert.equal(response.status, 403, mount.base)
      }
    })
  })

  it('AN ADMIN IS REFUSED THE OFFICER COPILOT AND THE KNOWLEDGE SEARCH', async () => {
    // Deliberate, not an oversight: both are department-scoped and an admin
    // has no department to scope them to.
    await withServer(async (base) => {
      for (const mount of ['/api/officer-chat', '/api/knowledge']) {
        const response = await call(base, `${mount}/status`, PRINCIPALS.admin.token)
        assert.equal(response.status, 403, mount)
      }
    })
  })
})

describe('authorization matrix: the allowed role is admitted', () => {
  it('every mount admits each role it lists', async () => {
    await withServer(async (base) => {
      for (const mount of MOUNTS) {
        for (const role of mount.allow) {
          const response = await call(base, `${mount.base}${mount.probe}`, PRINCIPALS[role].token)
          assert.notEqual(
            response.status,
            401,
            `${role} was rejected as unauthenticated at ${mount.base}`,
          )
          assert.notEqual(
            response.status,
            403,
            `${role} was refused ${mount.base}${mount.probe} but is allowed`,
          )
        }
      }
    })
  })
})

describe('authorization matrix: a session is bound to its own user', () => {
  it('A TOKEN CANNOT BE USED TO ACT AS ANOTHER ROLE', async () => {
    // The token carries no role of its own; auth.js resolves the user from
    // the session row and reads the role from the database every request.
    await withServer(async (base) => {
      const asCitizen = await call(base, '/api/auth/me', PRINCIPALS.citizen.token)
      const asOfficer = await call(base, '/api/auth/me', PRINCIPALS.officer.token)
      assert.equal(asCitizen.status, 200)
      assert.equal(asOfficer.status, 200)
      assert.equal((await asCitizen.json()).data.role, 'citizen')
      assert.equal((await asOfficer.json()).data.role, 'officer')
    })
  })

  it('and a revoked session stops working immediately', async () => {
    const victim = makePrincipal('citizen')
    await withServer(async (base) => {
      assert.equal((await call(base, '/api/my/summary', victim.token)).status, 200)
      db.prepare('DELETE FROM sessions WHERE token = ?').run(victim.token)
      assert.equal((await call(base, '/api/my/summary', victim.token)).status, 401)
    })
  })

  it('and an expired session is refused', async () => {
    const stale = makePrincipal('citizen')
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(
      '2020-01-01T00:00:00.000Z',
      stale.token,
    )
    await withServer(async (base) => {
      assert.equal((await call(base, '/api/my/summary', stale.token)).status, 401)
    })
  })
})
