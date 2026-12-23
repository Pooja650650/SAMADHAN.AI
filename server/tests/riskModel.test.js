import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MIN_SAMPLE,
  RECURRENCE_CHRONIC,
  RECURRENCE_ELEVATED,
  RISK_LEVELS,
  RISK_REASONS,
  assessCaseBreachRisk,
  assessDepartmentDelay,
  assessRecurrence,
  durationDays,
  rankBottlenecks,
} from '../src/policy/riskModel.js'

// ---------------------------------------------------------------------------
// M3-T2: predictive risk, and the things it refuses to say.
//
// PURE SUITE - no database, no network, no clock. `now` is injected
// everywhere, so none of these tests can pass or fail because of the date.
//
// The behaviour under test is mostly REFUSAL. This module's value is not that
// it produces a level; anything can produce a level. It is that it declines
// to produce one from three data points, from an unreadable clock, or from a
// question that was never asked - and that it never emits a probability,
// because a probability from arithmetic over a demo dataset would be exactly
// the fabricated confidence policy/confidence.js exists to prevent.
// ---------------------------------------------------------------------------

const dept = (over = {}) => ({
  departmentId: 'D002',
  resolvedCount: 40,
  medianDays: 2,
  p90Days: 3,
  slaDays: 5,
  breachedCount: 0,
  ...over,
})

// ===========================================================================
// 1. the data floor
// ===========================================================================

describe('M3-T2: a small sample produces no answer at all', () => {
  it('below the floor the level is INSUFFICIENT_DATA, not LOW', () => {
    for (let n = 0; n < MIN_SAMPLE; n += 1) {
      const result = assessDepartmentDelay(dept({ resolvedCount: n }))
      assert.equal(result.level, 'INSUFFICIENT_DATA', `${n} cases must not produce a level`)
      assert.equal(result.reason, RISK_REASONS.NOT_ENOUGH_HISTORY)
    }
    assert.equal(assessDepartmentDelay(dept({ resolvedCount: MIN_SAMPLE })).level, 'LOW')
  })

  it('a slow department with too little history is still unanswered', () => {
    // The tempting bug: let a bad-looking median through because it is bad.
    const result = assessDepartmentDelay(
      dept({ resolvedCount: 2, medianDays: 40, p90Days: 60, slaDays: 1 }),
    )
    assert.equal(result.level, 'INSUFFICIENT_DATA')
  })

  it('no SLA means no comparison, whatever the sample size', () => {
    assert.equal(assessDepartmentDelay(dept({ slaDays: null, resolvedCount: 500 })).level, 'INSUFFICIENT_DATA')
    assert.equal(assessDepartmentDelay(dept({ slaDays: 0 })).level, 'INSUFFICIENT_DATA')
    assert.equal(assessDepartmentDelay(dept({ slaDays: -3 })).level, 'INSUFFICIENT_DATA')
  })

  it('INSUFFICIENT_DATA is a first-class level, not an absence', () => {
    assert.ok(RISK_LEVELS.includes('INSUFFICIENT_DATA'))
    assert.equal(RISK_LEVELS[0], 'INSUFFICIENT_DATA', 'it is not ordered as a low risk')
  })
})

// ===========================================================================
// 2. the comparison itself
// ===========================================================================

describe('M3-T2: the level follows the median and the tail', () => {
  it('a median over the SLA is HIGH', () => {
    const r = assessDepartmentDelay(dept({ medianDays: 9, p90Days: 12, slaDays: 3 }))
    assert.equal(r.level, 'HIGH')
    assert.equal(r.reason, RISK_REASONS.DEPARTMENT_MEDIAN_OVER_SLA)
  })

  it('a good median with a bad tail is ELEVATED, not LOW', () => {
    const r = assessDepartmentDelay(dept({ medianDays: 2, p90Days: 9, slaDays: 3 }))
    assert.equal(r.level, 'ELEVATED')
    assert.equal(r.reason, RISK_REASONS.DEPARTMENT_TAIL_OVER_SLA)
  })

  it('exactly at the SLA is not over it', () => {
    const r = assessDepartmentDelay(dept({ medianDays: 3, p90Days: 3, slaDays: 3 }))
    assert.equal(r.level, 'LOW', 'finishing on the deadline is meeting it')
  })

  it('THE EVIDENCE TRAVELS WITH THE ANSWER', () => {
    const r = assessDepartmentDelay(dept({ resolvedCount: 40, medianDays: 9, p90Days: 12, slaDays: 3, breachedCount: 30 }))
    assert.equal(r.sampleSize, 40)
    assert.equal(r.medianDays, 9)
    assert.equal(r.p90Days, 12)
    assert.equal(r.slaDays, 3)
    assert.equal(r.breachRate, 0.75, 'a share of the sample that was counted')
  })

  it('a breach rate is reported only when breaches were counted', () => {
    assert.equal(assessDepartmentDelay(dept({ breachedCount: null })).breachRate, null)
    assert.equal(assessDepartmentDelay(dept({ breachedCount: undefined })).breachRate, null)
  })
})

