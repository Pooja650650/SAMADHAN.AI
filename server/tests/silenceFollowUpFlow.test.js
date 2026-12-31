import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

const here = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// EXTENSION 05 END TO END: THE CITIZEN WHO NEVER REPLIES.
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF:
//
//   "...then show how the system handles a citizen who never replies."
//
// WHAT IS REAL HERE: a temporary database, real answer events written through
// the real repository, the real follow-up queue query, the real sweep out of
// agents/pipeline.js, and real notification rows read back. The only simulated
// thing is the clock, which the sweep takes as an argument.
//
// THE PROPERTY THIS SUITE EXISTS TO PROTECT, above every other: NO AMOUNT OF
// SILENCE CHANGES THE COMPLAINT. Not its status, not its priority, not its
// deadline, not its answers. Section 1 asserts that after a simulated year.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'silence-follow-up' })
const { db } = await openDatabase()

const { hashPassword } = await import('../src/auth.js')
const {
  createUser,
  createGrievance,
  getGrievance,
  listNotifications,
  listSilentCases,
  recordGrievanceAnswers,
} = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { sweepSilentCitizens } = await import('../src/agents/pipeline.js')
const { followUpOnSilence } = await import('../src/agents/silenceFollowUp.js')
const {
  HUMAN_REVIEW_ACTION,
  REMINDER_ACTION,
  SILENCE_ACTIONS,
  SILENCE_FLAG_TAG,
} = await import('../src/policy/citizenSilence.js')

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
      },
    ],
    departments: [
      { department_id: 'D001', department_name: 'Public Works' },
      { department_id: 'D002', department_name: 'Water' },
    ],
  }),
)
after(() => resetLookups())

const T0 = '2026-06-01T09:00:00.000Z'
const daysAfter = (iso, d) => new Date(Date.parse(iso) + d * 86_400_000).toISOString()

