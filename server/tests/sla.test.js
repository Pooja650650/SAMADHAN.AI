import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  applySchema,
} from '../src/data/schema.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { SLA_BY_PRIORITY } from '../src/constants.js'
import {
  HOURS_PER_SLA_DAY,
  MAX_SLA_DAYS,
  MIN_SLA_DAYS,
  SLA_SOURCES,
  SYSTEM_DEFAULT_HOURS,
  computeDueAt,
  resolveSla,
  slaDaysToHours,
} from '../src/policy/sla.js'

// ---------------------------------------------------------------------------
// Fixtures. In-memory only: the CSVs are parsed into lookup objects exactly as
// lookup.test.js does. No database is opened and nothing is loaded.
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

const categoryRows = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(file('grievance_category_master.csv'), {
    requiredColumns: CATEGORY_MASTER_SCHEMA.required,
  }).rows,
)
const departmentRows = applySchema(
  DEPARTMENT_DIRECTORY_SCHEMA,
  readCsvFile(file('department_directory.csv'), {
    requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
  }).rows,
)

const lookups = buildLookupsFromRows({ categories: categoryRows, departments: departmentRows })
const deps = { lookups }

const CREATED_AT = '2026-12-13T10:30:00.000Z'
const MS_PER_HOUR = 3_600_000

/** A minimal lookups stand-in that returns whatever slaDays a test needs. */
function fakeLookups(slaDays, extra = {}) {
  return {
    lookups: {
      getPolicyFlags: (categoryId) =>
        Object.freeze({
          categoryId,
          sensitive: false,
          identityHiding: false,
          autoResolutionAllowed: true,
          slaDays,
          defaultPriority: 'MEDIUM',
          ...extra,
        }),
    },
  }
}

const expectedDueAt = (hours, from = CREATED_AT) =>
  new Date(new Date(from).getTime() + hours * MS_PER_HOUR).toISOString()

// ===========================================================================
// Official resolution — the real category master
// ===========================================================================

describe('sla: official resolution across the real category master', () => {
  it('resolves all 30 official categories from sla_days', () => {
    const all = lookups.getAllCategories()
    assert.equal(all.length, 30)

    for (const category of all) {
      const result = resolveSla(
        { categoryId: category.category_id, createdAt: CREATED_AT },
        deps,
      )
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY, category.category_id)
      assert.equal(result.slaDays, category.sla_days, category.category_id)
      assert.equal(result.slaHours, category.sla_days * HOURS_PER_SLA_DAY)
      assert.equal(result.dueAt, expectedDueAt(category.sla_days * 24))
      assert.equal(result.warning, null)
    }
  })

  it('covers all eight distinct official sla_days values', () => {
    const distinct = [...new Set(categoryRows.map((row) => row.sla_days))].sort((a, b) => a - b)
    assert.deepEqual(distinct, [1, 2, 3, 4, 5, 7, 10, 15])

    for (const days of distinct) {
      const category = categoryRows.find((row) => row.sla_days === days)
      const result = resolveSla(
        { categoryId: category.category_id, createdAt: CREATED_AT },
        deps,
      )
      assert.equal(result.slaDays, days)
      assert.equal(result.slaHours, days * 24)
    }
  })

  it('resolves the five sensitive categories without treating them specially', () => {
    const sensitive = categoryRows.filter((row) => row.sensitive).map((row) => row.category_id)
    assert.deepEqual(sensitive, ['C010', 'C017', 'C018', 'C026', 'C030'])

    const expected = { C010: 1, C017: 1, C018: 1, C026: 1, C030: 3 }
    for (const categoryId of sensitive) {
      const result = resolveSla({ categoryId, createdAt: CREATED_AT }, deps)
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY, categoryId)
      assert.equal(result.slaDays, expected[categoryId], categoryId)
      assert.equal(result.slaHours, expected[categoryId] * 24)
    }
  })

  it('ignores priority entirely when an official SLA exists', () => {
    // C014 is 15 days / MEDIUM. A conflicting priority must not change it.
    for (const priority of ['critical', 'high', 'medium', 'low', 'nonsense', undefined]) {
      const result = resolveSla(
        { categoryId: 'C014', priority, createdAt: CREATED_AT },
        deps,
      )
      assert.equal(result.slaDays, 15, String(priority))
      assert.equal(result.slaHours, 360)
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY)
    }
  })

  it('reads only the master: a 1-day category never yields the 48-hour default', () => {
    const result = resolveSla({ categoryId: 'C018', createdAt: CREATED_AT }, deps)
    assert.equal(result.slaHours, 24)
    assert.notEqual(result.slaHours, SYSTEM_DEFAULT_HOURS)
  })
})

