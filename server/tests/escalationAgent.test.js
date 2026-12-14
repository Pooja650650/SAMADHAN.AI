import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Direct unit tests for the legacy escalation helpers.
//
// agents/escalation.js is pure: no imports, no database, no network, and the
// clock is always injected. Nothing here needs a fixture.
//
// WHAT IS AND IS NOT AUTHORITATIVE
//
//   slaState()             LIVE, but only for DISPLAY - analytics.js:36 reads
//                          `overdue` for the dashboard counter.
//   needsEscalation()      DEAD. pipeline.js states it explicitly: eligibility
//                          comes from assessGrievance().shouldEscalate, the
//                          Step 9D dual clock. These tests pin the legacy
//                          predicate's behaviour so that removing it later is
//                          a deliberate act, NOT because it governs anything.
//   buildEscalationEvent() LIVE, for the timeline entry.
//
// D5 (a date-only timestamp is NOT_ASSESSABLE) is a POLICY decision enforced
// in policy/escalationClock.js. This legacy module predates it and does plain
// Date arithmetic. The tests below record what this module actually does and
// say where the policy rule really lives; they do not restate D5 here.
//
// D3 is checked directly: the escalation event must never carry a status.
// ---------------------------------------------------------------------------

import { buildEscalationEvent, needsEscalation, slaState } from '../src/agents/escalation.js'

const HOUR = 3_600_000

// A case created at a fixed instant with a dueAt a given number of hours later.
const CREATED = Date.parse('2026-12-01T00:00:00.000Z')
const at = (hoursFromCreation) => CREATED + hoursFromCreation * HOUR

const grievance = (over = {}) => ({
  id: 'GRV-2026-1001',
  status: 'open',
  priority: 'high',
  createdAt: new Date(CREATED).toISOString(),
  dueAt: new Date(at(24)).toISOString(),
  ...over,
})

describe('escalation: slaState - normal clocks', () => {
  it('reports a fresh case as not overdue with the full window left', () => {
    const state = slaState(grievance(), CREATED)
    assert.equal(state.overdue, false)
    assert.equal(state.remainingMs, 24 * HOUR)
    assert.equal(state.remainingHours, 24)
    assert.equal(state.usedPercent, 0)
  })

  it('reports the halfway point', () => {
    const state = slaState(grievance(), at(12))
    assert.equal(state.overdue, false)
    assert.equal(state.remainingHours, 12)
    assert.equal(state.usedPercent, 50)
  })

  it('reports a case approaching its deadline', () => {
    const state = slaState(grievance(), at(20))
    assert.equal(state.overdue, false)
    assert.equal(state.usedPercent, 83)
    assert.equal(state.remainingHours, 4)
  })

  it('reports an overdue case with a negative remainder', () => {
    const state = slaState(grievance(), at(30))
    assert.equal(state.overdue, true)
    assert.equal(state.remainingMs, -6 * HOUR)
    assert.equal(state.remainingHours, -6)
    assert.equal(state.usedPercent, 100)
  })

  it('rounds remainingHours to one decimal place', () => {
    const state = slaState(grievance(), at(23.75))
    assert.equal(state.remainingHours, 0.3) // 0.25h -> 0.3
  })

  it('returns integer percentages', () => {
    for (const h of [1, 7, 13, 19, 23]) {
      assert.ok(Number.isInteger(slaState(grievance(), at(h)).usedPercent), `${h}h`)
    }
  })
})

describe('escalation: slaState - boundaries', () => {
  it('exactly at the deadline is NOT overdue (strict < 0)', () => {
    const state = slaState(grievance(), at(24))
    assert.equal(state.remainingMs, 0)
    assert.equal(state.overdue, false)
    assert.equal(state.usedPercent, 100)
  })

  it('one millisecond past the deadline is overdue', () => {
    const state = slaState(grievance(), at(24) + 1)
    assert.equal(state.overdue, true)
  })

  it('clamps usedPercent at 100 however far past the deadline', () => {
    assert.equal(slaState(grievance(), at(1000)).usedPercent, 100)
  })

  it('clamps usedPercent at 0 for a clock before creation', () => {
    const state = slaState(grievance(), at(-50))
    assert.equal(state.usedPercent, 0)
    assert.equal(state.overdue, false)
  })

  it('survives dueAt equal to createdAt without dividing by zero', () => {
    // totalMs is floored at 1ms by Math.max(1, ...).
    const zero = grievance({ dueAt: new Date(CREATED).toISOString() })
    const state = slaState(zero, CREATED)
    assert.equal(state.usedPercent, 0)
    assert.equal(state.overdue, false)
    assert.equal(slaState(zero, CREATED + 1).overdue, true)
  })

  it('handles a dueAt BEFORE createdAt without throwing', () => {
    const inverted = grievance({ dueAt: new Date(at(-5)).toISOString() })
    const state = slaState(inverted, CREATED)
    assert.equal(state.overdue, true)
    assert.ok(Number.isFinite(state.usedPercent))
  })
})

