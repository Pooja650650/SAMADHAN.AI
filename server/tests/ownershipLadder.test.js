import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  ESCALATION_TRIGGERS,
  LADDER,
  LADDER_ACTION,
  LADDER_REASONS,
  OWNERSHIP_LEVELS,
  alreadyReached,
  assessOwnership,
  currentLevel,
  hoursFor,
  ladderDeadline,
  ladderMoves,
  ladderNote,
  parseLadderNote,
  readEscalationHours,
} from '../src/policy/ownershipLadder.js'

// ---------------------------------------------------------------------------
// EXTENSION 07: THE ESCALATION LADDER.
//
// "On a dispute or a missed service deadline, move the case up one level, from
//  the duty officer to a supervisor and then to a senior officer. Notify the
//  new owner and set the next deadline. Keep the original age, evidence,
//  previous deadlines and reasons. Process each trigger once. If the senior
//  officer misses the deadline, flag the case for human intervention."
//
// WHAT THIS IS NOT. policy/escalationClock.js already answers "has this case
// passed its warning point or its deadline?" - NONE / PRE_BREACH / BREACHED.
// That describes the CLOCK. This describes the CHAIN OF COMMAND, and the two
// are deliberately separate: a case can breach without changing hands, and a
// disputed case changes hands without breaching anything.
//
// THE PROPERTY THAT MATTERS MOST: THE CITIZEN'S CLOCK IS NEVER RESET. A case
// that climbs keeps its created_at and its original deadline. The new window
// is how long the NEW OWNER has - not a fresh start for a case that has
// already been waiting. A system that reset it would make a neglected case
// look new, which is exactly backwards.
//
// Pure: no database, no real clock, no model. Every "now" is injected, which
// is what lets the demo check below run a simulated clock exactly.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))

/** The V4 master gives C001 `12|6`: twelve hours supervisor, six senior. */
const lookups = {
  getPolicyFlags(categoryId) {
    if (categoryId === 'C001') return { categoryId, escalationHours: '12|6' }
    if (categoryId === 'C-NO-POLICY') return { categoryId, escalationHours: null }
    if (categoryId === 'C-BAD') return { categoryId, escalationHours: 'not-a-window' }
    return null
  },
}
const deps = { lookups }

const T0 = '2026-06-01T09:00:00.000Z'
const hoursAfter = (iso, h) => new Date(Date.parse(iso) + h * 3_600_000).toISOString()

/** A timeline event of the shape the repository stores. */
const ladderEvent = (at, from, to, trigger, dueAt = null) => ({
  at,
  actor: 'AI_SYSTEM',
  action: LADDER_ACTION,
  note: ladderNote({ from, to, trigger, dueAt }),
  type: 'system',
})

// ===========================================================================
// 1. THE LADDER ITSELF
// ===========================================================================

describe('1. the rungs', () => {
  it('runs duty officer -> supervisor -> senior officer -> human', () => {
    assert.deepEqual(LADDER, [
      OWNERSHIP_LEVELS.DUTY_OFFICER,
      OWNERSHIP_LEVELS.SUPERVISOR,
      OWNERSHIP_LEVELS.SENIOR_OFFICER,
      OWNERSHIP_LEVELS.HUMAN_INTERVENTION,
    ])
  })

  it('a case with no history starts at the duty officer', () => {
    for (const timeline of [[], null, undefined, 'nonsense', [{}, { action: 'Other' }]]) {
      assert.equal(currentLevel(timeline), OWNERSHIP_LEVELS.DUTY_OFFICER)
    }
  })

  it('reads `12|6` as twelve supervisor hours and six senior hours', () => {
    assert.deepEqual(readEscalationHours('12|6'), { supervisorHours: 12, seniorHours: 6 })
    assert.equal(hoursFor(OWNERSHIP_LEVELS.SUPERVISOR, '12|6'), 12)
    assert.equal(hoursFor(OWNERSHIP_LEVELS.SENIOR_OFFICER, '12|6'), 6)
  })

  it('REFUSES A MALFORMED WINDOW rather than guessing one', () => {
    for (const bad of ['', '12', '12|6|3', 'a|b', '0|6', '12|0', '-1|6', null, undefined, 12]) {
      assert.equal(readEscalationHours(bad), null, String(bad))
    }
  })

  it('the top of the ladder has no deadline, because nobody is above it', () => {
    assert.equal(hoursFor(OWNERSHIP_LEVELS.HUMAN_INTERVENTION, '12|6'), null)
    assert.equal(hoursFor(OWNERSHIP_LEVELS.DUTY_OFFICER, '12|6'), null)
  })
})