// ===========================================================================
// Unknown category -> unofficial priority fallback
// ===========================================================================

describe('sla: unknown category falls back to priority', () => {
  it('falls back for every one of the four existing priorities', () => {
    for (const [priority, hours] of Object.entries(SLA_BY_PRIORITY)) {
      const result = resolveSla({ categoryId: 'C999', priority, createdAt: CREATED_AT }, deps)
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK, priority)
      assert.equal(result.slaHours, hours, priority)
      assert.equal(result.slaDays, null, 'a fallback has no official day count')
      assert.equal(result.dueAt, expectedDueAt(hours))
      assert.equal(result.warning, null)
    }
  })

  it('uses the 48-hour system default for an unrecognised priority', () => {
    for (const priority of ['urgent', 'CRITICAL', 'High', '', '  ', 42, null, undefined, {}]) {
      const result = resolveSla({ categoryId: 'C999', priority, createdAt: CREATED_AT }, deps)
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_SYSTEM_DEFAULT, String(priority))
      assert.equal(result.slaHours, SYSTEM_DEFAULT_HOURS)
      assert.equal(result.slaDays, null)
    }
  })

  it('does not let an inherited property masquerade as a priority', () => {
    for (const priority of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const result = resolveSla({ categoryId: 'C999', priority, createdAt: CREATED_AT }, deps)
      assert.equal(result.slaHours, SYSTEM_DEFAULT_HOURS, priority)
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_SYSTEM_DEFAULT)
    }
  })

  it('treats a missing, empty or non-string categoryId as unknown', () => {
    for (const categoryId of [undefined, null, '', 42, {}, ['C001']]) {
      const result = resolveSla(
        { categoryId, priority: 'high', createdAt: CREATED_AT },
        deps,
      )
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK, String(categoryId))
      assert.equal(result.slaHours, 24)
    }
  })

  it('the fallback is never laxer than the official SLA for the same case', () => {
    // Per-case property, not a range comparison: the longest fallback (72 h)
    // exceeds the shortest official SLA (24 h), but for each individual
    // category its own default_priority maps to <= its own official value.
    for (const row of categoryRows) {
      const official = row.sla_days * HOURS_PER_SLA_DAY
      const viaPriority = SLA_BY_PRIORITY[row.default_priority.toLowerCase()] ?? SYSTEM_DEFAULT_HOURS
      assert.ok(
        viaPriority <= official,
        `${row.category_id}: priority clock ${viaPriority}h must not exceed official ${official}h`,
      )
    }
  })

  it('documents that the longest fallback does exceed the shortest official SLA', () => {
    const longestFallback = Math.max(...Object.values(SLA_BY_PRIORITY))
    const shortestOfficial = Math.min(...categoryRows.map((r) => r.sla_days * HOURS_PER_SLA_DAY))
    assert.equal(longestFallback, 72)
    assert.equal(shortestOfficial, 24)
    assert.ok(
      longestFallback > shortestOfficial,
      'conservatism must therefore be reasoned about per case, not per value',
    )
  })

  it('never marks a fallback as official', () => {
    const result = resolveSla({ categoryId: 'C999', priority: 'low', createdAt: CREATED_AT }, deps)
    assert.notEqual(result.source, SLA_SOURCES.OFFICIAL_CATEGORY)
    assert.match(result.source, /^UNOFFICIAL_/)
  })
})

// ===========================================================================
// Invalid official values
// ===========================================================================

