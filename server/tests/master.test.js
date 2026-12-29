import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { DATASET_FILES, loadDatasets } from '../src/data/loader.js'
import { buildLookups, emptyLookups } from '../src/data/lookup.js'
import {
  getLookups,
  refreshAfterLoad,
  refreshFromDatabase,
  resetLookups,
  setLookups,
} from '../src/data/lookupStore.js'
import { applyPhase1Migration } from '../src/data/migrations.js'
import { createMasterRouters } from '../src/routes/master.js'

// ---------------------------------------------------------------------------
// Isolated integration tests.
//
// db.js and index.js are NEVER imported: both would open the live database.
// Each test builds its own express app over a temporary in-memory database and
// binds an ephemeral listener on 127.0.0.1 port 0, closed in a finally block so
// it is released on success and on failure alike.
//
// NOTE ON AUTH. The production requireAuth/requireAdmin live in auth.js, which
// imports repository.js, which binds the db.js singleton - importing them here
// would open the live database. The middleware below reproduces their semantics
// against the temporary database instead, so the 401/403 behaviour exercised
// here is equivalent, not the production function itself.
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs = []
const openServers = new Set()

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function fixtureDir({ mutate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-api-'))
  tempDirs.push(dir)
  for (const [key, file] of Object.entries(DATASET_FILES)) {
    let content = fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8')
    if (mutate?.[key]) content = mutate[key](content)
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

const BASE_SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL,
    phone TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'citizen',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
  CREATE TABLE grievances (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
    citizen TEXT NOT NULL, email TEXT, phone TEXT, category TEXT NOT NULL, department TEXT NOT NULL,
    location TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'medium',
    channel TEXT NOT NULL DEFAULT 'Web', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    sla_hours INTEGER NOT NULL, due_at TEXT NOT NULL, sentiment TEXT, ai_summary TEXT,
    ai_confidence INTEGER, assigned_agent TEXT, assigned_to TEXT, tags TEXT NOT NULL DEFAULT '[]',
    user_id TEXT);
`

const FUTURE = '2099-01-01T00:00:00.000Z'

function makeDb({ load = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(BASE_SCHEMA)
  applyPhase1Migration(db)
  db.exec(`
    INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES ('USR-A','Admin','a@x.test',NULL,'s:h','admin','2026-01-01','2026-01-01');
    INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES ('USR-C','Citizen','c@x.test',NULL,'s:h','citizen','2026-01-01','2026-01-01');
    INSERT INTO sessions VALUES ('tok-admin','USR-A','2026-01-01','${FUTURE}');
    INSERT INTO sessions VALUES ('tok-citizen','USR-C','2026-01-01','${FUTURE}');
    INSERT INTO sessions VALUES ('tok-expired','USR-A','2020-01-01','2020-01-02');
  `)
  if (load) {
    const result = loadDatasets(db, { datasetDir: fixtureDir() })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
  }
  return db
}

/** Mirrors auth.js requireAuth/requireRole against the injected database. */
function makeAuth(db) {
  const requireAuth = (req, _res, next) => {
    const header = String(req.headers.authorization ?? '')
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) return next(Object.assign(new Error('Please sign in.'), { status: 401 }))
    const row = db
      .prepare('SELECT s.expires_at, u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?')
      .get(token)
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      return next(Object.assign(new Error('Session expired.'), { status: 401 }))
    }
    req.user = { id: row.id, role: row.role }
    return next()
  }
  const requireAdmin = (req, _res, next) =>
    req.user?.role === 'admin'
      ? next()
      : next(Object.assign(new Error('Forbidden.'), { status: 403 }))
  return { requireAuth, requireAdmin }
}

function makeApp(db, lookupsProvider) {
  const { requireAuth, requireAdmin } = makeAuth(db)
  const routers = createMasterRouters({ db, getLookups: lookupsProvider })
  const app = express()
  app.locals.datasetAutoLoad = false
  app.use('/api/categories', requireAuth, routers.categoriesRouter)
  app.use('/api/departments', requireAuth, routers.departmentsRouter)
  app.use('/api/history', requireAuth, requireAdmin, routers.historyRouter)
  app.use('/api/datasets', requireAuth, requireAdmin, routers.datasetsRouter)
  app.use((req, res) => res.status(404).json({ error: 'Not found' }))
  app.use((error, req, res, _next) => {
    res.status(error.status ?? 500).json({
      error: error.message,
      ...(error.details?.code ? { code: error.details.code } : {}),
    })
  })
  return app
}

/** Starts on 127.0.0.1:0 and always closes, including when `run` throws. */
async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1')
  openServers.add(server)
  try {
    await once(server, 'listening')
    return await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const TOKENS = { admin: 'tok-admin', citizen: 'tok-citizen' }

async function call(base, pathname, token) {
  const res = await fetch(`${base}${pathname}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/** Runs `fn` against a freshly built app whose lookups come from `db`. */
async function withApi(options, fn) {
  const db = makeDb(options)
  const snapshot = buildLookups(db)
  const app = makeApp(db, () => snapshot)
  try {
    return await withServer(app, (base) => fn(base, db, snapshot))
  } finally {
    db.close()
  }
}

// ===========================================================================

describe('master api: authentication and authorization', () => {
  it('rejects every endpoint without a token', async () => {
    await withApi({}, async (base) => {
      for (const p of ['/api/categories', '/api/departments', '/api/history', '/api/datasets/status']) {
        assert.equal((await call(base, p)).status, 401, `${p} must require a token`)
      }
    })
  })

  it('rejects an expired session', async () => {
    await withApi({}, async (base) => {
      assert.equal((await call(base, '/api/categories', 'tok-expired')).status, 401)
    })
  })

  it('forbids a citizen from the history corpus and dataset diagnostics', async () => {
    await withApi({}, async (base) => {
      assert.equal((await call(base, '/api/history', TOKENS.citizen)).status, 403)
      assert.equal((await call(base, '/api/datasets/status', TOKENS.citizen)).status, 403)
    })
  })

  it('allows both roles to read categories and departments', async () => {
    await withApi({}, async (base) => {
      for (const token of [TOKENS.admin, TOKENS.citizen]) {
        assert.equal((await call(base, '/api/categories', token)).status, 200)
        assert.equal((await call(base, '/api/departments', token)).status, 200)
      }
    })
  })
})

describe('master api: citizen privacy', () => {
  const FORBIDDEN = [
    'mock_webhook_id', 'mockWebhookId',
    'contact_email_demo', 'contactEmailDemo',
    'default_assignee', 'defaultAssignee',
    'policy_note', 'policyNote',
    'auto_resolution_allowed', 'autoResolutionAllowed',
    'identity_hiding', 'identityHiding',
    'source_file', 'sourceFile',
  ]

  it('never leaks internal policy, automation or routing fields to a citizen', async () => {
    await withApi({}, async (base) => {
      for (const p of ['/api/categories', '/api/departments', '/api/categories/C018', '/api/departments/D001']) {
        const { body } = await call(base, p, TOKENS.citizen)
        const text = JSON.stringify(body)
        for (const field of FORBIDDEN) {
          assert.equal(text.includes(field), false, `${p} leaked ${field} to a citizen`)
        }
        assert.equal(text.includes('example.invalid'), false, `${p} leaked a contact address`)
        assert.equal(text.includes('MOCK-WEBHOOK'), false, `${p} leaked a webhook id`)
      }
    })
  })

  it('exposes no filesystem path in any response', async () => {
    await withApi({}, async (base) => {
      for (const token of [TOKENS.admin, TOKENS.citizen]) {
        for (const p of ['/api/categories', '/api/departments', '/api/history', '/api/datasets/status']) {
          const { body, status } = await call(base, p, token)
          if (status !== 200) continue
          assert.equal(/[A-Za-z]:\\|\/tmp\/|\/Users\/|AppData/.test(JSON.stringify(body)), false,
            `${p} leaked a filesystem path`)
        }
      }
    })
  })

  it('shows citizens the sensitive flag for all five sensitive categories', async () => {
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/categories', TOKENS.citizen)
      const sensitive = body.data.filter((c) => c.sensitive === true).map((c) => c.categoryId).sort()
      assert.deepEqual(sensitive, ['C010', 'C017', 'C018', 'C026', 'C030'])
    })
  })

  it('withholds any behavioural promise the policy gate does not yet enforce', async () => {
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/categories', TOKENS.citizen)
      assert.equal(JSON.stringify(body).includes('humanReviewAlways'), false)
      assert.equal(JSON.stringify(body).includes('identityProtected'), false)
    })
  })

  it('gives admins the full record', async () => {
    await withApi({}, async (base) => {
      const cat = (await call(base, '/api/categories/C018', TOKENS.admin)).body.data
      assert.equal(cat.autoResolutionAllowed, false)
      assert.equal(cat.identityHiding, true)
      assert.ok(cat.defaultAssignee)
      assert.ok(cat.policyNote)
      const dept = (await call(base, '/api/departments/D001', TOKENS.admin)).body.data
      assert.equal(dept.mockWebhookId, 'MOCK-WEBHOOK-D001')
      assert.equal(dept.isRealContact, false)
    })
  })
})