describe('escalation: slaState - unusable timestamps', () => {
  // Measured behaviour, not assumed. There are three distinct groups, and
  // they differ because `overdue` depends ONLY on dueAt while `usedPercent`
  // needs both ends of the window.

  // --- group 1: dueAt cannot be read at all -------------------------------
  // The whole calculation collapses to NaN and `overdue` is false. This is
  // the fail-safe direction: analytics.js:36 turns `overdue` into a dashboard
  // counter, and an invented breach is a false accusation against an officer.
  const unreadableDueAt = [
    ['missing dueAt', { dueAt: undefined }],
    ['empty dueAt', { dueAt: '' }],
    ['unparseable dueAt', { dueAt: 'not a date' }],
  ]

  for (const [label, over] of unreadableDueAt) {
    it(`${label}: fails safe with overdue false`, () => {
      assert.equal(slaState(grievance(over), at(100)).overdue, false,
        'an unreadable deadline must never claim a breach')
    })

    it(`${label}: numeric fields are NaN rather than a fabricated number`, () => {
      const state = slaState(grievance(over), at(100))
      assert.ok(Number.isNaN(state.remainingMs))
      assert.ok(Number.isNaN(state.remainingHours))
      assert.ok(Number.isNaN(state.usedPercent))
    })

    it(`${label}: never throws`, () => {
      assert.doesNotThrow(() => slaState(grievance(over), at(100)))
    })
  }

  // --- group 2: dueAt null -------------------------------------------------
  it('a null dueAt is read as the Unix epoch, so the case looks massively overdue', () => {
    // JavaScript quirk, not a decision: new Date(null).getTime() === 0, so the
    // deadline becomes 1970-01-01 rather than "unknown". This is the one
    // unusable value that does NOT fail safe.
    //
    // UNREACHABLE in production: due_at is `TEXT NOT NULL` (db.js:56), so a
    // persisted row cannot carry null, and every writer computes a real ISO
    // string. Pinned so the difference from the undefined case is deliberate.
    assert.equal(new Date(null).getTime(), 0)
    const state = slaState(grievance({ dueAt: null }), at(100))
    assert.equal(state.overdue, true)
    assert.equal(state.usedPercent, 100)
    assert.equal(Number.isNaN(state.remainingMs), false)
  })

  // --- group 3: createdAt cannot be read -----------------------------------
  // The deadline is still readable, so `overdue`, `remainingMs` and
  // `remainingHours` stay CORRECT; only the elapsed-fraction is unknown.
  // Degrading the percentage alone is the right outcome.
  for (const [label, over] of [
    ['missing createdAt', { createdAt: undefined }],
    ['unparseable createdAt', { createdAt: 'whenever' }],
  ]) {
    it(`${label}: the deadline still decides overdue correctly`, () => {
      const state = slaState(grievance(over), at(100))
      assert.equal(state.overdue, true, 'dueAt alone is enough to know the case is late')
      assert.equal(state.remainingHours, -76)
      assert.equal(slaState(grievance(over), at(1)).overdue, false, 'and not late before the deadline')
    })

    it(`${label}: only usedPercent degrades to NaN`, () => {
      const state = slaState(grievance(over), at(100))
      assert.ok(Number.isNaN(state.usedPercent))
      assert.equal(Number.isNaN(state.remainingMs), false)
    })

    it(`${label}: never throws`, () => {
      assert.doesNotThrow(() => slaState(grievance(over), at(100)))
    })
  }

  it('a date-only dueAt is parsed as UTC midnight, not rejected here', () => {
    // Plain Date arithmetic: '2026-12-02' parses to 2026-12-02T00:00:00Z.
    // This module therefore produces a real number for a date-only value.
    // Treating date-only as NOT_ASSESSABLE is decision D5 and is enforced in
    // policy/escalationClock.js, not here. Pinned so the difference between
    // the legacy display helper and the policy clock stays visible.
    const dateOnly = grievance({
      createdAt: '2026-12-01',
      dueAt: '2026-12-02',
    })
    const state = slaState(dateOnly, Date.parse('2026-12-01T12:00:00.000Z'))
    assert.equal(Number.isNaN(state.usedPercent), false)
    assert.equal(state.usedPercent, 50)
    assert.equal(state.overdue, false)
  })
})

