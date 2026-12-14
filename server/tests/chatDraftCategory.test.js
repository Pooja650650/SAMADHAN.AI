import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Regression: the chat draft must not accept an Object.prototype key as a
// category.
//
// routes/chat.js normalizeDraft() validated the category with a plain
// DEPARTMENT_BY_CATEGORY[value.category] truthiness test, which also matches
// INHERITED members of Object.prototype. A workflow reply naming 'constructor'
// or '__proto__' therefore passed validation and was returned to the citizen
// UI as an accepted category - which, once confirmed, reached the intake path
// where the same lookup produced a non-bindable department.
//
// The webhook is a .invalid host and globalThis.fetch is wrapped so that ONLY
// that URL is answered from a local fixture; every other request falls through
// to the real fetch so the ephemeral test server still works. Nothing leaves
// this machine.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']

const WEBHOOK = 'https://chat-workflow.test.invalid/webhook'

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-chatdraft-'))
const TEMP_DB = path.join(TEMP_ROOT, 'chat-draft.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
process.env.CHATBOT_WEBHOOK_URL = WEBHOOK
delete process.env.CHATBOT_WEBHOOK_TOKEN

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}
if (config.chatbot.webhookUrl !== WEBHOOK || !config.chatbot.webhookUrl.includes('.invalid')) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error('ABORT: the chatbot webhook is not the local .invalid fixture host.')
}

// ---- answer only the fixture webhook; everything else is the real fetch ----
let workflowReply = null
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const target = String(url)
  if (target.startsWith(WEBHOOK)) {
    return {
      ok: true,
      status: 200,
      json: async () => workflowReply,
    }
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(target)) {
    throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
  }
  return realFetch(url, init)
}

const { db, closeDatabase } = await import('../src/db.js')
const { requireAuth, requireRole } = await import('../src/auth.js')
const { chatRouter } = await import('../src/routes/chat.js')
const { HttpError } = await import('../src/errors.js')
const { DEPARTMENT_BY_CATEGORY } = await import('../src/constants.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
  globalThis.fetch = realFetch
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---- the app, mounted exactly as index.js does ----------------------------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/chat', requireAuth, requireRole('citizen'), chatRouter)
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

const NOW = '2026-12-13T10:30:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeCitizen(label) {
  const id = `u-${label}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, label, `${id}@example.invalid`, 'x', 'citizen', NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token, id, NOW, FUTURE,
  )
  return { id, token }
}

const citizen = makeCitizen('draftuser')

// A message with no ticket id, so the deterministic lookup does not short
// circuit and the request really does reach the workflow branch.
async function draftFor(category) {
  workflowReply = {
    reply: 'Thanks, I have prepared a draft for you.',
    intent: 'complaint',
    readyToSubmit: true,
    draft: {
      title: 'Streetlight is out',
      description: 'The pole outside my house is dark.',
      location: 'Ward 4',
      category,
      priority: 'high',
    },
  }
  return withServer(async (base) => {
    const response = await fetch(`${base}/api/chat/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${citizen.token}` },
      body: JSON.stringify({ message: 'my streetlight is broken', language: 'en' }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    return body.data
  })
}

describe('chat draft: prototype keys are not valid categories', () => {
  for (const key of PROTO_KEYS) {
    it(`a workflow draft naming "${key}" is rejected to null`, async () => {
      const data = await draftFor(key)
      assert.equal(data.draft.category, null, `${key} must not be accepted as a category`)
      assert.notEqual(typeof data.draft.category, 'function')
    })
  }

  it('an official category is still accepted unchanged', async () => {
    for (const category of Object.keys(DEPARTMENT_BY_CATEGORY)) {
      const data = await draftFor(category)
      assert.equal(data.draft.category, category)
    }
  })

  it('an ordinary unknown category is still rejected to null', async () => {
    const data = await draftFor('Nonexistent Category')
    assert.equal(data.draft.category, null)
  })

  it('a missing category is still null', async () => {
    const data = await draftFor(undefined)
    assert.equal(data.draft.category, null)
  })

  it('rejecting the category does not discard the rest of the draft', async () => {
    // The contract is unchanged: only the category field is affected.
    const data = await draftFor('constructor')
    assert.equal(data.draft.title, 'Streetlight is out')
    assert.equal(data.draft.location, 'Ward 4')
    assert.equal(data.draft.priority, 'high')
    assert.equal(data.intent, 'complaint')
    assert.equal(data.source, 'ai-agent')
  })

  it('SAFETY: the draft is still only a draft - no grievance was created', async () => {
    await draftFor('constructor')
    const count = db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n
    assert.equal(count, 0, 'chat must never create a grievance on its own')
  })
})
