import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The review-state derivation, in isolation.
//
// policy/reviewState.js is pure: no database, no network, no clock. This file
// imports nothing else and creates no fixture, which is the point - the rule
// that decides whether a case still needs a person is testable on its own.
//
// The headline case is "re-triage must not clear an escalation demand". A
// naive `latest audit row wins` passes every other test in this file and
// fails that one, which is exactly why it is written out explicitly.
// ---------------------------------------------------------------------------

import { deriveReviewState } from '../src/policy/reviewState.js'

const T = {
  t0: '2026-12-01T09:00:00.000Z',
  t1: '2026-12-01T10:00:00.000Z',
  t2: '2026-12-01T11:00:00.000Z',
  t3: '2026-12-01T12:00:00.000Z',
}

const demand = (at, over = {}) => ({
  at,
  action: 'CLASSIFY',
  decision: 'HUMAN_REVIEW',
  ruleId: 'P4',
  confidence: 0.72,
  categoryId: 'C018',
  requiresHumanReview: true,
  anonymiseIdentity: false,
  ...over,
})

const noDemand = (at, over = {}) => ({ ...demand(at, over), requiresHumanReview: false })

const officer = (at, action = 'Internal note added') => ({
  at, actor: 'Officer', action, note: 'n', type: 'human',
})
const citizen = (at) => ({
  at, actor: 'Citizen', action: 'Case reopened by citizen', note: 'n', type: 'human',
})
const agent = (at) => ({ at, actor: 'Escalation Agent', action: 'Escalated', note: 'n', type: 'ai' })

describe('reviewState: when there is nothing to report', () => {
  it('returns null with no audit records at all', () => {
    assert.equal(deriveReviewState({ auditRecords: [], timeline: [] }), null)
  })

  it('returns null when no record ever demanded review', () => {
    assert.equal(deriveReviewState({ auditRecords: [noDemand(T.t1), noDemand(T.t2)] }), null)
  })

  it('returns null for missing, malformed or non-array input', () => {
    assert.equal(deriveReviewState(), null)
    assert.equal(deriveReviewState({}), null)
    assert.equal(deriveReviewState({ auditRecords: null, timeline: null }), null)
    assert.equal(deriveReviewState({ auditRecords: 'nope' }), null)
  })

  it('a truthy non-boolean is NOT a demand - malformed input invents nothing', () => {
    for (const value of ['yes', 2, {}, [], 'true']) {
      assert.equal(
        deriveReviewState({ auditRecords: [{ ...demand(T.t1), requiresHumanReview: value }] }),
        null,
        JSON.stringify(value),
      )
    }
  })

  it('accepts both the boolean projection and the raw 1/0 column', () => {
    assert.equal(deriveReviewState({ auditRecords: [{ at: T.t1, requiresHumanReview: true }] }).pending, true)
    assert.equal(deriveReviewState({ auditRecords: [{ at: T.t1, requires_human_review: 1 }] }).pending, true)
    assert.equal(deriveReviewState({ auditRecords: [{ at: T.t1, requires_human_review: 0 }] }), null)
  })
})

describe('reviewState: pending and discharge', () => {
  it('one demand and no officer action is pending', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [] })
    assert.equal(state.pending, true)
    assert.equal(state.since, T.t1)
    assert.equal(state.lastOfficerActionAt, null)
  })

  it('an officer action strictly later discharges it', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [officer(T.t2)] })
    assert.equal(state.pending, false)
    assert.equal(state.lastOfficerActionAt, T.t2)
  })

  it('an officer status change discharges it just as a note does', () => {
    const state = deriveReviewState({
      auditRecords: [demand(T.t1)],
      timeline: [officer(T.t2, 'Status changed to Resolved')],
    })
    assert.equal(state.pending, false)
  })

  it('an officer action BEFORE the demand does not discharge it', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t2)], timeline: [officer(T.t1)] })
    assert.equal(state.pending, true)
    assert.equal(state.since, T.t2)
  })

  it('equal timestamps are pending - the same millisecond is not a response', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [officer(T.t1)] })
    assert.equal(state.pending, true)
  })

  it('a NEW demand after an officer action is pending again', () => {
    const state = deriveReviewState({
      auditRecords: [demand(T.t1), demand(T.t3)],
      timeline: [officer(T.t2)],
    })
    assert.equal(state.pending, true)
    assert.equal(state.since, T.t3)
  })

  it('the latest of several officer actions is the one that counts', () => {
    const state = deriveReviewState({
      auditRecords: [demand(T.t1)],
      timeline: [officer(T.t0), officer(T.t2), officer(T.t1)],
    })
    assert.equal(state.pending, false)
    assert.equal(state.lastOfficerActionAt, T.t2)
  })

  it('input order does not matter', () => {
    const forward = deriveReviewState({
      auditRecords: [demand(T.t1), demand(T.t3)], timeline: [officer(T.t0), officer(T.t2)],
    })
    const reversed = deriveReviewState({
      auditRecords: [demand(T.t3), demand(T.t1)], timeline: [officer(T.t2), officer(T.t0)],
    })
    assert.deepEqual(forward, reversed)
  })
})

