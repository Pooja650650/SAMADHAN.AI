import assert from 'node:assert/strict'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Phase 4 Step 1 - the SUGGEST_DUPLICATE policy gate, OBSERVE ONLY.
//
// The single most important property asserted here: finding a duplicate
// changes NOTHING. Both complaints come out of an observation byte for byte
// as they went in - same status, same reference number, same timeline, same
// notifications - and the only thing written anywhere is one audit row.
//
// The second most important: an ALLOW recorded here is permission to SUGGEST
// and nothing more. MERGE_DUPLICATE is never requested, and the gate still
// refuses it unconditionally.
//
// Temporary database only, guarded before the first DB-dependent import.
// index.js is never imported and no server is started. Lookups are SYNTHETIC
// rows built in memory - no official dataset file is read and nothing is
// loaded into any database - which also lets the sensitive and
// identity_hiding flags be set exactly where a test needs them.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'duppolicy' })

const { db } = await openDatabase()
const { getAuditRecords } = await import('../src/repository.js')
const { DUPLICATE_AGENT, OBSERVE_OUTCOMES, evaluateDuplicatePolicy, observeDuplicates } =
  await import('../src/duplicatePolicy.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { evaluatePolicy } = await import('../src/policy/gate.js')
const { ALWAYS_HUMAN_REVIEW_ACTIONS } = await import('../src/policy/rules.js')

after(() => {
  resetLookups()
})

// ---- synthetic lookups ----------------------------------------------------

const category = (id, over = {}) => ({
  category_id: id,
  category: `Category ${id}`,
  subcategory: 'General',
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  ...over,
})

const LOOKUPS = buildLookupsFromRows({
  categories: [
    category('C001'),
    category('C018', { sensitive: true, auto_resolution_allowed: false }),
    category('C020', { identity_hiding: true }),
  ],
  departments: [{ department_id: 'D01', department_name: 'Public Works' }],
})

const EMPTY_LOOKUPS = buildLookupsFromRows({ categories: [], departments: [] })

// ---- fixtures -------------------------------------------------------------

const BASE_TEXT = 'Large pothole on the main road near the bus stop causing accidents'
const UNRELATED_TEXT = 'Garbage collection has been missed behind the vegetable market'
const AT = '2026-06-10T10:00:00.000Z'
const EARLIER = '2026-06-09T10:00:00.000Z'

const INSERT = db.prepare(`
  INSERT INTO grievances (
    id, title, description, citizen, category, department, location, status,
    priority, channel, created_at, updated_at, sla_hours, due_at, tags, category_id
  ) VALUES (?, ?, '', 'Test Citizen', 'Infrastructure', 'Public Works', ?, ?, 'medium', 'Web', ?, ?, 48, ?, '[]', ?)
`)

function seed(id, description, over = {}) {
  const row = { location: 'Ward 7', status: 'open', createdAt: EARLIER, categoryId: 'C001', ...over }
  INSERT.run(id, description, row.location, row.status, row.createdAt, row.createdAt, row.createdAt, row.categoryId)
  return id
}

function incoming(over = {}) {
  return {
    id: 'GRV-INCOMING',
    categoryId: 'C001',
    title: '',
    description: BASE_TEXT,
    location: 'Ward 7',
    broadLocationTaluka: null,
    createdAt: AT,
    ...over,
  }
}

const countAudit = () => db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
const countTimeline = () => db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n
const countNotifications = () => db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n
const grievanceRow = (id) => db.prepare('SELECT * FROM grievances WHERE id = ?').get(id)

beforeEach(() => {
  db.exec('DELETE FROM audit_log')
  db.exec('DELETE FROM timeline_events')
  // Stage 2B-1: suggestions hold real foreign keys into `grievances` declared
  // NO ACTION, so the child rows must go first. That the delete would
  // otherwise FAIL is the retention guarantee working, not a nuisance.
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM grievances')
  setLookups(LOOKUPS)
})

// ---------------------------------------------------------------------------

describe('the action evaluated is SUGGEST_DUPLICATE, never MERGE_DUPLICATE', () => {
  it('the gate is asked about SUGGEST_DUPLICATE and answers ALLOW/G8', () => {
    const decision = evaluateDuplicatePolicy({
      actor: 'AI_SYSTEM',
      categoryId: 'C001',
      lookups: LOOKUPS,
    })
    assert.equal(decision.decision, 'ALLOW')
    assert.equal(decision.ruleId, 'G8')
    assert.equal(decision.requiresHumanReview, false)
    // Exactly what the gate would say if asked directly, with nothing added.
    assert.deepEqual(decision, {
      ...evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'SUGGEST_DUPLICATE',
        categoryId: 'C001',
        policySource: LOOKUPS.getPolicyFlags('C001'),
      }),
    })
  })

  it('the recorded action is SUGGEST_DUPLICATE and MERGE_DUPLICATE appears nowhere', () => {
    seed('GRV-EXISTING', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED)
    const rows = getAuditRecords('GRV-INCOMING')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'SUGGEST_DUPLICATE')

    const everything = JSON.stringify(db.prepare('SELECT * FROM audit_log').all())
    assert.ok(!everything.includes('MERGE_DUPLICATE'), 'a merge must never be recorded')
  })

  it('an ALLOW to suggest is still not permission to merge', () => {
    // The same actor, the same category, the merge action: still stopped.
    const merge = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'MERGE_DUPLICATE',
      categoryId: 'C001',
      policySource: LOOKUPS.getPolicyFlags('C001'),
    })
    assert.equal(merge.decision, 'HUMAN_REVIEW')
    assert.equal(merge.ruleId, 'P5')
    assert.ok(ALWAYS_HUMAN_REVIEW_ACTIONS.includes('MERGE_DUPLICATE'))
    assert.ok(!ALWAYS_HUMAN_REVIEW_ACTIONS.includes('SUGGEST_DUPLICATE'))
  })

  it('a citizen may never suggest a duplicate', () => {
    const decision = evaluateDuplicatePolicy({
      actor: 'CITIZEN',
      categoryId: 'C001',
      lookups: LOOKUPS,
    })
    assert.equal(decision.decision, 'BLOCK')
    assert.equal(decision.ruleId, 'A1')
    assert.equal(decision.requiresHumanReview, true)
  })
})

