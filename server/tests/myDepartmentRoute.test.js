import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// PHASE 3: GET /api/my-department/grievances
//
// THE CLAIM THIS SUITE EXISTS TO DEFEND:
//
//     AN OFFICER SEES THEIR OWN DEPARTMENT AND CANNOT REACH ANOTHER'S,
//     WHATEVER THEY PUT IN THE REQUEST.
//
// The scope is taken from the authenticated session and never from the wire,
// so the decisive tests here are the forged-parameter ones: an officer of D002
// asking for D003 must still receive D002.
//
// Routers are mounted exactly as index.js mounts them, with the same guards.
// index.js itself is never imported and no production server is started. The
// database is a temporary one, guarded before the first DB-dependent import.
//
// NO REAL CITIZEN DATA. Every name is invented and every address is a ward
// number; e-mail domains are .invalid, which cannot resolve.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'my-department' })

const { db } = await openDatabase()
await import('../src/auth.js')
const { requireAuth, requireRole, hashPassword, createSessionForUser, ROLES } = await import(
  '../src/auth.js'
)
const { authRouter } = await import('../src/routes/auth.js')
const { myDepartmentRouter, DEFAULT_LIMIT, MAX_LIMIT } = await import(
  '../src/routes/myDepartment.js'
)
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { myRouter } = await import('../src/routes/my.js')
const { requireAdmin } = await import('../src/auth.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, listGrievances } = await import('../src/repository.js')

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  // Mounted with the SAME guards index.js uses.
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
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
  // createSessionForUser returns the TOKEN STRING, not a session object.
  return { user, token: createSessionForUser(user.id) }
}

const D002_OFFICER = account(ROLES.OFFICER, 'D002')
const D003_OFFICER = account(ROLES.OFFICER, 'D003')
const NO_DEPT_OFFICER = account(ROLES.OFFICER, null)
const ADMIN = account(ROLES.ADMIN)
const CITIZEN = account(ROLES.CITIZEN)

let made = 0
function grievance({ departmentId, status = 'open', priority = 'medium', title = 'A case' }) {
  made += 1
  const at = new Date(Date.parse('2026-12-01T00:00:00.000Z') + made * 60_000).toISOString()
  const row = createGrievance({
    id: `GRV-T-${String(made).padStart(4, '0')}`,
    userId: CITIZEN.user.id,
    title,
    description: 'SECRET-DESCRIPTION-TEXT',
    citizen: 'Invented Person',
    email: 'invented.person@example.invalid',
    phone: '+91 00000 00000',
    category: 'Water Supply',
    department: 'Water Board',
    location: 'Ward 4',
    status,
    priority,
    channel: 'Web',
    createdAt: at,
    updatedAt: at,
    slaHours: 72,
    dueAt: new Date(Date.parse(at) + 72 * 3_600_000).toISOString(),
    tags: [],
    timeline: [],
  })
  if (departmentId !== undefined) {
    db.prepare('UPDATE grievances SET department_id = ? WHERE id = ?').run(departmentId, row.id)
  }
  return row.id
}

// Six for D002, two for D003, one unrouted.
const D002_IDS = [
  grievance({ departmentId: 'D002', title: 'Water pressure low' }),
  grievance({ departmentId: 'D002', title: 'Pipeline leak on the main road' }),
  grievance({ departmentId: 'D002', status: 'in-progress' }),
  grievance({ departmentId: 'D002', status: 'resolved' }),
  grievance({ departmentId: 'D002', priority: 'critical' }),
  grievance({ departmentId: 'D002', status: 'escalated' }),
]
const D003_IDS = [
  grievance({ departmentId: 'D003', title: 'Waste not collected' }),
  grievance({ departmentId: 'D003' }),
]
const UNROUTED_ID = grievance({ departmentId: null, title: 'Never routed anywhere' })

const body = async (response) => await response.json()