describe('sla: invalid official sla_days', () => {
  const invalid = [0, -1, -365, 366, 1000, 1.5, 0.5, '5', '', null, undefined, NaN, Infinity,
    -Infinity, true, {}, []]

  it('never invents a number and always warns', () => {
    for (const slaDays of invalid) {
      // 'low' (72 h), NOT 'medium': medium is 48 h, which is also
      // SYSTEM_DEFAULT_HOURS, so a medium fixture cannot tell the priority
      // fallback branch apart from the system-default branch.
      const result = resolveSla(
        { categoryId: 'C001', priority: 'low', createdAt: CREATED_AT },
        fakeLookups(slaDays),
      )
      assert.equal(
        result.source,
        SLA_SOURCES.UNOFFICIAL_INVALID_OFFICIAL_VALUE,
        String(slaDays),
      )
      assert.equal(result.slaDays, null, 'an unusable official value must not be echoed')
      assert.equal(result.slaHours, 72, 'must take the priority branch, not the 48h default')
      assert.notEqual(result.slaHours, SYSTEM_DEFAULT_HOURS)
      assert.ok(result.warning, 'an invalid official value must never be silent')
    }
  })

  it('accepts the exact boundaries 1 and 365', () => {
    for (const slaDays of [MIN_SLA_DAYS, 2, 364, MAX_SLA_DAYS]) {
      const result = resolveSla({ categoryId: 'C001', createdAt: CREATED_AT }, fakeLookups(slaDays))
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY, String(slaDays))
      assert.equal(result.slaDays, slaDays)
      assert.equal(result.slaHours, slaDays * 24)
      assert.equal(result.warning, null)
    }
  })

  it('still falls back to the system default when priority is also unusable', () => {
    const result = resolveSla(
      { categoryId: 'C001', priority: 'nonsense', createdAt: CREATED_AT },
      fakeLookups(0),
    )
    assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_INVALID_OFFICIAL_VALUE)
    assert.equal(result.slaHours, SYSTEM_DEFAULT_HOURS)
  })

  it('tolerates lookups that throw, are malformed, or are missing', () => {
    const broken = [
      { lookups: { getPolicyFlags: () => { throw new Error('boom') } } },
      { lookups: { getPolicyFlags: 'not-a-function' } },
      { lookups: {} },
      { lookups: null },
      {},
      null,
      undefined,
      'deps',
    ]
    for (const d of broken) {
      const result = resolveSla({ categoryId: 'C001', priority: 'high', createdAt: CREATED_AT }, d)
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK)
      assert.equal(result.slaHours, 24)
    }
  })

  it('ignores a policy record that is not an object', () => {
    for (const flags of [null, 'C001', 42, []]) {
      const result = resolveSla(
        { categoryId: 'C001', priority: 'low', createdAt: CREATED_AT },
        { lookups: { getPolicyFlags: () => flags } },
      )
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK, String(flags))
      assert.equal(result.slaHours, 72)
    }
  })
})

// ===========================================================================
// Trust boundary — caller cannot inject a deadline
// ===========================================================================

describe('sla: caller-supplied values are ignored', () => {
  it('ignores slaDays, slaHours and dueAt supplied by the caller', () => {
    const result = resolveSla(
      {
        categoryId: 'C018',
        createdAt: CREATED_AT,
        slaDays: 999,
        slaHours: 99_999,
        dueAt: '2099-01-01T00:00:00.000Z',
      },
      deps,
    )
    assert.equal(result.slaDays, 1, 'official value must win')
    assert.equal(result.slaHours, 24)
    assert.equal(result.dueAt, expectedDueAt(24))
  })

  it('ignores a caller-supplied policy source', () => {
    const result = resolveSla(
      {
        categoryId: 'C018',
        createdAt: CREATED_AT,
        policySource: { slaDays: 365, sensitive: false, autoResolutionAllowed: true },
        lookups: { getPolicyFlags: () => ({ slaDays: 365 }) },
      },
      deps,
    )
    assert.equal(result.slaDays, 1, 'only deps.lookups may supply policy')
    assert.equal(result.slaHours, 24)
  })

  it('cannot be made to lengthen a sensitive deadline', () => {
    const result = resolveSla(
      { categoryId: 'C018', createdAt: CREATED_AT, slaDays: 30, priority: 'low' },
      deps,
    )
    assert.equal(result.slaHours, 24)
  })

  it('ignores an unknown category id even when a deadline is supplied', () => {
    const result = resolveSla(
      { categoryId: 'C999', createdAt: CREATED_AT, slaDays: 10, priority: 'critical' },
      deps,
    )
    assert.equal(result.slaDays, null)
    assert.equal(result.slaHours, 12)
    assert.match(result.source, /^UNOFFICIAL_/)
  })
})

