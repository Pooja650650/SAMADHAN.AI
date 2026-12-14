import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// GET /api/grievances/:id/audit - authorization and privacy.
//
// Temp database via DATABASE_PATH (guarded), the REAL requireAuth/requireAdmin
// from auth.js and the REAL grievancesRouter, mounted exactly as index.js
// mounts them. index.js itself is never imported. Each test app binds an
// ephemeral listener on 127.0.0.1 port 0, closed in a finally block.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-auditapi-'))
const TEMP_DB = path.join(TEMP_ROOT, 'audit-endpoint.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireAdmin } = await import('../src/auth.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { appendAudit, createGrievance } = await import('../src/repository.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---- the app, mounted exactly as index.js does ----------------------------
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

// ---- users and sessions ---------------------------------------------------
const FUTURE = '2099-01-01T00:00:00.000Z'
const NOW = '2026-12-13T10:30:00.000Z'

function makeUser(role) {
  const id = `u-${role}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare(
    'INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)',
  ).run(token, id, NOW, FUTURE)
  return token
}

const adminToken = makeUser('admin')
const citizenToken = makeUser('citizen')

const get = (base, url, token) =>
  fetch(`${base}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

// ---- a grievance with audit history ---------------------------------------
const GRIEVANCE_ID = 'GRV-AUDIT-0001'
createGrievance({
  id: GRIEVANCE_ID,
  userId: null,
  title: 'Pothole near the clinic',
  description: 'The road outside House 14 is badly damaged.',
  citizen: 'Rekha Sharma',
  email: 'rekha.sharma@example.invalid',
  phone: '+91 98765 43210',
  category: 'Infrastructure',
  department: 'Public Works',
  location: 'House 14, Sector 7, Nanded',
  status: 'open',
  priority: 'medium',
  channel: 'Web',
  createdAt: NOW,
  updatedAt: NOW,
  slaHours: 48,
  dueAt: '2026-12-15T10:30:00.000Z',
  sentiment: 'neutral',
  aiSummary: 'summary',
  aiConfidence: 90,
  assignedAgent: 'Triage Agent',
  assignedTo: 'Unassigned',
  tags: [],
  timeline: [],
})

for (const [i, action] of ['CLASSIFY', 'ROUTE', 'ESCALATE'].entries()) {
  appendAudit(
    {
      actor: 'AI_SYSTEM',
      at: `2026-12-13T10:3${i}:00.000Z`,
      action,
      decision: 'HUMAN_REVIEW',
      ruleId: 'G4c',
      requiresHumanReview: true,
      anonymiseIdentity: true,
      agent: 'triage-agent',
      confidence: 94,
      categoryId: 'C001',
    },
    { grievanceId: GRIEVANCE_ID },
  )
}

// ===========================================================================
// Authorization
// ===========================================================================

describe('auditEndpoint: authorization', () => {
  it('401 without a token', async () => {
    await withServer(async (base) => {
      const res = await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`)
      assert.equal(res.status, 401)
    })
  })

  it('401 with an unknown token', async () => {
    await withServer(async (base) => {
      const res = await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, 'not-a-session')
      assert.equal(res.status, 401)
    })
  })

  it('403 for a signed-in citizen', async () => {
    await withServer(async (base) => {
      const res = await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, citizenToken)
      assert.equal(res.status, 403)
      const body = await res.json()
      assert.ok(!JSON.stringify(body).includes('AI_SYSTEM'), 'no audit data may leak in the error')
    })
  })

  it('200 for an admin', async () => {
    await withServer(async (base) => {
      const res = await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.data.length, 3)
    })
  })
})

// ===========================================================================
// Behaviour
// ===========================================================================

describe('auditEndpoint: behaviour', () => {
  it('404 for an unknown grievance', async () => {
    await withServer(async (base) => {
      const res = await get(base, '/api/grievances/GRV-NOPE/audit', adminToken)
      assert.equal(res.status, 404)
    })
  })

  it('returns records oldest first', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)).json()
      assert.deepEqual(body.data.map((r) => r.action), ['CLASSIFY', 'ROUTE', 'ESCALATE'])
      const ids = body.data.map((r) => r.id)
      assert.deepEqual(ids, [...ids].sort((a, b) => a - b))
    })
  })

  it('is not shadowed by GET /:id', async () => {
    await withServer(async (base) => {
      const detail = await (await get(base, `/api/grievances/${GRIEVANCE_ID}`, adminToken)).json()
      const audit = await (await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)).json()
      assert.equal(detail.data.id, GRIEVANCE_ID, '/:id still returns the grievance')
      assert.ok(Array.isArray(audit.data), '/:id/audit returns the audit array')
      assert.notEqual(audit.data.id, GRIEVANCE_ID)
    })
  })

  it('returns an empty array for a case with no audit history', async () => {
    const bare = 'GRV-AUDIT-0002'
    createGrievance({
      id: bare, userId: null, title: 't', description: 'd', citizen: 'c',
      email: null, phone: null, category: 'Infrastructure', department: 'Public Works',
      location: 'Ward 1', status: 'open', priority: 'medium', channel: 'Web',
      createdAt: NOW, updatedAt: NOW, slaHours: 48, dueAt: FUTURE, sentiment: null,
      aiSummary: null, aiConfidence: null, assignedAgent: null, assignedTo: null,
      tags: [], timeline: [],
    })
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${bare}/audit`, adminToken)).json()
      assert.deepEqual(body.data, [])
    })
  })
})

// ===========================================================================
// Privacy
// ===========================================================================

describe('auditEndpoint: privacy', () => {
  it('exposes only the safe projection keys', async () => {
    // 16 keys: the original 15, plus `traceId` added in Phase 2 so an officer
    // can open the external trace for the same execution. It is an opaque
    // 32-hex identifier carrying no personal data, and it is NULL on every
    // record written before tracing existed.
    const ORIGINAL_15 = [
      'action', 'actor', 'agent', 'agentRunId', 'anonymiseIdentity', 'at', 'categoryId',
      'confidence', 'decision', 'grievanceId', 'id', 'model', 'reasoning',
      'requiresHumanReview', 'ruleId',
    ]
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)).json()
      for (const record of body.data) {
        for (const key of ORIGINAL_15) {
          assert.ok(key in record, `${key} must still be present`)
        }
        assert.deepEqual(Object.keys(record).sort(), [...ORIGINAL_15, 'traceId'].sort())
        // These records predate tracing, so the id must be null, not invented.
        assert.equal(record.traceId, null)
      }
    })
  })

  it('leaks no complainant identity or complaint text', async () => {
    await withServer(async (base) => {
      const res = await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)
      const raw = await res.text()
      for (const probe of [
        'Rekha Sharma',
        'rekha.sharma@example.invalid',
        '98765',
        'House 14',
        'Sector 7',
        'Nanded',
        'badly damaged',
        'Pothole near the clinic',
      ]) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })

  it('serialises confidence on the 0-1 scale', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)).json()
      for (const record of body.data) {
        assert.equal(record.confidence, 0.94, 'internal 94 becomes 0.94 at the boundary')
      }
    })
  })

  it('reasoning is a policy explanation, not model chain-of-thought', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, `/api/grievances/${GRIEVANCE_ID}/audit`, adminToken)).json()
      for (const record of body.data) {
        assert.match(record.reasoning, /category could not be resolved/)
        assert.ok(record.reasoning.length <= 200)
      }
    })
  })
})
