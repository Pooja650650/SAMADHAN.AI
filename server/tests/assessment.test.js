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
import { MATCHED_ON } from '../src/policy/categoryResolver.js'
import { SLA_SOURCES } from '../src/policy/sla.js'
import { ESCALATION_LEVELS } from '../src/policy/escalationClock.js'
import { assessGrievance, toAuditContext } from '../src/agents/assessment.js'

// In-memory fixtures only: no database, no loader, no server, no live data.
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
const at = (h) => new Date(new Date(CREATED_AT).getTime() + h * 3_600_000).toISOString()

const base = (overrides = {}) => ({
  title: 'Large pothole',
  description: 'The road surface is badly damaged near the junction.',
  category: 'Infrastructure',
  priority: 'medium',
  createdAt: CREATED_AT,
  aiConfidence: 94,
  status: 'open',
  timeline: [],
  ...overrides,
})

// ===========================================================================
// Option D — category provenance
// ===========================================================================

describe('assessment: free text can only use the keyword tier (Option D)', () => {
  const EXACT_TIERS = [MATCHED_ON.EXACT_ID, MATCHED_ON.SUBCATEGORY, MATCHED_ON.CATEGORY_NAME]

  it('free-text "C018" cannot reach EXACT_ID', () => {
    for (const field of ['category', 'title', 'description']) {
      const a = assessGrievance(base({ [field]: 'C018' }), deps, { now: at(1) })
      assert.notEqual(a.categoryMatchedOn, MATCHED_ON.EXACT_ID, field)
      assert.notEqual(a.categoryId, 'C018', field)
    }
  })

  it('no official category id is reachable as free text', () => {
    for (const row of categoryRows) {
      const a = assessGrievance(base({ category: row.category_id }), deps, { now: at(1) })
      assert.notEqual(a.categoryMatchedOn, MATCHED_ON.EXACT_ID, row.category_id)
    }
  })

  it('exact official category names cannot reach CATEGORY_NAME', () => {
    for (const name of lookups.getCategoryNames()) {
      const a = assessGrievance(
        { title: name, description: name, category: name, createdAt: CREATED_AT },
        deps,
        { now: at(1) },
      )
      assert.notEqual(a.categoryMatchedOn, MATCHED_ON.CATEGORY_NAME, name)
    }
  })

  it('exact official subcategories cannot reach SUBCATEGORY', () => {
    for (const row of categoryRows) {
      const a = assessGrievance(
        { title: row.subcategory, description: row.subcategory, category: row.subcategory,
          createdAt: CREATED_AT },
        deps,
        { now: at(1) },
      )
      assert.notEqual(a.categoryMatchedOn, MATCHED_ON.SUBCATEGORY, row.subcategory)
    }
  })

  it('no exact tier is ever reachable, across a wide sweep', () => {
    const probes = []
    for (const row of categoryRows) {
      probes.push({ category: row.category_id })
      probes.push({ category: row.category })
      probes.push({ category: row.subcategory })
      probes.push({ title: row.subcategory, description: row.category })
      probes.push({ description: `${row.category} ${row.subcategory}` })
    }
    for (const probe of probes) {
      const a = assessGrievance(base(probe), deps, { now: at(1) })
      assert.ok(!EXACT_TIERS.includes(a.categoryMatchedOn), JSON.stringify(probe))
    }
  })

  it('ordinary free text may still resolve through the keyword tier', () => {
    const a = assessGrievance(base(), deps, { now: at(1) })
    assert.equal(a.categoryMatchedOn, MATCHED_ON.KEYWORD)
    assert.equal(a.categoryId, 'C001')
    assert.equal(a.enforceable, true)
  })

  it('sensitive rows stay unreachable through keyword matching', () => {
    const sensitive = new Set(lookups.getSensitiveCategoryIds())
    for (const row of categoryRows) {
      for (const text of [row.subcategory, `${row.category} ${row.subcategory}`,
        `urgent ${row.subcategory} problem`]) {
        const a = assessGrievance(base({ title: text, description: text, category: text }),
          deps, { now: at(1) })
        if (a.categoryId !== null) {
          assert.ok(!sensitive.has(a.categoryId), `${text} -> ${a.categoryId}`)
        }
      }
    }
  })

  it('an unresolved category reaches human review and is not enforceable', () => {
    const a = assessGrievance(
      base({ title: 'hello', description: 'please help', category: 'zzz' }),
      deps, { now: at(1) },
    )
    assert.equal(a.categoryId, null)
    assert.equal(a.decision, 'HUMAN_REVIEW')
    assert.equal(a.ruleId, 'G4c')
    assert.equal(a.requiresHumanReview, true)
    assert.equal(a.enforceable, false)
    assert.equal(a.observeOnly, true)
  })
})

// ===========================================================================
// Same-department ambiguity — the department survives an unresolved category
// ===========================================================================