// ===========================================================================
// Timestamps and UTC arithmetic
// ===========================================================================

describe('sla: deadline calculation', () => {
  it('adds calendar days as exact UTC milliseconds', () => {
    const result = resolveSla({ categoryId: 'C014', createdAt: CREATED_AT }, deps)
    assert.equal(result.dueAt, '2026-12-28T10:30:00.000Z') // +15 days
  })

  it('is unaffected by daylight-saving transitions', () => {
    // 2026-03-29 is a European DST change; UTC arithmetic must not shift.
    const result = resolveSla(
      { categoryId: 'C001', createdAt: '2026-03-27T23:30:00.000Z' },
      deps,
    )
    assert.equal(result.dueAt, '2026-04-01T23:30:00.000Z') // exactly +5 days
  })

  it('crosses month and year boundaries correctly', () => {
    const result = resolveSla(
      { categoryId: 'C014', createdAt: '2026-12-25T00:00:00.000Z' },
      deps,
    )
    assert.equal(result.dueAt, '2027-01-09T00:00:00.000Z')
  })

  it('handles a leap day', () => {
    const result = resolveSla(
      { categoryId: 'C005', createdAt: '2028-02-28T12:00:00.000Z' },
      deps,
    )
    assert.equal(result.dueAt, '2028-03-01T12:00:00.000Z') // +2 days over 29 Feb
  })

  it('always emits canonical ISO with milliseconds', () => {
    for (const category of categoryRows) {
      const result = resolveSla(
        { categoryId: category.category_id, createdAt: CREATED_AT },
        deps,
      )
      assert.match(result.dueAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      assert.equal(new Date(result.dueAt).toISOString(), result.dueAt)
    }
  })

  it('accepts a timestamp without milliseconds and normalises it', () => {
    const result = resolveSla({ categoryId: 'C001', createdAt: '2026-12-13T10:30:00Z' }, deps)
    assert.equal(result.dueAt, '2026-12-18T10:30:00.000Z')
  })

  it('returns a null deadline and a warning for an invalid timestamp', () => {
    for (const createdAt of [undefined, null, '', 'yesterday', '2026-13-45', 42, {}, NaN]) {
      const result = resolveSla({ categoryId: 'C001', createdAt }, deps)
      assert.equal(result.dueAt, null, String(createdAt))
      assert.ok(result.warning, 'a missing deadline must never be silent')
      // SLA resolution itself is unaffected by a bad timestamp.
      assert.equal(result.slaDays, 5)
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY)
    }
  })

  it('does not throw on an out-of-range instant', () => {
    const result = resolveSla({ categoryId: 'C001', createdAt: '+275760-09-13T00:00:00.000Z' }, deps)
    assert.equal(result.dueAt, null)
    assert.ok(result.warning)
  })
})