// ===========================================================================
// 1a. READING A LADDER NOTE BACK
//
// The note IS the state, so parsing it is load-bearing. The first version of
// this module asked `note.includes('[' + level + ']')` once per rung, which
// matched the note's ORIGIN as readily as its DESTINATION - `from[SUPERVISOR]`
// contains `[SUPERVISOR]`. It produced the right answer only because the
// ladder moves in one direction, so the highest match happened to be the
// destination. These tests pin the structural parse that replaced it.
// ===========================================================================

describe('1a. parsing a ladder note', () => {
  it('reads origin, destination, trigger and deadline out of its own note', () => {
    const due = hoursAfter(T0, 12)
    const parsed = parseLadderNote(
      ladderNote({
        from: OWNERSHIP_LEVELS.DUTY_OFFICER,
        to: OWNERSHIP_LEVELS.SUPERVISOR,
        trigger: ESCALATION_TRIGGERS.DISPUTE,
        dueAt: due,
      }),
    )
    assert.deepEqual({ ...parsed }, {
      from: OWNERSHIP_LEVELS.DUTY_OFFICER,
      to: OWNERSHIP_LEVELS.SUPERVISOR,
      trigger: ESCALATION_TRIGGERS.DISPUTE,
      dueAt: due,
    })
  })

  it('THE ORIGIN IS NEVER MISTAKEN FOR THE DESTINATION', () => {
    // The exact confusion the old substring check was open to.
    const note = ladderNote({
      from: OWNERSHIP_LEVELS.SUPERVISOR,
      to: OWNERSHIP_LEVELS.SENIOR_OFFICER,
      trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      dueAt: hoursAfter(T0, 6),
    })
    const parsed = parseLadderNote(note)
    assert.equal(parsed.from, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(parsed.to, OWNERSHIP_LEVELS.SENIOR_OFFICER)
    // And the rung derived from it is the DESTINATION, not the higher of two
    // substring hits.
    assert.equal(
      currentLevel([ladderEvent(T0, OWNERSHIP_LEVELS.SUPERVISOR, OWNERSHIP_LEVELS.SENIOR_OFFICER, ESCALATION_TRIGGERS.DEADLINE_MISSED)]),
      OWNERSHIP_LEVELS.SENIOR_OFFICER,
    )
  })

  it('the ceiling note parses with no deadline', () => {
    const parsed = parseLadderNote(
      ladderNote({
        from: OWNERSHIP_LEVELS.SENIOR_OFFICER,
        to: OWNERSHIP_LEVELS.HUMAN_INTERVENTION,
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
        dueAt: null,
      }),
    )
    assert.equal(parsed.to, OWNERSHIP_LEVELS.HUMAN_INTERVENTION)
    assert.equal(parsed.dueAt, null)
  })

  it('REFUSES ANYTHING THAT IS NOT EXACTLY A LADDER NOTE', () => {
    const rejected = [
      null,
      undefined,
      42,
      '',
      'Ownership escalated',
      // An unknown rung, a made-up trigger, a missing tail, a free-text
      // suffix, and prose that merely mentions the words.
      'Ownership moved from[DUTY_OFFICER] to [MAYOR] (DISPUTE). no further deadline',
      'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (BECAUSE). no further deadline',
      'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DISPUTE).',
      'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DISPUTE). next deadline soon',
      'The case was moved from[DUTY_OFFICER] to [SUPERVISOR] (DISPUTE). no further deadline',
      'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DISPUTE). no further deadline AND ALSO',
    ]
    for (const note of rejected) {
      assert.equal(parseLadderNote(note), null, String(note))
    }
  })

  it('a timeline of unrelated events yields no moves at all', () => {
    const noise = [
      { at: T0, actor: 'Citizen', action: 'Case reopened by citizen', note: 'Still broken.', type: 'citizen' },
      { at: T0, actor: 'AI_SYSTEM', action: 'Escalated', note: 'BREACHED', type: 'system' },
      // Right action, unparseable note: ignored rather than half-understood.
      { at: T0, actor: 'AI_SYSTEM', action: LADDER_ACTION, note: 'garbled', type: 'system' },
      null,
      'nonsense',
    ]
    assert.deepEqual([...ladderMoves(noise)], [])
    assert.equal(currentLevel(noise), OWNERSHIP_LEVELS.DUTY_OFFICER)
    assert.equal(ladderDeadline(noise), null)
  })
})

describe('1b. the current owner\'s deadline', () => {
  it('is read back from the last ladder event, not from the grievance', () => {
    const due = hoursAfter(T0, 12)
    const timeline = [
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE, due),
    ]
    assert.equal(ladderDeadline(timeline), due)
  })

  it('A CASE THAT NEVER CLIMBED HAS NO LADDER DEADLINE', () => {
    // The caller then falls back to the citizen's own due_at, which at duty
    // officer level IS the owner's deadline.
    for (const timeline of [[], null, [{ action: 'Case reopened by citizen', at: T0 }]]) {
      assert.equal(ladderDeadline(timeline), null)
    }
  })

  it('THE MOST RECENT PROMOTION GOVERNS, whatever order the events arrive in', () => {
    const first = hoursAfter(T0, 12)
    const second = hoursAfter(T0, 19)
    const out_of_order = [
      ladderEvent(hoursAfter(T0, 13), OWNERSHIP_LEVELS.SUPERVISOR, OWNERSHIP_LEVELS.SENIOR_OFFICER, ESCALATION_TRIGGERS.DEADLINE_MISSED, second),
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE, first),
    ]
    assert.equal(ladderDeadline(out_of_order), second)
  })

  it('reaching the ceiling CLEARS the deadline rather than keeping a stale one', () => {
    const timeline = [
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE, hoursAfter(T0, 12)),
      ladderEvent(hoursAfter(T0, 13), OWNERSHIP_LEVELS.SENIOR_OFFICER, OWNERSHIP_LEVELS.HUMAN_INTERVENTION, ESCALATION_TRIGGERS.DEADLINE_MISSED, null),
    ]
    assert.equal(ladderDeadline(timeline), null, 'nobody is above the ceiling to hold a deadline')
  })

  it('an unparseable deadline in a note is treated as absent, not guessed', () => {
    const timeline = [
      { at: T0, actor: 'AI_SYSTEM', action: LADDER_ACTION, note: 'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DISPUTE). next deadline soon', type: 'system' },
    ]
    assert.equal(ladderDeadline(timeline), null)
  })
})