let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-sil-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `sil.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: T0,
    updatedAt: T0,
  })
  return user
}

/**
 * One answer event, through the real repository function.
 *
 * recordGrievanceAnswers takes pre-serialised JSON because the route that
 * normally calls it has already built the envelope; this wrapper keeps the
 * tests readable without going around it.
 */
function answerEvent({ grievanceId, at, source, policyVersion = 'V4', answers = {}, missing = [], satisfied }) {
  recordGrievanceAnswers(grievanceId, {
    at,
    source,
    policyVersion,
    envelopeJson: JSON.stringify(answers),
    rawJson: JSON.stringify(answers),
    verdictJson: JSON.stringify({ invalid: [], missing }),
    satisfied,
  })
}

let caseSeq = 0
/** An open case with ONE unanswered required question, asked at `askedAt`. */
function unansweredCase(
  citizen,
  { askedAt = T0, priority = 'medium', satisfied = false, departmentId = 'D001' } = {},
) {
  caseSeq += 1
  const id = `GRV-SIL-${caseSeq}`
  createGrievance({
    id,
    // NULL for an administrator-created complaint: there is no citizen
    // account behind it, which is the state section 6 is about.
    userId: citizen ? citizen.id : null,
    title: 'Pothole on the main road',
    description: 'A deep pothole has opened on the main road near the market.',
    citizen: citizen ? citizen.name : 'Walk-in (recorded by an officer)',
    email: citizen ? citizen.email : null,
    phone: null,
    category: 'Road',
    department: 'Public Works',
    departmentId,
    location: 'Ward 7',
    status: 'open',
    priority,
    channel: 'web',
    createdAt: T0,
    updatedAt: T0,
    slaHours: 120,
    dueAt: daysAfter(T0, 5),
    sentiment: null,
    aiSummary: null,
    aiConfidence: null,
    assignedAgent: null,
    assignedTo: 'Duty Officer Sharma',
    tags: [],
    categoryId: 'C001',
  })

  answerEvent({
    grievanceId: id,
    at: askedAt,
    source: 'INTAKE',
    missing: satisfied ? [] : ['landmark'],
    satisfied,
  })

  return id
}

/**
 * An administrator-created complaint: a real row with a NULL user_id.
 *
 * repository.js allows this by design - idempotentSubmission.test.js pins it -
 * because an officer can record a walk-in complaint for somebody with no
 * account. There is then nobody to send a reminder to.
 */
function ownerlessCase(options = {}) {
  return unansweredCase(null, options)
}

const timelineOf = (id) => getGrievance(id)?.timeline ?? []
const eventsOf = (id, action) => timelineOf(id).filter((event) => event.action === action)
const noticesOf = (userId, id) =>
  listNotifications(userId).filter((notification) => notification.grievanceId === id)

// ===========================================================================
// 1. SILENCE CHANGES NOTHING ABOUT THE COMPLAINT
// ===========================================================================

describe('1. A YEAR OF SILENCE LEAVES THE COMPLAINT EXACTLY AS IT WAS', () => {
  it('does not close, resolve, downgrade or re-deadline anything', () => {
    const citizen = account('citizen')
    account('officer', 'D001')
    const id = unansweredCase(citizen, { priority: 'high' })
    const before = getGrievance(id)

    // Sweep every few days for a simulated year.
    for (let day = 1; day <= 365; day += 3) {
      sweepSilentCitizens(daysAfter(T0, day))
    }

    const after = getGrievance(id)
    assert.equal(after.status, before.status, 'STATUS UNCHANGED')
    assert.equal(after.status, 'open', 'and it is still open')
    assert.equal(after.priority, before.priority, 'PRIORITY UNCHANGED')
    assert.equal(after.dueAt, before.dueAt, 'DEADLINE UNCHANGED')
    assert.equal(after.createdAt, before.createdAt, 'ORIGINAL AGE UNCHANGED')
    assert.equal(after.assignedTo, before.assignedTo)
  })

  it('PRESERVES THE CITIZEN ANSWER HISTORY EXACTLY', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    const countAnswers = () =>
      db.prepare('SELECT COUNT(*) AS n FROM grievance_answer_events WHERE grievance_id = ?').get(id).n
    const before = countAnswers()

    for (let day = 1; day <= 60; day += 2) sweepSilentCitizens(daysAfter(T0, day))

    assert.equal(countAnswers(), before, 'no answer row was added, edited or removed')
  })

  it('NEVER AUTO-RESOLVES: the set of finished cases is unchanged', () => {
    // COMPARED BEFORE AND AFTER, not asserted to be empty. Another test in
    // this file deliberately resolves a case to prove it is then left alone,
    // so an absolute "nothing is resolved anywhere" assertion would pass or
    // fail depending on which test ran first. A before/after comparison says
    // the thing that actually matters - this pass finished nothing - whatever
    // else the database already contained.
    const finished = () =>
      db
        .prepare("SELECT id FROM grievances WHERE status IN ('resolved','closed','rejected') ORDER BY id")
        .all()
        .map((row) => row.id)

    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    const before = finished()

    for (let day = 1; day <= 400; day += 7) sweepSilentCitizens(daysAfter(T0, day))

    assert.deepEqual(finished(), before, 'silence finished nothing, anywhere')
    assert.equal(getGrievance(id).status, 'open', 'and this case in particular is still open')
  })
})

// ===========================================================================
// 2. THE REMINDERS, OVER REPEATED SWEEPS
// ===========================================================================

describe('2. reminders are not duplicated across sweeps', () => {
  it('SWEEPING EVERY MINUTE FOR A WEEK SENDS EXACTLY ONE FIRST REMINDER', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)

    // Day 3 onwards, swept 200 times.
    for (let i = 0; i < 200; i += 1) {
      sweepSilentCitizens(new Date(Date.parse(daysAfter(T0, 3)) + i * 60_000).toISOString())
    }

    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1, 'one timeline event')
    assert.equal(noticesOf(citizen.id, id).length, 1, 'one notification')
  })

  it('SENDS A SECOND REMINDER LATER, AND NEVER A THIRD', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)

    sweepSilentCitizens(daysAfter(T0, 3))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1)

    sweepSilentCitizens(daysAfter(T0, 7))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2)

    // Days 8 to 13: nothing more. (Day 14 is the human-review threshold.)
    for (let day = 8; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2, 'never a third')
    assert.equal(noticesOf(citizen.id, id).length, 2)
  })

  it('THE REMINDER IS VISIBLE TO THE CITIZEN ON THEIR OWN CASE', () => {
    // It is written with type 'citizen', which citizen.js admits. A reminder
    // the citizen cannot see on their case is one they cannot verify.
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    sweepSilentCitizens(daysAfter(T0, 3))

    const reminder = eventsOf(id, REMINDER_ACTION)[0]
    assert.equal(reminder.type, 'citizen')
    assert.match(reminder.note, /remains open/i)
  })

  it('MAKES NO THREAT IT CANNOT CARRY OUT', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    sweepSilentCitizens(daysAfter(T0, 3))

    const message = noticesOf(citizen.id, id)[0].message.toLowerCase()
    for (const threat of ['will be closed', 'will be resolved', 'will be cancelled']) {
      assert.ok(!message.includes(threat), `the reminder threatens: ${threat}`)
    }
    assert.ok(message.includes('will not be closed'))
  })

  it('A CASE THAT ANSWERS IS CHASED NO FURTHER', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    sweepSilentCitizens(daysAfter(T0, 3))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1)

    // The citizen replies on day 4.
    answerEvent({
      grievanceId: id,
      at: daysAfter(T0, 4),
      source: 'FOLLOW_UP',
      answers: { landmark: 'Near the bus stand' },
      satisfied: true,
    })

    // The queue no longer contains it at all.
    assert.ok(!listSilentCases().some((row) => row.id === id), 'it left the follow-up queue')

    for (let day = 5; day <= 60; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1, 'no further reminder')
    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 0, 'and never flagged')
  })
})

// ===========================================================================
// 3. URGENT CASES REACH A PERSON
// ===========================================================================

describe('3. urgent cases are flagged for human review, not resolved', () => {
  it('AN URGENT CASE REACHES AN OFFICER AT SEVEN DAYS', () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const id = unansweredCase(citizen, { priority: 'critical' })

    sweepSilentCitizens(daysAfter(T0, 7))

    const flags = eventsOf(id, HUMAN_REVIEW_ACTION)
    assert.equal(flags.length, 1)
    assert.match(flags[0].note, new RegExp(`\\(${SILENCE_FLAG_TAG}\\)`))
    assert.match(flags[0].note, /urgent/)
    assert.match(flags[0].note, /Silence is not agreement/)

    // The DEPARTMENT is told, not the citizen.
    assert.equal(noticesOf(officer.id, id).length, 1, 'the department officer was told')
    assert.equal(getGrievance(id).status, 'open', 'and the case is still open')
  })

  it('THE FLAG IS NOT VISIBLE TO THE CITIZEN', () => {
    // type 'system': "you have been escalated for not replying" reads as a
    // reprimand for somebody who may simply have no signal.
    const citizen = account('citizen')
    const id = unansweredCase(citizen, { priority: 'high' })
    sweepSilentCitizens(daysAfter(T0, 7))

    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION)[0].type, 'system')
    assert.equal(noticesOf(citizen.id, id).length, 0, 'the citizen was not notified of the flag')
  })

  it('IS FLAGGED ONCE, HOWEVER MANY SWEEPS RUN', () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D001')
    const id = unansweredCase(citizen, { priority: 'critical' })

    for (let day = 7; day <= 200; day += 1) sweepSilentCitizens(daysAfter(T0, day))

    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 1, 'one flag')
    assert.equal(noticesOf(officer.id, id).length, 1, 'one notification')
  })

  it('AN ORDINARY CASE REACHES A PERSON LATER, AFTER ITS REMINDERS', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen, { priority: 'medium' })

    for (let day = 1; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 0, 'not yet at day 13')
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2, 'but both reminders went out')

    sweepSilentCitizens(daysAfter(T0, 14))
    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 1, 'flagged at day 14')
  })
})

// ===========================================================================
// 4. THE FOLLOW-UP QUEUE
// ===========================================================================

describe('4. who is in the queue', () => {
  it('A RESOLVED CASE IS NEVER CHASED', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    db.prepare("UPDATE grievances SET status = 'resolved' WHERE id = ?").run(id)

    assert.ok(!listSilentCases().some((row) => row.id === id), 'excluded in SQL')
    for (let day = 3; day <= 30; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 0)
  })

  it('THE LATEST ANSWER EVENT DECIDES, NOT ANY OF THEM', () => {
    // Unsatisfied in March, answered in April: nothing is owed.
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    answerEvent({
      grievanceId: id,
      at: daysAfter(T0, 1),
      source: 'FOLLOW_UP',
      answers: { landmark: 'Near the bus stand' },
      satisfied: true,
    })
    assert.ok(!listSilentCases().some((row) => row.id === id))

    // And the reverse: a later policy version asks something new.
    answerEvent({
      grievanceId: id,
      at: daysAfter(T0, 2),
      source: 'REVALIDATION',
      policyVersion: 'V5',
      answers: { landmark: 'Near the bus stand' },
      missing: ['days_seen'],
      satisfied: false,
    })
    assert.ok(listSilentCases().some((row) => row.id === id), 'it is owed something again')
  })

  it('a case whose questions were satisfied at intake never enters the queue', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen, { satisfied: true })
    assert.ok(!listSilentCases().some((row) => row.id === id))
  })
})

// ===========================================================================
// 6. AN ADMINISTRATOR-CREATED COMPLAINT HAS NOBODY TO REMIND (M1)
// ===========================================================================

describe('6. a complaint with no citizen is never "reminded"', () => {
  it('WRITES NO TIMELINE EVENT CLAIMING THE CITIZEN WAS ASKED', () => {
    const id = ownerlessCase()

    for (let day = 3; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))

    assert.equal(
      eventsOf(id, REMINDER_ACTION).length,
      0,
      'no record may claim a citizen was contacted when there is no citizen',
    )
  })

  it('AND SPENDS NO REMINDER, so nothing is consumed that was never sent', () => {
    const id = ownerlessCase()
    for (let day = 3; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))

    // The agent-run log is the other place a false claim could appear.
    const runs = db
      .prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE grievance_id = ? AND action = 'reminder-sent'")
      .get(id).n
    assert.equal(runs, 0, 'no agent run records a reminder that was never sent')
  })

  it('BUT A PERSON IS STILL ASKED TO LOOK AT IT', () => {
    const id = ownerlessCase()
    for (let day = 3; day <= 14; day += 1) sweepSilentCitizens(daysAfter(T0, day))

    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 1, 'it still reaches a person')
    assert.equal(getGrievance(id).status, 'open', 'and is still open')
  })

  it('a citizen-owned complaint is unaffected', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    sweepSilentCitizens(daysAfter(T0, 3))

    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1)
    assert.equal(noticesOf(citizen.id, id).length, 1)
  })
})

// ===========================================================================
// 7. A NEW QUESTION IS CHASED ON ITS OWN MERITS (M2)
// ===========================================================================

describe('7. V4 two reminders, then V5 asks something new', () => {
  it('GIVES THE NEW QUESTION A FRESH REMINDER CYCLE', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)

    // --- V4: the landmark goes unanswered, both reminders are spent --------
    sweepSilentCitizens(daysAfter(T0, 3))
    sweepSilentCitizens(daysAfter(T0, 7))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2, 'both V4 reminders went out')

    // Days 8-13: the budget is spent, nothing more is sent.
    for (let day = 8; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2)

    // --- V5 activates and asks for something nobody has been asked --------
    answerEvent({
      grievanceId: id,
      at: daysAfter(T0, 20),
      source: 'REVALIDATION',
      policyVersion: 'V5',
      missing: ['landmark', 'days_seen'],
      satisfied: false,
    })

    // Three days later the NEW question earns its own first reminder.
    sweepSilentCitizens(daysAfter(T0, 23))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 3, 'the new question is chased')
    assert.equal(noticesOf(citizen.id, id).length, 3)

    // And the cycle is idempotent in its own right.
    for (let i = 0; i < 20; i += 1) {
      sweepSilentCitizens(new Date(Date.parse(daysAfter(T0, 23)) + i * 60_000).toISOString())
    }
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 3, 'not repeated within the new cycle')

    // The second reminder of the NEW cycle falls due on its own schedule.
    sweepSilentCitizens(daysAfter(T0, 27))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 4)
  })

  it('A REVALIDATION THAT CHANGES NOTHING DOES NOT RESET THE BUDGET', () => {
    // Otherwise activating a policy version would re-chase every silent case
    // in the system, forever.
    const citizen = account('citizen')
    const id = unansweredCase(citizen)

    sweepSilentCitizens(daysAfter(T0, 3))
    sweepSilentCitizens(daysAfter(T0, 7))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2)

    // Same missing question, re-judged.
    answerEvent({
      grievanceId: id,
      at: daysAfter(T0, 9),
      source: 'REVALIDATION',
      policyVersion: 'V5',
      missing: ['landmark'],
      satisfied: false,
    })

    for (let day = 10; day <= 13; day += 1) sweepSilentCitizens(daysAfter(T0, day))
    assert.equal(eventsOf(id, REMINDER_ACTION).length, 2, 'no third reminder for the same question')

    // And the clock was not reset either: it still reaches a person at day 14
    // counted from the ORIGINAL question, not from the revalidation.
    sweepSilentCitizens(daysAfter(T0, 14))
    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 1)
  })
})

// ===========================================================================
// 8. DEPARTMENT ISOLATION (M3)
// ===========================================================================

describe('8. an officer only hears about their own department', () => {
  it('A D002 OFFICER IS NOT TOLD ABOUT A D001 CASE, AND THE REVERSE', () => {
    const citizenA = account('citizen')
    const citizenB = account('citizen')
    const roads = account('officer', 'D001')
    const water = account('officer', 'D002')
    const admin = account('admin')

    const roadCase = unansweredCase(citizenA, { priority: 'critical', departmentId: 'D001' })
    const waterCase = unansweredCase(citizenB, { priority: 'critical', departmentId: 'D002' })

    sweepSilentCitizens(daysAfter(T0, 7))

    assert.equal(eventsOf(roadCase, HUMAN_REVIEW_ACTION).length, 1)
    assert.equal(eventsOf(waterCase, HUMAN_REVIEW_ACTION).length, 1)

    // Each officer hears about exactly their own case.
    assert.equal(noticesOf(roads.id, roadCase).length, 1, 'roads officer told about the road case')
    assert.equal(noticesOf(roads.id, waterCase).length, 0, 'AND NOT about the water case')

    assert.equal(noticesOf(water.id, waterCase).length, 1, 'water officer told about the water case')
    assert.equal(noticesOf(water.id, roadCase).length, 0, 'AND NOT about the road case')

    // The department has officers, so administrators are not copied in.
    assert.equal(noticesOf(admin.id, roadCase).length, 0, 'admins are not the fallback here')
    assert.equal(noticesOf(admin.id, waterCase).length, 0)
  })

  it('A CASE WITH NO DEPARTMENT FALLS BACK TO ADMINISTRATORS, not to a random officer', () => {
    const citizen = account('citizen')
    const admin = account('admin')
    const roads = account('officer', 'D001')
    const id = unansweredCase(citizen, { priority: 'high', departmentId: null })

    sweepSilentCitizens(daysAfter(T0, 7))

    assert.equal(eventsOf(id, HUMAN_REVIEW_ACTION).length, 1)
    assert.ok(noticesOf(admin.id, id).length >= 1, 'an administrator was told')
    assert.equal(noticesOf(roads.id, id).length, 0, 'an unrelated department was not')
  })
})

// ===========================================================================
// 5. FAILURE RECOVERY
// ===========================================================================

describe('5. a failed write leaves no trace, and the next sweep retries', () => {
  const failing = (step) => ({
    [step]: () => {
      throw new Error(`simulated: ${step} failed`)
    },
  })

  // ALL THREE WRITES, including the FIRST one. An earlier version injected
  // failures only at the second and third, which left the one case untested
  // where the rollback has nothing of its own to undo - and where a mistake
  // would be easiest to miss.
  for (const step of ['addTimelineEvent', 'updateGrievance', 'recordAgentRun']) {
    it(`ROLLS BACK COMPLETELY when ${step} fails`, () => {
      const citizen = account('citizen')
      const id = unansweredCase(citizen)
      const before = getGrievance(id)

      const result = followUpOnSilence(
        { grievanceId: id },
        { writer: failing(step) },
        { now: daysAfter(T0, 3) },
      )

      assert.equal(result.applied, false)
      assert.equal(result.reason, 'WRITE_FAILED')
      assert.equal(eventsOf(id, REMINDER_ACTION).length, 0, 'no timeline event survived')
      assert.equal(getGrievance(id).updatedAt, before.updatedAt, 'the row was not touched')
      assert.equal(noticesOf(citizen.id, id).length, 0, 'and nobody was told')
    })
  }

  it('AND THE NEXT SWEEP SENDS IT SUCCESSFULLY', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)

    const failed = followUpOnSilence(
      { grievanceId: id },
      { writer: failing('recordAgentRun') },
      { now: daysAfter(T0, 3) },
    )
    assert.equal(failed.applied, false)

    sweepSilentCitizens(daysAfter(T0, 3))

    assert.equal(eventsOf(id, REMINDER_ACTION).length, 1, 'the retry succeeded')
    assert.equal(noticesOf(citizen.id, id).length, 1, 'and the citizen was told')
  })

  it('AN ESCALATION FAILURE DOES NOT CANCEL THE SILENCE PASS', () => {
    // STRUCTURAL, because making the escalation loop throw would need a seam
    // in production code that exists for no other reason. What is asserted is
    // the shape the fix introduced: the escalation error is caught into a
    // variable, the silence pass runs, and only then is the error rethrown.
    //
    // The earlier version had sweepSilentCitizens INSIDE the try that catches
    // escalation failures, so one unreadable grievance silently cancelled
    // every reminder in the system for that minute.
    const source = fs.readFileSync(
      path.join(here, '..', 'src', 'agents', 'pipeline.js'),
      'utf8',
    )
    const inner = source.slice(
      source.indexOf('function runEscalationSweepInner'),
      source.indexOf('export function sweepSilentCitizens'),
    )
    assert.ok(inner.includes('sweepSilentCitizens'), 'the silence pass is invoked by the sweep')

    const caught = inner.indexOf('sweepError = error')
    const silence = inner.indexOf('sweepSilentCitizens(')
    const rethrow = inner.indexOf('throw sweepError')

    assert.ok(caught > -1, 'the escalation error is held, not rethrown immediately')
    assert.ok(silence > caught, 'the silence pass runs AFTER that error is caught')
    assert.ok(rethrow > silence, 'and the error is rethrown only once silence has run')
  })

  it('reports what it did, so a caller can count it', () => {
    const citizen = account('citizen')
    const id = unansweredCase(citizen)
    const outcome = followUpOnSilence(
      { grievanceId: id },
      {},
      { now: daysAfter(T0, 3) },
    )
    assert.equal(outcome.applied, true)
    assert.equal(outcome.action, SILENCE_ACTIONS.REMIND)
    assert.deepEqual([...outcome.notified], [citizen.id])
    assert.equal(outcome.recipientRole, 'CITIZEN')
  })
})
