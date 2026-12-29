import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import {
  POLICY_SOURCES,
  REVIEW_REASONS,
  dueAtFor,
  resolveEffectivePolicy,
} from '../src/policy/effectivePolicy.js'

// ---------------------------------------------------------------------------
// THE EFFECTIVE POLICY ENGINE (HackFusion extension 01).
//
// THE FOUR CLAIMS THIS SUITE DEFENDS, taken from the supplied README:
//
//   "A match replaces department and SLA days."        - and NOTHING else.
//   "require_review=True adds review."
//   "False cannot remove master protections."
//   "No match means master defaults."
//
// plus the two approved decisions:
//
//   G1  sensitive OR identity_hiding OR auto_resolution_allowed=false
//       => human review is mandatory.
//   G2  a deadline is always counted from the ORIGINAL createdAt.
//
// PURE THROUGHOUT. No database, no clock, no fixture file - the local rule is
// passed in, exactly as the module expects a caller to pass it.
// ---------------------------------------------------------------------------

const category = (id, over = {}) => ({
  category_id: id,
  category: 'Roads and Infrastructure',
  subcategory: 'Potholes / damaged roads',
  responsible_department_id: 'D021',
  sla_days: 4,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  default_priority: 'HIGH',
  ...over,
})

const LOOKUPS = buildLookupsFromRows({
  categories: [
    category('C001'),
    category('C005', { sensitive: true, identity_hiding: true, auto_resolution_allowed: false }),
    category('C014', { identity_hiding: true }),
    category('C027', { auto_resolution_allowed: false }),
    category('C099', { sla_days: 0 }), // an unusable master deadline
  ],
  departments: [
    { department_id: 'D001', department_name: 'Public Works' },
    { department_id: 'D021', department_name: 'Road Inspection Cell' },
  ],
})

const rule = (over = {}) => ({
  policy_version: 'V2',
  category_id: 'C001',
  taluka: 'Bhokar',
  department_id: 'D001',
  sla_days: 3,
  require_review: false,
  ...over,
})

const resolve = (input) => resolveEffectivePolicy(input, { lookups: LOOKUPS })

// ===========================================================================
// No match means master defaults
// ===========================================================================

describe('effective policy: no local rule means the master applies', () => {
  it('no rule at all: department and SLA come from the master', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Nanded', localRule: null })
    assert.equal(e.departmentId, 'D021')
    assert.equal(e.slaDays, 4)
    assert.equal(e.departmentSource, POLICY_SOURCES.MASTER)
    assert.equal(e.slaSource, POLICY_SOURCES.MASTER)
    assert.equal(e.localRuleApplied, false)
    assert.equal(e.enforceable, true)
  })

  it('NO TALUKA means no rule can apply, even if one is handed in', () => {
    // A complaint whose place never resolved must not be rerouted by a rule
    // written for somewhere else.
    const e = resolve({ categoryId: 'C001', taluka: null, localRule: rule() })
    assert.equal(e.departmentId, 'D021')
    assert.equal(e.slaDays, 4)
    assert.equal(e.localRuleApplied, false)
  })

  it('A RULE FOR A DIFFERENT PLACE IS IGNORED', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Nanded', localRule: rule({ taluka: 'Bhokar' }) })
    assert.equal(e.departmentId, 'D021')
    assert.equal(e.localRuleApplied, false)
  })

  it('A RULE FOR A DIFFERENT CATEGORY IS IGNORED', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule({ category_id: 'C002' }) })
    assert.equal(e.departmentId, 'D021')
    assert.equal(e.localRuleApplied, false)
  })
})

// ===========================================================================
// A match replaces department and SLA days - and nothing else
// ===========================================================================