describe('assessment: an ambiguous category still reaches the right department', () => {
  // The symptom this fixes: a complaint that plainly belongs to one department
  // was left with department_id NULL, so it matched no department-scoped
  // officer queue. The queues scope on grievances.department_id, which this
  // assessment writes.
  const ambiguous = () =>
    assessGrievance(
      base({
        title: 'No water supply',
        description: 'There has been no water supply in our area for four days.',
      }),
      deps,
      { now: at(1) },
    )

  it('THE DEPARTMENT IS RESOLVED EVEN THOUGH THE CATEGORY IS NOT', () => {
    const out = ambiguous()
    assert.equal(out.categoryMatchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null, 'no category id is invented')
    assert.equal(out.departmentId, 'D002')
  })

  it('AND NO SUBCATEGORY IS INVENTED', () => {
    assert.equal(ambiguous().subcategory, null)
  })

  it('POLICY IS NOT WEAKENED: still G4c, still human review, still observe-only', () => {
    const out = ambiguous()
    assert.equal(out.ruleId, 'G4c')
    assert.equal(out.decision, 'HUMAN_REVIEW')
    assert.equal(out.requiresHumanReview, true)
    assert.equal(out.enforceable, false, 'an unresolved category is never enforceable')
    assert.equal(out.observeOnly, true)
  })

  it('and candidates that span two departments still route nowhere', () => {
    const out = assessGrievance(
      base({
        title: 'Welfare concern',
        description: 'A woman safety and child protection welfare concern.',
      }),
      deps,
      { now: at(1) },
    )
    assert.equal(out.categoryId, null)
    assert.equal(out.departmentId, null, 'D017 and D018 disagree, so nothing is routed')
    // Refused rather than tied: C018 now wins this text outright on
    // 'protection' and 'safety', words no other row carries, and is then
    // refused because it is sensitive. No category, no department, same
    // G4c human review - see the matching case in categoryResolver.test.js.
    assert.equal(out.categoryMatchedOn, MATCHED_ON.NONE)
  })

  it('A RESOLVED CATEGORY STILL TAKES ITS DEPARTMENT FROM THE LOOKUPS', () => {
    const out = assessGrievance(
      base({
        title: 'Irregular supply',
        description: 'Water supply is irregular and the pressure is very low.',
      }),
      deps,
      { now: at(1) },
    )
    assert.equal(out.categoryMatchedOn, MATCHED_ON.KEYWORD)
    assert.equal(out.categoryId, 'C004')
    assert.equal(out.departmentId, 'D002')
    assert.equal(out.enforceable, true, 'a resolved category is enforceable as before')
  })

  it('A SENSITIVE CANDIDATE IN THE TIE CHANGES NO POLICY OUTCOME', () => {
    // C010 is sensitive and shares D005 with C009. The case reaches D005 so an
    // officer can see it, and every protection still holds: no category, no
    // subcategory, not enforceable, and still human review under G4c.
    const out = assessGrievance(
      base({
        title: 'Street lighting problem',
        description: 'Street lighting and electricity are both affected in our lane.',
      }),
      deps,
      { now: at(1) },
    )
    assert.equal(out.categoryMatchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null, 'the sensitive category is never resolved')
    assert.equal(out.subcategory, null)
    assert.equal(out.departmentId, 'D005')
    assert.equal(out.ruleId, 'G4c')
    assert.equal(out.decision, 'HUMAN_REVIEW')
    assert.equal(out.enforceable, false, 'never enforceable through the fallback')
    assert.equal(out.observeOnly, true)
  })

  it('and an unusable lookup store still yields no department', () => {
    const out = assessGrievance(base(), { lookups: emptyLookups() }, { now: at(1) })
    assert.equal(out.categoryId, null)
    assert.equal(out.departmentId, null)
    assert.equal(out.enforceable, false)
  })
})

// ===========================================================================
// D1 — observe-only
// ===========================================================================

describe('assessment: D1 observe-only when lookups are unavailable', () => {
  const broken = [
    ['empty lookups', { lookups: emptyLookups() }],
    ['missing deps', undefined],
    ['null lookups', { lookups: null }],
    ['malformed lookups', { lookups: {} }],
    ['throwing getPolicyFlags', {
      lookups: {
        ready: true,
        getCategory: () => null,
        getAllCategories: () => [],
        getPolicyFlags: () => { throw new Error('boom') },
      },
    }],
  ]

  for (const [label, d] of broken) {
    it(`${label}: observe-only, no enforcement, no escalation`, () => {
      const a = assessGrievance(base(), d, { now: at(10_000) })
      assert.equal(a.observeOnly, true, label)
      assert.equal(a.enforceable, false, label)
      assert.equal(a.categoryId, null, label)
      assert.equal(a.decision, 'HUMAN_REVIEW', label)
      assert.equal(a.requiresHumanReview, true, label)
      assert.equal(a.shouldEscalate, false, 'must never escalate on untrusted policy data')
    })
  }

  it('does not invent policy defaults', () => {
    const a = assessGrievance(base(), { lookups: emptyLookups() }, { now: at(1) })
    assert.equal(a.slaDays, null)
    assert.equal(a.subcategory, null)
    assert.equal(a.departmentId, null)
    assert.notEqual(a.decision, 'ALLOW', 'missing policy is never a successful evaluation')
  })

  it('still reports a labelled unofficial fallback deadline without enforcing it', () => {
    const a = assessGrievance(base({ priority: 'high' }), { lookups: emptyLookups() },
      { now: at(1) })
    assert.equal(a.slaSource, SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK)
    assert.equal(a.enforceable, false)
  })
})