describe('master api: loaded contracts', () => {
  it('returns 30 categories and 20 departments', async () => {
    await withApi({}, async (base) => {
      const cats = (await call(base, '/api/categories', TOKENS.citizen)).body
      assert.equal(cats.total, 30)
      assert.equal(cats.ready, true)
      assert.ok(cats.loadedAt)
      const depts = (await call(base, '/api/departments', TOKENS.citizen)).body
      assert.equal(depts.total, 20)
    })
  })

  it('serves the synthetic history with its provenance labels', async () => {
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/history?limit=2', TOKENS.admin)
      assert.equal(body.total, 800)
      assert.equal(body.data.length, 2)
      assert.equal(body.synthetic, true)
      assert.match(body.notice, /Synthetic demo data/)
      assert.equal(body.data[0].dataOrigin, 'SYNTHETIC_DEMO')
    })
  })

  it('clamps an oversized history limit', async () => {
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/history?limit=9999', TOKENS.admin)
      assert.equal(body.data.length, 200)
      assert.equal(body.limit, 200)
    })
  })

  it('reports dataset status with per-file detail and no full hash', async () => {
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/datasets/status', TOKENS.admin)
      assert.equal(body.data.ready, true)
      assert.deepEqual(body.data.counts, { categories: 30, departments: 20, history: 800 })
      assert.equal(body.data.files.length, 3)
      assert.equal(body.data.files[0].sha256Prefix.length, 8)
      assert.equal(body.data.lastAttempt.validationPassed, true)
    })
  })

  it('returns 404 with a code for an unknown id', async () => {
    await withApi({}, async (base) => {
      const cat = await call(base, '/api/categories/C999', TOKENS.citizen)
      assert.equal(cat.status, 404)
      assert.equal(cat.body.code, 'CATEGORY_NOT_FOUND')
      const dept = await call(base, '/api/departments/D999', TOKENS.citizen)
      assert.equal(dept.status, 404)
      assert.equal(dept.body.code, 'DEPARTMENT_NOT_FOUND')
    })
  })
})

