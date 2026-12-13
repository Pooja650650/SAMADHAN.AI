import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AMBIGUOUS_UPPER_BOUND,
  CONFIDENCE_SCALES,
  MAX_CONFIDENCE,
  MIN_CONFIDENCE,
  isUsableConfidence,
  normaliseConfidence,
} from '../src/policy/confidence.js'
import { evaluatePolicy } from '../src/policy/gate.js'

const accepted = (raw, expected) => {
  const result = normaliseConfidence(raw)
  assert.equal(result.rejected, false, `${String(raw)} should be accepted`)
  assert.equal(result.scale, CONFIDENCE_SCALES.PERCENT)
  assert.equal(result.value, expected)
}

const rejected = (raw) => {
  const result = normaliseConfidence(raw)
  assert.equal(result.rejected, true, `${String(raw)} should be rejected`)
  assert.equal(result.scale, CONFIDENCE_SCALES.REJECTED)
  assert.equal(result.value, null)
}

// ===========================================================================
// Accepted values
// ===========================================================================

describe('confidence: accepted values', () => {
  it('accepts whole percentages across the range', () => {
    for (const n of [2, 10, 42, 50, 84, 85, 86, 99, 100]) accepted(n, n)
  })

  it('accepts decimals, without rounding them', () => {
    accepted(84.9, 84.9)
    accepted(85.5, 85.5)
    accepted(99.999, 99.999)
    accepted(1.0001, 1.0001)
  })

  it('accepts the exact boundaries', () => {
    accepted(MIN_CONFIDENCE, 0)
    accepted(MAX_CONFIDENCE, 100)
  })

  it('accepts zero, because both candidate scales agree it means none', () => {
    accepted(0, 0)
  })

  it('normalises negative zero to a plain zero', () => {
    const result = normaliseConfidence(-0)
    assert.equal(result.rejected, false)
    assert.equal(Object.is(result.value, 0), true, 'must be +0, not -0')
    assert.equal(Object.is(result.value, -0), false)
  })

  it('accepts the first value above the ambiguous band', () => {
    accepted(1.000001, 1.000001)
  })
})

// ===========================================================================
// The ambiguous band
// ===========================================================================

describe('confidence: ambiguous 0-1 values are rejected, never converted', () => {
  it('rejects the value shown in the official log format', () => {
    rejected(0.94)
    // The dangerous conversion this module refuses to make:
    assert.notEqual(normaliseConfidence(0.94).value, 94)
  })

  it('rejects every fraction in the band', () => {
    for (const n of [0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.94, 0.99, 0.999]) rejected(n)
  })

  it('rejects exactly 1, which is 1% or 100% depending on the scale', () => {
    rejected(1)
    rejected(AMBIGUOUS_UPPER_BOUND)
  })

  it('never silently multiplies a fraction by one hundred', () => {
    for (const n of [0.5, 0.85, 0.94, 1]) {
      const result = normaliseConfidence(n)
      assert.equal(result.value, null, String(n))
      assert.notEqual(result.value, n * 100)
    }
  })

  it('draws the boundary exactly at 1', () => {
    rejected(1)
    accepted(1.0000001, 1.0000001)
  })
})

// ===========================================================================
// Rejected values
// ===========================================================================

describe('confidence: rejected values', () => {
  it('rejects missing values', () => {
    rejected(null)
    rejected(undefined)
  })

  it('rejects non-finite numbers', () => {
    rejected(NaN)
    rejected(Infinity)
    rejected(-Infinity)
    rejected(Number.NaN)
    rejected(Number.POSITIVE_INFINITY)
    rejected(Number.NEGATIVE_INFINITY)
  })

  it('rejects out-of-range numbers', () => {
    for (const n of [-0.5, -1, -85, -100, 100.0001, 101, 1000, Number.MAX_VALUE]) rejected(n)
  })

  it('rejects strings, including numeric ones', () => {
    for (const s of ['85', '0.94', '', '   ', 'high', 'NaN', 'Infinity', '100%']) rejected(s)
  })

  it('rejects booleans', () => {
    rejected(true)
    rejected(false)
  })

  it('rejects objects, arrays and functions', () => {
    for (const v of [{}, [], [85], { value: 85 }, () => 85, new Number(85), Symbol('85')]) {
      rejected(v)
    }
  })

  it('rejects BigInt, which is not a number', () => {
    rejected(85n)
  })

  it('rejects a Date, however numeric it looks', () => {
    rejected(new Date())
  })
})

// ===========================================================================
// The two llm.js bugs this module exists to prevent
// ===========================================================================