describe('reviewState: only an officer discharges', () => {
  it('a citizen reopen does NOT discharge a demand', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [citizen(T.t2)] })
    assert.equal(state.pending, true, 'a citizen must not clear their own case from the queue')
    assert.equal(state.lastOfficerActionAt, null)
  })

  it('an AI timeline event does not discharge a demand', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [agent(T.t2)] })
    assert.equal(state.pending, true)
  })

  it('a human event from any other actor does not discharge', () => {
    for (const actor of ['Citizen', 'System', 'officer', 'OFFICER', '', null, undefined]) {
      const state = deriveReviewState({
        auditRecords: [demand(T.t1)],
        timeline: [{ at: T.t2, actor, action: 'x', type: 'human' }],
      })
      assert.equal(state.pending, true, `actor ${String(actor)} must not discharge`)
    }
  })

  it('an Officer event of a non-human type does not discharge', () => {
    for (const type of ['ai', 'system', 'citizen', '', null]) {
      const state = deriveReviewState({
        auditRecords: [demand(T.t1)],
        timeline: [{ at: T.t2, actor: 'Officer', action: 'x', type }],
      })
      assert.equal(state.pending, true, `type ${String(type)} must not discharge`)
    }
  })

  it('a later citizen reopen cannot undo an earlier officer discharge', () => {
    // The officer acted at t2 and discharged the t1 demand. A citizen reopen
    // at t3 raises no new demand on its own, so the case stays discharged
    // until the next assessment writes one.
    const state = deriveReviewState({
      auditRecords: [demand(T.t1)],
      timeline: [officer(T.t2), citizen(T.t3)],
    })
    assert.equal(state.pending, false)
  })
})

describe('reviewState: stale history must not clear a demand', () => {
  it('HEADLINE: a later CLASSIFY with no demand does NOT clear an earlier ESCALATE demand', () => {
    // This is the case that makes "latest audit row wins" unsafe: re-triage is
    // an AI action, and an AI action must never discharge human review.
    const state = deriveReviewState({
      auditRecords: [
        demand(T.t1, { action: 'ESCALATE', ruleId: 'G8', decision: 'HUMAN_REVIEW' }),
        noDemand(T.t2, { action: 'CLASSIFY', ruleId: 'A1', decision: 'ALLOW' }),
      ],
      timeline: [],
    })
    assert.equal(state.pending, true, 'an AI re-triage must not discharge human review')
    assert.equal(state.since, T.t1, 'the outstanding demand is still the escalation')
    assert.equal(state.ruleId, 'G8')
    assert.equal(state.action, 'ESCALATE')
  })

  it('many non-demand rows after a demand keep it pending', () => {
    const state = deriveReviewState({
      auditRecords: [demand(T.t0), noDemand(T.t1), noDemand(T.t2), noDemand(T.t3)],
    })
    assert.equal(state.pending, true)
    assert.equal(state.since, T.t0)
  })

  it('metadata always comes from the latest DEMAND, not the latest row', () => {
    const state = deriveReviewState({
      auditRecords: [
        demand(T.t1, { ruleId: 'P1', decision: 'BLOCK', confidence: 0.4, categoryId: 'C001' }),
        demand(T.t2, { ruleId: 'P4', decision: 'HUMAN_REVIEW', confidence: 0.72, categoryId: 'C018' }),
        noDemand(T.t3, { ruleId: 'A1', decision: 'ALLOW', confidence: 0.99, categoryId: 'C999' }),
      ],
    })
    assert.equal(state.since, T.t2)
    assert.equal(state.ruleId, 'P4')
    assert.equal(state.decision, 'HUMAN_REVIEW')
    assert.equal(state.confidence, 0.72)
    assert.equal(state.categoryId, 'C018')
  })

  it('a resolved case is not cleared by its status - only by the ordering', () => {
    // Status is not an input here at all, which is the guarantee: nothing in
    // this module can clear a demand because a case happens to read resolved.
    const resolvedThenFlagged = deriveReviewState({
      auditRecords: [demand(T.t3)],
      timeline: [officer(T.t1, 'Status changed to Resolved')],
    })
    assert.equal(resolvedThenFlagged.pending, true, 'a demand raised after resolution stands')
  })
})

