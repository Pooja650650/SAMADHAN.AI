import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// M2-T1: who may answer a drafted resolution, and what answering does.
//
// Real routers over HTTP behind the REAL guards, mounted exactly as index.js
// mounts them. index.js itself is never imported and no production server
// starts. Temporary database only, guarded before the first DB-dependent
// import.
//
// THE PROPERTIES THAT MATTER MOST, in the order they are tested:
//
//   1. Only an authenticated OFFICER of the owning department may decide. An
//      admin may read everything and decide nothing - decision D-5, already
//      applied to the duplicate queue and applied here unchanged.
//   2. An officer cannot approve a draft the policy gate never cleared, and
//      cannot answer twice.
//   3. APPROVING DOES NOT RESOLVE THE CASE. The status is read back from the
//      database after a successful approval and must still be `open`.
//   4. The decision is derived from an append-only timeline event, so it
//      cannot be rewritten by a later write.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'proposalroute' })

const { db } = await openDatabase()
const { ROLES, requireAuth, requireRole } = await import('../src/auth.js')
const { proposalsRouter } = await import('../src/routes/proposals.js')
const { HttpError } = await import('../src/errors.js')
const { addTimelineEvent, appendAudit, createGrievance, getGrievance, getProposalState } =
  await import('../src/repository.js')
const { deriveProposalState, DECISION_ACTIONS } = await import('../src/policy/proposalState.js')

const openServers = new Set()
after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/proposals', requireAuth, requireRole('admin', 'officer'), proposalsRouter)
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

// DELIBERATELY IN THE PAST. The decision route stamps its timeline event with
// the real clock, and policy/proposalState.js only treats an answer as a
// response when it is STRICTLY LATER than the proposal. A fixture timestamp
// near or after the real present makes every approval look like it arrived
// first, which failed here as a null officerDecision after a 200 response -
// the ambiguity rule working exactly as designed, on a fixture that lied.
const NOW = '2026-01-05T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'
const LATER = '2026-01-05T12:00:00.000Z'