describe('sla: strict ISO-UTC timestamp contract', () => {
  // Mirrors the contract in policy/audit.js line 96. Non-ISO strings are
  // rejected because new Date() resolves them in the HOST time zone.
  const ACCEPTED = ['2026-12-13T10:30:00.000Z', '2026-12-13T10:30:00Z']
  const REJECTED = [
    '2026-12-13', // date-only: rejected, matching the audit contract
    '2025-07-17', // the real history submission_date format
    '2026/12/13',
    'December 13, 2026',
    '13 Dec 2026 10:30',
    '2026-12-13T10:30:00', // no zone
    '2026-12-13 10:30:00Z', // space separator
    '2026-12-13T10:30:00+05:30', // offset, not UTC
    '2026-12-13T10:30:00.1Z',
    ' 2026-12-13T10:30:00.000Z ',
    '+275760-09-13T00:00:00.000Z',
    '2026-02-30T00:00:00.000Z', // impossible calendar date
  ]

  it('accepts both canonical ISO-UTC forms', () => {
    for (const createdAt of ACCEPTED) {
      const result = resolveSla({ categoryId: 'C001', createdAt }, deps)
      assert.equal(result.dueAt, '2026-12-18T10:30:00.000Z', createdAt)
      assert.equal(result.warning, null)
    }
  })

  it('rejects every non-ISO-UTC string with a null deadline', () => {
    for (const createdAt of REJECTED) {
      const result = resolveSla({ categoryId: 'C001', createdAt }, deps)
      assert.equal(result.dueAt, null, createdAt)
      assert.ok(result.warning, createdAt)
      // The SLA itself still resolves; only the deadline is withheld.
      assert.equal(result.slaDays, 5, createdAt)
      assert.equal(result.source, SLA_SOURCES.OFFICIAL_CATEGORY, createdAt)
    }
  })

  it('agrees with the audit.js pattern on every probe', () => {
    const auditPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/
    for (const createdAt of ACCEPTED) assert.ok(auditPattern.test(createdAt), createdAt)
    for (const createdAt of REJECTED) {
      // Either the shared pattern rejects it, or it is a real-calendar failure
      // that the round-trip check catches (2026-02-30).
      const bySyntax = !auditPattern.test(createdAt)
      const byCalendar = createdAt === '2026-02-30T00:00:00.000Z'
      assert.ok(bySyntax || byCalendar, createdAt)
    }
  })

  it('produces the same deadline whatever the host time zone claims to be', () => {
    // process.env.TZ is not re-read after startup, so this asserts the property
    // that makes timezone independence true: accepted inputs are UTC-anchored
    // and parse to a fixed epoch value.
    for (const createdAt of ACCEPTED) {
      assert.equal(new Date(createdAt).getTime(), Date.UTC(2026, 11, 13, 10, 30, 0, 0), createdAt)
    }
    // And the rejected locale forms never reach the arithmetic at all.
    assert.equal(computeDueAt('2026/12/13', 24), null)
    assert.equal(computeDueAt('December 13, 2026', 24), null)
  })
})

describe('sla: warning completeness', () => {
  it('warns about the official value alone when the timestamp is fine', () => {
    const result = resolveSla(
      { categoryId: 'C001', priority: 'low', createdAt: CREATED_AT },
      fakeLookups(0),
    )
    assert.match(result.warning, /unusable sla_days/)
    assert.doesNotMatch(result.warning, /timestamp/)
    assert.equal(result.dueAt, expectedDueAt(72))
  })

  it('warns about the timestamp alone when the official value is fine', () => {
    const result = resolveSla({ categoryId: 'C001', createdAt: 'garbage' }, deps)
    assert.match(result.warning, /timestamp/)
    assert.doesNotMatch(result.warning, /unusable sla_days/)
    assert.equal(result.slaDays, 5)
  })

  it('reports BOTH failures when the official value and the timestamp are invalid', () => {
    const result = resolveSla(
      { categoryId: 'C001', priority: 'low', createdAt: 'garbage' },
      fakeLookups(0),
    )
    assert.match(result.warning, /unusable sla_days/)
    assert.match(result.warning, /timestamp/)
    assert.equal(result.dueAt, null)
    assert.equal(result.slaHours, 72)
    assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_INVALID_OFFICIAL_VALUE)
  })

  it('keeps the five-key contract however many failures occur', () => {
    const result = resolveSla({ categoryId: 'C001', createdAt: 'garbage' }, fakeLookups(-1))
    assert.deepEqual(Object.keys(result).sort(), [
      'dueAt', 'slaDays', 'slaHours', 'source', 'warning',
    ])
    assert.equal(typeof result.warning, 'string')
  })
})