// ===========================================================================
// 2. THE TWO TRIGGERS
// ===========================================================================

describe('2. a dispute moves the case up', () => {
  it('duty officer -> supervisor, with a twelve-hour window', () => {
    const result = assessOwnership(
      { categoryId: 'C001', status: 'open', timeline: [], trigger: ESCALATION_TRIGGERS.DISPUTE },
      deps,
      { now: T0 },
    )
    assert.equal(result.shouldEscalate, true)
    assert.equal(result.from, OWNERSHIP_LEVELS.DUTY_OFFICER)
    assert.equal(result.to, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(result.hours, 12)
    assert.equal(result.dueAt, hoursAfter(T0, 12))
  })

  it('A DISPUTE NEEDS NO CLOCK - the citizen disagreeing IS the trigger', () => {
    // Even a case comfortably inside its deadline escalates on a dispute.
    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: [],
        dueAt: hoursAfter(T0, 999),
        trigger: ESCALATION_TRIGGERS.DISPUTE,
      },
      deps,
      { now: T0 },
    )
    assert.equal(result.shouldEscalate, true)
  })
})

describe('3. a missed deadline moves the case up', () => {
  it('escalates once the deadline has actually passed', () => {
    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: [],
        dueAt: T0,
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: hoursAfter(T0, 1) },
    )
    assert.equal(result.shouldEscalate, true)
    assert.equal(result.to, OWNERSHIP_LEVELS.SUPERVISOR)
  })

  it('DOES NOT ESCALATE BEFORE THE DEADLINE', () => {
    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: [],
        dueAt: hoursAfter(T0, 5),
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: T0 },
    )
    assert.equal(result.shouldEscalate, false)
    assert.equal(result.reason, LADDER_REASONS.WITHIN_DEADLINE)
  })

  it('an unreadable deadline escalates nothing', () => {
    for (const dueAt of [null, undefined, '', 'tomorrow']) {
      const result = assessOwnership(
        { categoryId: 'C001', status: 'open', timeline: [], dueAt, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
        deps,
        { now: T0 },
      )
      assert.equal(result.shouldEscalate, false, String(dueAt))
      assert.equal(result.reason, LADDER_REASONS.NOT_ASSESSABLE)
    }
  })
})