function makeUser(role, departmentId = null) {
  const id = `u-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at,department_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, role, `${id}@example.invalid`, 'x', role, NOW, NOW, departmentId)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token, id, NOW, FUTURE,
  )
  return { id, token }
}

let seq = 0
/**
 * A grievance with an AUTO_RESOLVE audit row, and optionally a draft.
 *
 * Written through the real repository writers, so the rows are shaped exactly
 * as the pipeline shapes them.
 */
function makeCase({ gateDecision = 'ALLOW', ruleId = 'G8', departmentId = 'D001', draft = true }) {
  seq += 1
  const id = `GRV-2026-${9000 + seq}`
  createGrievance({
    id,
    userId: null,
    title: 'Pothole on the road surface',
    description: 'A deep pothole has formed in the road surface.',
    citizen: 'Asha Patil',
    email: 'asha@example.invalid',
    phone: '+91 90000 00001',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 7',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: FUTURE,
    tags: [],
    timeline: [],
  })
  db.prepare('UPDATE grievances SET department_id = ?, category_id = ? WHERE id = ?').run(
    departmentId, 'C001', id,
  )
  appendAudit(
    {
      actor: 'AI_SYSTEM',
      at: NOW,
      action: 'AUTO_RESOLVE',
      decision: gateDecision,
      ruleId,
      requiresHumanReview: gateDecision === 'HUMAN_REVIEW',
      anonymiseIdentity: false,
      agent: 'resolution-agent',
      model: 'llama3.1:8b',
      confidence: 97,
      categoryId: 'C001',
      recordId: id,
    },
    { grievanceId: id },
  )
  if (draft && gateDecision === 'ALLOW') {
    addTimelineEvent(id, {
      at: NOW,
      actor: 'Resolution Agent',
      action: 'Proposed a resolution for officer approval',
      note: 'The ward crew will inspect the road surface and complete the repair.',
      type: 'ai',
    })
  }
  return id
}

const post = (base, path, token, body) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })

const get = (base, path, token) =>
  fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })

// ===========================================================================
// 1. authorization
// ===========================================================================

describe('M2-T1: only an officer of the owning department may decide', () => {
  it('an officer of the SAME department may approve', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      const res = await post(base, `/api/proposals/${id}/decision`, officer.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.data.decision, 'APPROVED')
      assert.equal(body.data.proposal.officerDecision, 'APPROVED')
      assert.equal(body.data.proposal.pending, false)
    })
  })

  it('an officer of ANOTHER department is refused with 403', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const intruder = makeUser(ROLES.OFFICER, 'D002')
    await withServer(async (base) => {
      const res = await post(base, `/api/proposals/${id}/decision`, intruder.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 403)
      // And nothing was recorded.
      assert.equal(getProposalState(id).decided, false)
    })
  })

  it('an officer with NO department is refused', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const unassigned = makeUser(ROLES.OFFICER, null)
    await withServer(async (base) => {
      const res = await post(base, `/api/proposals/${id}/decision`, unassigned.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 403)
      assert.equal(getProposalState(id).decided, false)
    })
  })

  it('AN ADMIN MAY READ EVERYTHING AND DECIDE NOTHING', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const admin = makeUser(ROLES.ADMIN, null)
    await withServer(async (base) => {
      const readable = await get(base, '/api/proposals', admin.token)
      assert.equal(readable.status, 200, 'an admin may read the queue')

      const res = await post(base, `/api/proposals/${id}/decision`, admin.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 403, 'approving is departmental work')
      assert.equal(getProposalState(id).decided, false)
    })
  })

  it('an anonymous caller is refused at the mount', async () => {
    const id = makeCase({ departmentId: 'D001' })
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/proposals/${id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'APPROVED' }),
      })
      assert.equal(res.status, 401)
    })
  })

  it('a CITIZEN is refused at the mount, with no draft disclosed', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const citizen = makeUser(ROLES.CITIZEN, null)
    await withServer(async (base) => {
      const listed = await get(base, '/api/proposals', citizen.token)
      assert.equal(listed.status, 403)
      const single = await get(base, `/api/proposals/${id}`, citizen.token)
      assert.equal(single.status, 403)
      const text = await single.text()
      assert.ok(!text.includes('ward crew'), 'the draft must not leak in an error body')
    })
  })

  it('an officer only SEES their own department in the queue', async () => {
    const mine = makeCase({ departmentId: 'D007' })
    const theirs = makeCase({ departmentId: 'D008' })
    const officer = makeUser(ROLES.OFFICER, 'D007')
    await withServer(async (base) => {
      const res = await get(base, '/api/proposals', officer.token)
      assert.equal(res.status, 200)
      const ids = (await res.json()).data.map((entry) => entry.id)
      assert.ok(ids.includes(mine))
      assert.ok(!ids.includes(theirs), 'another department’s case must not appear')
    })
  })
})

// ===========================================================================
// 2. what may be answered
// ===========================================================================

describe('M2-T1: an officer cannot answer what was never asked', () => {
  it('a gate REFUSAL leaves nothing to approve', async () => {
    const id = makeCase({ gateDecision: 'HUMAN_REVIEW', ruleId: 'G6', departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      const res = await post(base, `/api/proposals/${id}/decision`, officer.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 409)
      assert.equal(getProposalState(id).offered, false)
    })
  })

  it('a second answer is refused', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      const first = await post(base, `/api/proposals/${id}/decision`, officer.token, {
        decision: 'REJECTED',
      })
      assert.equal(first.status, 200)
      const second = await post(base, `/api/proposals/${id}/decision`, officer.token, {
        decision: 'APPROVED',
      })
      assert.equal(second.status, 409)
      // The FIRST answer stands. History is not rewritten.
      assert.equal(getProposalState(id).officerDecision, 'REJECTED')
    })
  })

  it('an unrecognised decision is refused', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      for (const decision of ['MAYBE', '', 'RESOLVED', 'approve']) {
        const res = await post(base, `/api/proposals/${id}/decision`, officer.token, { decision })
        assert.equal(res.status, 400, `${decision} must not be accepted`)
      }
      assert.equal(getProposalState(id).decided, false)
    })
  })

  it('a case with no proposal at all is a 404, not an empty success', async () => {
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      const res = await get(base, '/api/proposals/GRV-2026-0000', officer.token)
      assert.equal(res.status, 404)
    })
  })
})

// ===========================================================================
// 3. approving is not resolving
// ===========================================================================

describe('M2-T1: approving a draft does NOT resolve the grievance', () => {
  it('THE STATUS IS READ BACK, and it is still open', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    assert.equal(getGrievance(id).status, 'open', 'precondition')

    await withServer(async (base) => {
      const res = await post(base, `/api/proposals/${id}/decision`, officer.token, {
        decision: 'APPROVED',
      })
      assert.equal(res.status, 200)
    })

    const after_ = getGrievance(id)
    assert.equal(after_.status, 'open', 'an approval records a judgement, it does not close a case')
    assert.equal(after_.resolvedAt ?? null, null)
  })

  it('the decision is an append-only timeline event by an Officer', async () => {
    const id = makeCase({ departmentId: 'D001' })
    const officer = makeUser(ROLES.OFFICER, 'D001')
    await withServer(async (base) => {
      await post(base, `/api/proposals/${id}/decision`, officer.token, { decision: 'APPROVED' })
    })
    const events = getGrievance(id).timeline
    const decision = events.find((e) => e.action === DECISION_ACTIONS.APPROVED)
    assert.ok(decision, 'the decision must be in the timeline')
    assert.equal(decision.type, 'human')
    assert.equal(decision.actor, 'Officer')
    // Partial identity: the authenticated user id is in the note, because the
    // table has no identity column. Documented in routes/proposals.js.
    assert.ok(decision.note.includes(officer.id), 'the deciding officer must be recorded')
  })
})

// ===========================================================================
// 4. the pure derivation
// ===========================================================================

describe('M2-T1: proposal state is derived, and ambiguity stays pending', () => {
  const proposal = (over = {}) => ({
    action: 'AUTO_RESOLVE',
    at: NOW,
    decision: 'ALLOW',
    ruleId: 'G8',
    ...over,
  })
  const answer = (over = {}) => ({
    at: LATER,
    actor: 'Officer',
    action: DECISION_ACTIONS.APPROVED,
    type: 'human',
    ...over,
  })

  it('no AUTO_RESOLVE record means no proposal at all', () => {
    assert.equal(
      deriveProposalState({ auditRecords: [{ action: 'CLASSIFY', at: NOW }], timeline: [] }),
      null,
    )
  })

  it('a refused proposal is never pending, because it asks nothing', () => {
    const state = deriveProposalState({
      auditRecords: [proposal({ decision: 'HUMAN_REVIEW', ruleId: 'G6' })],
      timeline: [],
    })
    assert.equal(state.offered, false)
    assert.equal(state.pending, false)
    assert.equal(state.proposedText, null)
  })

  it('an officer’s unrelated note does NOT count as an answer', () => {
    const state = deriveProposalState({
      auditRecords: [proposal()],
      timeline: [answer({ action: 'Added an internal note' })],
    })
    assert.equal(state.decided, false)
    assert.equal(state.pending, true, 'a note is not an answer to a specific question')
  })

  it('a CITIZEN cannot answer, however the event is shaped', () => {
    const state = deriveProposalState({
      auditRecords: [proposal()],
      timeline: [answer({ actor: 'Citizen' })],
    })
    assert.equal(state.decided, false)
  })

  it('an answer in the SAME millisecond is not a response to the proposal', () => {
    const state = deriveProposalState({
      auditRecords: [proposal()],
      timeline: [answer({ at: NOW })],
    })
    assert.equal(state.decided, false)
    assert.equal(state.pending, true)
  })

  it('an unreadable timestamp keeps the case pending and says it is ambiguous', () => {
    const state = deriveProposalState({
      auditRecords: [proposal()],
      timeline: [answer({ at: 'yesterday afternoon' })],
    })
    assert.equal(state.decided, false)
    assert.equal(state.pending, true)
    assert.equal(state.ambiguous, true)
  })

  it('a rejection is reported as a rejection, not merely as decided', () => {
    const state = deriveProposalState({
      auditRecords: [proposal()],
      timeline: [answer({ action: DECISION_ACTIONS.REJECTED })],
    })
    assert.equal(state.officerDecision, 'REJECTED')
    assert.equal(state.pending, false)
  })
})