describe('escalation: needsEscalation (legacy predicate, no production caller)', () => {
  it('is idempotent: an already-escalated case is never re-escalated', () => {
    assert.equal(needsEscalation(grievance({ status: 'escalated' }), at(1000)), false)
  })

  it('a resolved case is never escalated', () => {
    assert.equal(needsEscalation(grievance({ status: 'resolved' }), at(1000)), false)
  })

  it('an overdue open case is escalated at any priority', () => {
    for (const priority of ['critical', 'high', 'medium', 'low']) {
      assert.equal(needsEscalation(grievance({ priority }), at(25)), true, priority)
    }
  })

  it('escalates a high-risk case early, at exactly 80 percent', () => {
    const early = grievance({ dueAt: new Date(at(10)).toISOString() })
    assert.equal(slaState(early, at(8)).usedPercent, 80)
    assert.equal(needsEscalation({ ...early, priority: 'critical' }, at(8)), true)
    assert.equal(needsEscalation({ ...early, priority: 'high' }, at(8)), true)
  })

  it('does not escalate a high-risk case just below 80 percent', () => {
    const early = grievance({ dueAt: new Date(at(10)).toISOString() })
    assert.equal(slaState(early, at(7.9)).usedPercent, 79)
    assert.equal(needsEscalation({ ...early, priority: 'critical' }, at(7.9)), false)
  })

  it('does not escalate medium or low priority before the deadline', () => {
    const early = grievance({ dueAt: new Date(at(10)).toISOString() })
    assert.equal(needsEscalation({ ...early, priority: 'medium' }, at(9)), false)
    assert.equal(needsEscalation({ ...early, priority: 'low' }, at(9)), false)
    assert.equal(needsEscalation({ ...early, priority: undefined }, at(9)), false)
  })

  it('an unreadable clock never triggers escalation', () => {
    // NaN >= 80 is false and NaN < 0 is false, so both arms decline.
    assert.equal(needsEscalation(grievance({ dueAt: 'not a date' }), at(1000)), false)
    assert.equal(needsEscalation(grievance({ dueAt: undefined }), at(1000)), false)
  })

  it('returns a real boolean, never a truthy value', () => {
    for (const now of [CREATED, at(8), at(25), at(1000)]) {
      assert.equal(typeof needsEscalation(grievance(), now), 'boolean')
    }
  })
})

describe('escalation: buildEscalationEvent', () => {
  it('is an AI timeline event attributed to the Escalation Agent', () => {
    const event = buildEscalationEvent(grievance(), at(25))
    assert.deepEqual(Object.keys(event).sort(), ['action', 'actor', 'at', 'note', 'type'])
    assert.equal(event.actor, 'Escalation Agent')
    assert.equal(event.type, 'ai')
    assert.equal(event.action, 'Escalated to ward officer')
    assert.equal(event.at, new Date(at(25)).toISOString())
  })

  it('explains an overdue case in hours', () => {
    const event = buildEscalationEvent(grievance(), at(30))
    assert.match(event.note, /SLA exceeded by 6 hours\./)
  })

  it('explains a pre-deadline case as a percentage and a priority', () => {
    const early = grievance({ dueAt: new Date(at(10)).toISOString(), priority: 'critical' })
    const event = buildEscalationEvent(early, at(9))
    assert.match(event.note, /90% of the SLA window is used/)
    assert.match(event.note, /critical priority case/)
  })

  it('SAFETY: the note preserves the exact reference number', () => {
    for (const id of ['GRV-2026-1001', 'GRV-2025-0007', 'GRV-2026-9999']) {
      const event = buildEscalationEvent(grievance({ id }), at(25))
      assert.ok(event.note.includes(id), id)
    }
  })

  it('SAFETY: D3 - the event carries no status and never closes the case', () => {
    const event = buildEscalationEvent(grievance(), at(25))
    assert.equal(event.status, undefined, 'escalation is a timeline event, not a status change')
    assert.ok(!/resolv|closed|reject/i.test(event.action))
    assert.ok(!/resolv|closed|reject/i.test(event.note))
  })

  it('SAFETY: it requests human review rather than acting', () => {
    const event = buildEscalationEvent(grievance(), at(25))
    assert.match(event.note, /Human review requested/)
  })

  it('every field is a bindable string', () => {
    const event = buildEscalationEvent(grievance(), at(25))
    for (const [key, value] of Object.entries(event)) {
      assert.equal(typeof value, 'string', key)
    }
  })

  it('still produces a usable event when the clock is unreadable', () => {
    // NaN renders as "NaN" in the note rather than throwing. Ugly, but the
    // event is still well formed and still only requests review.
    const event = buildEscalationEvent(grievance({ dueAt: 'not a date' }), at(25))
    assert.equal(event.actor, 'Escalation Agent')
    assert.equal(typeof event.note, 'string')
    assert.ok(event.note.includes('GRV-2026-1001'))
  })
})
