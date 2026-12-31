import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  HUMAN_REVIEW_ACTION,
  HUMAN_REVIEW_DAYS,
  REMINDER_ACTION,
  REMINDER_DAYS,
  SILENCE_ACTIONS,
  SILENCE_FLAG_TAG,
  SILENCE_REASONS,
  URGENT_HUMAN_REVIEW_DAYS,
  assessCitizenSilence,
  cycleStartOf,
  flaggedForSilence,
  humanReviewNote,
  reminderNote,
  remindersSentSince,
} from '../src/policy/citizenSilence.js'

// ---------------------------------------------------------------------------
// EXTENSION 05: THE CITIZEN WHO NEVER REPLIES.
//
// THE BRIEF: "If a reply is missing, send a reminder and flag urgent cases for
// human attention. Silence never counts as agreement that a problem is fixed."
//
// THE SECOND SENTENCE IS A PROHIBITION, AND SECTION 1 BELOW IS ABOUT NOTHING
// ELSE. There must be no number of days, no number of reminders, and no
// priority at which this module produces an outcome that finishes a
// complaint. The strongest thing it can ever say is "ask a person to look".
//
// Pure: no database, no real clock. Every instant is injected.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))

const T0 = '2026-06-01T09:00:00.000Z'
const daysAfter = (iso, d) => new Date(Date.parse(iso) + d * 86_400_000).toISOString()

const reminderEvent = (at, number, silentDays = 3) => ({
  at,
  actor: 'AI_SYSTEM',
  action: REMINDER_ACTION,
  note: reminderNote({ number, silentDays }),
  type: 'citizen',
})

const flagEvent = (at, urgent = false, silentDays = 14) => ({
  at,
  actor: 'AI_SYSTEM',
  action: HUMAN_REVIEW_ACTION,
  note: humanReviewNote({ silentDays, urgent }),
  type: 'system',
})

/** A case with unanswered questions, asked `days` ago. */
const silentFor = (days, extra = {}) =>
  assessCitizenSilence(
    {
      status: 'open',
      priority: 'medium',
      satisfied: false,
      cycleStartedAt: T0,
      timeline: [],
      ...extra,
    },
    { now: daysAfter(T0, days) },
  )

// ===========================================================================
// 1. SILENCE IS NEVER AGREEMENT
// ===========================================================================