describe('exactly one audit row, and only when something was suggested', () => {
  it('one qualifying intake writes exactly one audit row', () => {
    seed('GRV-A', BASE_TEXT)
    seed('GRV-B', BASE_TEXT)

    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(observed.candidateCount, 2, 'two candidates')
    assert.equal(countAudit(), 1, 'but still exactly ONE audit row')

    const record = getAuditRecords('GRV-INCOMING')[0]
    assert.equal(record.actor, 'AI_SYSTEM')
    assert.equal(record.agent, DUPLICATE_AGENT)
    assert.equal(record.categoryId, 'C001')
    assert.equal(record.at, AT)
    assert.equal(record.model, null, 'no model ran, so none may be claimed')
    assert.equal(record.confidence, null, 'a lexical score is not a classification confidence')
  })

  it('the gate decision and the review demand are recorded faithfully', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    const record = getAuditRecords('GRV-INCOMING')[0]

    const expected = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'SUGGEST_DUPLICATE',
      categoryId: 'C001',
      policySource: LOOKUPS.getPolicyFlags('C001'),
    })
    assert.equal(record.decision, expected.decision)
    assert.equal(record.ruleId, expected.ruleId)
    assert.equal(record.requiresHumanReview, expected.requiresHumanReview)
    assert.equal(record.anonymiseIdentity, expected.anonymiseIdentity)
    assert.equal(observed.decision, expected.decision)
    assert.equal(observed.requiresHumanReview, expected.requiresHumanReview)
  })

  it('no candidate means no audit row at all', () => {
    seed('GRV-OTHER', UNRELATED_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.NO_CANDIDATES)
    assert.equal(countAudit(), 0, 'the queue must not fill with observations of nothing')
  })

  it('an empty table means no audit row at all', () => {
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.SEARCH_SKIPPED)
    assert.equal(observed.searchReason, 'NO_ELIGIBLE_ROWS')
    assert.equal(countAudit(), 0)
  })

  it('repeated observation of the same intake writes one row each time, never a merge', () => {
    seed('GRV-A', BASE_TEXT)
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(countAudit(), 2, 'append-only: an observation is never rewritten')
    const actions = db.prepare('SELECT DISTINCT action FROM audit_log').all().map((r) => r.action)
    assert.deepEqual(actions, ['SUGGEST_DUPLICATE'])
  })
})

