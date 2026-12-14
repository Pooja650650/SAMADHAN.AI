import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// L-2 end to end, with tracing ENABLED.
//
// auditEndpoint.test.js covers the disabled path, where traceUrl must stay
// null. This file is the other half: a real intake produces a real trace id,
// and GET /api/grievances/:id/audit must return the matching https URL.
//
// Fake credentials only. globalThis.fetch is wrapped so the Langfuse OTLP
// endpoint is answered locally and never contacted, 127.0.0.1 falls through to
// the real fetch so the ephemeral test server works, and anything else throws.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const OTLP = 'https://cloud.langfuse.com/api/public/otel/v1/traces'

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-traceurl-'))
const TEMP_DB = path.join(TEMP_ROOT, 'trace-url.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
process.env.LANGFUSE_SECRET_KEY = 'sk-lf-fake-key-for-tests-only'
process.env.LANGFUSE_PROJECT_ID = 'test-project-id'
process.env.LANGFUSE_BASE_URL = 'https://cloud.langfuse.com'
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}
if (!config.langfuse.secretKey.startsWith('sk-lf-fake')) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: a non-fixture Langfuse secret is configured.')
}

// ---- nothing may leave this machine ---------------------------------------
const exports_ = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const target = String(url)
  if (target === OTLP) {
    exports_.push(target)
    return { ok: true, status: 207 }
  }
  if (/^http:\/\/127\.0\.0\.1:\d+\//.test(target)) return realFetch(url, init)
  throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAdmin, requireAuth } = await import('../src/auth.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { HttpError } = await import('../src/errors.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { getAuditRecords } = await import('../src/repository.js')
const { TRACE_ID_PATTERN, isTracingEnabled, traceUrl } = await import('../src/observability/langfuse.js')

if (!isTracingEnabled()) {
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: this file requires tracing to be enabled.')
}

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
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

const NOW = '2026-12-14T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeUser(role) {
  const id = `u-${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token, id, NOW, FUTURE,
  )
  return token
}

const adminToken = makeUser('admin')
const citizenToken = makeUser('citizen')

const get = (base, url, token) =>
  fetch(`${base}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

// One traced intake, reused by every assertion below.
const grievance = await runIntake({
  title: 'Streetlight outage on the main road',
  description: 'The pole outside is faulty and dark at night.',
  citizen: 'Test Citizen',
  email: 'test.citizen@example.invalid',
  location: 'Ward 3',
  channel: 'Web',
  category: 'Infrastructure',
})
await settle()

describe('auditEndpoint with tracing enabled: traceUrl', () => {
  it('the intake really did produce a trace id', () => {
    const record = getAuditRecords(grievance.id).at(-1)
    assert.ok(record, 'the intake must have written an audit record')
    assert.match(record.traceId, TRACE_ID_PATTERN)
  })

  it('returns the https URL for that exact trace', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${grievance.id}/audit`, adminToken)).json()
      const record = body.data.at(-1)

      assert.match(record.traceId, TRACE_ID_PATTERN)
      assert.equal(
        record.traceUrl,
        `https://cloud.langfuse.com/project/test-project-id/traces/${record.traceId}`,
      )
    })
  })

  it('the API value is exactly what the shared builder produces', async () => {
    // Proves the route reuses traceUrl() rather than assembling its own URL.
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${grievance.id}/audit`, adminToken)).json()
      for (const record of body.data) {
        assert.equal(record.traceUrl, traceUrl(record.traceId), record.traceId)
      }
    })
  })

  it('every emitted URL is https with no credentials', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${grievance.id}/audit`, adminToken)).json()
      for (const record of body.data) {
        if (record.traceUrl === null) continue
        const url = new URL(record.traceUrl)
        assert.equal(url.protocol, 'https:')
        assert.equal(url.username, '')
        assert.equal(url.password, '')
        assert.equal(url.origin, 'https://cloud.langfuse.com')
      }
    })
  })

  it('the response carries no secret and no complainant data', async () => {
    await withServer(async (base) => {
      const raw = await (await get(base, `/api/grievances/${grievance.id}/audit`, adminToken)).text()
      assert.ok(!raw.includes(config.langfuse.secretKey), 'the secret key must never be serialised')
      assert.ok(!raw.includes('sk-lf-'))
      for (const probe of [
        'Test Citizen', 'test.citizen@example.invalid', 'Ward 3',
        'The pole outside is faulty', 'Streetlight outage',
      ]) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })

  it('stays admin-only even when a URL exists: 401 anonymous, 403 citizen', async () => {
    await withServer(async (base) => {
      const anon = await get(base, `/api/grievances/${grievance.id}/audit`)
      assert.equal(anon.status, 401)
      assert.ok(!(await anon.text()).includes('langfuse.com'))

      const citizen = await get(base, `/api/grievances/${grievance.id}/audit`, citizenToken)
      assert.equal(citizen.status, 403)
      assert.ok(!(await citizen.text()).includes('langfuse.com'))
    })
  })

  it('the grievance record itself still exposes no trace fields', async () => {
    await withServer(async (base) => {
      const raw = await (await get(base, `/api/grievances/${grievance.id}`, adminToken)).text()
      assert.ok(!raw.includes('traceUrl'))
      assert.ok(!raw.includes('traceId'))
      assert.ok(!raw.includes('langfuse.com'))
    })
  })

  it('SAFETY: exposing a trace link changed no grievance state', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${grievance.id}`, adminToken)).json()
      assert.equal(body.data.status, 'open', 'no auto-close, no auto-reject')
      assert.equal(body.data.id, grievance.id, 'the reference number is preserved')
    })
  })

  it('only the mocked OTLP endpoint was contacted', () => {
    assert.ok(exports_.length > 0, 'the intake should have attempted an export')
    for (const url of exports_) assert.equal(url, OTLP)
  })
})