describe('1. SILENCE NEVER MEANS CONSENT, SATISFACTION OR RESOLUTION', () => {
  it('NO LENGTH OF SILENCE EVER PRODUCES ANYTHING BUT REMIND OR HUMAN_REVIEW', () => {
    // A year of it, at every priority, with reminders already spent.
    for (const days of [0, 1, 3, 7, 14, 30, 90, 365, 3650]) {
      for (const priority of ['critical', 'high', 'medium', 'low', '', null]) {
        for (const timeline of [
          [],
          [reminderEvent(T0, 1)],
          [reminderEvent(T0, 1), reminderEvent(daysAfter(T0, 4), 2)],
        ]) {
          const result = silentFor(days, { priority, timeline })
          assert.ok(
            Object.values(SILENCE_ACTIONS).includes(result.action),
            `unknown action ${result.action}`,
          )
          assert.notEqual(result.action, 'RESOLVE')
          assert.notEqual(result.action, 'CLOSE')
        }
      }
    }
  })

  it('THE RESULT CARRIES NO STATUS AND NOTHING RESOLUTION-SHAPED', () => {
    for (const days of [0, 3, 7, 14, 400]) {
      const result = silentFor(days)
      // The two guarantee flags are the POINT, not a violation, so they are
      // named and excluded rather than matched by a substring that would
      // flag "silenceIsNotConsent" for containing "consent".
      const GUARANTEES = new Set(['preservestatus', 'silenceisnotconsent'])
      const keys = Object.keys(result)
        .map((key) => key.toLowerCase())
        .filter((key) => !GUARANTEES.has(key))

      for (const forbidden of ['status', 'resolved', 'resolution', 'closed', 'close', 'withdraw', 'consent', 'satisfaction']) {
        assert.ok(
          !keys.some((key) => key.includes(forbidden)),
          `the result exposes "${forbidden}" at ${days} days`,
        )
      }
      assert.equal(result.preserveStatus, true)
      assert.equal(result.silenceIsNotConsent, true)
    }
  })

  it('NEVER DOWNGRADES AN URGENT CASE FOR NOT REPLYING', () => {
    // The result reports urgency; it never proposes changing it.
    const result = silentFor(400, { priority: 'critical' })
    assert.equal(result.urgent, true)
    assert.ok(!('priority' in result), 'it must not carry a priority to write')
    assert.ok(!('newPriority' in result))
  })

  it('THE SOURCE NEVER PRODUCES A STATUS, ONLY READS ONE TO STAND DOWN', () => {
    // 'resolved' DOES appear in this module, in the terminal-status set, and
    // that use is the opposite of the danger: it is how a finished case is
    // left alone. What must be absent is anything that ASSIGNS a status -
    // an object field, an assignment, or a helper that sets one.
    const source = fs.readFileSync(path.join(here, '..', 'src', 'policy', 'citizenSilence.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')

    assert.ok(!/\bstatus\s*:/.test(code), 'it must never build an object carrying a status')
    assert.ok(!/\bstatus\s*=[^=]/.test(code), 'it must never assign a status')
    for (const forbidden of ['autoResolve', 'autoClose', 'setStatus', 'updateGrievance']) {
      assert.ok(!code.includes(forbidden), `the module references ${forbidden}`)
    }

    // And the terminal set really is only read, never written from.
    assert.ok(code.includes('TERMINAL.has('), 'terminal status is tested, not set')
  })

  it('a finished case is left entirely alone', () => {
    for (const status of ['resolved', 'closed', 'rejected']) {
      const result = silentFor(400, { status })
      assert.equal(result.action, SILENCE_ACTIONS.NONE)
      assert.equal(result.reason, SILENCE_REASONS.TERMINAL_STATUS)
    }
  })
})

// ===========================================================================
// 2. THE REMINDERS
// ===========================================================================

describe('2. asking again', () => {
  it('SAYS NOTHING FOR THE FIRST FEW DAYS', () => {
    for (const days of [0, 1, 2]) {
      const result = silentFor(days)
      assert.equal(result.action, SILENCE_ACTIONS.NONE, `${days} days`)
      assert.equal(result.reason, SILENCE_REASONS.WITHIN_GRACE)
    }
  })

  it(`sends the first reminder at ${REMINDER_DAYS[0]} days`, () => {
    const result = silentFor(REMINDER_DAYS[0])
    assert.equal(result.action, SILENCE_ACTIONS.REMIND)
    assert.equal(result.reason, SILENCE_REASONS.REMINDER_DUE)
    assert.equal(result.reminderNumber, 1)
    assert.equal(result.silentDays, REMINDER_DAYS[0])
  })

  it('DOES NOT SEND THE SAME REMINDER TWICE', () => {
    const sent = [reminderEvent(daysAfter(T0, 3), 1)]
    // Day 4, 5, 6: the first reminder is spent, the second is not yet due.
    for (const days of [3, 4, 5, 6]) {
      const result = silentFor(days, { timeline: sent })
      assert.equal(result.action, SILENCE_ACTIONS.NONE, `${days} days`)
      assert.equal(result.reason, SILENCE_REASONS.ALREADY_REMINDED)
    }
  })

  it(`sends the second reminder at ${REMINDER_DAYS[1]} days, and only then`, () => {
    const sent = [reminderEvent(daysAfter(T0, 3), 1)]
    const result = silentFor(REMINDER_DAYS[1], { timeline: sent })
    assert.equal(result.action, SILENCE_ACTIONS.REMIND)
    assert.equal(result.reminderNumber, 2)
  })

  it('STOPS AT TWO. It never becomes daily nagging', () => {
    const both = [reminderEvent(daysAfter(T0, 3), 1), reminderEvent(daysAfter(T0, 7), 2)]
    for (const days of [8, 9, 10, 13]) {
      const result = silentFor(days, { timeline: both })
      assert.notEqual(result.action, SILENCE_ACTIONS.REMIND, `${days} days`)
    }
  })

  it('counts reminders by their stated number, so a duplicate cannot inflate it', () => {
    assert.equal(remindersSentSince([]), 0)
    assert.equal(remindersSentSince([reminderEvent(T0, 1)]), 1)
    assert.equal(remindersSentSince([reminderEvent(T0, 1), reminderEvent(T0, 1)]), 1, 'same number twice')
    assert.equal(remindersSentSince([reminderEvent(T0, 1), reminderEvent(T0, 2)]), 2)
    for (const junk of [null, undefined, 'x', [{ action: REMINDER_ACTION, note: 'no number' }]]) {
      assert.equal(remindersSentSince(junk), 0, String(junk))
    }
  })

  it('NOTHING IS OWED WHEN THE QUESTIONS WERE ANSWERED', () => {
    const result = silentFor(400, { satisfied: true })
    assert.equal(result.action, SILENCE_ACTIONS.NONE)
    assert.equal(result.reason, SILENCE_REASONS.ANSWERED)
  })
})

// ===========================================================================
// 3. URGENT CASES GO TO A PERSON SOONER
// ===========================================================================

describe('3. flagging for human attention', () => {
  for (const priority of ['critical', 'high']) {
    it(`an URGENT (${priority}) case reaches a person at ${URGENT_HUMAN_REVIEW_DAYS} days`, () => {
      const result = silentFor(URGENT_HUMAN_REVIEW_DAYS, { priority })
      assert.equal(result.action, SILENCE_ACTIONS.HUMAN_REVIEW)
      assert.equal(result.reason, SILENCE_REASONS.URGENT_AND_SILENT)
      assert.equal(result.urgent, true)
    })
  }

  it(`an ORDINARY case waits until ${HUMAN_REVIEW_DAYS} days`, () => {
    assert.notEqual(silentFor(13, { priority: 'medium' }).action, SILENCE_ACTIONS.HUMAN_REVIEW)
    const result = silentFor(HUMAN_REVIEW_DAYS, { priority: 'medium' })
    assert.equal(result.action, SILENCE_ACTIONS.HUMAN_REVIEW)
    assert.equal(result.urgent, false)
  })

  it('AN URGENT CASE IS NOT LEFT COLLECTING REMINDERS', () => {
    // At day 7 an ordinary case gets its second reminder; an urgent one goes
    // to a person instead. Human attention outranks another automated nudge.
    const sent = [reminderEvent(daysAfter(T0, 3), 1)]
    assert.equal(silentFor(7, { priority: 'medium', timeline: sent }).action, SILENCE_ACTIONS.REMIND)
    assert.equal(silentFor(7, { priority: 'high', timeline: sent }).action, SILENCE_ACTIONS.HUMAN_REVIEW)
  })

  it('IS FLAGGED ONCE, NOT ON EVERY SWEEP', () => {
    const flagged = [flagEvent(daysAfter(T0, 14))]
    assert.equal(flaggedForSilence(flagged), true)
    for (const days of [14, 20, 100, 900]) {
      const result = silentFor(days, { timeline: flagged })
      assert.equal(result.action, SILENCE_ACTIONS.NONE, `${days} days`)
      assert.equal(result.reason, SILENCE_REASONS.ALREADY_FLAGGED)
    }
  })

  it('AND IT IS NOT CHASED BEHIND THE REVIEWER BACK', () => {
    // Once a person has it, no further reminder goes to the citizen.
    const flagged = [reminderEvent(daysAfter(T0, 3), 1), flagEvent(daysAfter(T0, 7), true)]
    assert.notEqual(silentFor(30, { timeline: flagged }).action, SILENCE_ACTIONS.REMIND)
  })

  it('a flag for something OTHER than silence does not count', () => {
    const other = [
      { at: T0, actor: 'AI_SYSTEM', action: HUMAN_REVIEW_ACTION, note: '(EVIDENCE_DISPUTED) ...', type: 'system' },
    ]
    assert.equal(flaggedForSilence(other), false)
    assert.ok(humanReviewNote({ silentDays: 14, urgent: false }).includes(`(${SILENCE_FLAG_TAG})`))
  })
})

// ===========================================================================
// 3b. THERE MUST BE SOMEBODY TO REMIND (M1)
// ===========================================================================

describe('3b. a complaint with no citizen behind it', () => {
  it('IS NOT "REMINDED", because there is nobody to remind', () => {
    // An administrator-created complaint carries a NULL user_id.
    const result = silentFor(3, { citizenReachable: false })
    assert.equal(result.action, SILENCE_ACTIONS.NONE)
    assert.equal(result.reason, SILENCE_REASONS.NO_CITIZEN_RECIPIENT)
    assert.equal(result.reminderNumber, null, 'no reminder number is issued')
  })

  it('AND NO REMINDER IS SPENT, so the budget survives intact', () => {
    // Day 3 and day 7 would each have been a reminder. Neither is consumed,
    // because neither was sent.
    for (const days of [3, 7, 10, 13]) {
      const result = silentFor(days, { citizenReachable: false })
      assert.equal(result.remindersSent, 0, `${days} days`)
      assert.equal(result.action, SILENCE_ACTIONS.NONE)
    }
  })

  it('BUT IT STILL REACHES A PERSON ON SCHEDULE', () => {
    // The one escalation that CAN help a case nobody can chase must not be
    // withheld from it.
    const ordinary = silentFor(14, { citizenReachable: false })
    assert.equal(ordinary.action, SILENCE_ACTIONS.HUMAN_REVIEW)

    const urgent = silentFor(7, { priority: 'critical', citizenReachable: false })
    assert.equal(urgent.action, SILENCE_ACTIONS.HUMAN_REVIEW)
  })

  it('a reachable citizen is unaffected', () => {
    for (const citizenReachable of [true, undefined]) {
      const result = silentFor(3, { citizenReachable })
      assert.equal(result.action, SILENCE_ACTIONS.REMIND, String(citizenReachable))
      assert.equal(result.reminderNumber, 1)
    }
  })
})

// ===========================================================================
// 3c. THE REMINDER BUDGET BELONGS TO THE QUESTION, NOT THE CASE (M2)
// ===========================================================================

describe('3c. a new question starts a fresh cycle', () => {
  const ev = (at, missing, satisfied = false) => ({ at, missing, satisfied })

  it('A RUN OF EVENTS ASKING THE SAME THING IS ONE CYCLE', () => {
    // A revalidation that changes nothing must NOT restart the clock, or an
    // operator activating a policy version would reset every silent case.
    const events = [
      ev(T0, ['landmark']),
      ev(daysAfter(T0, 5), ['landmark']),
      ev(daysAfter(T0, 9), ['landmark']),
    ]
    assert.equal(cycleStartOf(events), T0, 'the cycle began when the question first appeared')
  })

  it('A NEW QUESTION STARTS A NEW CYCLE', () => {
    const events = [
      ev(T0, ['landmark']),
      ev(daysAfter(T0, 9), ['landmark', 'days_seen']),
    ]
    assert.equal(cycleStartOf(events), daysAfter(T0, 9))
  })

  it('AN ANSWER ENDS THE RUN', () => {
    const events = [
      ev(T0, ['landmark']),
      ev(daysAfter(T0, 4), [], true),
      ev(daysAfter(T0, 9), ['days_seen']),
    ]
    assert.equal(cycleStartOf(events), daysAfter(T0, 9), 'the cycle cannot reach back past a reply')
  })

  it('nothing outstanding means no cycle at all', () => {
    assert.equal(cycleStartOf([ev(T0, ['landmark']), ev(daysAfter(T0, 2), [], true)]), null)
    for (const junk of [[], null, undefined, 'x', [{}]]) {
      assert.equal(cycleStartOf(junk), null, String(junk))
    }
  })

  it('the order questions are listed in does not matter', () => {
    const events = [ev(T0, ['a', 'b']), ev(daysAfter(T0, 5), ['b', 'a'])]
    assert.equal(cycleStartOf(events), T0, 'same set, same cycle')
  })

  it('OLD REMINDERS DO NOT BLOCK A GENUINELY NEW QUESTION', () => {
    // Two reminders were sent about the landmark. A later version asks for
    // something new; that question has never been chased.
    const spent = [reminderEvent(daysAfter(T0, 3), 1), reminderEvent(daysAfter(T0, 7), 2)]
    const newCycle = daysAfter(T0, 20)

    assert.equal(remindersSentSince(spent, newCycle), 0, 'none of them belong to this cycle')

    const result = assessCitizenSilence(
      {
        status: 'open',
        priority: 'medium',
        satisfied: false,
        cycleStartedAt: newCycle,
        timeline: spent,
      },
      { now: daysAfter(T0, 23) },
    )
    assert.equal(result.action, SILENCE_ACTIONS.REMIND)
    assert.equal(result.reminderNumber, 1, 'the new question is chased from the beginning')
  })

  it('AND A REMINDER INSIDE THE CYCLE STILL COUNTS', () => {
    const spent = [reminderEvent(daysAfter(T0, 23), 1)]
    assert.equal(remindersSentSince(spent, daysAfter(T0, 20)), 1)

    const result = assessCitizenSilence(
      {
        status: 'open',
        satisfied: false,
        cycleStartedAt: daysAfter(T0, 20),
        timeline: spent,
      },
      { now: daysAfter(T0, 24) },
    )
    assert.equal(result.action, SILENCE_ACTIONS.NONE, 'idempotent within the cycle')
    assert.equal(result.reason, SILENCE_REASONS.ALREADY_REMINDED)
  })
})

// ===========================================================================
// 4. REFUSING TO GUESS
// ===========================================================================

describe('4. what it declines to assess', () => {
  it('AN UNREADABLE ASK-DATE ASSESSES NOTHING', () => {
    for (const cycleStartedAt of [null, undefined, '', 'last Tuesday', {}]) {
      const result = assessCitizenSilence(
        { status: 'open', satisfied: false, cycleStartedAt, timeline: [] },
        { now: daysAfter(T0, 400) },
      )
      assert.equal(result.action, SILENCE_ACTIONS.NONE, String(cycleStartedAt))
      assert.equal(result.reason, SILENCE_REASONS.NOT_ASSESSABLE)
      assert.equal(result.silentDays, null, 'and reports no day count it cannot support')
    }
  })

  it('a question dated in the future is zero silence, never negative', () => {
    const result = assessCitizenSilence(
      { status: 'open', satisfied: false, cycleStartedAt: daysAfter(T0, 5), timeline: [] },
      { now: T0 },
    )
    assert.equal(result.silentDays, 0)
    assert.equal(result.action, SILENCE_ACTIONS.NONE)
  })

  it('a malformed input is refused rather than defaulted', () => {
    for (const input of [null, undefined, 'nonsense', 42]) {
      const result = assessCitizenSilence(input, { now: T0 })
      assert.equal(result.action, SILENCE_ACTIONS.NONE, String(input))
      assert.equal(result.reason, SILENCE_REASONS.NOT_ASSESSABLE)
    }
  })
})

// ===========================================================================
// 5. THE MODULE'S OWN DISCIPLINE
// ===========================================================================

describe('5. purity', () => {
  it('reads no database, no model, no network', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'policy', 'citizenSilence.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'it must import nothing')
    for (const forbidden of ['fetch(', 'db.', 'prepare(', 'llm', 'require(']) {
      assert.ok(!code.includes(forbidden), `must not use ${forbidden}`)
    }
    assert.ok(code.includes('options.now'), 'the clock must be injectable')
  })

  it('returns frozen results', () => {
    assert.ok(Object.isFrozen(silentFor(3)))
  })

  it('THE REMINDER WORDING MAKES NO THREAT IT CANNOT CARRY OUT', () => {
    // A reminder that implied the complaint would be closed would be using a
    // consequence this system has no code path to deliver.
    const note = reminderNote({ number: 1, silentDays: 3 }).toLowerCase()
    for (const threat of ['will be closed', 'will be resolved', 'will be cancelled', 'withdrawn']) {
      assert.ok(!note.includes(threat), `the reminder threatens: ${threat}`)
    }
    assert.ok(note.includes('remains open'))
  })
})
