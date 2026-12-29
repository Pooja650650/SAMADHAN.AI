import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import { CATEGORY_MASTER_SCHEMA, applySchema } from '../src/data/schema.js'
import { PRIORITY_VALUES, SLA_BY_PRIORITY } from '../src/constants.js'
import { PRIORITIES, isKnownPriority, normalisePriority } from '../src/policy/priority.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const categoryRows = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(path.join(PROJECT_ROOT, 'grievance_category_master.csv'), {
    requiredColumns: CATEGORY_MASTER_SCHEMA.required,
  }).rows,
)

const ok = (raw, expected) => {
  const r = normalisePriority(raw)
  assert.equal(r.recognised, true, `${String(raw)} should be recognised`)
  assert.equal(r.value, expected)
}
const no = (raw) => {
  const r = normalisePriority(raw)
  assert.equal(r.recognised, false, `${String(raw)} should be unrecognised`)
  assert.equal(r.value, null)
}

describe('priority: official uppercase values', () => {
  it('accepts every distinct default_priority in the real master', () => {
    const official = [...new Set(categoryRows.map((row) => row.default_priority))].sort()
    assert.deepEqual(official, ['CRITICAL', 'HIGH', 'LOW', 'MEDIUM'])
    for (const value of official) ok(value, value.toLowerCase())
  })

  it('maps every one of the 30 master rows to a known application priority', () => {
    for (const row of categoryRows) {
      const r = normalisePriority(row.default_priority)
      assert.equal(r.recognised, true, row.category_id)
      assert.ok(PRIORITY_VALUES.includes(r.value), row.category_id)
    }
  })

  it('closes the H-2 gap: an official value now reaches the real SLA table', () => {
    // Direct use of the official value misses the table entirely.
    assert.equal(SLA_BY_PRIORITY.CRITICAL, undefined)
    // Normalised, it resolves to the 12-hour clock rather than the 48-hour default.
    assert.equal(SLA_BY_PRIORITY[normalisePriority('CRITICAL').value], 12)
    assert.equal(SLA_BY_PRIORITY[normalisePriority('HIGH').value], 24)
    assert.equal(SLA_BY_PRIORITY[normalisePriority('MEDIUM').value], 48)
    assert.equal(SLA_BY_PRIORITY[normalisePriority('LOW').value], 72)
  })
})

describe('priority: application lowercase values', () => {
  it('accepts every PRIORITY_VALUES member unchanged', () => {
    for (const value of PRIORITY_VALUES) ok(value, value)
  })

  it('exposes the same four priorities as the application', () => {
    assert.deepEqual([...PRIORITIES].sort(), [...PRIORITY_VALUES].sort())
  })
})

describe('priority: case and whitespace', () => {
  it('is case-insensitive', () => {
    for (const raw of ['Critical', 'CrItIcAl', 'HIGH', 'High', 'mEdIuM', 'LOW']) {
      ok(raw, raw.toLowerCase())
    }
  })

  it('trims surrounding whitespace', () => {
    ok('  high  ', 'high')
    ok('\tlow\n', 'low')
    ok(' CRITICAL ', 'critical')
  })

  it('does not accept internal whitespace or partial words', () => {
    for (const raw of ['hi gh', 'crit', 'criticall', 'high priority', 'very high']) no(raw)
  })
})

describe('priority: unrecognised values', () => {
  it('refuses unknown words without guessing', () => {
    for (const raw of ['urgent', 'normal', 'p1', 'severe', 'none', 'medium-high', '']) no(raw)
  })

  it('refuses non-strings', () => {
    for (const raw of [null, undefined, 0, 1, NaN, true, false, {}, [], ['high'], 1n, Symbol('x')]) {
      no(raw)
    }
  })

  it('refuses inherited property names', () => {
    for (const raw of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) no(raw)
  })

  it('refuses hostile strings', () => {
    for (const raw of [
      '<script>alert(1)</script>',
      "'; DROP TABLE grievances;--",
      'high\u0000',
      'high\r\nlow',
      'A'.repeat(10_000),
    ]) {
      no(raw)
    }
  })

  it('never defaults to medium', () => {
    for (const raw of [null, undefined, '', 'unknown', 42]) {
      assert.notEqual(normalisePriority(raw).value, 'medium', String(raw))
    }
  })
})

describe('priority: contract', () => {
  const samples = ['critical', 'CRITICAL', ' high ', 'urgent', '', null, undefined, 42, {},
    'constructor', true]

  it('always returns exactly two keys', () => {
    for (const raw of samples) {
      assert.deepEqual(Object.keys(normalisePriority(raw)).sort(), ['recognised', 'value'])
    }
  })

  it('always returns a frozen result', () => {
    for (const raw of samples) assert.equal(Object.isFrozen(normalisePriority(raw)), true)
  })

  it('keeps value and recognised consistent', () => {
    for (const raw of samples) {
      const r = normalisePriority(raw)
      if (r.recognised) assert.ok(PRIORITIES.includes(r.value))
      else assert.equal(r.value, null)
    }
  })

  it('is deterministic', () => {
    for (const raw of samples) {
      assert.deepEqual({ ...normalisePriority(raw) }, { ...normalisePriority(raw) })
    }
  })

  it('isKnownPriority agrees with normalisePriority', () => {
    for (const raw of samples) assert.equal(isKnownPriority(raw), normalisePriority(raw).recognised)
  })

  it('does not mutate the shared constants', () => {
    for (const raw of samples) normalisePriority(raw)
    assert.deepEqual(SLA_BY_PRIORITY, { critical: 12, high: 24, medium: 48, low: 72 })
    assert.deepEqual(PRIORITY_VALUES, ['critical', 'high', 'medium', 'low'])
    assert.equal(Object.isFrozen(PRIORITIES), true)
  })
})