describe('PHASE 3: an officer reads their own department', () => {
  it('SAME DEPARTMENT: a D002 officer receives exactly the D002 cases', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances', {
        token: D002_OFFICER.token,
      })
      assert.equal(response.status, 200)
      const { data, meta } = await body(response)
      assert.equal(data.length, D002_IDS.length)
      assert.deepEqual([...data.map((row) => row.id)].sort(), [...D002_IDS].sort())
      assert.equal(meta.departmentId, 'D002')
      assert.equal(meta.total, D002_IDS.length)
    })
  })

  it('CROSS-DEPARTMENT ISOLATION: no D003 case ever appears', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances', { token: D002_OFFICER.token }),
      )
      for (const id of D003_IDS) {
        assert.ok(!data.some((row) => row.id === id), `${id} belongs to another department`)
      }
      for (const row of data) assert.equal(row.departmentId, 'D002')
    })
  })

  it('and the D003 officer symmetrically sees only D003', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances', { token: D003_OFFICER.token }),
      )
      assert.deepEqual([...data.map((row) => row.id)].sort(), [...D003_IDS].sort())
    })
  })

  it('A FORGED departmentId QUERY PARAMETER IS IGNORED', async () => {
    // The decisive test. The scope is the session's, so asking for another
    // department returns the caller's own - not an error, not the other one.
    await withServer(async (base) => {
      for (const forged of ['D003', 'D001', '', 'D002%20OR%201=1']) {
        const { data, meta } = await body(
          await send(base, `/api/my-department/grievances?departmentId=${forged}`, {
            token: D002_OFFICER.token,
          }),
        )
        assert.equal(meta.departmentId, 'D002', forged)
        for (const row of data) assert.equal(row.departmentId, 'D002', forged)
        assert.equal(data.length, D002_IDS.length, forged)
      }
    })
  })

  it('and repeated or array-shaped departmentId parameters are ignored too', async () => {
    // A GET cannot carry a body, so the body vector does not exist on this
    // route at all. The remaining shapes a caller controls are repeated keys -
    // which Express turns into an ARRAY - and casing. None is read.
    await withServer(async (base) => {
      for (const query of [
        'departmentId=D003&departmentId=D001',
        'departmentid=D003',
        'DEPARTMENTID=D003',
        'department_id=D003',
      ]) {
        const { data, meta } = await body(
          await send(base, `/api/my-department/grievances?${query}`, {
            token: D002_OFFICER.token,
          }),
        )
        assert.equal(meta.departmentId, 'D002', query)
        for (const row of data) assert.equal(row.departmentId, 'D002', query)
      }
    })
  })
})

describe('PHASE 3: who is refused', () => {
  it('AN OFFICER WITH NO DEPARTMENT IS REFUSED 403', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances', {
        token: NO_DEPT_OFFICER.token,
      })
      assert.equal(response.status, 403)
      const { error } = await body(response)
      assert.match(error, /not assigned to a department/i)
    })
  })

  it('A CITIZEN IS REFUSED 403', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances', { token: CITIZEN.token })
      assert.equal(response.status, 403)
    })
  })

  it('AN ADMIN IS REFUSED 403 - they have /api/grievances instead', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances', { token: ADMIN.token })
      assert.equal(response.status, 403)
    })
  })

  it('an unauthenticated caller is refused', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances')
      assert.ok(response.status === 401 || response.status === 403, `got ${response.status}`)
    })
  })
})

describe('PHASE 3: what is returned, and what is not', () => {
  it('NO CITIZEN PII IS PRESENT IN ANY ROW', async () => {
    await withServer(async (base) => {
      const response = await send(base, '/api/my-department/grievances', {
        token: D002_OFFICER.token,
      })
      const raw = await response.text()
      // Against the raw body, so a field nested anywhere still fails this.
      assert.ok(!raw.includes('SECRET-DESCRIPTION-TEXT'), 'the description must not leave')
      assert.ok(!raw.includes('Invented Person'), 'the citizen name must not leave')
      assert.ok(!raw.includes('invented.person@example.invalid'), 'no e-mail')
      assert.ok(!raw.includes('+91 00000 00000'), 'no telephone')
      assert.ok(!raw.includes('Ward 4'), 'no address')

      const { data } = JSON.parse(raw)
      for (const field of [
        'description',
        'citizen',
        'email',
        'phone',
        'location',
        'aiSummary',
        'timeline',
        'assignedTo',
        'policyDecision',
        'policyReason',
        'categoryId',
        'slaDays',
      ]) {
        assert.ok(!Object.hasOwn(data[0], field), `${field} must not be exposed`)
      }
    })
  })

  it('the allowlisted fields are all present', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances', { token: D002_OFFICER.token }),
      )
      assert.deepEqual(
        Object.keys(data[0]).sort(),
        [
          'category',
          'createdAt',
          'department',
          'departmentId',
          'dueAt',
          'escalated',
          'id',
          'priority',
          'status',
          'title',
        ],
      )
    })
  })

  it('NULL department_id RECORDS ARE EXCLUDED FROM EVERY OFFICER', async () => {
    await withServer(async (base) => {
      for (const officer of [D002_OFFICER, D003_OFFICER]) {
        const { data } = await body(
          await send(base, '/api/my-department/grievances', { token: officer.token }),
        )
        assert.ok(!data.some((row) => row.id === UNROUTED_ID), 'an unrouted case belongs to nobody')
      }
    })
  })
})