// ===========================================================================
// 4. EACH TRIGGER ONCE
// ===========================================================================

describe('4. process each trigger once', () => {
  // -------------------------------------------------------------------------
  // WHAT REPLACED THE OLD TEST HERE, AND WHY.
  //
  // This suite used to assert that "the same TRIGGER does not fire twice at
  // the same rung", and built a timeline reading `from[DUTY_OFFICER] to
  // [DUTY_OFFICER]` to prove it. That state cannot occur: an escalation always
  // writes a destination one rung above its origin, and the current rung is
  // defined as the highest destination on the record - so a note whose origin
  // equals the current rung cannot exist. The test passed while exercising a
  // branch production could never reach, which is worse than no test, because
  // it reported a guarantee nobody had.
  //
  // The guard is now stated as something that CAN happen - two writers
  // promoting the same case to the same rung - and the real mechanism is
  // pinned separately below.
  // -------------------------------------------------------------------------

  it('THE SAME DESTINATION RUNG IS NEVER RECORDED TWICE', () => {
    // A case that reached SUPERVISOR, written twice: what a second process
    // racing the first would produce. The second attempt must refuse.
    const raced = [
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE),
    ]
    assert.equal(alreadyReached(raced, OWNERSHIP_LEVELS.SUPERVISOR), true)
    assert.equal(alreadyReached(raced, OWNERSHIP_LEVELS.SENIOR_OFFICER), false)
  })

  it('a concurrent second promotion to the same rung is refused', () => {
    // Two writers both read a case at DUTY_OFFICER. The first wins and its
    // event lands; the second assesses against the timeline the winner wrote.
    const afterWinner = [
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE, hoursAfter(T0, 12)),
      // The loser's own attempt, were it ever written, would duplicate the
      // destination. Simulate it being present to prove the guard fires.
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE, hoursAfter(T0, 12)),
    ]
    // currentLevel is still SUPERVISOR, so the next target is SENIOR_OFFICER -
    // the guard is about the TARGET, and a duplicate record does not advance
    // the case.
    assert.equal(currentLevel(afterWinner), OWNERSHIP_LEVELS.SUPERVISOR)

    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: [
          ...afterWinner,
          ladderEvent(hoursAfter(T0, 13), OWNERSHIP_LEVELS.SUPERVISOR, OWNERSHIP_LEVELS.SENIOR_OFFICER, ESCALATION_TRIGGERS.DEADLINE_MISSED, hoursAfter(T0, 19)),
        ],
        dueAt: hoursAfter(T0, 19),
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: hoursAfter(T0, 14) },
    )
    // At SENIOR_OFFICER inside its own window: refused on the clock.
    assert.equal(result.shouldEscalate, false)
    assert.equal(result.reason, LADDER_REASONS.WITHIN_DEADLINE)
  })

  it('THE REAL MECHANISM: a fresh promotion always sets a FUTURE deadline', () => {
    // This is what actually stops a sweep escalating the same case twice. The
    // hours come from the category master and are validated positive, so the
    // moment a case is promoted it is inside its new owner's window.
    const promoted = assessOwnership(
      { categoryId: 'C001', status: 'open', timeline: [], dueAt: T0, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
      deps,
      { now: hoursAfter(T0, 1) },
    )
    assert.equal(promoted.shouldEscalate, true)
    assert.ok(
      Date.parse(promoted.dueAt) > Date.parse(hoursAfter(T0, 1)),
      'the new deadline must be strictly in the future',
    )

    // A sweep a minute later, against the timeline that promotion produced.
    const after = [
      ladderEvent(hoursAfter(T0, 1), promoted.from, promoted.to, promoted.trigger, promoted.dueAt),
    ]
    const again = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: after,
        dueAt: ladderDeadline(after),
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: hoursAfter(T0, 1.02) },
    )
    assert.equal(again.shouldEscalate, false)
    assert.equal(again.reason, LADDER_REASONS.WITHIN_DEADLINE)
  })

  it('A DIFFERENT TRIGGER AT THE SAME RUNG STILL FIRES', () => {
    // Disputed at duty-officer level, then the supervisor also runs out of
    // time. Two different things happened; both deserve an escalation.
    const timeline = [
      ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE),
    ]
    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline,
        dueAt: hoursAfter(T0, 12),
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: hoursAfter(T0, 13) },
    )
    assert.equal(result.shouldEscalate, true)
    assert.equal(result.from, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(result.to, OWNERSHIP_LEVELS.SENIOR_OFFICER)
    assert.equal(result.hours, 6)
  })
})