// ===========================================================================
// 3. the per-case question
// ===========================================================================

describe('M3-T2: one case, and whether to look at it now', () => {
  const grievance = { createdAt: '2026-01-01T00:00:00.000Z', dueAt: '2026-01-03T00:00:00.000Z' }
  const halfway = Date.parse('2026-01-02T00:00:00.000Z')
  const slow = assessDepartmentDelay(dept({ medianDays: 9, p90Days: 12, slaDays: 3 }))
  const fast = assessDepartmentDelay(dept({ medianDays: 1, p90Days: 2, slaDays: 5 }))
  const unknown = assessDepartmentDelay(dept({ resolvedCount: 1 }))

  it('THE PROACTIVE CASE: not yet due, but this department does not finish in time', () => {
    const r = assessCaseBreachRisk(grievance, slow, { now: halfway })
    assert.equal(r.level, 'HIGH')
    assert.equal(r.reason, RISK_REASONS.DEPARTMENT_MEDIAN_OVER_SLA)
    assert.ok(r.hoursRemaining > 0, 'the deadline has NOT passed - that is the point')
  })

  it('the same clock in a department that copes is LOW', () => {
    assert.equal(assessCaseBreachRisk(grievance, fast, { now: halfway }).level, 'LOW')
  })

  it('an already-overdue case is HIGH, and reported as a fact not a forecast', () => {
    const r = assessCaseBreachRisk(grievance, fast, { now: Date.parse('2026-01-04T00:00:00.000Z') })
    assert.equal(r.level, 'HIGH')
    assert.equal(r.reason, RISK_REASONS.ALREADY_OVERDUE)
    assert.ok(r.hoursRemaining < 0)
  })

  it('AN UNREADABLE CLOCK IS NOT RISK, in either direction', () => {
    for (const bad of [
      { createdAt: 'yesterday', dueAt: '2026-01-03T00:00:00.000Z' },
      { createdAt: '2026-01-01T00:00:00.000Z', dueAt: 'soon' },
      { createdAt: '2026-01-03T00:00:00.000Z', dueAt: '2026-01-01T00:00:00.000Z' },
      {},
    ]) {
      const r = assessCaseBreachRisk(bad, slow, { now: halfway })
      assert.equal(r.level, 'INSUFFICIENT_DATA', JSON.stringify(bad))
      assert.equal(r.reason, RISK_REASONS.CLOCK_UNREADABLE)
    }
  })

  it('with no department history, history is reported as adding nothing', () => {
    const r = assessCaseBreachRisk(grievance, unknown, { now: halfway })
    assert.equal(r.level, 'INSUFFICIENT_DATA')
    assert.equal(r.reason, RISK_REASONS.NOT_ENOUGH_HISTORY)
    assert.equal(r.elapsedFraction, 0.5, 'the clock is still reported, it is just not a verdict')
  })
})

// ===========================================================================
// 4. recurrence
// ===========================================================================