describe('effective policy: a matching rule replaces exactly two fields', () => {
  it('department and SLA are replaced, with the master values still reported', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule() })
    assert.equal(e.departmentId, 'D001')
    assert.equal(e.slaDays, 3)
    assert.equal(e.departmentSource, POLICY_SOURCES.LOCAL_RULE)
    assert.equal(e.slaSource, POLICY_SOURCES.LOCAL_RULE)
    assert.equal(e.localRuleApplied, true)
    assert.equal(e.masterDepartmentId, 'D021', 'the master value is still reported')
    assert.equal(e.masterSlaDays, 4)
  })

  it('THE SAFETY FLAGS ARE NEVER TAKEN FROM THE RULE', () => {
    // The decisive test. A hand-edited local_rules.csv carrying safety fields
    // must not be able to unlock automation or strip a protection.
    const hostile = rule({
      category_id: 'C005',
      sensitive: false,
      identity_hiding: false,
      auto_resolution_allowed: true,
    })
    const e = resolveEffectivePolicy(
      { categoryId: 'C005', taluka: 'Bhokar', localRule: hostile },
      { lookups: LOOKUPS },
    )
    assert.equal(e.sensitive, true, 'the master says sensitive and the master wins')
    assert.equal(e.identityHiding, true)
    assert.equal(e.autoResolutionAllowed, false)
    assert.equal(e.requiresHumanReview, true)
  })

  it('an unusable local SLA falls back to the master and says so', () => {
    // `true` is in this list on purpose: a blanket Number() coercion would
    // turn it into 1, silently giving the case a one-day deadline.
    for (const bad of [0, -3, 2.5, null, undefined, 9999, true, '', '3.5', '3abc', {}]) {
      const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule({ sla_days: bad }) })
      assert.equal(e.slaDays, 4, `sla_days ${JSON.stringify(bad)} must not be applied`)
      assert.equal(e.slaSource, POLICY_SOURCES.MASTER)
      assert.ok(e.warnings.some((w) => /unusable sla_days/.test(w)))
    }
  })

  it('a digit STRING is accepted, because a row may arrive from another driver', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule({ sla_days: '3' }) })
    assert.equal(e.slaDays, 3)
    assert.equal(e.slaSource, POLICY_SOURCES.LOCAL_RULE)
  })

  it('a rule naming no department falls back to the master department', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule({ department_id: '' }) })
    assert.equal(e.departmentId, 'D021')
    assert.equal(e.departmentSource, POLICY_SOURCES.MASTER)
    assert.equal(e.slaDays, 3, 'the SLA half of the same rule still applies')
  })
})

// ===========================================================================
// Review is a ratchet
// ===========================================================================

describe('effective policy: require_review adds, never removes', () => {
  it('require_review=True adds a demand on an otherwise clean category', () => {
    const clean = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule() })
    assert.equal(clean.requiresHumanReview, false, 'precondition: nothing demands review')

    const e = resolve({
      categoryId: 'C001',
      taluka: 'Bhokar',
      localRule: rule({ require_review: true }),
    })
    assert.equal(e.requiresHumanReview, true)
    assert.deepEqual([...e.reviewReasons], [REVIEW_REASONS.LOCAL_RULE_REQUIRES_REVIEW])
  })

  it('require_review=False CANNOT REMOVE A MASTER PROTECTION', () => {
    for (const id of ['C005', 'C014', 'C027']) {
      const e = resolveEffectivePolicy(
        { categoryId: id, taluka: 'Bhokar', localRule: rule({ category_id: id, require_review: false }) },
        { lookups: LOOKUPS },
      )
      assert.equal(e.requiresHumanReview, true, `${id} must still demand review`)
    }
  })

  it('the integer 1 is accepted as True, the way SQLite stores it', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule({ require_review: 1 }) })
    assert.equal(e.requiresHumanReview, true)
  })
})

// ===========================================================================
// G1
// ===========================================================================

describe('effective policy: G1 - when a person must see the case', () => {
  const cases = [
    ['C005', 'sensitive + identity hiding + no automation', [
      REVIEW_REASONS.SENSITIVE,
      REVIEW_REASONS.IDENTITY_HIDING,
      REVIEW_REASONS.AUTOMATION_NOT_ALLOWED,
    ]],
    ['C014', 'identity hiding ALONE', [REVIEW_REASONS.IDENTITY_HIDING]],
    ['C027', 'automation not allowed ALONE', [REVIEW_REASONS.AUTOMATION_NOT_ALLOWED]],
  ]

  for (const [id, label, reasons] of cases) {
    it(`${label} demands review`, () => {
      const e = resolveEffectivePolicy({ categoryId: id, taluka: null }, { lookups: LOOKUPS })
      assert.equal(e.requiresHumanReview, true)
      assert.deepEqual([...e.reviewReasons], reasons)
    })
  }

  it('a clean category demands nothing', () => {
    const e = resolve({ categoryId: 'C001', taluka: null })
    assert.equal(e.requiresHumanReview, false)
    assert.deepEqual([...e.reviewReasons], [])
  })

  it('AN UNKNOWN CATEGORY ALWAYS DEMANDS REVIEW and establishes nothing', () => {
    for (const id of [null, '', 'C-NOPE', undefined]) {
      const e = resolveEffectivePolicy({ categoryId: id, taluka: 'Bhokar' }, { lookups: LOOKUPS })
      assert.equal(e.requiresHumanReview, true)
      assert.deepEqual([...e.reviewReasons], [REVIEW_REASONS.UNKNOWN_CATEGORY])
      assert.equal(e.departmentId, null)
      assert.equal(e.slaDays, null)
      assert.equal(e.enforceable, false)
      assert.equal(e.localRuleApplied, false)
    }
  })

  it('UNUSABLE LOOKUPS fail closed, never open', () => {
    for (const deps of [undefined, {}, { lookups: null }, { lookups: {} }]) {
      const e = resolveEffectivePolicy({ categoryId: 'C001', taluka: 'Bhokar' }, deps)
      assert.equal(e.enforceable, false)
      assert.equal(e.requiresHumanReview, true)
      assert.equal(e.departmentId, null)
    }
  })

  it('a lookups object that THROWS is treated as unknown, not as permission', () => {
    const e = resolveEffectivePolicy(
      { categoryId: 'C001', taluka: 'Bhokar' },
      { lookups: { getPolicyFlags: () => { throw new Error('boom') }, getCategory: () => null } },
    )
    assert.equal(e.enforceable, false)
    assert.equal(e.requiresHumanReview, true)
  })
})