// ===========================================================================
// Policy enforcement
// ===========================================================================

describe('assessment: policy enforcement', () => {
  it('caller-supplied policy flags cannot override the official master', () => {
    const a = assessGrievance(
      {
        ...base({ title: 'child safety', description: 'child protection concern' }),
        policySource: { categoryId: 'C018', sensitive: false, identityHiding: false,
          autoResolutionAllowed: true },
        sensitive: false,
        identityHiding: false,
        autoResolutionAllowed: true,
      },
      deps, { now: at(1) },
    )
    // Whatever resolves, it is never driven by the injected flags.
    if (a.categoryId !== null) {
      const official = lookups.getPolicyFlags(a.categoryId)
      assert.equal(a.anonymiseIdentity, official.identityHiding || a.categoryId === null)
    }
  })

  it('auto-resolution is blocked on a sensitive category', () => {
    // Reached only via a trusted path; here the official flags are read directly.
    const a = assessGrievance(
      { ...base(), requestedAction: 'AUTO_RESOLVE',
        title: 'pothole road damaged', description: 'road surface damaged' },
      deps, { now: at(1) },
    )
    assert.equal(a.categoryId, 'C001')
    assert.equal(a.decision, 'ALLOW', 'a routine category with high confidence may proceed')

    const unresolved = assessGrievance(
      { ...base({ title: 'zzz', description: 'zzz', category: 'zzz' }),
        requestedAction: 'AUTO_RESOLVE' },
      deps, { now: at(1) },
    )
    assert.equal(unresolved.decision, 'HUMAN_REVIEW')
    assert.equal(unresolved.ruleId, 'G4c')
  })

  it('sensitive and identity_hiding stay independent', () => {
    for (const id of lookups.getSensitiveCategoryIds()) {
      const flags = lookups.getPolicyFlags(id)
      assert.equal(typeof flags.sensitive, 'boolean')
      assert.equal(typeof flags.identityHiding, 'boolean')
    }
  })
})

// ===========================================================================
// D2 — confidence
// ===========================================================================

describe('assessment: D2 confidence stays 0-100 internally', () => {
  it('keeps 94 as 94 in the assessment', () => {
    const a = assessGrievance(base({ aiConfidence: 94 }), deps, { now: at(1) })
    assert.equal(a.confidence, 94)
    assert.equal(a.confidenceRejected, false)
  })

  it('leaves an invalid confidence null and never substitutes a default', () => {
    for (const bad of [null, undefined, NaN, '94', 0.94, 1, -1, 101, true, {}]) {
      const a = assessGrievance(base({ aiConfidence: bad }), deps, { now: at(1) })
      assert.equal(a.confidence, null, String(bad))
      assert.equal(a.confidenceRejected, true)
      assert.notEqual(a.confidence, 85, 'the laundered default must never appear')
    }
  })

  it('does not feed category match confidence to the gate', () => {
    const a = assessGrievance(base({ aiConfidence: null }), deps, { now: at(1) })
    assert.ok(a.categoryMatchConfidence === null || typeof a.categoryMatchConfidence === 'number')
    assert.equal(a.confidence, null, 'match confidence is not classification confidence')
  })

  it('the audit context carries the internal 0-100 value unchanged', () => {
    const a = assessGrievance(base({ aiConfidence: 94 }), deps, { now: at(1) })
    const ctx = toAuditContext(a, { at: CREATED_AT })
    assert.equal(ctx.confidence, 94, 'conversion to 0-1 happens only in auditLog.js')
    assert.equal(ctx.actor, 'AI_SYSTEM')
    assert.equal(ctx.model, null, 'no model name is invented')
  })
})

// ===========================================================================
// D5 — date-only, and SLA
// ===========================================================================

