import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DECISION_ACTIONS,
  INTAKE_DECISIONS,
  INTAKE_DECISION_VALUES,
  MAX_RETURN_REASON,
  MIN_RETURN_REASON,
  deriveIntakeDecision,
} from '../src/policy/intakeDecision.js'

// ---------------------------------------------------------------------------
// THE DEPARTMENT'S ANSWER TO THE ROUTING, DERIVED FROM THE RECORD.
//
// A pure suite: the module takes a timeline and a status and returns what is
// true now, so none of this needs a database. It statically imports the policy
// module, which testArchitecture.test.js permits precisely because that module
// reaches no database handle.
//
// THE CLAIMS THIS SUITE DEFENDS:
//
//   AN ANSWER IS ONLY EVER THE DEPARTMENT'S OWN RECORDED ANSWER. Not the
//   status, not an assignment, not an agent's note.
//
//   AN ANSWER GIVEN BEFORE THE LATEST ROUTING DOES NOT BIND THE DEPARTMENT THE
//   CASE HAS JUST ARRIVED IN. Returning a case hands it back; an administrator
//   may re-route it, and the question is then put afresh.
//
//   AMBIGUITY LEAVES THE QUESTION OPEN. An unreadable timestamp can never be
//   read as a decision somebody made.
// ---------------------------------------------------------------------------

const ROUTED = (at, department = 'Water Board') => ({
  at,
  actor: 'Routing Agent',
  action: `Routed to ${department}`,
  note: null,
  type: 'system',
})

const ANSWER = (at, decision, note = null) => ({
  at,
  actor: 'Officer',
  action: DECISION_ACTIONS[decision],
  note,
  type: 'human',
})

describe('intake decision: the vocabulary is closed', () => {
  it('there are exactly two answers, and neither of them closes a case', () => {
    assert.deepEqual(INTAKE_DECISION_VALUES, ['ACCEPTED', 'REJECTED'])
    assert.equal(INTAKE_DECISIONS.ACCEPTED, 'ACCEPTED')
    assert.equal(INTAKE_DECISIONS.REJECTED, 'REJECTED')
  })

  it('NEITHER LABEL BEGINS "Status changed", so neither reaches the citizen', () => {
    // src/citizen.js admits an Officer event into the citizen's timeline only
    // when its action begins "Status changed". These two carry an internal
    // user id and a department code in their notes and must stay internal.
    for (const action of Object.values(DECISION_ACTIONS)) {
      assert.ok(!/^Status changed/i.test(action), action)
    }
  })

  it('a label is a fixed string, not interpolated text', () => {
    assert.equal(DECISION_ACTIONS.ACCEPTED, 'Accepted the complaint for departmental action')
    assert.equal(DECISION_ACTIONS.REJECTED, 'Returned the complaint to the administrator')
    assert.ok(Object.isFrozen(DECISION_ACTIONS))
  })

  it('a return must carry a real sentence, bounded at both ends', () => {
    assert.ok(MIN_RETURN_REASON >= 10, 'a word or two is not an explanation')
    assert.ok(MAX_RETURN_REASON > MIN_RETURN_REASON)
    assert.ok(MAX_RETURN_REASON <= 2000, 'a notification is not a document')
  })
})

describe('intake decision: nothing is invented', () => {
  it('an empty record on an open case is simply unanswered', () => {
    const state = deriveIntakeDecision({ timeline: [], status: 'open' })
    assert.equal(state.decided, false)
    assert.equal(state.decision, null)
    assert.equal(state.decidedAt, null)
    assert.equal(state.note, null)
    assert.equal(state.askedAt, null)
    assert.equal(state.pending, true)
  })

  it('missing input is unanswered, not an error', () => {
    for (const input of [undefined, {}, { timeline: null, status: 'open' }]) {
      const state = deriveIntakeDecision(input)
      assert.equal(state.decided, false)
      assert.equal(state.decision, null)
    }
  })

  it('the result is frozen, so no caller can edit a derived fact', () => {
    assert.ok(Object.isFrozen(deriveIntakeDecision({ timeline: [], status: 'open' })))
  })

  it('AN AGENT NEVER ANSWERS FOR A DEPARTMENT', () => {
    // The actor and the type both matter. An agent writing the same action
    // string, or an officer event of another type, is not a decision.
    const timeline = [
      ROUTED('2026-12-01T09:00:00.000Z'),
      { ...ANSWER('2026-12-02T09:00:00.000Z', 'ACCEPTED'), actor: 'Routing Agent' },
      { ...ANSWER('2026-12-02T10:00:00.000Z', 'ACCEPTED'), type: 'system' },
    ]
    const state = deriveIntakeDecision({ timeline, status: 'open' })
    assert.equal(state.decided, false)
    assert.equal(state.pending, true)
  })

  it('AN UNRELATED OFFICER NOTE IS NOT AN ANSWER', () => {
    // reviewState.js discharges a review demand on any officer attention. This
    // question is different: it has two specific answers, and an internal note
    // is not one of them.
    const timeline = [
      ROUTED('2026-12-01T09:00:00.000Z'),
      {
        at: '2026-12-02T09:00:00.000Z',
        actor: 'Officer',
        action: 'Internal note added',
        note: 'Rang the ward office.',
        type: 'human',
      },
    ]
    assert.equal(deriveIntakeDecision({ timeline, status: 'open' }).decided, false)
  })
})