describe('D1 - nothing is claimed when policy cannot be applied', () => {
  it('an unresolved category is not evaluated', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming({ categoryId: null }), {
      lookups: LOOKUPS,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)
    assert.equal(countAudit(), 0)
  })

  it('a category absent from the master is not evaluated', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming({ categoryId: 'C999' }), {
      lookups: LOOKUPS,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)
    assert.equal(countAudit(), 0)
  })

  it('unloaded lookups mean no evaluation and no review demand', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: EMPTY_LOOKUPS, at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)
    assert.equal(countAudit(), 0)
    assert.equal(evaluateDuplicatePolicy({ actor: 'AI_SYSTEM', categoryId: 'C001', lookups: EMPTY_LOOKUPS }), null)
  })

  it('a broken lookup is treated as unavailable, not as an error', () => {
    seed('GRV-A', BASE_TEXT)
    const hostile = {
      ready: true,
      getPolicyFlags() {
        throw new Error('lookup exploded')
      },
    }
    const observed = observeDuplicates(incoming(), { lookups: hostile, at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)
    assert.equal(countAudit(), 0)
  })
})

describe('sensitive and identity-hidden categories are refused BEFORE retrieval', () => {
  /** A handle that proves it was never read: touching it is an error. */
  const forbidden = {
    prepare() {
      throw new Error('the database must not be read for this category')
    },
  }

  it('a sensitive incoming complaint never reaches the search', () => {
    seed('GRV-A', BASE_TEXT, { categoryId: 'C018' })
    const observed = observeDuplicates(incoming({ categoryId: 'C018' }), {
      lookups: LOOKUPS,
      database: forbidden,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.SENSITIVE_CATEGORY)
    assert.equal(observed.candidateCount, 0)
    assert.equal(countAudit(), 0)
  })

  it('an identity-hiding incoming complaint never reaches the search', () => {
    seed('GRV-A', BASE_TEXT, { categoryId: 'C020' })
    const observed = observeDuplicates(incoming({ categoryId: 'C020' }), {
      lookups: LOOKUPS,
      database: forbidden,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.IDENTITY_HIDDEN_CATEGORY)
    assert.equal(observed.candidateCount, 0)
    assert.equal(countAudit(), 0)
  })

  it('the refusal is the category policy, not the row flags', () => {
    // The stored rows carry NULL flags, exactly as repository.js leaves them.
    seed('GRV-A', BASE_TEXT, { categoryId: 'C018' })
    assert.equal(grievanceRow('GRV-A').sensitive, null)
    const observed = observeDuplicates(incoming({ categoryId: 'C018' }), {
      lookups: LOOKUPS,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.SENSITIVE_CATEGORY)
  })
})

describe('observation changes nothing', () => {
  it('neither complaint is altered in any way', () => {
    seed('GRV-A', BASE_TEXT)
    seed('GRV-B', BASE_TEXT)
    const before = [grievanceRow('GRV-A'), grievanceRow('GRV-B')]
    const timelineBefore = countTimeline()
    const notificationsBefore = countNotifications()

    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED)

    assert.deepEqual([grievanceRow('GRV-A'), grievanceRow('GRV-B')], before, 'rows must be untouched')
    assert.equal(countTimeline(), timelineBefore, 'no timeline event')
    assert.equal(countNotifications(), notificationsBefore, 'no notification')
  })

  it('both reference numbers survive, because neither row is written to', () => {
    seed('GRV-2026-0001', BASE_TEXT)
    const before = grievanceRow('GRV-2026-0001')
    observeDuplicates(incoming({ id: 'GRV-2026-0002' }), { lookups: LOOKUPS, at: AT })

    assert.equal(grievanceRow('GRV-2026-0001').id, 'GRV-2026-0001')
    assert.equal(grievanceRow('GRV-2026-0001').status, before.status)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
  })

  it('no link, merge or decision table is created anywhere', () => {
    seed('GRV-A', BASE_TEXT)
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name)

    // Two duplicate tables exist as of Stage 2B-3: AI suggestions and the
    // append-only history of human decisions. Neither links nor merges
    // anything - that is asserted behaviourally in duplicateDecisions.test.js.
    assert.deepEqual(
      tables.filter((name) => /duplicate/i.test(name)).sort(),
      ['duplicate_decisions', 'duplicate_suggestions'],
      'only suggestions and decisions may exist',
    )
    assert.ok(!tables.includes('duplicate_links'), 'no link table may exist')
    assert.equal(tables.filter((name) => /merge|link/i.test(name)).length, 0)

    // The observe-only AI path must still write no decision of its own.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM duplicate_decisions').get().n, 0)

    const columns = db.prepare('PRAGMA table_info(grievances)').all().map((c) => c.name)
    assert.equal(columns.filter((name) => /duplicate|merge|linked/i.test(name)).length, 0)
  })

  it('the outcome carries ids and counts only - never complaint text', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.deepEqual([...observed.candidateIds], ['GRV-A'])
    const serialised = JSON.stringify(observed)
    assert.ok(!serialised.includes('pothole'))
    assert.ok(!serialised.includes('Ward 7'))
    assert.ok(!serialised.includes('Test Citizen'))
    assert.ok(Object.isFrozen(observed))
  })
})