describe('master api: empty-dataset contracts', () => {
  it('lists degrade to an empty but complete shape', async () => {
    await withApi({ load: false }, async (base) => {
      for (const p of ['/api/categories', '/api/departments']) {
        const { status, body } = await call(base, p, TOKENS.citizen)
        assert.equal(status, 200)
        assert.deepEqual(body, { data: [], total: 0, ready: false, loadedAt: null })
      }
    })
  })

  it('history returns an empty page with pagination and labels intact', async () => {
    await withApi({ load: false }, async (base) => {
      const { status, body } = await call(base, '/api/history', TOKENS.admin)
      assert.equal(status, 200)
      assert.deepEqual(body.data, [])
      assert.equal(body.total, 0)
      assert.equal(body.limit, 50)
      assert.equal(body.offset, 0)
      assert.equal(body.ready, false)
      assert.equal(body.synthetic, true)
    })
  })

  it('detail endpoints answer 503 DATASET_NOT_READY rather than 404', async () => {
    await withApi({ load: false }, async (base) => {
      const cat = await call(base, '/api/categories/C001', TOKENS.citizen)
      assert.equal(cat.status, 503)
      assert.equal(cat.body.code, 'DATASET_NOT_READY')
      const dept = await call(base, '/api/departments/D001', TOKENS.citizen)
      assert.equal(dept.status, 503)
      assert.equal(dept.body.code, 'DATASET_NOT_READY')
    })
  })

  it('dataset status always answers 200 with an identical key set', async () => {
    const keysOf = (o) => Object.keys(o).sort()
    let loadedKeys
    await withApi({}, async (base) => {
      const { body } = await call(base, '/api/datasets/status', TOKENS.admin)
      loadedKeys = keysOf(body.data)
    })
    await withApi({ load: false }, async (base) => {
      const { status, body } = await call(base, '/api/datasets/status', TOKENS.admin)
      assert.equal(status, 200, 'the diagnostic endpoint must never 503')
      assert.deepEqual(keysOf(body.data), loadedKeys, 'key set must not change with state')
      assert.equal(body.data.ready, false)
      assert.deepEqual(body.data.counts, { categories: 0, departments: 0, history: 0 })
      assert.deepEqual(body.data.files, [], 'files must be [] not null')
      assert.equal(body.data.loadedAt, null)
      assert.equal(body.data.lastAttempt, null)
    })
  })
})

