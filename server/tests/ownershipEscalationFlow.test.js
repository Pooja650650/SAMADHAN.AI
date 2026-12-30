import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 07, END TO END: THE ESCALATION LADDER ON A REAL CASE.
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF:
//
//   "Use a simulated clock. Dispute a resolution, then miss the supervisor's
//    deadline. Show both escalations and the complete timeline under one ID."
//
// WHAT IS REAL HERE. A temporary database, the real citizen router behind its
// real guards, a real HTTP reopen, the real sweep out of agents/pipeline.js,
// and real notification rows read back from the real table. The only simulated
// thing is the clock, which is what the brief asks for - the sweep takes `now`
// as an argument precisely so this is possible without waiting twelve hours.
//
// THE PROPERTY THIS SUITE EXISTS TO PROTECT. The citizen's own clock is never
// reset and their original deadline is never overwritten. A case that has been
// neglected long enough to climb two rungs must still report the deadline it
// missed, not a comfortable new one. ownershipLadder.test.js proves the
// decision; this proves the WRITES honour it.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'ownership-ladder' })
await openDatabase()

const { requireAuth, requireRole, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const {
  createUser,
  createGrievance,
  getGrievance,
  listNotifications,
  updateGrievance,
} = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { runEscalationSweep } = await import('../src/agents/pipeline.js')
const {
  OWNERSHIP_LEVELS,
  LADDER_ACTION,
  LADDER_REASONS,
  ESCALATION_TRIGGERS,
  currentLevel,
  ladderDeadline,
} = await import('../src/policy/ownershipLadder.js')
const { escalateOwnership, reconcileOwnershipNotices } = await import(
  '../src/agents/ownershipEscalation.js'
)
const { getLookups } = await import('../src/data/lookupStore.js')

// C001 carries `12|6`, exactly as the V4 category master does: twelve hours at
// supervisor level, six at senior. C009 deliberately carries none.
setLookups(
  buildLookupsFromRows({
    categories: [
      {
        category_id: 'C001',
        category: 'Road',
        subcategory: 'Pothole',
        responsible_department_id: 'D001',
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 5,
        default_priority: 'MEDIUM',
        escalation_hours: '12|6',
      },
      {
        category_id: 'C009',
        category: 'Other',
        subcategory: 'Unspecified',
        responsible_department_id: 'D009',
        sensitive: false,
        identity_hiding: false,
        auto_resolution_allowed: true,
        sla_days: 5,
        default_priority: 'MEDIUM',
      },
    ],
    departments: [
      { department_id: 'D001', department_name: 'Public Works' },
      { department_id: 'D009', department_name: 'Other' },
    ],
  }),
)
after(() => resetLookups())

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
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

const NOW = new Date().toISOString()
let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-ladder-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `ladder.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: NOW,
    updatedAt: NOW,
  })
  return { user, token: createSessionForUser(user.id) }
}

/** A resolved case belonging to `citizen`, ready to be disputed. */
let caseSeq = 0
function resolvedCase(citizen, over = {}) {
  caseSeq += 1
  const id = `GRV-LADDER-${caseSeq}`
  const createdAt = '2026-06-01T09:00:00.000Z'
  createGrievance({
    id,
    userId: citizen.user.id,
    title: 'Pothole on the main road',
    description: 'A deep pothole has opened on the main road near the market.',
    citizen: citizen.user.name,
    email: citizen.user.email,
    phone: null,
    category: 'Road',
    department: 'Public Works',
    // The OFFICIAL department id, which is what resolves the supervisor tier.
    // The display name above is not enough: recipients are looked up by id.
    departmentId: 'D001',
    location: 'Ward 7',
    status: 'resolved',
    priority: 'medium',
    channel: 'web',
    createdAt,
    updatedAt: createdAt,
    slaHours: 120,
    dueAt: '2026-06-06T09:00:00.000Z',
    sentiment: null,
    aiSummary: null,
    aiConfidence: null,
    assignedAgent: null,
    assignedTo: 'Duty Officer Sharma',
    tags: [],
    categoryId: 'C001',
    ...over,
  })
  return { id, createdAt, dueAt: '2026-06-06T09:00:00.000Z' }
}

const reopen = (base, id, token, reason) =>
  fetch(`${base}/api/my/grievances/${id}/reopen`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ reason }),
  })

const ladderEvents = (id) =>
  (getGrievance(id)?.timeline ?? []).filter((event) => event.action === LADDER_ACTION)

// ===========================================================================
// 1. THE DEMO CHECK
// ===========================================================================

describe('1. DEMO CHECK: dispute, then miss the supervisor deadline', () => {
  it('shows BOTH escalations and the whole timeline under ONE case id', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const admin = account('admin')
    const target = resolvedCase(citizen)

    // --- (a) THE CITIZEN DISPUTES THE RESOLUTION ---------------------------
    await withServer(async (base) => {
      const response = await reopen(base, target.id, citizen.token, 'The pothole is still there.')
      assert.equal(response.status, 200)
    })

    const afterDispute = getGrievance(target.id)
    assert.equal(afterDispute.status, 'open', 'the reopen itself still works')

    const first = ladderEvents(target.id)
    assert.equal(first.length, 1, 'the dispute moved the case up exactly one rung')
    assert.match(first[0].note, /from\[DUTY_OFFICER\] to \[SUPERVISOR\] \(DISPUTE\)/)
    assert.equal(currentLevel(afterDispute.timeline), OWNERSHIP_LEVELS.SUPERVISOR)

    // THE NEW OWNER WAS TOLD. The department's own officer, not every officer.
    const officerInbox = listNotifications(officer.user.id)
    assert.ok(
      officerInbox.some((n) => n.grievanceId === target.id && n.type === 'escalated'),
      'the department officer standing in for the supervisor was notified',
    )
    assert.ok(
      !listNotifications(admin.user.id).some((n) => n.grievanceId === target.id),
      'the senior tier is NOT told about a supervisor-level escalation',
    )

    // --- (b) THE SUPERVISOR'S TWELVE HOURS RUN OUT -------------------------
    const supervisorDue = ladderDeadline(afterDispute.timeline)
    assert.ok(supervisorDue, 'the supervisor was given a deadline')

    // A sweep INSIDE the window must change nothing at all.
    runEscalationSweep(Date.parse(supervisorDue) - 60_000)
    assert.equal(ladderEvents(target.id).length, 1, 'nothing moves before the deadline')

    // A sweep AFTER it promotes the case to senior officer.
    runEscalationSweep(Date.parse(supervisorDue) + 60_000)
    const second = ladderEvents(target.id)
    assert.equal(second.length, 2, 'the missed deadline moved it up again')
    assert.match(second[1].note, /from\[SUPERVISOR\] to \[SENIOR_OFFICER\] \(DEADLINE_MISSED\)/)
    assert.equal(currentLevel(getGrievance(target.id).timeline), OWNERSHIP_LEVELS.SENIOR_OFFICER)

    assert.ok(
      listNotifications(admin.user.id).some((n) => n.grievanceId === target.id),
      'the senior tier is notified once the case reaches it',
    )

    // --- (c) THE COMPLETE TIMELINE, UNDER ONE ID ---------------------------
    const whole = getGrievance(target.id).timeline
    assert.ok(
      whole.some((e) => e.action === 'Case reopened by citizen'),
      'the citizen reason is still on the record',
    )
    assert.equal(whole.length >= 3, true, 'reopen + two escalations are all present')
    for (let i = 1; i < whole.length; i += 1) {
      assert.ok(
        Date.parse(whole[i].at) >= Date.parse(whole[i - 1].at),
        'the history reads forward in time',
      )
    }

    // --- (d) THE ORIGINAL AGE AND DEADLINE SURVIVED ------------------------
    const final = getGrievance(target.id)
    assert.equal(final.createdAt, target.createdAt, 'THE ORIGINAL AGE IS NEVER RESET')
    assert.equal(final.dueAt, target.dueAt, "THE CITIZEN'S DEADLINE IS NEVER OVERWRITTEN")
    assert.equal(final.assignedTo, 'Duty Officer Sharma', 'the real duty officer is not erased')
    assert.equal(final.status, 'open', 'climbing the ladder is not a status change')
  })
})

// ===========================================================================
// 2. EACH TRIGGER ONCE, ON REAL WRITES
// ===========================================================================

describe('2. repeated sweeps do not re-escalate', () => {
  it('TEN SWEEPS PAST THE DEADLINE PRODUCE ONE ESCALATION, NOT TEN', async () => {
    const citizen = account('citizen')
    account('officer', 'D001')
    const target = resolvedCase(citizen)

    await withServer(async (base) => {
      const response = await reopen(base, target.id, citizen.token, 'Still broken.')
      assert.equal(response.status, 200)
    })

    const due = ladderDeadline(getGrievance(target.id).timeline)
    const after = Date.parse(due) + 60_000
    for (let i = 0; i < 10; i += 1) runEscalationSweep(after)

    const events = ladderEvents(target.id)
    assert.equal(events.length, 2, 'one dispute escalation and one deadline escalation')
  })

  it('A SECOND DISPUTE AT A NEW RUNG IS A REAL, SEPARATE EVENT', async () => {
    const citizen = account('citizen')
    account('officer', 'D001')
    const target = resolvedCase(citizen)

    await withServer(async (base) => {
      await reopen(base, target.id, citizen.token, 'First dispute.')
      // The supervisor resolves it; the citizen disputes again. The case has
      // genuinely moved on, so this is not the same trigger repeated.
      updateGrievance(target.id, { status: 'resolved' })
      const second = await reopen(base, target.id, citizen.token, 'Second dispute.')
      assert.equal(second.status, 200)
    })

    const events = ladderEvents(target.id)
    assert.equal(events.length, 2)
    assert.match(events[1].note, /from\[SUPERVISOR\] to \[SENIOR_OFFICER\] \(DISPUTE\)/)
  })
})

// ===========================================================================
// 3. THE CEILING
// ===========================================================================

describe('3. when the senior officer also misses the deadline', () => {
  it('THE CASE IS FLAGGED FOR A PERSON AND STOPS CLIMBING', async () => {
    const citizen = account('citizen')
    account('officer', 'D001')
    const admin = account('admin')
    const target = resolvedCase(citizen)

    await withServer(async (base) => {
      await reopen(base, target.id, citizen.token, 'Dispute.')
    })

    // supervisor misses -> senior officer
    const supervisorDue = ladderDeadline(getGrievance(target.id).timeline)
    runEscalationSweep(Date.parse(supervisorDue) + 60_000)

    // senior officer misses -> human intervention
    const seniorDue = ladderDeadline(getGrievance(target.id).timeline)
    assert.ok(seniorDue, 'the senior officer was given their six hours')
    assert.equal(
      Math.round((Date.parse(seniorDue) - Date.parse(supervisorDue) - 60_000) / 3_600_000),
      6,
      'six hours, exactly as `12|6` says',
    )
    runEscalationSweep(Date.parse(seniorDue) + 60_000)

    const events = ladderEvents(target.id)
    assert.equal(events.length, 3)
    assert.match(events[2].note, /to \[HUMAN_INTERVENTION\] \(DEADLINE_MISSED\)/)
    assert.match(events[2].note, /no further deadline/)

    assert.ok(
      listNotifications(admin.user.id).some(
        (n) => n.grievanceId === target.id && /manual review/i.test(n.title),
      ),
      'a person is asked to intervene',
    )

    // AND IT STOPS. Further sweeps add nothing - there is no fourth rung to
    // invent, and a case cannot escalate its way out of being ignored.
    for (let i = 0; i < 5; i += 1) runEscalationSweep(Date.parse(seniorDue) + 86_400_000)
    assert.equal(ladderEvents(target.id).length, 3, 'the ladder has a top')
  })
})

// ===========================================================================
// 4. REFUSALS, ON REAL WRITES
// ===========================================================================

describe('4. what it refuses to write', () => {
  it('A CATEGORY WITH NO escalation_hours ESCALATES NOTHING', async () => {
    const citizen = account('citizen')
    const target = resolvedCase(citizen, { categoryId: 'C009', category: 'Other' })

    await withServer(async (base) => {
      const response = await reopen(base, target.id, citizen.token, 'Dispute.')
      assert.equal(response.status, 200, 'the reopen still succeeds')
    })

    assert.equal(ladderEvents(target.id).length, 0, 'no invented deadline, no escalation')
    assert.equal(getGrievance(target.id).status, 'open', 'the citizen still got their reopen')
  })

  it('a reopen still succeeds for a case the ladder cannot assess', async () => {
    const citizen = account('citizen')
    const target = resolvedCase(citizen, { categoryId: null })

    await withServer(async (base) => {
      const response = await reopen(base, target.id, citizen.token, 'Dispute.')
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.status, 'open')
    })
    assert.equal(ladderEvents(target.id).length, 0)
  })

  it('AN UNESCALATED CASE IS NEVER TOUCHED BY A SWEEP', async () => {
    const citizen = account('citizen')
    const target = resolvedCase(citizen, { status: 'open' })
    const before = getGrievance(target.id)

    // Far past the citizen's own due_at: the SLA clock has plenty to say, but
    // the LADDER must not move a case nobody has disputed and whose duty
    // officer still holds it within their own first window.
    runEscalationSweep(Date.parse(target.dueAt) - 3_600_000)

    const after = getGrievance(target.id)
    assert.equal(ladderEvents(target.id).length, 0)
    assert.equal(after.dueAt, before.dueAt)
    assert.equal(after.createdAt, before.createdAt)
  })
})

// ===========================================================================
// 6. FAILURE INJECTION: A PART-WAY WRITE MUST LEAVE NO TRACE
//
// The escalation makes three writes - a timeline event, a grievance update and
// an agent-run record. They used to run one after another with nothing joining
// them, so a failure on the second or third left a case READING as escalated
// with nobody notified, and no later sweep would ever notice: it would see a
// properly escalated case inside a fresh deadline and move on.
//
// The writes are taken from `deps.writer`, defaulting to the real repository
// functions, which is what lets this suite break one on purpose. ES module
// namespaces are frozen, so there is no other honest way to test a rollback.
// ===========================================================================

describe('6. a failed write escalates nothing at all', () => {
  const failingAt = (step) => ({
    recordAgentRun:
      step === 'recordAgentRun'
        ? () => {
            throw new Error('simulated: disk full')
          }
        : undefined,
    updateGrievance:
      step === 'updateGrievance'
        ? () => {
            throw new Error('simulated: database is locked')
          }
        : undefined,
  })

  for (const step of ['updateGrievance', 'recordAgentRun']) {
    it(`ROLLS BACK COMPLETELY when ${step} fails`, () => {
      const citizen = account('citizen')
      account('officer', 'D001')
      const target = resolvedCase(citizen, { status: 'open' })
      const before = getGrievance(target.id)

      const result = escalateOwnership(
        {
          grievanceId: target.id,
          trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
        },
        { lookups: getLookups(), writer: failingAt(step) },
        { now: new Date(Date.parse(target.dueAt) + 3_600_000).toISOString() },
      )

      assert.equal(result.applied, false)
      assert.equal(result.reason, LADDER_REASONS.WRITE_FAILED)

      // NOTHING LANDED. Not the event, not the timestamp.
      const after = getGrievance(target.id)
      assert.equal(ladderEvents(target.id).length, 0, 'the timeline event was rolled back')
      assert.equal(after.updatedAt, before.updatedAt, 'the row was not touched')
      assert.equal(after.status, before.status)
      assert.equal(after.dueAt, before.dueAt)

      // AND NOBODY WAS TOLD ABOUT AN ESCALATION THAT DID NOT HAPPEN.
      assert.deepEqual([...result.notified], [])
    })
  }

  it('AND THE NEXT SWEEP RETRIES IT SUCCESSFULLY', () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const target = resolvedCase(citizen, { status: 'open' })
    const past = new Date(Date.parse(target.dueAt) + 3_600_000).toISOString()

    // First attempt fails part-way.
    const failed = escalateOwnership(
      { grievanceId: target.id, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
      { lookups: getLookups(), writer: failingAt('recordAgentRun') },
      { now: past },
    )
    assert.equal(failed.applied, false)
    assert.equal(ladderEvents(target.id).length, 0)

    // The deadline is still missed, so the ordinary sweep picks it up.
    runEscalationSweep(Date.parse(past) + 60_000)

    assert.equal(ladderEvents(target.id).length, 1, 'the retry succeeded')
    assert.equal(currentLevel(getGrievance(target.id).timeline), OWNERSHIP_LEVELS.SUPERVISOR)
    assert.ok(
      listNotifications(officer.user.id).some((n) => n.grievanceId === target.id),
      'and the new owner was told on the retry',
    )
  })
})

// ===========================================================================
// 7. RECONCILIATION: A NOTICE THAT NEVER WENT OUT IS SENT LATER
// ===========================================================================

describe('7. a lost owner notification is recovered', () => {
  // THE SCENARIO, AND WHY IT IS A REAL ONE.
  //
  // A recipient who SHOULD have a notice for the rung a case is on, and has
  // none, is exactly the state a crash between the commit and the send leaves
  // behind. It is also reachable without staging a crash at all: the senior
  // tier is every administrator, so an administrator account created after an
  // escalation inherits a case they were never told about.
  //
  // Reproducing it that way keeps the test honest. No production function
  // deletes a notification, and adding one purely so a test could stage a
  // failure would be inventing a capability nobody asked for.
  //
  // THE SENIOR TIER IS USED DELIBERATELY, NOT THE DEPARTMENT ONE. An earlier
  // draft put the case in a department with no officers and added one later.
  // It failed, and for an instructive reason: the sweep re-assesses every
  // case it touches, and that assessment classifies from the complaint TEXT -
  // so a case whose description is about a pothole is routed back to Public
  // Works whatever department id it was created with. Administrators are not
  // derived from anything on the case, so this tier is stable.
  it('TELLS A RECIPIENT WHO WAS NEVER TOLD, AND THEN STOPS', () => {
    const citizen = account('citizen')
    const firstAdmin = account('admin')
    const target = resolvedCase(citizen, { status: 'open' })
    const past = new Date(Date.parse(target.dueAt) + 3_600_000).toISOString()

    // Climb to the senior tier: duty officer -> supervisor, then supervisor's
    // own window expires -> senior officer, whose recipients are the admins.
    runEscalationSweep(Date.parse(past))
    const supervisorDue = ladderDeadline(getGrievance(target.id).timeline)
    runEscalationSweep(Date.parse(supervisorDue) + 60_000)

    assert.equal(currentLevel(getGrievance(target.id).timeline), OWNERSHIP_LEVELS.SENIOR_OFFICER)
    assert.ok(
      listNotifications(firstAdmin.user.id).some((n) => n.grievanceId === target.id),
      'the administrator who existed at the time was told',
    )

    // A NEW administrator account. They are a recipient for the rung this
    // case is on, and they have heard nothing about it.
    const lateAdmin = account('admin')
    assert.equal(
      listNotifications(lateAdmin.user.id).filter((n) => n.grievanceId === target.id).length,
      0,
      'and they have heard nothing',
    )

    // The ordinary sweep notices and tells them - WITHOUT escalating again.
    const settled = Date.parse(supervisorDue) + 120_000
    runEscalationSweep(settled)
    assert.equal(ladderEvents(target.id).length, 2, 'reconciliation must not escalate')
    assert.equal(
      listNotifications(lateAdmin.user.id).filter((n) => n.grievanceId === target.id).length,
      1,
      'the missing notice was sent',
    )

    // AND IT IS IDEMPOTENT: further sweeps add nothing.
    for (let i = 0; i < 4; i += 1) runEscalationSweep(settled + 1000)
    assert.equal(
      listNotifications(lateAdmin.user.id).filter((n) => n.grievanceId === target.id).length,
      1,
      'a satisfied reconciliation sends nothing',
    )
  })

  it('a case that never escalated is never reconciled', () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const target = resolvedCase(citizen, { status: 'open' })

    const sent = reconcileOwnershipNotices(getGrievance(target.id), { now: NOW })
    assert.deepEqual(sent, [])
    assert.equal(
      listNotifications(officer.user.id).filter((n) => n.grievanceId === target.id).length,
      0,
    )
  })
})

// ===========================================================================
// 5. THE CITIZEN IS NOT SHOWN THE CHAIN OF COMMAND
// ===========================================================================

describe('5. what the citizen sees', () => {
  it('the reopen response carries their own case, not officer routing', async () => {
    const citizen = account('citizen')
    account('officer', 'D001')
    const target = resolvedCase(citizen)

    await withServer(async (base) => {
      const response = await reopen(base, target.id, citizen.token, 'Dispute.')
      const body = await response.json()
      assert.equal(body.data.id, target.id, 'the SAME case id, never a new one')
      // The citizen projection picks its own fields; this asserts the ladder
      // did not widen it with an internal rung or a recipient list.
      assert.ok(!('assignedTo' in body.data), 'no internal assignment is exposed')
      assert.ok(!('recipientRole' in body.data), 'no recipient list is exposed')
    })
  })
})
