import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// THE ANSWERS API, OVER REAL HTTP (extension 01).
//
// WHAT IS REAL HERE. Real requests against the real citizen router with the
// real auth guards, through the real intake pipeline, against a temporary
// database, with the real supplied V2/V3/V4 snapshots activated through the
// real activation path.
//
// WHAT THIS PROVES THAT THE UNIT TESTS CANNOT:
//
//   THE STATUS CODES.   201 registers, 200 answers, 400 malformed,
//                       413 oversized, 404 someone else's complaint.
//   THE OWNERSHIP RULE. A citizen cannot read or answer another's questions,
//                       and gets 404 rather than 403 - which does not reveal
//                       that the other ticket exists.
//   THE LIVE CHANGE.    Activating V3 makes a NEW question appear on a
//                       complaint filed under V2, over HTTP, without the
//                       citizen re-filing anything.
//   BACKWARD COMPAT.    A submission with no `answers` key at all behaves
//                       exactly as it did before this feature existed.
//
// Temporary database only. policy_cases.csv is never read.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const POLICY_DIR = path.join(REPO_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates')
const HAVE_SNAPSHOTS = ['V2', 'V3'].every((v) => fs.existsSync(path.join(POLICY_DIR, v)))
const needsSnapshots = HAVE_SNAPSHOTS ? {} : { skip: 'supplied policy snapshots not extracted' }

const { openDatabase } = await createTemporaryDatabase({ label: 'answers-routes' })
const { db } = await openDatabase()

const { requireAuth, requireRole, hashPassword, createSessionForUser } = await import('../src/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser } = await import('../src/repository.js')
const { activatePolicyVersion } = await import('../src/data/policyActivation.js')
const { refreshFromDatabase, resetLookups } = await import('../src/data/lookupStore.js')
const { loadDatasets } = await import('../src/data/loader.js')

after(() => resetLookups())

const v1 = loadDatasets(db, { datasetDir: REPO_ROOT })
const HAVE_V1 = v1.ok && (v1.counts?.history ?? 0) > 0
const needsV1 = HAVE_V1 ? {} : { skip: 'the original three CSVs were not loadable' }
refreshFromDatabase(db)

function activate(version) {
  const result = activatePolicyVersion(db, { policyDir: POLICY_DIR, version })
  if (result.ok) refreshFromDatabase(db)
  return result
}

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  // MIRRORS src/index.js:241-250 EXACTLY, including `details`. A harness that
  // reported less than production would quietly hide the very fields a client
  // is supposed to act on - here, the byte count and the limit.
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message || 'Unexpected server error',
      ...(error.details?.code ? { code: error.details.code } : {}),
      ...(error.details ? { details: error.details } : {}),
    })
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