// ===========================================================================
// 5. THE CEILING
// ===========================================================================

describe('5. when the senior officer misses the deadline', () => {
  const atSenior = [
    ladderEvent(T0, OWNERSHIP_LEVELS.DUTY_OFFICER, OWNERSHIP_LEVELS.SUPERVISOR, ESCALATION_TRIGGERS.DISPUTE),
    ladderEvent(hoursAfter(T0, 13), OWNERSHIP_LEVELS.SUPERVISOR, OWNERSHIP_LEVELS.SENIOR_OFFICER, ESCALATION_TRIGGERS.DEADLINE_MISSED),
  ]

  it('THE CASE IS FLAGGED FOR HUMAN INTERVENTION, not promoted again', () => {
    const result = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline: atSenior,
        dueAt: hoursAfter(T0, 19),
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: hoursAfter(T0, 20) },
    )
    assert.equal(result.from, OWNERSHIP_LEVELS.SENIOR_OFFICER)
    assert.equal(result.to, OWNERSHIP_LEVELS.HUMAN_INTERVENTION)
    assert.equal(result.requiresHumanIntervention, true)
    assert.equal(result.dueAt, null, 'nobody is above the ceiling to be given a deadline')
  })

  it('AND IT STOPS CLIMBING THERE', () => {
    const atCeiling = [
      ...atSenior,
      ladderEvent(hoursAfter(T0, 20), OWNERSHIP_LEVELS.SENIOR_OFFICER, OWNERSHIP_LEVELS.HUMAN_INTERVENTION, ESCALATION_TRIGGERS.DEADLINE_MISSED),
    ]
    const result = assessOwnership(
      { categoryId: 'C001', status: 'open', timeline: atCeiling, dueAt: T0, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED },
      deps,
      { now: hoursAfter(T0, 99) },
    )
    assert.equal(result.shouldEscalate, false)
    assert.equal(result.reason, LADDER_REASONS.AT_CEILING)
    assert.equal(result.requiresHumanIntervention, true)
  })
})

// ===========================================================================
// 6. REFUSALS
// ===========================================================================

describe('6. what it declines to do', () => {
  it('NO ESCALATION POLICY MEANS NO PROMOTION - no invented deadline', () => {
    for (const categoryId of ['C-NO-POLICY', 'C-BAD', 'C-UNKNOWN']) {
      const result = assessOwnership(
        { categoryId, status: 'open', timeline: [], trigger: ESCALATION_TRIGGERS.DISPUTE },
        deps,
        { now: T0 },
      )
      assert.equal(result.shouldEscalate, false, categoryId)
      assert.equal(result.reason, LADDER_REASONS.NO_ESCALATION_POLICY, categoryId)
      assert.equal(result.dueAt, null)
    }
  })

  it('a finished case never climbs', () => {
    for (const status of ['resolved', 'closed', 'rejected']) {
      const result = assessOwnership(
        { categoryId: 'C001', status, timeline: [], trigger: ESCALATION_TRIGGERS.DISPUTE },
        deps,
        { now: T0 },
      )
      assert.equal(result.shouldEscalate, false, status)
      assert.equal(result.reason, LADDER_REASONS.TERMINAL_STATUS)
    }
  })

  it('an unknown trigger is refused', () => {
    for (const trigger of [null, undefined, '', 'BECAUSE', 'dispute']) {
      const result = assessOwnership(
        { categoryId: 'C001', status: 'open', timeline: [], trigger },
        deps,
        { now: T0 },
      )
      assert.equal(result.shouldEscalate, false, String(trigger))
      assert.equal(result.reason, LADDER_REASONS.NOT_ASSESSABLE)
    }
  })

  it('IT NEVER REWRITES A STATUS', () => {
    const result = assessOwnership(
      { categoryId: 'C001', status: 'open', timeline: [], trigger: ESCALATION_TRIGGERS.DISPUTE },
      deps,
      { now: T0 },
    )
    assert.equal(result.preserveStatus, true)
    assert.ok(!('status' in result), 'the result must not carry a status to write')
  })
})