describe('an audit failure never costs a citizen their complaint', () => {
  it('an invalid audit timestamp loses the evidence, not the grievance', () => {
    seed('GRV-A', BASE_TEXT)
    const before = db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n

    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: 'not-a-timestamp' })

    assert.equal(observed.status, OBSERVE_OUTCOMES.AUDIT_FAILED)
    assert.equal(observed.observed, false)
    assert.equal(countAudit(), 0, 'nothing invalid may be persisted')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, before)
    assert.deepEqual(grievanceRow('GRV-A').status, 'open')
  })

  it('an unwritable audit table is swallowed and never thrown at the pipeline', () => {
    seed('GRV-A', BASE_TEXT)
    db.exec('ALTER TABLE audit_log RENAME TO audit_log_parked')
    try {
      const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
      assert.equal(observed.status, OBSERVE_OUTCOMES.AUDIT_FAILED)
      assert.equal(observed.observed, false)
      // The candidates were still found; only the evidence was lost.
      assert.equal(observed.candidateCount, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
      assert.equal(grievanceRow('GRV-A').status, 'open')
    } finally {
      db.exec('ALTER TABLE audit_log_parked RENAME TO audit_log')
    }
  })

  it('an unrecognised actor is BLOCKED and still recorded, never silently dropped', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'NOT_AN_ACTOR',
      at: AT,
    })

    // The gate blocks it, and the blocked attempt remains auditable under the
    // narrow sentinel licence in policy/audit.js - the actor string itself is
    // untrusted and must never be stored.
    assert.equal(observed.decision, 'BLOCK')
    assert.equal(observed.ruleId, 'G2')
    assert.equal(observed.requiresHumanReview, true)
    assert.equal(countAudit(), 1)

    const record = getAuditRecords('GRV-INCOMING')[0]
    assert.equal(record.actor, 'UNKNOWN_ACTOR')
    assert.equal(record.action, 'SUGGEST_DUPLICATE')
    assert.notEqual(record.actor, 'NOT_AN_ACTOR', 'the supplied label must not be stored')
  })

  it('a malformed grievance is a safe no-op', () => {
    for (const bad of [null, undefined, 'GRV-1', 7]) {
      const observed = observeDuplicates(bad, { lookups: LOOKUPS, at: AT })
      assert.ok(
        [OBSERVE_OUTCOMES.SEARCH_SKIPPED, OBSERVE_OUTCOMES.POLICY_UNAVAILABLE].includes(
          observed.status,
        ),
        `unexpected status ${observed.status}`,
      )
      assert.equal(countAudit(), 0)
    }
  })
})

// ---------------------------------------------------------------------------
// Step 1A remediation: M-1 (authorise before retrieving) and L-4 (`observed`
// must mean what it says).
// ---------------------------------------------------------------------------

/**
 * A database handle that fails loudly if anything tries to read through it.
 * Passing this is how a test PROVES retrieval never happened, rather than
 * inferring it from an empty result that could have come from anywhere.
 */
const forbiddenDatabase = {
  prepare() {
    throw new Error('retrieval attempted: the gate had not authorised it')
  },
}