// ===========================================================================
// G2
// ===========================================================================

describe('effective policy: G2 - the deadline is anchored to the original date', () => {
  const ORIGINAL = '2026-12-20T09:30:00.000Z'

  it('counts calendar days forward from the ORIGINAL submission', () => {
    assert.equal(dueAtFor(ORIGINAL, 4), '2026-12-24T09:30:00.000Z')
    assert.equal(dueAtFor(ORIGINAL, 3), '2026-12-23T09:30:00.000Z')
  })

  it('A SHORTER POLICY MOVES THE DEADLINE WITHOUT RESTARTING THE CLOCK', () => {
    // The case was submitted on the 20th under a 4-day policy. A later
    // activation shortens it to 3 days. The deadline must become the 23rd -
    // measured from the 20th - and never "three days from today".
    const before = dueAtFor(ORIGINAL, 4)
    const after = dueAtFor(ORIGINAL, 3)
    assert.equal(before, '2026-12-24T09:30:00.000Z')
    assert.equal(after, '2026-12-23T09:30:00.000Z')
    assert.ok(new Date(after) < new Date(before), 'the deadline moved earlier')
  })

  it('an unusable number of days yields no deadline, never a guess', () => {
    for (const bad of [0, -1, 2.5, null, undefined, '4', 400]) {
      assert.equal(dueAtFor(ORIGINAL, bad), null)
    }
  })

  it('a non ISO-8601 UTC timestamp yields no deadline', () => {
    for (const bad of ['2026-12-20', '20/12/2026', '', null, 'yesterday']) {
      assert.equal(dueAtFor(bad, 4), null)
    }
  })
})

// ===========================================================================
// Explainability
// ===========================================================================

describe('effective policy: an officer can see WHY', () => {
  it('names the local rule, the master it replaced, and the review reason', () => {
    const e = resolve({
      categoryId: 'C001',
      taluka: 'Bhokar',
      localRule: rule({ require_review: true }),
    })
    const text = e.explanation.join(' ')
    assert.match(text, /Department D001 comes from the local rule/)
    assert.match(text, /would have routed this to D021/)
    assert.match(text, /deadline of 3 day\(s\) comes from the local rule/)
    assert.match(text, /master allows 4 day\(s\)/)
    assert.match(text, /A person must review this case: LOCAL_RULE_REQUIRES_REVIEW/)
  })

  it('says plainly when the master applied and no rule covered the place', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Nanded', localRule: null })
    const text = e.explanation.join(' ')
    assert.match(text, /comes from the category master/)
    assert.match(text, /no local rule covers Nanded/)
  })

  it('an unusable master deadline is reported rather than invented', () => {
    const e = resolveEffectivePolicy({ categoryId: 'C099', taluka: null }, { lookups: LOOKUPS })
    assert.equal(e.slaDays, null)
    assert.ok(e.warnings.some((w) => /No usable deadline/.test(w)))
  })

  it('the whole result is frozen', () => {
    const e = resolve({ categoryId: 'C001', taluka: 'Bhokar', localRule: rule() })
    assert.ok(Object.isFrozen(e))
    assert.ok(Object.isFrozen(e.reviewReasons))
    assert.ok(Object.isFrozen(e.explanation))
  })
})
