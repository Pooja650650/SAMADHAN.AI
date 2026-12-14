import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The empty "Needs Attention" queue.
//
// A separate file purely because the assertion needs a database with NO review
// demands in it, and reviewQueueRoute.test.js necessarily seeds several. An
// empty queue must be an ordinary 200 with an empty array - never a 404, never
// a null, and never an error the admin dashboard has to special-case.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-reviewq-empty-'))
const TEMP_DB = path.join(TEMP_ROOT, 'review-queue-empty.db')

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
const { createGrievance } = await import('../src/repository.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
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

const NOW = '2026-12-13T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

const id = `u-admin-${crypto.randomUUID()}`
const adminToken = crypto.randomUUID()
db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?)`,
).run(id, 'admin', `${id}@example.invalid`, 'x', 'admin', NOW, NOW)
db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
  adminToken, id, NOW, FUTURE,
)

// A grievance exists, but nothing ever demanded review on it.
createGrievance({
  id: 'GRV-EMPTY-0001',
  userId: null,
  title: 'Streetlight flickering',
  description: 'Minor flicker, no urgency.',
  citizen: 'Test Citizen',
  email: 'test.citizen@example.invalid',
  phone: null,
  category: 'Infrastructure',
  department: 'Public Works',
  location: 'Ward 2',
  status: 'open',
  priority: 'low',
  channel: 'Web',
  createdAt: NOW,
  updatedAt: NOW,
  slaHours: 72,
  dueAt: '2026-12-16T10:00:00.000Z',
  sentiment: 'neutral',
  aiSummary: 'summary',
  aiConfidence: 88,
  assignedAgent: 'Triage Agent',
  assignedTo: 'Unassigned',
  tags: [],
  timeline: [],
})

const get = (base, url, token) =>
  fetch(`${base}${url}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

describe('reviewQueue: empty state', () => {
  it('returns 200 with an empty array, not 404', async () => {
    await withServer(async (base) => {
      const res = await get(base, '/api/grievances/review-queue', adminToken)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.deepEqual(body.data, [])
      assert.equal(body.meta.count, 0)
    })
  })

  it('a grievance with no audit history is never invented into the queue', async () => {
    await withServer(async (base) => {
      const body = await (await get(base, '/api/grievances/review-queue', adminToken)).json()
      assert.equal(body.data.length, 0)
      // The grievance itself is still perfectly readable through the normal route.
      const detail = await get(base, '/api/grievances/GRV-EMPTY-0001', adminToken)
      assert.equal(detail.status, 200)
      assert.equal((await detail.json()).data.status, 'open')
    })
  })

  it('still refuses a citizen when the queue is empty', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/grievances/review-queue')).status, 401)
    })
  })
})