describe('intake decision: an answer that was given is read back exactly', () => {
  const timeline = [
    ROUTED('2026-12-01T09:00:00.000Z'),
    ANSWER('2026-12-02T09:00:00.000Z', 'REJECTED', 'Officer USR-1 (D002) returned this. Reason: it is a sanitation matter.'),
  ]

  it('the decision, its time and the officer note all come from the event', () => {
    const state = deriveIntakeDecision({ timeline, status: 'open' })
    assert.equal(state.decided, true)
    assert.equal(state.decision, 'REJECTED')
    assert.equal(state.decidedAt, '2026-12-02T09:00:00.000Z')
    assert.match(state.note, /sanitation matter/)
    assert.equal(state.askedAt, '2026-12-01T09:00:00.000Z')
  })

  it('A RETURNED CASE IS NO LONGER PENDING, AND ITS STATUS IS UNTOUCHED', () => {
    // The whole point of a return: nothing closed, nothing rejected. The
    // status handed in here is still 'open', and the derivation does not
    // change it - it has no power to.
    const state = deriveIntakeDecision({ timeline, status: 'open' })
    assert.equal(state.pending, false)
  })

  it('the latest answer wins when there are several', () => {
    const several = [
      ROUTED('2026-12-01T09:00:00.000Z'),
      ANSWER('2026-12-02T09:00:00.000Z', 'REJECTED', 'first'),
      ANSWER('2026-12-03T09:00:00.000Z', 'ACCEPTED', 'second'),
    ]
    const state = deriveIntakeDecision({ timeline: several, status: 'in-progress' })
    assert.equal(state.decision, 'ACCEPTED')
    assert.equal(state.note, 'second')
  })

  it('event order in the array never matters; the timestamps decide', () => {
    const forwards = [ROUTED('2026-12-01T09:00:00.000Z'), ANSWER('2026-12-02T09:00:00.000Z', 'ACCEPTED')]
    const backwards = [...forwards].reverse()
    assert.deepEqual(
      deriveIntakeDecision({ timeline: forwards, status: 'open' }),
      deriveIntakeDecision({ timeline: backwards, status: 'open' }),
    )
  })
})

describe('intake decision: the question is asked afresh on every routing', () => {
  it('AN ANSWER GIVEN BEFORE THE LATEST ROUTING NO LONGER BINDS ANYBODY', () => {
    // The decisive test. D002 returned the case; an administrator re-triaged
    // it and the Routing Agent sent it to D003. The old answer was given to a
    // different question and must not stop the new department answering.
    const timeline = [
      ROUTED('2026-12-01T09:00:00.000Z', 'Water Board'),
      ANSWER('2026-12-02T09:00:00.000Z', 'REJECTED', 'not ours'),
      ROUTED('2026-12-03T09:00:00.000Z', 'Municipal Sanitation'),
    ]
    const state = deriveIntakeDecision({ timeline, status: 'open' })
    assert.equal(state.decided, false)
    assert.equal(state.decision, null)
    assert.equal(state.pending, true)
    assert.equal(state.askedAt, '2026-12-03T09:00:00.000Z')
  })

  it('an answer in the same millisecond as a re-routing does not count', () => {
    // Strictly later, for the reason proposalState.js gives: an event recorded
    // in the same millisecond as the question cannot be a response to it.
    const at = '2026-12-03T09:00:00.000Z'
    const timeline = [ROUTED('2026-12-01T09:00:00.000Z'), ROUTED(at), ANSWER(at, 'ACCEPTED')]
    assert.equal(deriveIntakeDecision({ timeline, status: 'open' }).decided, false)
  })

  it('a case that was never routed accepts the answer it has', () => {
    // Seeded data and complaints that predate routing have no routing event.
    // There is no later question to make the answer stale, so it stands.
    const timeline = [ANSWER('2026-12-02T09:00:00.000Z', 'ACCEPTED')]
    const state = deriveIntakeDecision({ timeline, status: 'in-progress' })
    assert.equal(state.decided, true)
    assert.equal(state.askedAt, null)
  })
})

describe('intake decision: only an open case is waiting to be taken up', () => {
  for (const status of ['in-progress', 'resolved', 'escalated', null, undefined, 'OPEN']) {
    it(`a case at ${String(status)} is not pending`, () => {
      assert.equal(deriveIntakeDecision({ timeline: [], status }).pending, false)
    })
  }

  it('and an open one with no answer is', () => {
    assert.equal(deriveIntakeDecision({ timeline: [], status: 'open' }).pending, true)
  })
})

describe('intake decision: ambiguity leaves the question open', () => {
  it('an unreadable answer timestamp is never read as a decision', () => {
    for (const at of ['', 'yesterday', null, undefined, 42, '2026-13-45T99:99:99Z']) {
      const timeline = [ROUTED('2026-12-01T09:00:00.000Z'), ANSWER(at, 'ACCEPTED')]
      const state = deriveIntakeDecision({ timeline, status: 'open' })
      assert.equal(state.decided, false, String(at))
      assert.equal(state.decision, null, String(at))
      assert.equal(state.ambiguous, true, String(at))
      assert.equal(state.pending, true, String(at))
    }
  })

  it('an unreadable ROUTING timestamp also leaves the question open', () => {
    // The ordering cannot be established, so the answer cannot be shown to
    // have come after the question. Asking again costs an extra return
    // notification; the other direction would credit a decision nobody made.
    const timeline = [ROUTED('not a date'), ANSWER('2026-12-02T09:00:00.000Z', 'ACCEPTED')]
    const state = deriveIntakeDecision({ timeline, status: 'open' })
    assert.equal(state.decided, false)
    assert.equal(state.ambiguous, true)
  })

  it('a readable record is never reported as ambiguous', () => {
    const timeline = [ROUTED('2026-12-01T09:00:00.000Z'), ANSWER('2026-12-02T09:00:00.000Z', 'ACCEPTED')]
    assert.equal(deriveIntakeDecision({ timeline, status: 'open' }).ambiguous, false)
  })
})