describe('sla: contract invariants', () => {
  // One sweep over a wide input space, asserting the invariants that must hold
  // for every possible result rather than re-testing individual paths.
  const results = []
  for (const categoryId of ['C001', 'C018', 'C014', 'C999', '', null, 42]) {
    for (const priority of ['critical', 'high', 'medium', 'low', 'CRITICAL', 'nope', undefined]) {
      for (const createdAt of [CREATED_AT, '2026-12-13T10:30:00Z', 'garbage', undefined]) {
        for (const d of [deps, fakeLookups(3), fakeLookups(0), { lookups: null }]) {
          results.push(resolveSla({ categoryId, priority, createdAt }, d))
        }
      }
    }
  }

  it('covers a broad input space', () => {
    assert.ok(results.length >= 700, `only ${results.length} combinations`)
  })

  it('source always belongs to SLA_SOURCES', () => {
    const allowed = Object.values(SLA_SOURCES)
    for (const r of results) assert.ok(allowed.includes(r.source), String(r.source))
  })

  it('slaDays is null whenever source is not OFFICIAL_CATEGORY', () => {
    for (const r of results) {
      if (r.source !== SLA_SOURCES.OFFICIAL_CATEGORY) {
        assert.equal(r.slaDays, null, `${r.source} must not report official days`)
      }
    }
  })

  it('warning is null exactly when the SLA is official and the deadline resolved', () => {
    for (const r of results) {
      const clean = r.source === SLA_SOURCES.OFFICIAL_CATEGORY && r.dueAt !== null
      const fallbackClean = r.source !== SLA_SOURCES.UNOFFICIAL_INVALID_OFFICIAL_VALUE &&
        r.dueAt !== null
      if (clean || fallbackClean) assert.equal(r.warning, null, r.source)
      if (r.dueAt === null) assert.ok(r.warning, 'a missing deadline must always warn')
    }
  })

  it('every result is frozen with exactly five keys', () => {
    for (const r of results) {
      assert.equal(Object.isFrozen(r), true)
      assert.equal(Object.keys(r).length, 5)
    }
  })

  it('slaHours is always a positive finite number', () => {
    for (const r of results) {
      assert.ok(Number.isFinite(r.slaHours) && r.slaHours > 0, String(r.slaHours))
    }
  })
})

describe('sla: computeDueAt and slaDaysToHours helpers', () => {
  it('computeDueAt adds hours in UTC', () => {
    assert.equal(computeDueAt(CREATED_AT, 24), '2026-12-14T10:30:00.000Z')
    assert.equal(computeDueAt(CREATED_AT, 0), CREATED_AT)
    assert.equal(computeDueAt(CREATED_AT, 0.5), '2026-12-13T11:00:00.000Z')
  })

  it('computeDueAt returns null rather than throwing on bad input', () => {
    for (const [createdAt, hours] of [
      [null, 24], [42, 24], ['bad', 24], [CREATED_AT, NaN],
      [CREATED_AT, Infinity], [CREATED_AT, null], [CREATED_AT, '24'],
      [CREATED_AT, 1e15],
    ]) {
      assert.equal(computeDueAt(createdAt, hours), null, `${createdAt} / ${hours}`)
    }
  })

  it('slaDaysToHours converts only usable values', () => {
    assert.equal(slaDaysToHours(1), 24)
    assert.equal(slaDaysToHours(15), 360)
    assert.equal(slaDaysToHours(365), 8760)
    for (const bad of [0, -1, 366, 1.5, '5', null, undefined, NaN, Infinity]) {
      assert.equal(slaDaysToHours(bad), null, String(bad))
    }
  })
})

// ===========================================================================
// Purity, shape and regression compatibility
// ===========================================================================