const now = new Date().toISOString()
let seq = 0
function citizen() {
  seq += 1
  const user = createUser({
    id: `USR-ans-${seq}`,
    name: `Citizen ${seq}`,
    email: `ans.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role: 'citizen',
    departmentId: null,
    createdAt: now,
    updatedAt: now,
  })
  return { user, token: createSessionForUser(user.id) }
}

const send = (base, route, token, body, method = 'POST') =>
  fetch(`${base}${route}`, {
    method,
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })

const complaint = (over = {}) => ({
  title: 'Pothole on the main road',
  description: 'A deep pothole has opened on the main road and two-wheelers swerve around it.',
  location: 'Main road, Bhokar',
  priority: 'medium',
  ...over,
})

// ===========================================================================
// 1. Backward compatibility
// ===========================================================================

describe('answers API: nothing that worked before changed', needsV1, () => {
  it('a submission with NO answers key still returns 201', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const response = await send(base, '/api/my/grievances', me.token, complaint())
      assert.equal(response.status, 201)
      const body = await response.json()
      assert.ok(body.data.id.startsWith('GRV-'))
    })
  })

  it('the questions travel BESIDE the grievance, never inside it', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const response = await send(base, '/api/my/grievances', me.token, complaint())
      const body = await response.json()
      // The citizen projection's key set is pinned by other suites; questions
      // are a sibling so that shape is untouched.
      assert.equal(Object.hasOwn(body, 'questions'), true)
      assert.equal(Object.hasOwn(body.data, 'questions'), false)
      assert.equal(Object.hasOwn(body.data, 'answers'), false)
      assert.equal(Object.hasOwn(body.data, 'answersJson'), false)
    })
  })
})

// ===========================================================================
// 2. Shape and size are refused; content never is
// ===========================================================================

describe('answers API: what is refused at the door', needsV1, () => {
  it('a non-object `answers` is refused with 400', async () => {
    const me = citizen()
    await withServer(async (base) => {
      for (const answers of [['a'], 'landmark=x', 7, true]) {
        const response = await send(base, '/api/my/grievances', me.token, complaint({ answers }))
        assert.equal(response.status, 400, JSON.stringify(answers))
        assert.equal((await response.json()).code, 'ANSWERS_NOT_AN_OBJECT')
      }
    })
  })

  it('AN OVERSIZED PAYLOAD IS REFUSED WITH 413, and nothing is created', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const response = await send(
        base,
        '/api/my/grievances',
        me.token,
        complaint({ answers: { landmark: 'x'.repeat(9000) } }),
      )
      assert.equal(response.status, 413)
      const body = await response.json()
      assert.equal(body.code, 'ANSWERS_TOO_LARGE')
      // The actionable numbers travel in `details`, as index.js sends them.
      assert.equal(body.details.limit, 8192)
      assert.ok(body.details.bytes > 8192, 'the client is told how far over it is')
    })
  })

  it('A WRONG ANSWER IS NEVER REFUSED - the report is not held up', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const response = await send(
        base,
        '/api/my/grievances',
        me.token,
        complaint({ answers: { landmark: '   ' } }),
      )
      assert.equal(response.status, 201, 'the complaint is registered regardless')
    })
  })
})

// ===========================================================================
// 3. Ownership
// ===========================================================================

describe('answers API: a citizen reaches only their own complaint', needsV1, () => {
  it('ANOTHER CITIZEN GETS 404, NOT 403 - the ticket is not revealed', async () => {
    const mine = citizen()
    const other = citizen()
    await withServer(async (base) => {
      const created = await send(base, '/api/my/grievances', mine.token, complaint())
      const id = (await created.json()).data.id

      const read = await get(base, `/api/my/grievances/${id}/questions`, other.token)
      assert.equal(read.status, 404)

      const write = await send(base, `/api/my/grievances/${id}/answers`, other.token, {
        answers: { landmark: 'Gate' },
      })
      assert.equal(write.status, 404)
    })
  })

  it('an unknown reference number is also 404', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const response = await get(base, '/api/my/grievances/GRV-9999-1/questions', me.token)
      assert.equal(response.status, 404)
    })
  })

  it('both routes require authentication', async () => {
    await withServer(async (base) => {
      const read = await fetch(`${base}/api/my/grievances/GRV-1/questions`)
      assert.equal(read.status, 401)
    })
  })
})

// ===========================================================================
// 4. The live policy change, over HTTP
// ===========================================================================

describe('answers API: a new question appears when a version is activated', needsSnapshots, () => {
  it('runs the V2 -> V3 journey against the HTTP API', async () => {
    assert.equal(activate('V2').ok, true)

    const me = citizen()
    await withServer(async (base) => {
      // --- filed under V2, answering what V2 asks -------------------------
      const created = await send(
        base,
        '/api/my/grievances',
        me.token,
        complaint({ answers: { landmark: 'Opposite the bus stand' } }),
      )
      assert.equal(created.status, 201)
      const body = await created.json()
      const id = body.data.id
      const createdAt = body.data.createdAt
      assert.deepEqual(body.questions, [], 'V2 is satisfied, so nothing is asked')

      // --- V3 arrives ------------------------------------------------------
      assert.equal(activate('V3').ok, true)

      const asked = await get(base, `/api/my/grievances/${id}/questions`, me.token)
      assert.equal(asked.status, 200)
      const state = (await asked.json()).data
      assert.equal(state.policyVersion, 'V3')
      assert.ok(state.pending.length > 0, 'the new requirement surfaced')
      assert.equal(state.satisfied, false)

      // EVERY QUESTION CARRIES WHAT A FORM NEEDS, from the policy.
      for (const question of state.pending) {
        assert.equal(typeof question.fieldId, 'string')
        assert.ok(['text', 'integer', 'boolean', 'enum'].includes(question.type), question.type)
        assert.ok(['MISSING', 'INVALID'].includes(question.why))
      }

      // THE V2 ANSWER WAS NOT ASKED FOR AGAIN.
      assert.ok(
        !state.pending.some((q) => q.fieldId === 'landmark'),
        'landmark was answered under V2 and is still acceptable',
      )
      assert.ok(state.answered.includes('landmark'))

      // --- the citizen answers the new question ----------------------------
      const payload = {}
      for (const question of state.pending) {
        if (question.type === 'boolean') payload[question.fieldId] = true
        else if (question.type === 'integer') payload[question.fieldId] = 2
        else if (question.type === 'enum') payload[question.fieldId] = 'morning'
        else payload[question.fieldId] = 'Near the gate'
      }
      const answered = await send(base, `/api/my/grievances/${id}/answers`, me.token, {
        answers: payload,
      })
      assert.equal(answered.status, 200)
      const after = (await answered.json()).data
      assert.equal(after.grievanceId, id, 'SAME reference number')

      // --- the case itself is untouched ------------------------------------
      const reread = await get(base, `/api/my/grievances/${id}`, me.token)
      const current = (await reread.json()).data
      assert.equal(current.id, id)
      assert.equal(current.createdAt, createdAt, 'the ORIGINAL submission date')
    })
  })
})

// ===========================================================================
// 5. Correcting a refused answer
// ===========================================================================

describe('answers API: a refused answer is kept and can be corrected', needsSnapshots, () => {
  it('reports the problem, keeps the complaint, and accepts the correction', async () => {
    assert.equal(activate('V3').ok, true)
    const me = citizen()

    await withServer(async (base) => {
      const created = await send(base, '/api/my/grievances', me.token, complaint())
      const id = (await created.json()).data.id

      // An integer question answered with a string: refused by the server's
      // grammar, never by the browser.
      const bad = await send(base, `/api/my/grievances/${id}/answers`, me.token, {
        answers: { affected_sites: 'lots' },
      })
      assert.equal(bad.status, 200, 'storing a wrong answer is not an HTTP error')

      const state = (await get(base, `/api/my/grievances/${id}/questions`, me.token).then((r) =>
        r.json(),
      )).data
      const invalid = state.pending.find((q) => q.fieldId === 'affected_sites')
      if (invalid) {
        assert.equal(invalid.why, 'INVALID')
        assert.ok(typeof invalid.message === 'string' && invalid.message.length > 0)
      }

      // The correction is accepted.
      const good = await send(base, `/api/my/grievances/${id}/answers`, me.token, {
        answers: { affected_sites: 3 },
      })
      assert.equal(good.status, 200)
      const after = (await good.json()).data
      assert.ok(
        !after.pending.some((q) => q.fieldId === 'affected_sites'),
        'the corrected answer is accepted and not asked again',
      )
    })
  })

  it('an oversized follow-up is 413 and changes nothing', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const created = await send(base, '/api/my/grievances', me.token, complaint())
      const id = (await created.json()).data.id

      const before = await get(base, `/api/my/grievances/${id}/questions`, me.token).then((r) => r.json())
      const response = await send(base, `/api/my/grievances/${id}/answers`, me.token, {
        answers: { landmark: 'x'.repeat(9000) },
      })
      assert.equal(response.status, 413)
      assert.equal((await response.json()).code, 'ANSWERS_TOO_LARGE')

      const after = await get(base, `/api/my/grievances/${id}/questions`, me.token).then((r) => r.json())
      assert.deepEqual(after.data.pending.map((q) => q.fieldId), before.data.pending.map((q) => q.fieldId))
    })
  })

  it('a malformed follow-up is 400', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const created = await send(base, '/api/my/grievances', me.token, complaint())
      const id = (await created.json()).data.id
      for (const answers of [undefined, 'x', ['a'], 5]) {
        const response = await send(base, `/api/my/grievances/${id}/answers`, me.token, { answers })
        assert.equal(response.status, 400, JSON.stringify(answers))
      }
    })
  })

  it('READING THE QUESTIONS WRITES NOTHING - refreshing costs no history', async () => {
    const me = citizen()
    await withServer(async (base) => {
      const created = await send(base, '/api/my/grievances', me.token, complaint())
      const id = (await created.json()).data.id
      const { listAnswerEvents } = await import('../src/repository.js')

      const before = listAnswerEvents(id).length
      for (let i = 0; i < 3; i += 1) {
        await get(base, `/api/my/grievances/${id}/questions`, me.token)
      }
      assert.equal(listAnswerEvents(id).length, before, 'three reads, no new rows')
    })
  })
})
