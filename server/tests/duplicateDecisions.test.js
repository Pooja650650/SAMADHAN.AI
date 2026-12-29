import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Stage 2B-3 - the human duplicate DECISION workflow.
//
// The properties that matter most: only an authenticated officer of the right
// department can decide; a decision changes nothing about either complaint;
// and history can never be rewritten.
//
// Real routers over HTTP behind the real guards, mounted exactly as index.js
// mounts them. index.js is never imported and no production server starts.
// Temporary database only, guarded before the first DB-dependent import.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'dupdecide' })

const { db } = await openDatabase()
const { ROLES, createSessionForUser, hashPassword, requireAdmin, requireAuth, requireRole } =
  await import('../src/auth.js')
const { duplicatesRouter } = await import('../src/routes/duplicates.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, listReviewQueue } = await import('../src/repository.js')
const { recordDuplicateSuggestions } = await import('../src/data/duplicateSuggestions.js')
const { DUPLICATE_DECISIONS_TABLE, countDuplicateDecisions } = await import(
  '../src/data/duplicateDecisions.js'
)

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
  app.use('/api/duplicates', requireAuth, requireRole('admin', 'officer'), duplicatesRouter)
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
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const send = (base, route, { method = 'GET', token, body } = {}) =>
  fetch(`${base}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

// ---- fixtures -------------------------------------------------------------

let seq = 0
function makeUser(role, departmentId = null) {
  seq += 1
  const id = `USR-${role}-${seq}`
  const now = new Date().toISOString()
  createUser({
    id,
    name: `${role} ${seq}`,
    email: `${role}${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('correct-horse-battery'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  return { id, token: createSessionForUser(id) }
}

const SECRET_TEXT = 'A large pothole outside 14 Nehru Lane near the bus stop'
const AT = '2026-06-10T10:00:00.000Z'
const EARLIER = '2026-06-09T10:00:00.000Z'

const INSERT_GRIEVANCE = db.prepare(`
  INSERT INTO grievances (
    id, title, description, citizen, email, phone, category, department, location,
    status, priority, channel, created_at, updated_at, sla_hours, due_at, tags,
    category_id, department_id
  ) VALUES (?, 'Pothole report', ?, 'Asha Patil', 'asha@example.invalid', '+91 90000 00001',
            'Road', 'Public Works', 'Ward 7', ?, 'medium', 'Web', ?, ?, 48, ?, '[]', 'C001', ?)
`)

function seedGrievance(id, over = {}) {
  const row = { createdAt: AT, departmentId: 'D01', status: 'open', ...over }
  INSERT_GRIEVANCE.run(
    id, SECRET_TEXT, row.status, row.createdAt, row.createdAt, row.createdAt, row.departmentId,
  )
  return id
}

function seedSuggestion(grievanceId, candidateId) {
  recordDuplicateSuggestions(db, {
    grievanceId,
    candidates: [{ id: candidateId, similarity: 0.82, sharedTerms: 7, relevance: 3.14 }],
    categoryId: 'C001',
    at: AT,
  })
  return db.prepare('SELECT id FROM duplicate_suggestions ORDER BY id DESC LIMIT 1').get().id
}

/** The standard fixture: two D01 cases with one suggestion between them. */
function seedPair(over = {}) {
  seedGrievance('GRV-NEW', { createdAt: AT, ...over.newer })
  seedGrievance('GRV-OLD', { createdAt: EARLIER, ...over.older })
  return seedSuggestion('GRV-NEW', 'GRV-OLD')
}

let admin
let citizen
let officerD01
let officerD02
let officerNoDept

beforeEach(() => {
  db.exec('DELETE FROM duplicate_decisions')
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM timeline_events')
  db.exec('DELETE FROM audit_log')
  db.exec('DELETE FROM grievances')
  db.exec('DELETE FROM sessions')
  db.exec('DELETE FROM users')
  admin = makeUser(ROLES.ADMIN)
  citizen = makeUser(ROLES.CITIZEN)
  officerD01 = makeUser(ROLES.OFFICER, 'D01')
  officerD02 = makeUser(ROLES.OFFICER, 'D02')
  officerNoDept = makeUser(ROLES.OFFICER, null)
})

const decide = (base, id, token, body) =>
  send(base, `/api/duplicates/${id}/decision`, { method: 'POST', token, body })

const CONFIRM = { decision: 'CONFIRMED', requestKey: 'req-key-0000001' }

// ---------------------------------------------------------------------------

describe('authorization: who may decide', () => {
  it('unauthenticated is refused and nothing is written', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      assert.equal((await decide(base, id, undefined, CONFIRM)).status, 401)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('a citizen is refused at the mount', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      assert.equal((await decide(base, id, citizen.token, CONFIRM)).status, 403)
      assert.equal((await send(base, `/api/duplicates/grievance/GRV-NEW`, { token: citizen.token })).status, 403)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('an ADMIN is refused for decision writes - D-5, no blanket permission', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await decide(base, id, admin.token, CONFIRM)
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /officer/i)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('an officer from the WRONG department is refused', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await decide(base, id, officerD02.token, CONFIRM)
      assert.equal(response.status, 403)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('an officer with NO department is refused', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      assert.equal((await decide(base, id, officerNoDept.token, CONFIRM)).status, 403)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('the AUTHORIZED officer succeeds', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await decide(base, id, officerD01.token, CONFIRM)
      assert.equal(response.status, 201)
      const { data } = await response.json()
      assert.equal(data.decision, 'CONFIRMED')
      assert.equal(data.decidedBy, officerD01.id)
      assert.equal(data.decidedRole, ROLES.OFFICER)
      assert.equal(data.decidedDepartmentId, 'D01')
    })
    assert.equal(countDuplicateDecisions(db), 1)
  })

  it('a DISMISSED decision is equally available', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await decide(base, id, officerD01.token, {
        decision: 'DISMISSED',
        requestKey: 'req-key-dismiss1',
      })
      assert.equal(response.status, 201)
      assert.equal((await response.json()).data.decision, 'DISMISSED')
    })
  })
})

describe('department resolution is read from the database, never the body', () => {
  it('a NULL department on either side makes the pair non-actionable', async () => {
    for (const side of ['newer', 'older']) {
      db.exec('DELETE FROM duplicate_suggestions')
      db.exec('DELETE FROM grievances')
      const id = seedPair({ [side]: { departmentId: null } })
      await withServer(async (base) => {
        const response = await decide(base, id, officerD01.token, CONFIRM)
        assert.equal(response.status, 403, `${side} NULL must refuse`)
        assert.match((await response.json()).error, /Department not assigned/i)
      })
    }
    assert.equal(countDuplicateDecisions(db), 0, 'never guess a department')
  })

  it('a CROSS-DEPARTMENT pair is refused even for an officer of one side', async () => {
    const id = seedPair({ older: { departmentId: 'D02' } })
    await withServer(async (base) => {
      assert.equal((await decide(base, id, officerD01.token, CONFIRM)).status, 403)
      assert.equal((await decide(base, id, officerD02.token, CONFIRM)).status, 403)
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('a department supplied in the body is ignored', async () => {
    const id = seedPair({ older: { departmentId: 'D02' } })
    await withServer(async (base) => {
      const response = await decide(base, id, officerD01.token, {
        ...CONFIRM,
        departmentId: 'D01',
        decidedDepartmentId: 'D01',
      })
      assert.equal(response.status, 403, 'the body must not influence the check')
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('an unknown suggestion is 404 for an officer and for an admin', async () => {
    seedPair()
    await withServer(async (base) => {
      assert.equal((await decide(base, 999999, officerD01.token, CONFIRM)).status, 404)
      assert.equal((await send(base, '/api/duplicates/999999/history', { token: admin.token })).status, 404)
    })
  })

  it('an invalid suggestion id is rejected', async () => {
    seedPair()
    await withServer(async (base) => {
      for (const bad of ['abc', '0', '-5']) {
        assert.equal((await decide(base, bad, officerD01.token, CONFIRM)).status, 400)
      }
    })
  })
})

describe('request validation', () => {
  it('an invalid decision value is refused', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      for (const decision of ['MERGED', 'confirmed', '', 'DELETE', null]) {
        const response = await decide(base, id, officerD01.token, { decision, requestKey: 'req-key-0000001' })
        assert.equal(response.status, 400, `decision ${JSON.stringify(decision)}`)
      }
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('a missing or too-short request key is refused', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      for (const requestKey of [undefined, '', 'short']) {
        const response = await decide(base, id, officerD01.token, { decision: 'CONFIRMED', requestKey })
        assert.equal(response.status, 400)
      }
    })
    assert.equal(countDuplicateDecisions(db), 0)
  })

  it('MERGE_DUPLICATE is not a decision value anywhere', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await decide(base, id, officerD01.token, {
        decision: 'MERGE_DUPLICATE',
        requestKey: 'req-key-0000001',
      })
      assert.equal(response.status, 400)
    })
    const source = fs.readFileSync(new URL('../src/routes/duplicates.js', import.meta.url), 'utf8')
    const handler = source.slice(source.indexOf("duplicatesRouter.post("))
    assert.ok(!handler.includes('MERGE_DUPLICATE'), 'the handler must never name a merge')
  })
})

describe('idempotency and conflicting decisions', () => {
  it('a retry with the same key creates no second row', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const first = await decide(base, id, officerD01.token, CONFIRM)
      assert.equal(first.status, 201)
      const created = await first.json()
      assert.equal(created.meta.created, true)

      for (let i = 0; i < 3; i += 1) {
        const retry = await decide(base, id, officerD01.token, CONFIRM)
        assert.equal(retry.status, 200)
        const body = await retry.json()
        assert.equal(body.meta.created, false)
        // Compared against the record actually created, not a literal: the
        // AUTOINCREMENT sequence is not reset by DELETE between tests.
        assert.equal(body.data.id, created.data.id, 'the same record is returned')
      }
    })
    assert.equal(countDuplicateDecisions(db), 1)
  })

  it('the SAME decision under a different key is also a no-op', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      const again = await decide(base, id, officerD01.token, {
        decision: 'CONFIRMED',
        requestKey: 'req-key-different',
      })
      assert.equal(again.status, 200)
      assert.equal((await again.json()).meta.created, false)
    })
    assert.equal(countDuplicateDecisions(db), 1, 'a double click must not duplicate history')
  })

  it('a CONFLICTING later decision is refused with 409 and history is untouched', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      const conflict = await decide(base, id, officerD01.token, {
        decision: 'DISMISSED',
        requestKey: 'req-key-conflict1',
      })
      assert.equal(conflict.status, 409)
    })
    assert.equal(countDuplicateDecisions(db), 1)
    assert.equal(db.prepare('SELECT decision FROM duplicate_decisions').get().decision, 'CONFIRMED')
  })

  it('a conflicting decision by a DIFFERENT authorized officer is also refused', async () => {
    const id = seedPair()
    const other = makeUser(ROLES.OFFICER, 'D01')
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      const conflict = await decide(base, id, other.token, {
        decision: 'DISMISSED',
        requestKey: 'req-key-other001',
      })
      assert.equal(conflict.status, 409)
    })
    assert.equal(countDuplicateDecisions(db), 1)
  })

  it('concurrent identical requests settle to exactly one record', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const responses = await Promise.all(
        Array.from({ length: 6 }, () => decide(base, id, officerD01.token, CONFIRM)),
      )
      const statuses = responses.map((r) => r.status).sort()
      assert.ok(statuses.every((s) => s === 200 || s === 201), `unexpected statuses ${statuses}`)
      assert.equal(statuses.filter((s) => s === 201).length, 1, 'exactly one creation')
    })
    assert.equal(countDuplicateDecisions(db), 1)
  })
})

