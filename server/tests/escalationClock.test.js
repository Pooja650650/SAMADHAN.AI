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
import { buildLookupsFromRows, emptyLookups } from '../src/data/lookup.js'
import { AGENT_NAMES, SLA_BY_PRIORITY } from '../src/constants.js'
import { SLA_SOURCES } from '../src/policy/sla.js'
import {
  DEFAULT_PRE_BREACH_FRACTION,
  ESCALATION_LEVELS,
  TERMINAL_STATUSES,
  assessEscalation,
  computeClocks,
} from '../src/policy/escalationClock.js'

// ---------------------------------------------------------------------------
// In-memory fixtures only. No database, no loader, no server, no live data.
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

const CREATED_AT = '2026-12-13T00:00:00.000Z'
const MS_PER_HOUR = 3_600_000
const at = (hoursAfterCreation) =>
  new Date(new Date(CREATED_AT).getTime() + hoursAfterCreation * MS_PER_HOUR).toISOString()

const escalationEvent = (whenIso) => ({
  at: whenIso,
  actor: AGENT_NAMES.escalation,
  action: 'Escalated to ward officer',
  note: 'n',
  type: 'ai',
})

// ===========================================================================
// Official deadline clock
// ===========================================================================

describe('escalationClock: official SLA deadline', () => {
  it('uses the authoritative category SLA for all 30 categories', () => {
    for (const row of categoryRows) {
      const clocks = computeClocks(
        { categoryId: row.category_id, createdAt: CREATED_AT },
        deps,
      )
      assert.equal(clocks.slaSource, SLA_SOURCES.OFFICIAL_CATEGORY, row.category_id)
      assert.equal(clocks.slaDays, row.sla_days, row.category_id)
      assert.equal(clocks.dueAt, at(row.sla_days * 24), row.category_id)
    }
  })

  it('ignores a caller-supplied SLA or deadline', () => {
    const clocks = computeClocks(
      {
        categoryId: 'C018',
        createdAt: CREATED_AT,
        slaDays: 365,
        slaHours: 99_999,
        dueAt: '2099-01-01T00:00:00.000Z',
      },
      deps,
    )
    assert.equal(clocks.slaDays, 1, 'the official one-day SLA must win')
    assert.equal(clocks.dueAt, at(24))
  })

  it('falls back, clearly labelled, when the category is unknown', () => {
    const clocks = computeClocks(
      { categoryId: 'C999', priority: 'high', createdAt: CREATED_AT },
      deps,
    )
    assert.equal(clocks.slaSource, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK)
    assert.equal(clocks.slaDays, null)
    assert.equal(clocks.dueAt, at(24))
  })
})

// ===========================================================================
// Dual clock
// ===========================================================================