describe('lookupStore: refresh only after a committed load', () => {
  it('starts empty and never returns null', () => {
    resetLookups()
    assert.equal(getLookups().ready, false)
    assert.deepEqual(getLookups().getAllCategories(), [])
  })

  it('refreshFromDatabase adopts the committed contents', () => {
    resetLookups()
    const db = makeDb()
    refreshFromDatabase(db)
    assert.equal(getLookups().getAllCategories().length, 30)
    db.close()
  })

  it('keeps the previous snapshot when a reload FAILS', () => {
    resetLookups()
    const db = makeDb()
    refreshFromDatabase(db)
    const before = getLookups()

    // Integrity-breaking reload: a history row points at a department that is
    // not in the directory, so R5 refuses the whole dataset.
    const bad = loadDatasets(db, {
      datasetDir: fixtureDir({ mutate: { history: (t) => t.replace(',D012,', ',D999,') } }),
    })
    assert.equal(bad.ok, false, 'the reload must fail for this test to mean anything')
    assert.equal(bad.reason, 'integrity')

    refreshAfterLoad(db, bad)
    assert.equal(getLookups(), before, 'a failed load must leave the snapshot identical')
    assert.equal(getLookups().getAllCategories().length, 30)
    assert.equal(getLookups().getPolicyFlags('C018').sensitive, true)
    db.close()
  })

  it('keeps the snapshot on a SKIPPED load', () => {
    resetLookups()
    const db = makeDb()
    const dir = fixtureDir()
    loadDatasets(db, { datasetDir: dir })
    refreshFromDatabase(db)
    const before = getLookups()
    const skipped = loadDatasets(db, { datasetDir: dir })
    assert.equal(skipped.state, 'skipped')
    refreshAfterLoad(db, skipped)
    assert.equal(getLookups(), before)
    db.close()
  })

  it('setLookups replaces the snapshot outright', () => {
    resetLookups()
    const custom = emptyLookups()
    setLookups(custom)
    assert.equal(getLookups(), custom)
    resetLookups()
  })
})

describe('master api: factory guards', () => {
  it('refuses to build without its dependencies', () => {
    assert.throws(() => createMasterRouters({ getLookups: () => emptyLookups() }), /database handle/)
    assert.throws(() => createMasterRouters({ db: {} }), /getLookups/)
  })
})