describe('M-1: the gate is asked BEFORE anything is retrieved', () => {
  it('a CITIZEN is refused without the database ever being touched', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'CITIZEN',
      database: forbiddenDatabase,
      at: AT,
    })

    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_REFUSED)
    assert.equal(observed.decision, 'BLOCK')
    assert.equal(observed.ruleId, 'A1')
  })

  it('a blocked actor receives NO candidate ids and no derived information', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'CITIZEN',
      database: forbiddenDatabase,
      at: AT,
    })

    assert.deepEqual([...observed.candidateIds], [], 'not one id may be returned')
    assert.equal(observed.candidateCount, 0)
    const serialised = JSON.stringify(observed)
    assert.ok(!serialised.includes('GRV-A'), 'no other grievance may appear in the result')
    assert.ok(!serialised.includes('pothole'), 'and certainly no complaint text')
  })

  it('an unrecognised actor is refused before retrieval too', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'NOT_AN_ACTOR',
      database: forbiddenDatabase,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_REFUSED)
    assert.equal(observed.decision, 'BLOCK')
    assert.equal(observed.ruleId, 'G2')
    assert.deepEqual([...observed.candidateIds], [])
  })

  it('HUMAN_REVIEW also fails closed: a malformed policy record retrieves nothing', () => {
    // G3 - the gate could not apply policy. Reading other citizens' complaints
    // on the strength of a record the gate rejected is exactly what to refuse.
    const malformed = {
      ready: true,
      getPolicyFlags: () => ({
        categoryId: 'C001',
        sensitive: 'false', // a string, not a boolean
        identityHiding: false,
        autoResolutionAllowed: true,
      }),
    }
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: malformed,
      actor: 'AI_SYSTEM',
      database: forbiddenDatabase,
      at: AT,
    })

    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_REFUSED)
    assert.equal(observed.decision, 'HUMAN_REVIEW')
    assert.equal(observed.ruleId, 'G3')
    assert.deepEqual([...observed.candidateIds], [])
  })

  it('the refusal is still recorded, with its real rule metadata', () => {
    seed('GRV-A', BASE_TEXT)
    observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'CITIZEN',
      database: forbiddenDatabase,
      at: AT,
    })

    assert.equal(countAudit(), 1, 'a refused attempt is worth recording')
    const record = getAuditRecords('GRV-INCOMING')[0]
    assert.equal(record.action, 'SUGGEST_DUPLICATE')
    assert.equal(record.decision, 'BLOCK')
    assert.equal(record.ruleId, 'A1')
    assert.equal(record.requiresHumanReview, true)
    assert.equal(record.actor, 'CITIZEN')
    assert.equal(record.agent, DUPLICATE_AGENT)
  })

  it('a refusal whose audit cannot be written still never throws', () => {
    seed('GRV-A', BASE_TEXT)
    db.exec('ALTER TABLE audit_log RENAME TO audit_log_parked')
    try {
      const observed = observeDuplicates(incoming(), {
        lookups: LOOKUPS,
        actor: 'CITIZEN',
        database: forbiddenDatabase,
        at: AT,
      })
      assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_REFUSED)
      assert.equal(observed.observed, false)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
    } finally {
      db.exec('ALTER TABLE audit_log_parked RENAME TO audit_log')
    }
  })

  it('the AI_SYSTEM pipeline path is unchanged - it still retrieves and observes', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED)
    assert.equal(observed.decision, 'ALLOW')
    assert.equal(observed.ruleId, 'G8')
    assert.deepEqual([...observed.candidateIds], ['GRV-A'])
    assert.equal(countAudit(), 1)
  })

  it('sensitive and identity-hidden refusals still precede BOTH the gate and retrieval', () => {
    for (const [categoryId, expected] of [
      ['C018', OBSERVE_OUTCOMES.SENSITIVE_CATEGORY],
      ['C020', OBSERVE_OUTCOMES.IDENTITY_HIDDEN_CATEGORY],
    ]) {
      db.exec('DELETE FROM audit_log')
      seed(`GRV-${categoryId}`, BASE_TEXT, { categoryId })
      const observed = observeDuplicates(incoming({ categoryId }), {
        lookups: LOOKUPS,
        database: forbiddenDatabase,
        at: AT,
      })
      assert.equal(observed.status, expected)
      assert.equal(countAudit(), 0, 'no gate call, so no audit row either')
      assert.deepEqual([...observed.candidateIds], [])
    }
  })
})

describe('L-4: `observed` means exactly one thing', () => {
  it('true ONLY for an allowed, recorded suggestion', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(observed.observed, true)
    assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED)
    assert.equal(observed.decision, 'ALLOW')
  })

  it('false for a BLOCK, which is never a successful suggestion', () => {
    seed('GRV-A', BASE_TEXT)
    const observed = observeDuplicates(incoming(), {
      lookups: LOOKUPS,
      actor: 'CITIZEN',
      database: forbiddenDatabase,
      at: AT,
    })
    assert.equal(observed.observed, false)
    assert.notEqual(observed.status, OBSERVE_OUTCOMES.OBSERVED)
  })

  it('false for every other outcome', () => {
    // no candidates
    seed('GRV-OTHER', UNRELATED_TEXT)
    assert.equal(observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT }).observed, false)

    // policy unavailable
    assert.equal(
      observeDuplicates(incoming({ categoryId: 'C999' }), { lookups: LOOKUPS, at: AT }).observed,
      false,
    )

    // audit failure on an otherwise successful suggestion
    db.exec('DELETE FROM grievances')
    seed('GRV-A', BASE_TEXT)
    db.exec('ALTER TABLE audit_log RENAME TO audit_log_parked')
    try {
      const failed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
      assert.equal(failed.status, OBSERVE_OUTCOMES.AUDIT_FAILED)
      assert.equal(failed.observed, false, 'an unrecorded suggestion is not an observation')
    } finally {
      db.exec('ALTER TABLE audit_log_parked RENAME TO audit_log')
    }
  })
})