describe('escalationClock: the two clocks', () => {
  it('escalates a sensitive CRITICAL case well before its official deadline', () => {
    // C018: official 1 day = 24 h. Priority CRITICAL = 12 internal hours.
    const clocks = computeClocks(
      { categoryId: 'C018', priority: 'CRITICAL', createdAt: CREATED_AT },
      deps,
    )
    assert.equal(clocks.dueAt, at(24), 'the citizen-facing deadline stays honest')
    assert.equal(clocks.escalateAt, at(12), 'but a human is alerted at 12 hours')
  })

  it('normalises an official uppercase priority into the internal clock', () => {
    const upper = computeClocks({ categoryId: 'C018', priority: 'CRITICAL', createdAt: CREATED_AT }, deps)
    const lower = computeClocks({ categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT }, deps)
    assert.equal(upper.escalateAt, lower.escalateAt)
    assert.equal(upper.escalateAt, at(SLA_BY_PRIORITY.critical))
  })

  it('uses the fraction of the official window when it is the earlier clock', () => {
    // C014: 15 days = 360 h. 80% = 288 h, which is earlier than MEDIUM's 48 h?
    // No - 48 h is earlier, so the priority clock wins. Use a case with no
    // priority to isolate the fraction.
    const clocks = computeClocks({ categoryId: 'C014', createdAt: CREATED_AT }, deps)
    assert.equal(clocks.dueAt, at(360))
    assert.equal(clocks.escalateAt, at(360 * DEFAULT_PRE_BREACH_FRACTION))
  })

  it('always takes the earlier of the two clocks', () => {
    for (const row of categoryRows) {
      for (const priority of ['critical', 'high', 'medium', 'low']) {
        const clocks = computeClocks(
          { categoryId: row.category_id, priority, createdAt: CREATED_AT },
          deps,
        )
        const expected = Math.min(
          row.sla_days * 24 * DEFAULT_PRE_BREACH_FRACTION,
          SLA_BY_PRIORITY[priority],
        )
        assert.equal(clocks.escalateAt, at(expected), `${row.category_id}/${priority}`)
      }
    }
  })

  it('never puts the internal trigger after the official deadline', () => {
    for (const row of categoryRows) {
      for (const priority of ['critical', 'high', 'medium', 'low', undefined]) {
        const c = computeClocks(
          { categoryId: row.category_id, priority, createdAt: CREATED_AT },
          deps,
        )
        assert.ok(
          new Date(c.escalateAt).getTime() < new Date(c.dueAt).getTime(),
          `${row.category_id}/${priority}`,
        )
      }
    }
  })

  it('treats the pre-breach fraction as configuration', () => {
    const half = computeClocks({ categoryId: 'C014', createdAt: CREATED_AT }, deps,
      { preBreachFraction: 0.5 })
    assert.equal(half.escalateAt, at(180))
    assert.equal(half.preBreachFraction, 0.5)

    // Invalid fractions fall back to the documented default.
    for (const bad of [0, -1, 1.5, NaN, Infinity, '0.5', null]) {
      const c = computeClocks({ categoryId: 'C014', createdAt: CREATED_AT }, deps,
        { preBreachFraction: bad })
      assert.equal(c.preBreachFraction, DEFAULT_PRE_BREACH_FRACTION, String(bad))
    }
  })

  it('accepts fractions strictly inside 0 and 1', () => {
    for (const good of [0.01, 0.25, 0.5, 0.8, 0.9, 0.99, 0.999]) {
      const c = computeClocks({ categoryId: 'C014', createdAt: CREATED_AT }, deps,
        { preBreachFraction: good })
      assert.equal(c.preBreachFraction, good, String(good))
      assert.equal(c.escalateAt, at(360 * good))
    }
  })

  it('rejects exactly 1 rather than collapsing the dual clock', () => {
    // At 1 the internal trigger would equal the official deadline, making
    // PRE_BREACH unreachable and silently disabling early warning.
    const c = computeClocks({ categoryId: 'C014', createdAt: CREATED_AT }, deps,
      { preBreachFraction: 1 })
    assert.equal(c.preBreachFraction, DEFAULT_PRE_BREACH_FRACTION, 'falls back, not clamped')
    assert.notEqual(c.preBreachFraction, 1)
    assert.equal(c.escalateAt, at(360 * DEFAULT_PRE_BREACH_FRACTION))
    assert.ok(new Date(c.escalateAt).getTime() < new Date(c.dueAt).getTime())
  })

  it('keeps PRE_BREACH reachable at the rejected value', () => {
    // The regression M-1 guards against: with 1 honoured, this assessment
    // would have reported BREACHED and no early alert would ever fire.
    const input = { categoryId: 'C014', createdAt: CREATED_AT }
    const v = assessEscalation(input, deps, { now: at(300), preBreachFraction: 1 })
    assert.equal(v.level, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(v.shouldEscalate, true)
    assert.equal(v.preBreachFraction, DEFAULT_PRE_BREACH_FRACTION)
  })

  it('escalateAt is strictly before dueAt for every accepted fraction', () => {
    const accepted = [0.01, 0.1, 0.25, 0.5, 0.8, 0.9, 0.99, 0.999, 0.9999]
    const rejected = [1, 1.0, 1.000001, 1.5, 2, 0, -0.5, NaN, Infinity, -Infinity,
      '0.5', null, undefined, true, {}, []]
    for (const row of categoryRows) {
      for (const fraction of [...accepted, ...rejected]) {
        const c = computeClocks(
          { categoryId: row.category_id, priority: 'medium', createdAt: CREATED_AT },
          deps,
          { preBreachFraction: fraction },
        )
        assert.ok(
          new Date(c.escalateAt).getTime() < new Date(c.dueAt).getTime(),
          `${row.category_id} @ ${String(fraction)}`,
        )
        assert.ok(c.preBreachFraction > 0 && c.preBreachFraction < 1,
          `effective fraction ${c.preBreachFraction} must be strictly inside 0..1`)
      }
    }
  })
})

// ===========================================================================
// Timestamps, including the date-only question
// ===========================================================================

describe('escalationClock: timestamps', () => {
  it('produces no clocks for an invalid timestamp', () => {
    for (const createdAt of [undefined, null, '', 'yesterday', 42, {}]) {
      const c = computeClocks({ categoryId: 'C001', createdAt }, deps)
      assert.equal(c.dueAt, null, String(createdAt))
      assert.equal(c.escalateAt, null)
      assert.ok(c.warning)
    }
  })

  it('REPORTS rather than invents semantics for a date-only history timestamp', () => {
    // mock_grievance_history.submission_date is date-only ('2025-07-17').
    // policy/sla.js rejects it by contract, so no deadline is produced and the
    // ambiguity surfaces instead of being guessed at.
    const c = computeClocks({ categoryId: 'C001', createdAt: '2025-07-17' }, deps)
    assert.equal(c.dueAt, null)
    assert.equal(c.escalateAt, null)
    assert.match(c.warning, /ISO-8601 UTC/)

    const verdict = assessEscalation(
      { categoryId: 'C001', createdAt: '2025-07-17' },
      deps,
      { now: '2026-12-13T00:00:00.000Z' },
    )
    assert.equal(verdict.shouldEscalate, false)
    assert.equal(verdict.reason, 'NOT_ASSESSABLE')
  })

  it('accepts both canonical ISO-UTC forms', () => {
    const withMs = computeClocks({ categoryId: 'C001', createdAt: '2026-12-13T00:00:00.000Z' }, deps)
    const noMs = computeClocks({ categoryId: 'C001', createdAt: '2026-12-13T00:00:00Z' }, deps)
    assert.equal(withMs.dueAt, noMs.dueAt)
    assert.equal(withMs.escalateAt, noMs.escalateAt)
  })

  it('refuses to assess when `now` is missing or unusable', () => {
    for (const now of [undefined, null, 'soon', NaN, {}, []]) {
      const v = assessEscalation({ categoryId: 'C001', createdAt: CREATED_AT }, deps, { now })
      assert.equal(v.shouldEscalate, false, String(now))
      assert.equal(v.reason, 'INVALID_NOW')
    }
  })

  it('accepts `now` as an epoch number or an ISO string', () => {
    const input = { categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT }
    const viaIso = assessEscalation(input, deps, { now: at(13) })
    const viaMs = assessEscalation(input, deps, { now: new Date(at(13)).getTime() })
    assert.deepEqual({ ...viaIso }, { ...viaMs })
  })
})

// ===========================================================================
// Escalation levels
// ===========================================================================

describe('escalationClock: levels', () => {
  const sensitive = { categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT }

  it('does nothing inside both clocks', () => {
    const v = assessEscalation(sensitive, deps, { now: at(1) })
    assert.equal(v.level, ESCALATION_LEVELS.NONE)
    assert.equal(v.shouldEscalate, false)
    assert.equal(v.reason, 'WITHIN_CLOCKS')
  })

  it('raises a PRE_BREACH alert before the official deadline', () => {
    const v = assessEscalation(sensitive, deps, { now: at(12) })
    assert.equal(v.level, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(v.shouldEscalate, true)
    assert.ok(new Date(v.dueAt).getTime() > new Date(at(12)).getTime(),
      'the deadline has NOT passed yet')
  })

  it('raises BREACHED once the official deadline passes', () => {
    const v = assessEscalation(sensitive, deps, { now: at(25) })
    assert.equal(v.level, ESCALATION_LEVELS.BREACHED)
    assert.equal(v.shouldEscalate, true)
  })

  it('treats the boundaries as inclusive', () => {
    assert.equal(assessEscalation(sensitive, deps, { now: at(11.99) }).level, ESCALATION_LEVELS.NONE)
    assert.equal(assessEscalation(sensitive, deps, { now: at(12) }).level, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(assessEscalation(sensitive, deps, { now: at(23.99) }).level, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(assessEscalation(sensitive, deps, { now: at(24) }).level, ESCALATION_LEVELS.BREACHED)
  })

  it('handles an already long-overdue case', () => {
    const v = assessEscalation(sensitive, deps, { now: at(10_000) })
    assert.equal(v.level, ESCALATION_LEVELS.BREACHED)
    assert.equal(v.shouldEscalate, true)
  })
})

// ===========================================================================
// Idempotency and repeated sweeps
// ===========================================================================

describe('escalationClock: idempotency', () => {
  const base = { categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT }

  it('does not escalate the same level twice', () => {
    const timeline = [escalationEvent(at(12))]
    const v = assessEscalation({ ...base, timeline }, deps, { now: at(13) })
    assert.equal(v.level, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(v.shouldEscalate, false)
    assert.equal(v.reason, 'ALREADY_ESCALATED')
    assert.deepEqual([...v.previousEscalations], [ESCALATION_LEVELS.PRE_BREACH])
  })

  it('a repeated sweep over the same state produces the same answer', () => {
    const timeline = [escalationEvent(at(12))]
    const input = { ...base, timeline }
    for (const now of [at(13), at(14), at(20), at(23)]) {
      const v = assessEscalation(input, deps, { now })
      assert.equal(v.shouldEscalate, false, now)
    }
  })

  it('CAN still escalate at breach after a pre-breach alert', () => {
    // The current sweep cannot: it sets status 'escalated' and then skips any
    // case in that status, so a case escalates at most once, ever.
    const timeline = [escalationEvent(at(12))]
    const v = assessEscalation({ ...base, timeline }, deps, { now: at(25) })
    assert.equal(v.level, ESCALATION_LEVELS.BREACHED)
    assert.equal(v.shouldEscalate, true, 'a real breach must still raise an alert')
  })

  it('does not escalate a breach twice', () => {
    const timeline = [escalationEvent(at(12)), escalationEvent(at(25))]
    const v = assessEscalation({ ...base, timeline }, deps, { now: at(30) })
    assert.equal(v.shouldEscalate, false)
    assert.equal(v.reason, 'ALREADY_ESCALATED')
    assert.deepEqual([...v.previousEscalations].sort(),
      [ESCALATION_LEVELS.BREACHED, ESCALATION_LEVELS.PRE_BREACH].sort())
  })

  it('ignores timeline events from other actors', () => {
    const timeline = [
      { at: at(12), actor: 'Citizen', action: 'Commented', type: 'citizen' },
      { at: at(12), actor: 'Triage Agent', action: 'Re-analysed', type: 'ai' },
    ]
    const v = assessEscalation({ ...base, timeline }, deps, { now: at(13) })
    assert.equal(v.shouldEscalate, true, 'only Escalation Agent events count')
    assert.deepEqual([...v.previousEscalations], [])
  })

  it('tolerates a malformed timeline', () => {
    for (const timeline of [null, undefined, 'x', 42, {}, [null], ['x'], [{}],
      [{ actor: AGENT_NAMES.escalation }], [{ actor: AGENT_NAMES.escalation, at: 'bad' }]]) {
      const v = assessEscalation({ ...base, timeline }, deps, { now: at(13) })
      assert.equal(v.shouldEscalate, true, JSON.stringify(timeline))
    }
  })
})

// ===========================================================================
// Status preservation
// ===========================================================================

describe('escalationClock: status is preserved', () => {
  const base = { categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT }

  it('never returns a status and always flags preserveStatus', () => {
    for (const status of ['open', 'in-progress', 'escalated', undefined]) {
      const v = assessEscalation({ ...base, status }, deps, { now: at(25) })
      assert.equal(v.status, undefined, 'the result must carry no status')
      assert.equal(v.preserveStatus, true)
    }
  })

  it('escalates an open and an in-progress case identically', () => {
    const open = assessEscalation({ ...base, status: 'open' }, deps, { now: at(25) })
    const inProgress = assessEscalation({ ...base, status: 'in-progress' }, deps, { now: at(25) })
    assert.deepEqual({ ...open }, { ...inProgress })
    assert.equal(open.shouldEscalate, true)
  })

  it('does not skip a case merely because its status is already "escalated"', () => {
    // The pre-existing bug: status 'escalated' permanently disables escalation.
    const v = assessEscalation({ ...base, status: 'escalated' }, deps, { now: at(25) })
    assert.equal(v.shouldEscalate, true, 'the level, not the status, decides')
  })

  it('never escalates a finished case', () => {
    for (const status of TERMINAL_STATUSES) {
      const v = assessEscalation({ ...base, status }, deps, { now: at(10_000) })
      assert.equal(v.shouldEscalate, false, status)
      assert.equal(v.reason, 'TERMINAL_STATUS')
    }
    assert.equal(assessEscalation({ ...base, status: 'RESOLVED' }, deps, { now: at(25) }).reason,
      'TERMINAL_STATUS', 'case-insensitive')
  })
})

// ===========================================================================
// Safety
// ===========================================================================

describe('escalationClock: safety', () => {
  it('always requires human review when escalating', () => {
    for (const row of categoryRows) {
      const v = assessEscalation(
        { categoryId: row.category_id, priority: 'medium', createdAt: CREATED_AT },
        deps,
        { now: at(10_000) },
      )
      if (v.shouldEscalate) assert.equal(v.requiresHumanReview, true, row.category_id)
    }
  })

  it('preserves human review and anonymisation for sensitive categories', () => {
    for (const id of lookups.getSensitiveCategoryIds()) {
      const v = assessEscalation({ categoryId: id, createdAt: CREATED_AT }, deps,
        { now: at(10_000) })
      assert.equal(v.requiresHumanReview, true, id)
      assert.equal(v.anonymiseIdentity, true, id)
    }
  })

  it('defers to the policy gate and reports its decision', () => {
    const v = assessEscalation({ categoryId: 'C018', createdAt: CREATED_AT }, deps,
      { now: at(10_000) })
    assert.equal(v.policyDecision, 'ALLOW')
    assert.equal(v.policyRuleId, 'G8')
  })

  it('anonymises and reports G4a for an unknown category', () => {
    const v = assessEscalation({ categoryId: 'C999', priority: 'high', createdAt: CREATED_AT },
      deps, { now: at(10_000) })
    assert.equal(v.policyRuleId, 'G4a', 'the documented unknown-category escalation exception')
    assert.equal(v.anonymiseIdentity, true)
    assert.equal(v.requiresHumanReview, true)
  })

  it('never closes, resolves, rejects or merges', () => {
    const v = assessEscalation({ categoryId: 'C001', createdAt: CREATED_AT }, deps,
      { now: at(10_000) })
    for (const key of ['status', 'resolve', 'close', 'reject', 'merge', 'resolutionActor',
      'aiAutoClosed', 'autoResolutionAllowed', 'sensitive', 'identityHiding']) {
      assert.equal(v[key], undefined, key)
    }
  })

  it('fails closed when lookups are unavailable or malformed', () => {
    const broken = [undefined, null, {}, { lookups: null }, { lookups: {} },
      { lookups: { getPolicyFlags: () => { throw new Error('boom') } } }]
    for (const d of broken) {
      const v = assessEscalation(
        { categoryId: 'C001', priority: 'high', createdAt: CREATED_AT }, d, { now: at(10_000) })
      // A deadline still exists via the labelled fallback, and escalation
      // toward a human is the fail-safe direction, but nothing is auto-closed.
      assert.equal(v.preserveStatus, true)
      assert.notEqual(v.policyDecision, 'BLOCK')
    }
  })

  it('produces nothing assessable with empty lookups but still refuses to act unsafely', () => {
    const v = assessEscalation({ categoryId: 'C001', priority: 'high', createdAt: CREATED_AT },
      { lookups: emptyLookups() }, { now: at(10_000) })
    assert.equal(v.slaSource, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK)
    assert.equal(v.requiresHumanReview, true)
  })
})

// ===========================================================================
// Contract
// ===========================================================================

describe('escalationClock: contract', () => {
  const samples = []
  for (const row of categoryRows.slice(0, 8)) {
    for (const now of [at(0), at(12), at(25), at(10_000)]) {
      for (const status of ['open', 'resolved', undefined]) {
        samples.push(assessEscalation(
          { categoryId: row.category_id, priority: 'medium', createdAt: CREATED_AT, status },
          deps, { now },
        ))
      }
    }
  }
  samples.push(assessEscalation({}, deps, { now: at(1) }))
  samples.push(assessEscalation(null, deps, {}))

  it('every result is frozen', () => {
    for (const v of samples) {
      assert.equal(Object.isFrozen(v), true)
      assert.equal(Object.isFrozen(v.previousEscalations), true)
    }
  })

  it('level is always a declared value', () => {
    const allowed = Object.values(ESCALATION_LEVELS)
    for (const v of samples) assert.ok(allowed.includes(v.level), v.level)
  })

  it('shouldEscalate implies a level and a gate ALLOW', () => {
    for (const v of samples) {
      if (!v.shouldEscalate) continue
      assert.notEqual(v.level, ESCALATION_LEVELS.NONE)
      assert.equal(v.policyDecision, 'ALLOW')
      assert.equal(v.requiresHumanReview, true)
    }
  })

  it('is deterministic and does not mutate its inputs', () => {
    const input = { categoryId: 'C018', priority: 'critical', createdAt: CREATED_AT,
      timeline: [escalationEvent(at(12))] }
    const before = JSON.stringify(input)
    const lookupsBefore = JSON.stringify(lookups.getAllCategories())
    const a = assessEscalation(input, deps, { now: at(25) })
    const b = assessEscalation(input, deps, { now: at(25) })
    assert.deepEqual({ ...a }, { ...b })
    assert.equal(JSON.stringify(input), before)
    assert.equal(JSON.stringify(lookups.getAllCategories()), lookupsBefore)
  })

  it('does not throw on hostile input', () => {
    const hostile = [null, undefined, 'x', 42, [], { categoryId: {} },
      { createdAt: [] }, { priority: Symbol('p') }, { timeline: 'nope' },
      { categoryId: '__proto__' }, { status: 123 }]
    for (const input of hostile) {
      assert.ok(assessEscalation(input, deps, { now: at(1) }), JSON.stringify(input))
      assert.ok(computeClocks(input, deps))
    }
    assert.equal({}.polluted, undefined)
  })
})