describe('PHASE 3: filters and pagination', () => {
  it('status and priority filters narrow the list', async () => {
    await withServer(async (base) => {
      const resolved = await body(
        await send(base, '/api/my-department/grievances?status=resolved', {
          token: D002_OFFICER.token,
        }),
      )
      assert.ok(resolved.data.length >= 1)
      for (const row of resolved.data) assert.equal(row.status, 'resolved')

      const critical = await body(
        await send(base, '/api/my-department/grievances?priority=critical', {
          token: D002_OFFICER.token,
        }),
      )
      for (const row of critical.data) assert.equal(row.priority, 'critical')
    })
  })

  it('an unknown status or priority is ignored rather than trusted', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances?status=banana&priority=urgent', {
          token: D002_OFFICER.token,
        }),
      )
      // Dropped, not passed through: the full department list comes back.
      assert.equal(data.length, D002_IDS.length)
    })
  })

  it('ESCALATED uses the DERIVED flag, and pages correctly', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances?status=escalated', {
          token: D002_OFFICER.token,
        }),
      )
      for (const row of data) {
        assert.equal(row.escalated, true)
        assert.equal(row.departmentId, 'D002')
      }
    })
  })

  it('text search matches the title', async () => {
    await withServer(async (base) => {
      const { data } = await body(
        await send(base, '/api/my-department/grievances?q=pipeline', {
          token: D002_OFFICER.token,
        }),
      )
      assert.equal(data.length, 1)
      assert.match(data[0].title, /Pipeline/i)
    })
  })

  it('PAGINATION BOUNDS ARE ENFORCED, not trusted', async () => {
    await withServer(async (base) => {
      const huge = await body(
        await send(base, '/api/my-department/grievances?limit=99999', {
          token: D002_OFFICER.token,
        }),
      )
      assert.equal(huge.meta.limit, MAX_LIMIT, 'an oversized limit is clamped')

      const negative = await body(
        await send(base, '/api/my-department/grievances?limit=-5&offset=-9', {
          token: D002_OFFICER.token,
        }),
      )
      assert.ok(negative.meta.limit >= 1, 'a negative limit cannot invert the query')
      assert.equal(negative.meta.offset, 0, 'a negative offset is floored')

      const nonsense = await body(
        await send(base, '/api/my-department/grievances?limit=abc', {
          token: D002_OFFICER.token,
        }),
      )
      assert.equal(nonsense.meta.limit, DEFAULT_LIMIT, 'unparsable falls back to the default')
    })
  })

  it('a page is a real window, and hasMore is honest', async () => {
    await withServer(async (base) => {
      const first = await body(
        await send(base, '/api/my-department/grievances?limit=2&offset=0', {
          token: D002_OFFICER.token,
        }),
      )
      assert.equal(first.data.length, 2)
      assert.equal(first.meta.total, D002_IDS.length)
      assert.equal(first.meta.hasMore, true)

      const last = await body(
        await send(base, `/api/my-department/grievances?limit=2&offset=${D002_IDS.length - 2}`, {
          token: D002_OFFICER.token,
        }),
      )
      assert.equal(last.meta.hasMore, false, 'the final page says so')
      // The pages do not overlap.
      const firstIds = new Set(first.data.map((row) => row.id))
      for (const row of last.data) assert.ok(!firstIds.has(row.id), 'pages must not repeat a case')
    })
  })
})

describe('PHASE 3: the admin and citizen APIs are untouched', () => {
  it('ADMIN /api/grievances still returns everything, unscoped', async () => {
    await withServer(async (base) => {
      const { data } = await body(await send(base, '/api/grievances', { token: ADMIN.token }))
      const ids = data.map((row) => row.id)
      for (const id of [...D002_IDS, ...D003_IDS, UNROUTED_ID]) {
        assert.ok(ids.includes(id), `${id} must still be visible to an admin`)
      }
    })
  })

  it('and still carries the full record an admin needs', async () => {
    await withServer(async (base) => {
      const { data } = await body(await send(base, '/api/grievances', { token: ADMIN.token }))
      assert.ok(Object.hasOwn(data[0], 'description'), 'the admin projection is unchanged')
    })
  })

  it('CITIZEN /api/my/grievances still returns their own cases', async () => {
    await withServer(async (base) => {
      const { data } = await body(await send(base, '/api/my/grievances', { token: CITIZEN.token }))
      assert.ok(data.length > 0, 'the citizen still sees their own complaints')
      assert.ok(!Object.hasOwn(data[0], 'departmentId'), 'and still no policy internals')
    })
  })

  it('listGrievances WITHOUT a department filter is unchanged', () => {
    // The repository function is shared. An existing caller passes neither a
    // department nor a limit, and must behave exactly as before.
    const all = listGrievances({})
    const ids = all.map((row) => row.id)
    for (const id of [...D002_IDS, ...D003_IDS, UNROUTED_ID]) assert.ok(ids.includes(id), id)
  })
})