describe('M3-T2: recurrence counts repeats, and knows when it counted nothing', () => {
  it('an unavailable count is NOT zero repeats', () => {
    const r = assessRecurrence({ count: null })
    assert.equal(r.level, 'INSUFFICIENT_DATA')
    assert.notEqual(r.level, 'LOW', '"we could not ask" must not read as "no repeats"')
  })

  it('the thresholds are the published ones', () => {
    assert.equal(assessRecurrence({ count: RECURRENCE_ELEVATED - 1 }).level, 'LOW')
    assert.equal(assessRecurrence({ count: RECURRENCE_ELEVATED }).level, 'ELEVATED')
    assert.equal(assessRecurrence({ count: RECURRENCE_CHRONIC }).level, 'HIGH')
  })

  it('zero repeats is a real LOW, not an absence', () => {
    const r = assessRecurrence({ count: 0 })
    assert.equal(r.level, 'LOW')
    assert.equal(r.reason, RISK_REASONS.NO_RECENT_REPEATS)
  })

  it('the window and thresholds travel with the answer', () => {
    const r = assessRecurrence({ count: 4, windowDays: 30, categoryId: 'C003', locationKey: 'nanded' })
    assert.equal(r.windowDays, 30)
    assert.equal(r.elevatedAt, RECURRENCE_ELEVATED)
    assert.equal(r.chronicAt, RECURRENCE_CHRONIC)
    assert.equal(r.categoryId, 'C003')
  })
})

// ===========================================================================
// 5. ranking, and the honesty of the output as a whole
// ===========================================================================

describe('M3-T2: ranking never hides a department it could not judge', () => {
  it('unknown departments are returned separately, not dropped and not ranked last', () => {
    const entries = [
      assessDepartmentDelay(dept({ departmentId: 'D001', medianDays: 1, p90Days: 2, slaDays: 5 })),
      assessDepartmentDelay(dept({ departmentId: 'D002', medianDays: 9, p90Days: 12, slaDays: 3 })),
      assessDepartmentDelay(dept({ departmentId: 'D009', resolvedCount: 1 })),
    ]
    const { ranked, unknown } = rankBottlenecks(entries)
    assert.deepEqual(ranked.map((d) => d.departmentId), ['D002', 'D001'])
    assert.deepEqual(unknown.map((d) => d.departmentId), ['D009'])
    assert.equal(ranked.length + unknown.length, entries.length, 'nothing is lost')
  })

  it('worse overruns rank above smaller ones at the same level', () => {
    const a = assessDepartmentDelay(dept({ departmentId: 'DA', medianDays: 4, p90Days: 5, slaDays: 3 }))
    const b = assessDepartmentDelay(dept({ departmentId: 'DB', medianDays: 20, p90Days: 25, slaDays: 3 }))
    assert.deepEqual(rankBottlenecks([a, b]).ranked.map((d) => d.departmentId), ['DB', 'DA'])
  })

  it('NO OUTPUT ANYWHERE LOOKS LIKE A PREDICTION', () => {
    const everything = JSON.stringify([
      assessDepartmentDelay(dept({ medianDays: 9, p90Days: 12, slaDays: 3, breachedCount: 30 })),
      assessCaseBreachRisk(
        { createdAt: '2026-01-01T00:00:00.000Z', dueAt: '2026-01-03T00:00:00.000Z' },
        assessDepartmentDelay(dept({ medianDays: 9, p90Days: 12, slaDays: 3 })),
        { now: Date.parse('2026-01-02T00:00:00.000Z') },
      ),
      assessRecurrence({ count: 7 }),
    ])
    for (const word of ['probability', 'likelihood', 'predicted', 'forecast', 'score']) {
      assert.ok(!everything.toLowerCase().includes(word), `output must not speak of ${word}`)
    }
  })

  it('every result is frozen, so a caller cannot upgrade its own risk', () => {
    const r = assessDepartmentDelay(dept())
    assert.ok(Object.isFrozen(r))
    assert.throws(() => {
      'use strict'
      r.level = 'HIGH'
    })
  })
})

describe('M3-T2: durationDays', () => {
  it('counts whole days between two dates', () => {
    assert.equal(durationDays('2026-01-01', '2026-01-04'), 3)
  })
  it('refuses a reversed or unreadable pair rather than returning a negative', () => {
    assert.equal(durationDays('2026-01-04', '2026-01-01'), null)
    assert.equal(durationDays('nope', '2026-01-01'), null)
    assert.equal(durationDays(null, undefined), null)
  })
})