describe('sla: purity and output shape', () => {
  it('returns a frozen object with exactly the five documented keys', () => {
    const result = resolveSla({ categoryId: 'C001', createdAt: CREATED_AT }, deps)
    assert.equal(Object.isFrozen(result), true)
    assert.deepEqual(Object.keys(result).sort(), [
      'dueAt', 'slaDays', 'slaHours', 'source', 'warning',
    ])
  })

  it('is deterministic', () => {
    const input = { categoryId: 'C018', priority: 'high', createdAt: CREATED_AT }
    assert.deepEqual({ ...resolveSla(input, deps) }, { ...resolveSla(input, deps) })
  })

  it('never mutates the lookups or the policy record', () => {
    const before = JSON.stringify(lookups.getAllCategories())
    const flagsBefore = JSON.stringify(lookups.getPolicyFlags('C018'))
    for (const category of categoryRows) {
      resolveSla({ categoryId: category.category_id, createdAt: CREATED_AT }, deps)
    }
    assert.equal(JSON.stringify(lookups.getAllCategories()), before)
    assert.equal(JSON.stringify(lookups.getPolicyFlags('C018')), flagsBefore)
    assert.equal(Object.isFrozen(lookups.getPolicyFlags('C018')), true)
  })

  it('never mutates the caller input', () => {
    const input = { categoryId: 'C001', priority: 'high', createdAt: CREATED_AT }
    const before = JSON.stringify(input)
    resolveSla(input, deps)
    assert.equal(JSON.stringify(input), before)
  })

  it('fails closed on a non-object input', () => {
    for (const input of [null, undefined, 'C001', 42, []]) {
      const result = resolveSla(input, deps)
      assert.equal(result.slaDays, null)
      assert.equal(result.slaHours, SYSTEM_DEFAULT_HOURS)
      assert.equal(result.source, SLA_SOURCES.UNOFFICIAL_SYSTEM_DEFAULT)
    }
  })

  it('exposes the calendar-day constant as a single point of change', () => {
    assert.equal(HOURS_PER_SLA_DAY, 24)
    assert.equal(MIN_SLA_DAYS, 1)
    assert.equal(MAX_SLA_DAYS, 365)
  })
})

describe('sla: regression against the existing priority clock', () => {
  it('reproduces pipeline.js intake behaviour exactly when no category resolves', () => {
    for (const priority of Object.keys(SLA_BY_PRIORITY)) {
      // What pipeline.js:37 and :57 compute today.
      const legacyHours = SLA_BY_PRIORITY[priority] ?? 48
      const legacyDueAt = new Date(
        new Date(CREATED_AT).getTime() + legacyHours * MS_PER_HOUR,
      ).toISOString()

      const result = resolveSla({ priority, createdAt: CREATED_AT }, deps)
      assert.equal(result.slaHours, legacyHours, priority)
      assert.equal(result.dueAt, legacyDueAt, priority)
    }
  })

  it('reproduces the legacy 48-hour default for an unrecognised priority', () => {
    const legacyHours = SLA_BY_PRIORITY.nonsense ?? 48
    const result = resolveSla({ priority: 'nonsense', createdAt: CREATED_AT }, deps)
    assert.equal(result.slaHours, legacyHours)
    assert.equal(result.slaHours, 48)
  })

  it('leaves the shared constants untouched', () => {
    assert.deepEqual(SLA_BY_PRIORITY, { critical: 12, high: 24, medium: 48, low: 72 })
  })
})

// ===========================================================================
// Safety invariants
// ===========================================================================

describe('sla: safety invariants', () => {
  it('grants no policy permission: it returns only a clock', () => {
    const result = resolveSla({ categoryId: 'C999', priority: 'low', createdAt: CREATED_AT }, deps)
    for (const forbidden of ['decision', 'autoResolutionAllowed', 'sensitive', 'identityHiding',
      'requiresHumanReview', 'allow']) {
      assert.equal(result[forbidden], undefined, forbidden)
    }
  })

  it('does not consult sensitive or identity_hiding when resolving a deadline', () => {
    // Identical slaDays, opposite flags -> identical result.
    const a = resolveSla({ categoryId: 'X', createdAt: CREATED_AT },
      fakeLookups(3, { sensitive: true, identityHiding: true }))
    const b = resolveSla({ categoryId: 'X', createdAt: CREATED_AT },
      fakeLookups(3, { sensitive: false, identityHiding: false }))
    assert.deepEqual({ ...a }, { ...b })
  })

  it('never returns a negative or zero SLA', () => {
    for (const category of categoryRows) {
      const result = resolveSla(
        { categoryId: category.category_id, createdAt: CREATED_AT },
        deps,
      )
      assert.ok(result.slaHours > 0, category.category_id)
      assert.ok(new Date(result.dueAt).getTime() > new Date(CREATED_AT).getTime())
    }
  })
})