describe('confidence: no laundering into the threshold', () => {
  // llm.js line 75: Math.min(99, Math.max(50, Number(parsed.confidence) || 85))
  const legacy = (raw) => Math.min(99, Math.max(50, Number(raw) || 85))

  it('never turns an unusable value into 85', () => {
    for (const raw of [0, null, undefined, '', NaN, false, 'garbage', {}]) {
      assert.equal(normaliseConfidence(raw).value !== 85, true, String(raw))
    }
  })

  it('differs from the legacy expression exactly where the legacy one is unsafe', () => {
    // The legacy expression turns garbage into 85, the auto-resolution
    // threshold. This module returns null, which the gate treats as G6.
    for (const raw of [null, undefined, '', NaN, false]) {
      assert.equal(legacy(raw), 85, 'legacy launders to the threshold')
      assert.equal(normaliseConfidence(raw).value, null, 'this module does not')
    }
  })

  it('does not impose a floor: a low score stays low', () => {
    // The legacy expression reports 10 as 50.
    assert.equal(legacy(10), 50)
    accepted(10, 10)
    accepted(2, 2)
  })

  it('does not impose a ceiling of 99', () => {
    assert.equal(legacy(100), 99)
    accepted(100, 100)
  })

  it('treats a 0-1 fraction as unusable rather than collapsing it to the floor', () => {
    // The legacy expression turns 0.94 into 50, destroying the signal.
    assert.equal(legacy(0.94), 50)
    rejected(0.94)
  })

  it('treats a literal zero as a real reading, not as missing', () => {
    assert.equal(legacy(0), 85, 'legacy cannot tell 0 from absent')
    accepted(0, 0)
  })
})

// ===========================================================================
// Shape, purity and determinism
// ===========================================================================

describe('confidence: contract', () => {
  const samples = [0, 50, 100, 0.94, 1, -1, 101, NaN, Infinity, null, undefined, '85',
    true, false, {}, [], 85n, new Date()]

  it('always returns exactly three keys', () => {
    for (const raw of samples) {
      assert.deepEqual(Object.keys(normaliseConfidence(raw)).sort(), [
        'rejected', 'scale', 'value',
      ])
    }
  })

  it('always returns a frozen result', () => {
    for (const raw of samples) assert.equal(Object.isFrozen(normaliseConfidence(raw)), true)
  })

  it('keeps value and rejected consistent in every case', () => {
    for (const raw of samples) {
      const r = normaliseConfidence(raw)
      if (r.rejected) {
        assert.equal(r.value, null)
        assert.equal(r.scale, CONFIDENCE_SCALES.REJECTED)
      } else {
        assert.equal(typeof r.value, 'number')
        assert.ok(Number.isFinite(r.value))
        assert.equal(r.scale, CONFIDENCE_SCALES.PERCENT)
      }
    }
  })

  it('scale is always one of the two declared values', () => {
    const allowed = Object.values(CONFIDENCE_SCALES)
    for (const raw of samples) assert.ok(allowed.includes(normaliseConfidence(raw).scale))
  })

  it('an accepted value is always within the canonical range', () => {
    for (const raw of samples) {
      const r = normaliseConfidence(raw)
      if (!r.rejected) {
        assert.ok(r.value >= MIN_CONFIDENCE && r.value <= MAX_CONFIDENCE, String(raw))
      }
    }
  })

  it('is deterministic', () => {
    for (const raw of samples) {
      assert.deepEqual({ ...normaliseConfidence(raw) }, { ...normaliseConfidence(raw) })
    }
  })

  it('does not mutate its input', () => {
    const input = { value: 85 }
    const before = JSON.stringify(input)
    normaliseConfidence(input)
    assert.equal(JSON.stringify(input), before)
  })

  it('isUsableConfidence agrees with normaliseConfidence', () => {
    for (const raw of samples) {
      assert.equal(isUsableConfidence(raw), !normaliseConfidence(raw).rejected, String(raw))
    }
  })
})

// ===========================================================================
// Interaction with the Step 7 gate — no wiring, just contract compatibility
// ===========================================================================

describe('confidence: feeds the policy gate safely', () => {
  const CLEAN = Object.freeze({
    categoryId: 'C001',
    sensitive: false,
    identityHiding: false,
    autoResolutionAllowed: true,
  })
  const resolve = (confidence) =>
    evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: 'C001',
      policySource: CLEAN,
      confidence,
    })

  it('a rejected value sends automated resolution to a human (G6)', () => {
    for (const raw of [0.94, null, NaN, '85', true, 101]) {
      const normalised = normaliseConfidence(raw).value
      const result = resolve(normalised)
      assert.equal(result.decision, 'HUMAN_REVIEW', String(raw))
      assert.equal(result.ruleId, 'G6')
    }
  })

  it('an accepted high value is allowed to proceed', () => {
    const result = resolve(normaliseConfidence(95).value)
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.ruleId, 'G8')
  })

  it('an accepted low value goes to a human on its own merits (P4, not G6)', () => {
    const result = resolve(normaliseConfidence(10).value)
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'P4', 'a real low score is P4, not an invalid-value G6')
  })

  it('zero reaches the gate as a real reading and is refused by P4', () => {
    const result = resolve(normaliseConfidence(0).value)
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'P4')
  })

  it('no input can produce an ALLOW it would not have earned on the 0-100 scale', () => {
    for (const raw of [0, 0.94, 1, null, undefined, NaN, '95', true, {}, 84.9]) {
      const result = resolve(normaliseConfidence(raw).value)
      assert.notEqual(result.decision, 'ALLOW', String(raw))
    }
  })

  it('a sensitive category is still blocked whatever the confidence', () => {
    for (const raw of [100, 95, 0.94, null]) {
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId: 'C018',
        policySource: {
          categoryId: 'C018',
          sensitive: true,
          identityHiding: true,
          autoResolutionAllowed: true,
        },
        confidence: normaliseConfidence(raw).value,
      })
      assert.equal(result.decision, 'BLOCK', String(raw))
      assert.equal(result.ruleId, 'P1')
    }
  })
})