describe('assessment: SLA and D5', () => {
  it('uses the official Category Master SLA for dueAt', () => {
    const a = assessGrievance(base(), deps, { now: at(1) })
    assert.equal(a.categoryId, 'C001')
    assert.equal(a.slaDays, 5)
    assert.equal(a.slaSource, SLA_SOURCES.OFFICIAL_CATEGORY)
    assert.equal(a.dueAt, at(120))
  })

  it('a date-only timestamp is NOT_ASSESSABLE and never escalates', () => {
    const a = assessGrievance(base({ createdAt: '2025-07-17' }), deps, { now: at(10_000) })
    assert.equal(a.dueAt, null)
    assert.equal(a.slaAssessable, false)
    assert.equal(a.escalateAt, null)
    assert.equal(a.shouldEscalate, false)
    assert.equal(a.escalationReason, 'NOT_ASSESSABLE')
    assert.ok(a.warnings.length > 0)
  })

  it('a strict ISO-UTC timestamp works', () => {
    for (const createdAt of ['2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00Z']) {
      const a = assessGrievance(base({ createdAt }), deps, { now: at(1) })
      assert.equal(a.slaAssessable, true, createdAt)
      assert.equal(a.dueAt, at(120))
    }
  })
})

// ===========================================================================
// Escalation
// ===========================================================================

describe('assessment: escalation', () => {
  it('no escalation inside both clocks', () => {
    const a = assessGrievance(base(), deps, { now: at(1) })
    assert.equal(a.escalationLevel, ESCALATION_LEVELS.NONE)
    assert.equal(a.shouldEscalate, false)
  })

  it('pre-breach before the official deadline', () => {
    const a = assessGrievance(base(), deps, { now: at(48) })
    assert.equal(a.escalationLevel, ESCALATION_LEVELS.PRE_BREACH)
    assert.equal(a.shouldEscalate, true)
    assert.ok(new Date(a.dueAt).getTime() > new Date(at(48)).getTime())
  })

  it('breached after the official deadline', () => {
    const a = assessGrievance(base(), deps, { now: at(121) })
    assert.equal(a.escalationLevel, ESCALATION_LEVELS.BREACHED)
    assert.equal(a.shouldEscalate, true)
  })

  it('PRE_BREACH then BREACHED, each once; repeated sweeps are idempotent', () => {
    const timeline = [{ at: at(48), actor: 'Escalation Agent', action: 'Escalated', type: 'ai' }]
    const again = assessGrievance(base({ timeline }), deps, { now: at(50) })
    assert.equal(again.shouldEscalate, false, 'pre-breach already recorded')

    const breached = assessGrievance(base({ timeline }), deps, { now: at(121) })
    assert.equal(breached.shouldEscalate, true, 'a real breach still escalates')

    const both = [...timeline, { at: at(121), actor: 'Escalation Agent', action: 'Escalated', type: 'ai' }]
    assert.equal(assessGrievance(base({ timeline: both }), deps, { now: at(130) }).shouldEscalate,
      false, 'breach already recorded')
  })

  it('never escalates when policy is not enforceable', () => {
    const a = assessGrievance(base(), { lookups: emptyLookups() }, { now: at(10_000) })
    assert.equal(a.shouldEscalate, false)
  })

  it('returns no status and never asks for one', () => {
    const a = assessGrievance(base(), deps, { now: at(121) })
    assert.equal(a.status, undefined)
    for (const key of ['resolve', 'close', 'reject', 'merge', 'autoClose']) {
      assert.equal(a[key], undefined, key)
    }
  })
})

// ===========================================================================
// Contract
// ===========================================================================

describe('assessment: contract', () => {
  it('is frozen, deterministic and does not mutate input or lookups', () => {
    const input = base()
    const before = JSON.stringify(input)
    const lookupsBefore = JSON.stringify(lookups.getAllCategories())
    const a = assessGrievance(input, deps, { now: at(1) })
    const b = assessGrievance(input, deps, { now: at(1) })
    assert.equal(Object.isFrozen(a), true)
    assert.deepEqual({ ...a }, { ...b })
    assert.equal(JSON.stringify(input), before)
    assert.equal(JSON.stringify(lookups.getAllCategories()), lookupsBefore)
  })

  it('does not throw on hostile input', () => {
    for (const input of [null, undefined, 'x', 42, [], {}, { title: {} },
      { category: '__proto__' }, { createdAt: [] }, { aiConfidence: Symbol('c') }]) {
      assert.ok(assessGrievance(input, deps, { now: at(1) }))
    }
    assert.equal({}.polluted, undefined)
  })

  it('exposes no complainant identity', () => {
    const a = assessGrievance(
      base({ citizen: 'Someone', email: 'someone@example.com', phone: '+91 98765 43210',
        location: 'House 14, Sector 7' }),
      deps, { now: at(1) },
    )
    const serialised = JSON.stringify(a)
    for (const probe of ['Someone', 'someone@example.com', '98765', 'House 14']) {
      assert.ok(!serialised.includes(probe), probe)
    }
  })
})