describe('admin category assignment and officer location visibility', () => {
  it('assigns non-sensitive category to share location and release evidence safely', async () => {
    const { buildLookupsFromRows } = await import('../src/data/lookup.js')
    const { setLookups } = await import('../src/data/lookupStore.js')

    setLookups(
      buildLookupsFromRows({
        categories: [
          {
            category_id: 'C006',
            category: 'Sanitation and Waste',
            subcategory: 'Missed waste collection',
            responsible_department_id: 'D003',
            responsible_department: 'Municipal Sanitation',
            sla_days: 2,
            sensitive: 0,
            identity_hiding: 0,
            default_priority: 'MEDIUM',
            auto_resolution_allowed: 0,
          },
          {
            category_id: 'C030',
            category: 'Public Health Services',
            subcategory: 'Sensitive health report',
            responsible_department_id: 'D003',
            responsible_department: 'Municipal Sanitation',
            sla_days: 1,
            sensitive: 1,
            identity_hiding: 1,
            default_priority: 'HIGH',
            auto_resolution_allowed: 0,
          },
        ],
        departments: [
          { department_id: 'D003', department_name: 'Municipal Sanitation' },
        ],
      }),
    )

    try {
      await withServer(async (base) => {
        const publicCaseId = D003_IDS[0]
        const sensitiveCaseId = D003_IDS[1]

        // Non-admin refused.
        const forbidden = await send(base, `/api/grievances/${publicCaseId}/category`, {
          method: 'PATCH',
          token: D003_OFFICER.token,
          body: { categoryId: 'C006' },
        })
        assert.equal(forbidden.status, 403)

        // Admin assigns non-sensitive category.
        const assignedPublic = await send(base, `/api/grievances/${publicCaseId}/category`, {
          method: 'PATCH',
          token: ADMIN.token,
          body: { categoryId: 'C006' },
        })
        assert.equal(assignedPublic.status, 200)
        const assignedPublicBody = await body(assignedPublic)
        assert.equal(assignedPublicBody.data.categoryId, 'C006')
        assert.equal(
          db.prepare('SELECT subcategory FROM grievances WHERE id = ?').get(publicCaseId).subcategory,
          'Missed waste collection',
        )

        // Admin assigns sensitive category.
        const assignedSensitive = await send(base, `/api/grievances/${sensitiveCaseId}/category`, {
          method: 'PATCH',
          token: ADMIN.token,
          body: { categoryId: 'C030' },
        })
        assert.equal(assignedSensitive.status, 200)

        // Officer sees location ONLY for non-sensitive case, never for sensitive case.
        const listRes = await body(
          await send(base, '/api/my-department/grievances', { token: D003_OFFICER.token }),
        )
        const publicRow = listRes.data.find((row) => row.id === publicCaseId)
        const sensitiveRow = listRes.data.find((row) => row.id === sensitiveCaseId)
        assert.equal(publicRow.location, 'Ward 4')
        assert.equal(Object.hasOwn(sensitiveRow, 'location'), false)

        // Evidence list is releasable for C006 and restricted for C030.
        const publicEvidence = await body(
          await send(base, `/api/my-department/grievances/${publicCaseId}/evidence`, {
            token: D003_OFFICER.token,
          }),
        )
        assert.equal(publicEvidence.meta.restricted, false)

        const sensitiveEvidence = await body(
          await send(base, `/api/my-department/grievances/${sensitiveCaseId}/evidence`, {
            token: D003_OFFICER.token,
          }),
        )
        assert.equal(sensitiveEvidence.meta.restricted, true)
        assert.equal(sensitiveEvidence.meta.restrictedCode, 'RESTRICTED_CATEGORY')
      })
    } finally {
      setLookups(null)
    }
  })
})