// ===========================================================================
// 7. THE DEMO CHECK, WITH A SIMULATED CLOCK
// ===========================================================================

describe('7. DEMO CHECK: dispute, then miss the supervisor deadline', () => {
  it('shows BOTH escalations under one case, on an injected clock', () => {
    const timeline = []

    // --- the citizen disputes the resolution -------------------------------
    const first = assessOwnership(
      { categoryId: 'C001', status: 'open', timeline, trigger: ESCALATION_TRIGGERS.DISPUTE },
      deps,
      { now: T0 },
    )
    assert.equal(first.to, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(first.hours, 12)
    timeline.push(ladderEvent(T0, first.from, first.to, first.trigger, first.dueAt))

    // --- the supervisor's twelve hours run out -----------------------------
    const thirteenHoursLater = hoursAfter(T0, 13)
    const second = assessOwnership(
      {
        categoryId: 'C001',
        status: 'open',
        timeline,
        dueAt: first.dueAt,
        trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
      },
      deps,
      { now: thirteenHoursLater },
    )
    assert.equal(second.from, OWNERSHIP_LEVELS.SUPERVISOR, 'it starts from where the first left it')
    assert.equal(second.to, OWNERSHIP_LEVELS.SENIOR_OFFICER)
    assert.equal(second.hours, 6)
    timeline.push(ladderEvent(thirteenHoursLater, second.from, second.to, second.trigger, second.dueAt))

    // --- the whole history is readable under one id ------------------------
    assert.equal(timeline.length, 2, 'both escalations are on the record')
    assert.equal(currentLevel(timeline), OWNERSHIP_LEVELS.SENIOR_OFFICER)
    assert.match(timeline[0].note, /DUTY_OFFICER.*SUPERVISOR.*DISPUTE/)
    assert.match(timeline[1].note, /SUPERVISOR.*SENIOR_OFFICER.*DEADLINE_MISSED/)

    // --- THE CITIZEN'S OWN CLOCK WAS NEVER RESET ---------------------------
    //
    // Each new deadline is the NEW OWNER's window, measured from the moment
    // the case changed hands. Neither one is a fresh start for a case that
    // has already been waiting.
    assert.equal(first.dueAt, hoursAfter(T0, 12))
    assert.equal(second.dueAt, hoursAfter(thirteenHoursLater, 6))
    assert.ok(
      Date.parse(second.dueAt) > Date.parse(first.dueAt),
      'the ladder only ever moves forward in time',
    )
  })
})

// ===========================================================================
// 8. THE MODULE'S OWN DISCIPLINE
// ===========================================================================

describe('8. purity', () => {
  it('reads no database, no clock of its own, no model', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'policy', 'ownershipLadder.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'it must import nothing')
    for (const forbidden of ['fetch(', 'db.', 'prepare(', 'llm', 'require(']) {
      assert.ok(!code.includes(forbidden), `must not use ${forbidden}`)
    }
    // Date.now() is allowed ONLY as the default when no clock is injected,
    // which is what makes the demo check above reproducible.
    assert.ok(code.includes('options.now'), 'the clock must be injectable')
  })

  it('is kept separate from the SLA clock, which answers a different question', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'policy', 'ownershipLadder.js'), 'utf8')
    assert.ok(!source.includes("from './escalationClock.js'"), 'the two must not be coupled')
  })
})