describe('reviewState: ambiguity resolves towards pending', () => {
  const bad = ['', '   ', 'not a date', 'yesterday', null, undefined, 0, 12345, {}, []]

  it('a demand with an unusable timestamp stays pending, even with a later officer action', () => {
    for (const at of bad) {
      const state = deriveReviewState({
        auditRecords: [{ ...demand(T.t1), at }],
        timeline: [officer(T.t3)],
      })
      assert.equal(state.pending, true, `demand at ${JSON.stringify(at)} must stay pending`)
      assert.equal(state.ambiguous, true)
    }
  })

  it('an officer action with an unusable timestamp cannot discharge anything', () => {
    for (const at of bad) {
      const state = deriveReviewState({
        auditRecords: [demand(T.t1)],
        timeline: [{ at, actor: 'Officer', action: 'x', type: 'human' }],
      })
      assert.equal(state.pending, true, `officer at ${JSON.stringify(at)} must not discharge`)
      assert.equal(state.ambiguous, true)
    }
  })

  it('one unreadable officer action makes a readable later one inconclusive', () => {
    // Conservative on purpose: part of the history is unreadable, so the
    // ordering as a whole is not trustworthy.
    const state = deriveReviewState({
      auditRecords: [demand(T.t1)],
      timeline: [{ at: 'garbage', actor: 'Officer', action: 'x', type: 'human' }, officer(T.t3)],
    })
    assert.equal(state.pending, true)
    assert.equal(state.ambiguous, true)
  })

  it('an unreadable timestamp is never treated as the epoch', () => {
    // Date.parse('') is NaN, but Number('') is 0. Treating it as 0 would date
    // a demand to 1970 and make any officer action look later.
    const state = deriveReviewState({
      auditRecords: [{ ...demand(T.t1), at: '' }],
      timeline: [officer(T.t3)],
    })
    assert.equal(state.pending, true)
    assert.equal(state.since, null, 'no timestamp is invented for an unreadable demand')
  })

  it('clean history is never marked ambiguous', () => {
    assert.equal(deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [officer(T.t2)] }).ambiguous, false)
    assert.equal(deriveReviewState({ auditRecords: [demand(T.t1)] }).ambiguous, false)
  })

  it('a date-only demand timestamp is still ordered, not rejected', () => {
    // D5 is a policy rule about SLA assessment, enforced in escalationClock.
    // Date.parse accepts a date-only string, so it is usable for ordering
    // here; this pins the behaviour rather than silently assuming it.
    const state = deriveReviewState({
      auditRecords: [{ ...demand('2026-12-01') }],
      timeline: [officer('2026-12-02T00:00:00.000Z')],
    })
    assert.equal(state.ambiguous, false)
    assert.equal(state.pending, false)
  })
})

describe('reviewState: the returned shape', () => {
  it('exposes exactly the documented keys', () => {
    const state = deriveReviewState({ auditRecords: [demand(T.t1)], timeline: [officer(T.t0)] })
    assert.deepEqual(Object.keys(state).sort(), [
      'action', 'ambiguous', 'anonymiseIdentity', 'categoryId', 'confidence',
      'decision', 'lastOfficerActionAt', 'pending', 'ruleId', 'since',
    ])
  })

  it('is frozen, so a caller cannot edit a derived verdict', () => {
    assert.ok(Object.isFrozen(deriveReviewState({ auditRecords: [demand(T.t1)] })))
  })

  it('carries no complainant data', () => {
    const state = deriveReviewState({
      auditRecords: [demand(T.t1)],
      timeline: [officer(T.t0)],
    })
    const serialised = JSON.stringify(state)
    for (const key of ['citizen', 'email', 'phone', 'location', 'description', 'title']) {
      assert.ok(!serialised.includes(key), `${key} must not appear in a review verdict`)
    }
  })

  it('reports anonymiseIdentity from the outstanding demand, both encodings', () => {
    assert.equal(
      deriveReviewState({ auditRecords: [demand(T.t1, { anonymiseIdentity: true })] }).anonymiseIdentity,
      true,
    )
    assert.equal(
      deriveReviewState({ auditRecords: [{ at: T.t1, requires_human_review: 1, anonymise_identity: 1 }] }).anonymiseIdentity,
      true,
    )
    assert.equal(deriveReviewState({ auditRecords: [demand(T.t1)] }).anonymiseIdentity, false)
  })

  it('confidence is passed through on the 0-1 audit scale, never rescaled', () => {
    assert.equal(deriveReviewState({ auditRecords: [demand(T.t1, { confidence: 0.94 })] }).confidence, 0.94)
  })

  it('an unusable confidence stays null rather than being defaulted', () => {
    assert.equal(deriveReviewState({ auditRecords: [demand(T.t1, { confidence: null })] }).confidence, null)
  })

  it('SAFETY: a sensitive ALLOW case with a demand is still represented as pending', () => {
    // gate.js: ALLOW + requiresHumanReview true is the normal outcome for an
    // assistive action on a sensitive case. It must appear in the queue.
    const state = deriveReviewState({
      auditRecords: [demand(T.t1, { decision: 'ALLOW', ruleId: 'A1' })],
    })
    assert.equal(state.pending, true)
    assert.equal(state.decision, 'ALLOW')
  })
})