describe('history is append-only and complete', () => {
  it('the table has no free-text column and no PII column', () => {
    const columns = db.prepare('PRAGMA table_info(duplicate_decisions)').all().map((c) => c.name)
    assert.deepEqual(columns.sort(), [
      'decided_at',
      'decided_by',
      'decided_department_id',
      'decided_role',
      'decision',
      'id',
      'request_key',
      'suggestion_id',
    ])
    for (const forbidden of ['reason', 'note', 'comment', 'name', 'email', 'phone', 'location']) {
      assert.ok(!columns.includes(forbidden), `${forbidden} must not exist`)
    }
  })

  it('the DDL declares NO ACTION foreign keys, never CASCADE', () => {
    const sql = DUPLICATE_DECISIONS_TABLE.sql.toUpperCase()
    assert.ok(sql.includes('REFERENCES DUPLICATE_SUGGESTIONS(ID)'))
    assert.ok(sql.includes('REFERENCES USERS(ID)'))
    assert.ok(!sql.includes('ON DELETE'), 'no ON DELETE clause means NO ACTION')
  })

  it('deleting a decided suggestion or its officer is refused', () => {
    const id = seedPair()
    db.prepare(
      `INSERT INTO duplicate_decisions
         (suggestion_id, decision, decided_by, decided_role, decided_department_id, decided_at, request_key)
       VALUES (?, 'CONFIRMED', ?, 'officer', 'D01', ?, 'req-key-fk00001')`,
    ).run(id, officerD01.id, AT)

    assert.throws(() => db.exec(`DELETE FROM duplicate_suggestions WHERE id = ${id}`), /FOREIGN KEY/i)
    assert.throws(
      () => db.prepare('DELETE FROM users WHERE id = ?').run(officerD01.id),
      /FOREIGN KEY/i,
    )
    assert.equal(countDuplicateDecisions(db), 1, 'history survives both attempts')
  })

  it('no source path updates or deletes a decision row', () => {
    for (const file of ['../src/data/duplicateDecisions.js', '../src/routes/duplicates.js']) {
      const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
      assert.ok(!/UPDATE\s+duplicate_decisions/i.test(source), `${file} must not UPDATE history`)
      assert.ok(!/DELETE\s+FROM\s+duplicate_decisions/i.test(source), `${file} must not DELETE history`)
    }
  })

  it('the history endpoint returns every record, oldest first, without the request key', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)

      const response = await send(base, `/api/duplicates/${id}/history`, { token: officerD01.token })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.meta.count, 1)
      assert.deepEqual(Object.keys(body.data[0]).sort(), [
        'decidedAt',
        'decidedBy',
        'decidedDepartmentId',
        'decidedRole',
        'decision',
        'id',
        'suggestionId',
      ])
      assert.ok(!('requestKey' in body.data[0]), 'the idempotency token is internal')
    })
  })

  it('an ADMIN may read history but still cannot write it', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      const read = await send(base, `/api/duplicates/${id}/history`, { token: admin.token })
      assert.equal(read.status, 200)
      assert.equal((await read.json()).meta.count, 1)

      assert.equal(
        (await decide(base, id, admin.token, { decision: 'DISMISSED', requestKey: 'req-key-admin001' })).status,
        403,
      )
    })
    assert.equal(countDuplicateDecisions(db), 1)
  })

  it('an officer cannot read history for another department', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      const response = await send(base, `/api/duplicates/${id}/history`, { token: officerD02.token })
      assert.equal(response.status, 404, 'they must not learn it exists')
    })
  })

  it('no complaint text or personal detail appears in any decision response', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      for (const route of [`/api/duplicates/${id}/history`, '/api/duplicates/grievance/GRV-NEW']) {
        const raw = await (await send(base, route, { token: officerD01.token })).text()
        for (const secret of ['pothole', 'Nehru Lane', 'Asha Patil', 'asha@example.invalid', '90000', 'Ward 7']) {
          assert.ok(!raw.includes(secret), `"${secret}" leaked from ${route}`)
        }
      }
    })
  })
})

describe('a decision changes nothing about either grievance', () => {
  it('status, timeline, audit, notifications and review queue are untouched', async () => {
    const id = seedPair()
    const before = {
      rows: db.prepare('SELECT * FROM grievances ORDER BY id').all().map((r) => ({ ...r })),
      timeline: db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n,
      audit: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
      notifications: db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n,
      queue: listReviewQueue().length,
      suggestions: db.prepare('SELECT COUNT(*) AS n FROM duplicate_suggestions').get().n,
    }

    await withServer(async (base) => {
      assert.equal((await decide(base, id, officerD01.token, CONFIRM)).status, 201)
    })

    assert.deepEqual(
      db.prepare('SELECT * FROM grievances ORDER BY id').all().map((r) => ({ ...r })),
      before.rows,
      'not one grievance column may change',
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n, before.timeline)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, before.audit)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, before.notifications)
    assert.equal(listReviewQueue().length, before.queue)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM duplicate_suggestions').get().n, before.suggestions)
  })

  it('both reference numbers survive and neither case is merged away', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
    })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 2)
    for (const reference of ['GRV-NEW', 'GRV-OLD']) {
      const row = db.prepare('SELECT * FROM grievances WHERE id = ?').get(reference)
      assert.ok(row, `${reference} must still exist`)
      assert.equal(row.status, 'open', 'status must not change')
    }
  })

  it('NO generic Officer human timeline event is written - D-3', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      await decide(base, id, officerD01.token, CONFIRM)
    })
    const events = db.prepare('SELECT * FROM timeline_events').all()
    assert.equal(events.length, 0, 'the decision path must write no timeline event at all')
    assert.equal(
      events.filter((e) => e.actor === 'Officer' && e.type === 'human').length,
      0,
      'and certainly not the pair that discharges review demands',
    )

    const source = fs.readFileSync(new URL('../src/routes/duplicates.js', import.meta.url), 'utf8')
    assert.ok(!source.includes('addTimelineEvent'), 'the router must not import the writer')
    assert.ok(!source.includes('updateGrievance'))
    assert.ok(!source.includes('createNotification'))
    assert.ok(!source.includes('notifyWithPolicy'))
  })

  it('an outstanding human-review demand is NOT discharged by a decision', async () => {
    const id = seedPair()
    // A real review demand on the same grievance.
    db.prepare(
      `INSERT INTO audit_log
         (grievance_id, actor, at, action, decision, rule_id, reasoning,
          requires_human_review, anonymise_identity, dropped_fields, unknown_field_count, created_at)
       VALUES ('GRV-NEW','AI_SYSTEM',?,'CLASSIFY','HUMAN_REVIEW','G4c','needs a person',1,0,'[]',0,?)`,
    ).run(EARLIER, EARLIER)

    const before = listReviewQueue().map((row) => row.id)
    assert.ok(before.includes('GRV-NEW'), 'the demand must be outstanding to start with')

    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
    })

    const afterQueue = listReviewQueue().map((row) => row.id)
    assert.deepEqual(afterQueue, before, 'the demand must still be outstanding')
    assert.ok(afterQueue.includes('GRV-NEW'))
  })

  it('escalation state is unchanged', async () => {
    const id = seedPair({ newer: { status: 'escalated' } })
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
    })
    assert.equal(db.prepare("SELECT status FROM grievances WHERE id='GRV-NEW'").get().status, 'escalated')
  })
})

describe('the read surface', () => {
  it('an officer sees only their own department', async () => {
    seedPair()
    await withServer(async (base) => {
      assert.equal((await send(base, '/api/duplicates/grievance/GRV-NEW', { token: officerD01.token })).status, 200)
      assert.equal((await send(base, '/api/duplicates/grievance/GRV-NEW', { token: officerD02.token })).status, 404)
    })
  })

  it('actionable is false for an admin, true only for the entitled officer', async () => {
    seedPair()
    await withServer(async (base) => {
      const adminView = await (await send(base, '/api/duplicates/grievance/GRV-NEW', { token: admin.token })).json()
      assert.equal(adminView.data[0].actionable, false, 'an admin may never act')
      assert.equal(adminView.meta.viewerRole, 'admin')

      const officerView = await (
        await send(base, '/api/duplicates/grievance/GRV-NEW', { token: officerD01.token })
      ).json()
      assert.equal(officerView.data[0].actionable, true)
      assert.equal(officerView.data[0].departmentResolved, true)
    })
  })

  it('a NULL-department pair is visible but not actionable - D-6', async () => {
    seedPair({ older: { departmentId: null } })
    await withServer(async (base) => {
      const view = await (
        await send(base, '/api/duplicates/grievance/GRV-NEW', { token: officerD01.token })
      ).json()
      assert.equal(view.meta.count, 1, 'it stays visible')
      assert.equal(view.data[0].departmentResolved, false)
      assert.equal(view.data[0].actionable, false)
    })
  })

  it('a decided suggestion stops being actionable and reports its decision', async () => {
    const id = seedPair()
    await withServer(async (base) => {
      await decide(base, id, officerD01.token, CONFIRM)
      const view = await (
        await send(base, '/api/duplicates/grievance/GRV-NEW', { token: officerD01.token })
      ).json()
      assert.equal(view.data[0].actionable, false)
      assert.equal(view.data[0].decision.decision, 'CONFIRMED')
      assert.equal(view.data[0].decision.decidedBy, officerD01.id)
    })
  })

  it('a database failure returns a clean 503 without leaking SQL detail', async () => {
    seedPair()
    db.exec('ALTER TABLE duplicate_decisions RENAME TO duplicate_decisions_parked')
    try {
      await withServer(async (base) => {
        const response = await send(base, '/api/duplicates/grievance/GRV-NEW', { token: admin.token })
        assert.equal(response.status, 503)
        const raw = JSON.stringify(await response.json()).toLowerCase()
        assert.ok(!raw.includes('sql') && !raw.includes('no such table'))
        assert.ok(!raw.includes('duplicate_decisions'))
      })
    } finally {
      db.exec('ALTER TABLE duplicate_decisions_parked RENAME TO duplicate_decisions')
    }
  })

  it('the citizen API still exposes nothing about duplicates', () => {
    for (const file of ['../src/routes/my.js', '../src/citizen.js', '../src/routes/chat.js']) {
      const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
      assert.ok(!/duplicate/i.test(source), `${file} must not mention duplicates`)
    }
  })
})
