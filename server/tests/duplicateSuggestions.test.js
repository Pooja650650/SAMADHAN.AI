import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Phase 4 Stage 2B-1 - persistence of AI-generated duplicate SUGGESTIONS.
//
// The properties that matter most: a suggestion is stored ONLY on the path
// that was already authorised and audited, storing it changes nothing about
// either complaint, and the stored history cannot be erased as a side effect
// of deleting something else.
//
// Temporary database only, guarded before the first DB-dependent import.
// index.js is never imported and no server is started. Schema-level tests use
// a private in-memory database so they can delete freely without disturbing
// the file-backed one.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'dupsuggest' })

const { db } = await openDatabase()
const { applyPhase1Migration, NEW_TABLES, NEW_INDEXES } = await import('../src/data/migrations.js')
const {
  DUPLICATE_SUGGESTIONS_INDEXES,
  DUPLICATE_SUGGESTIONS_TABLE,
  SKIP_REASONS,
  countDuplicateSuggestions,
  createDuplicateSuggestionSchema,
  listDuplicateSuggestions,
  pairKey,
  recordDuplicateSuggestions,
} = await import('../src/data/duplicateSuggestions.js')
const { OBSERVE_OUTCOMES, observeDuplicates } = await import('../src/duplicatePolicy.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { evaluatePolicy } = await import('../src/policy/gate.js')
const { listReviewQueue } = await import('../src/repository.js')

after(() => {
  resetLookups()
})

// ---- fixtures -------------------------------------------------------------

const category = (id, name, sub, over = {}) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  responsible_department_id: 'D01',
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  ...over,
})

const CATEGORY_ROWS = [
  category('C001', 'Road', 'Pothole'),
  category('C002', 'Water', 'Pipeline'),
  category('C003', 'Sanitation', 'Garbage'),
  category('C004', 'Electricity', 'Streetlamp'),
  category('C005', 'Safety', 'Stray'),
]
const DEPARTMENTS = [{ department_id: 'D01', department_name: 'Public Works' }]
const LOOKUPS = buildLookupsFromRows({ categories: CATEGORY_ROWS, departments: DEPARTMENTS })

const SENSITIVE_LOOKUPS = buildLookupsFromRows({
  categories: [
    category('C001', 'Road', 'Pothole'),
    category('C018', 'Harassment', 'Report', { sensitive: true, auto_resolution_allowed: false }),
    category('C020', 'Whistle', 'Blower', { identity_hiding: true }),
  ],
  departments: DEPARTMENTS,
})

const BASE_TEXT =
  'A large pothole has opened on the main road near the bus stop and vehicles are swerving ' +
  'around it every morning, which is causing accidents'
const SIMILAR_TEXT =
  'Large pothole on the main road near the bus stop, vehicles swerving around it every ' +
  'morning and causing accidents'

const EARLIER = '2026-06-09T10:00:00.000Z'
const AT = '2026-06-10T10:00:00.000Z'

const INSERT = db.prepare(`
  INSERT INTO grievances (
    id, title, description, citizen, category, department, location, status,
    priority, channel, created_at, updated_at, sla_hours, due_at, tags, category_id
  ) VALUES (?, '', ?, 'Test Citizen', 'Road', 'Public Works', 'Ward 7', ?, 'medium', 'Web', ?, ?, 48, ?, '[]', ?)
`)

function seed(id, description = BASE_TEXT, over = {}) {
  const row = { status: 'open', createdAt: EARLIER, categoryId: 'C001', ...over }
  INSERT.run(id, description, row.status, row.createdAt, row.createdAt, row.createdAt, row.categoryId)
  return id
}

const incoming = (over = {}) => ({
  id: 'GRV-NEW',
  categoryId: 'C001',
  title: '',
  description: BASE_TEXT,
  location: 'Ward 7',
  broadLocationTaluka: null,
  createdAt: AT,
  ...over,
})

const suggestions = () => db.prepare('SELECT * FROM duplicate_suggestions ORDER BY id').all()
const countAudit = () => db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
const countTimeline = () => db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n
const countNotifications = () => db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n
const grievanceRow = (id) => db.prepare('SELECT * FROM grievances WHERE id = ?').get(id)

beforeEach(() => {
  db.exec('DELETE FROM audit_log')
  db.exec('DELETE FROM timeline_events')
  db.exec('DELETE FROM agent_runs')
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM grievances')
  setLookups(LOOKUPS)
})

/** A private in-memory database with just enough schema for the DDL tests. */
function scratchDatabase() {
  const scratch = new DatabaseSync(':memory:')
  scratch.exec('PRAGMA foreign_keys = ON;')
  scratch.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')
  createDuplicateSuggestionSchema(scratch)
  return scratch
}

// ---------------------------------------------------------------------------

describe('migration: additive, idempotent, safe on repeated boot', () => {
  it('the table and all three indexes exist after boot', () => {
    const objects = db
      .prepare(
        `SELECT name, type FROM sqlite_master
         WHERE name = 'duplicate_suggestions' OR name LIKE 'idx_duplicate_suggestions%'
         ORDER BY name`,
      )
      .all()
      .map((row) => `${row.type}:${row.name}`)

    assert.deepEqual(objects.sort(), [
      'index:idx_duplicate_suggestions_candidate',
      'index:idx_duplicate_suggestions_grievance',
      'index:idx_duplicate_suggestions_pair',
      'table:duplicate_suggestions',
    ])
  })

  it('the migration registers the table and its indexes', () => {
    assert.ok(NEW_TABLES.some((table) => table.name === 'duplicate_suggestions'))
    for (const index of DUPLICATE_SUGGESTIONS_INDEXES) {
      assert.ok(NEW_INDEXES.some((entry) => entry.name === index.name), `${index.name} missing`)
    }
  })

  it('re-running the migration is a no-op and reports nothing new', () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n
    const applied = applyPhase1Migration(db)

    assert.ok(!applied.tablesCreated.includes('duplicate_suggestions'))
    assert.equal(applied.columnsAdded.length, 0, 'no column may be added on a second run')
    for (const index of DUPLICATE_SUGGESTIONS_INDEXES) {
      assert.ok(!applied.indexesCreated.includes(index.name))
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)

    // ...and a third time, to make the idempotency claim boring.
    applyPhase1Migration(db)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n, before)
  })

  it('the migration adds no column to grievances', () => {
    const columns = db.prepare('PRAGMA table_info(grievances)').all().map((c) => c.name)
    assert.equal(columns.filter((name) => /duplicate|suggest/i.test(name)).length, 0)
  })

  it('the DDL contains no cascading or nullifying delete', () => {
    const sql = DUPLICATE_SUGGESTIONS_TABLE.sql.toUpperCase()
    assert.ok(sql.includes('REFERENCES GRIEVANCES(ID)'), 'the foreign keys must be real')
    assert.ok(!sql.includes('ON DELETE CASCADE'), 'CASCADE would erase retained history')
    assert.ok(!sql.includes('ON DELETE SET NULL'))
    assert.ok(!sql.includes('ON DELETE'), 'no ON DELETE clause at all means NO ACTION')
  })
})

describe('retention: deleting a referenced grievance cannot erase history', () => {
  it('the delete FAILS rather than cascading', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B')")
      recordDuplicateSuggestions(scratch, {
        grievanceId: 'GRV-B',
        candidates: [{ id: 'GRV-A', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }],
        categoryId: 'C001',
        at: AT,
      })
      assert.equal(countDuplicateSuggestions(scratch), 1)

      assert.throws(
        () => scratch.exec("DELETE FROM grievances WHERE id = 'GRV-A'"),
        /FOREIGN KEY/i,
        'deleting a referenced grievance must be refused',
      )
      assert.equal(countDuplicateSuggestions(scratch), 1, 'the suggestion survives the attempt')

      // The same protection on the other side of the pair.
      assert.throws(() => scratch.exec("DELETE FROM grievances WHERE id = 'GRV-B'"), /FOREIGN KEY/i)
      assert.equal(countDuplicateSuggestions(scratch), 1)

      // Erasure is possible, but only deliberately and child-first.
      scratch.exec('DELETE FROM duplicate_suggestions')
      scratch.exec("DELETE FROM grievances WHERE id = 'GRV-A'")
      assert.equal(countDuplicateSuggestions(scratch), 0)
    } finally {
      scratch.close()
    }
  })

  it('a suggestion cannot reference a grievance that does not exist', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A')")
      assert.throws(
        () =>
          recordDuplicateSuggestions(scratch, {
            grievanceId: 'GRV-A',
            candidates: [{ id: 'GRV-GHOST', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }],
            categoryId: 'C001',
            at: AT,
          }),
        /FOREIGN KEY/i,
      )
      assert.equal(countDuplicateSuggestions(scratch), 0, 'and nothing is left half-written')
    } finally {
      scratch.close()
    }
  })
})

describe('idempotency and the canonical pair key', () => {
  it('pairKey is order-independent and rejects unusable input', () => {
    assert.equal(pairKey('GRV-A', 'GRV-B'), pairKey('GRV-B', 'GRV-A'))
    assert.notEqual(pairKey('GRV-A', 'GRV-B'), pairKey('GRV-A', 'GRV-C'))
    assert.equal(pairKey('GRV-A', 'GRV-A'), null, 'a self pair has no key')
    assert.equal(pairKey('GRV-A', ''), null)
    assert.equal(pairKey(null, 'GRV-B'), null)
    assert.equal(pairKey('GRV-A', 7), null)
  })

  it('two different pairs can never collide into one key', () => {
    // The separator is NUL, which cannot appear in a reference number, so
    // 'AB'+'C' and 'A'+'BC' stay distinct.
    assert.notEqual(pairKey('AB', 'C'), pairKey('A', 'BC'))
  })

  it('the same suggestion recorded twice inserts once', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B')")
      const candidates = [{ id: 'GRV-A', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }]
      const first = recordDuplicateSuggestions(scratch, { grievanceId: 'GRV-B', candidates, at: AT })
      const second = recordDuplicateSuggestions(scratch, { grievanceId: 'GRV-B', candidates, at: AT })

      assert.equal(first.inserted, 1)
      assert.equal(second.inserted, 0)
      assert.deepEqual([...second.skipped], [SKIP_REASONS.ALREADY_SUGGESTED])
      assert.equal(countDuplicateSuggestions(scratch), 1)
    } finally {
      scratch.close()
    }
  })

  it('the RECIPROCAL suggestion is also suppressed', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B')")
      recordDuplicateSuggestions(scratch, {
        grievanceId: 'GRV-B',
        candidates: [{ id: 'GRV-A', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }],
        at: AT,
      })
      // The other direction, which the search's time window should never
      // produce - but the database refuses it regardless.
      const reciprocal = recordDuplicateSuggestions(scratch, {
        grievanceId: 'GRV-A',
        candidates: [{ id: 'GRV-B', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }],
        at: AT,
      })
      assert.equal(reciprocal.inserted, 0)
      assert.equal(countDuplicateSuggestions(scratch), 1)
    } finally {
      scratch.close()
    }
  })

  it('a self-link is refused by validation AND by a CHECK constraint', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A')")
      const result = recordDuplicateSuggestions(scratch, {
        grievanceId: 'GRV-A',
        candidates: [{ id: 'GRV-A', similarity: 1, sharedTerms: 9, relevance: 5 }],
        at: AT,
      })
      assert.equal(result.inserted, 0)
      assert.deepEqual([...result.skipped], [SKIP_REASONS.INVALID_PAIR])

      // Belt and braces: even a direct insert is refused by the database.
      assert.throws(
        () =>
          scratch
            .prepare(
              `INSERT INTO duplicate_suggestions
                 (grievance_id, candidate_id, pair_key, similarity, shared_terms, relevance, created_at)
               VALUES ('GRV-A', 'GRV-A', 'k', 1, 9, 5, ?)`,
            )
            .run(AT),
        /CHECK constraint/i,
      )
    } finally {
      scratch.close()
    }
  })
})

describe('validation fails closed and never invents a value', () => {
  const BAD = [
    ['similarity above 1', { similarity: 1.5 }, SKIP_REASONS.INVALID_SIMILARITY],
    ['similarity below 0', { similarity: -0.1 }, SKIP_REASONS.INVALID_SIMILARITY],
    ['similarity NaN', { similarity: Number.NaN }, SKIP_REASONS.INVALID_SIMILARITY],
    ['similarity string', { similarity: '0.9' }, SKIP_REASONS.INVALID_SIMILARITY],
    ['similarity missing', { similarity: undefined }, SKIP_REASONS.INVALID_SIMILARITY],
    ['sharedTerms zero', { sharedTerms: 0 }, SKIP_REASONS.INVALID_SHARED_TERMS],
    ['sharedTerms fractional', { sharedTerms: 4.5 }, SKIP_REASONS.INVALID_SHARED_TERMS],
    ['sharedTerms negative', { sharedTerms: -4 }, SKIP_REASONS.INVALID_SHARED_TERMS],
    ['relevance Infinity', { relevance: Number.POSITIVE_INFINITY }, SKIP_REASONS.INVALID_RELEVANCE],
    ['relevance missing', { relevance: undefined }, SKIP_REASONS.INVALID_RELEVANCE],
    ['candidate id blank', { id: '  ' }, SKIP_REASONS.INVALID_PAIR],
    ['candidate id missing', { id: undefined }, SKIP_REASONS.INVALID_PAIR],
  ]

  it('each unusable value is skipped with its own reason, and nothing is stored', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B')")
      for (const [label, override, expected] of BAD) {
        const candidate = { id: 'GRV-A', similarity: 0.9, sharedTerms: 7, relevance: 3.2, ...override }
        const result = recordDuplicateSuggestions(scratch, {
          grievanceId: 'GRV-B',
          candidates: [candidate],
          at: AT,
        })
        assert.equal(result.inserted, 0, label)
        assert.deepEqual([...result.skipped], [expected], label)
      }
      assert.equal(countDuplicateSuggestions(scratch), 0, 'no default was ever substituted')
    } finally {
      scratch.close()
    }
  })

  it('an unusable timestamp is refused', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B')")
      for (const at of ['', '   ', null, undefined, 7]) {
        const result = recordDuplicateSuggestions(scratch, {
          grievanceId: 'GRV-B',
          candidates: [{ id: 'GRV-A', similarity: 0.9, sharedTerms: 7, relevance: 3.2 }],
          at,
        })
        assert.deepEqual([...result.skipped], [SKIP_REASONS.INVALID_TIMESTAMP])
      }
      assert.equal(countDuplicateSuggestions(scratch), 0)
    } finally {
      scratch.close()
    }
  })

  it('one bad candidate does not stop a good one in the same batch', () => {
    const scratch = scratchDatabase()
    try {
      scratch.exec("INSERT INTO grievances (id) VALUES ('GRV-A'), ('GRV-B'), ('GRV-C')")
      const result = recordDuplicateSuggestions(scratch, {
        grievanceId: 'GRV-C',
        candidates: [
          { id: 'GRV-A', similarity: 5, sharedTerms: 7, relevance: 3.2 },
          { id: 'GRV-B', similarity: 0.8, sharedTerms: 6, relevance: 2.1 },
        ],
        at: AT,
      })
      assert.equal(result.inserted, 1)
      assert.deepEqual([...result.skipped], [SKIP_REASONS.INVALID_SIMILARITY])
      assert.equal(listDuplicateSuggestions(scratch, 'GRV-C')[0].candidateId, 'GRV-B')
    } finally {
      scratch.close()
    }
  })

  it('an empty candidate list writes nothing and is not an error', () => {
    const scratch = scratchDatabase()
    try {
      for (const candidates of [[], null, undefined, 'nonsense']) {
        const result = recordDuplicateSuggestions(scratch, { grievanceId: 'GRV-B', candidates, at: AT })
        assert.equal(result.inserted, 0)
      }
      assert.equal(countDuplicateSuggestions(scratch), 0)
    } finally {
      scratch.close()
    }
  })

  it('a missing database handle is rejected outright', () => {
    assert.throws(() => recordDuplicateSuggestions(null, { grievanceId: 'A', candidates: [], at: AT }), TypeError)
    assert.throws(() => recordDuplicateSuggestions({}, { grievanceId: 'A', candidates: [], at: AT }), TypeError)
  })
})

describe('only the authorised ALLOW path persists anything', () => {
  it('an ALLOWed suggestion is stored, new-to-old, with its real scores', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED)
    assert.equal(observed.suggestionsRecorded, true)

    const rows = suggestions()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].grievance_id, 'GRV-NEW', 'the NEW complaint is the subject')
    assert.equal(rows[0].candidate_id, 'GRV-OLD', 'the EARLIER one is the candidate')
    assert.equal(rows[0].category_id, 'C001')
    assert.equal(rows[0].created_at, AT)
    assert.ok(rows[0].similarity > 0 && rows[0].similarity <= 1)
    assert.ok(Number.isInteger(rows[0].shared_terms) && rows[0].shared_terms >= 4)
  })

  it('a CITIZEN is refused and nothing is stored', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, actor: 'CITIZEN', at: AT })
    assert.equal(observed.status, OBSERVE_OUTCOMES.POLICY_REFUSED)
    assert.equal(observed.suggestionsRecorded, null, 'persistence was never attempted')
    assert.equal(suggestions().length, 0)
  })

  it('an unrecognised actor is refused and nothing is stored', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    observeDuplicates(incoming(), { lookups: LOOKUPS, actor: 'NOT_AN_ACTOR', at: AT })
    assert.equal(suggestions().length, 0)
  })

  it('a HUMAN_REVIEW decision stores nothing', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const malformed = {
      ready: true,
      getPolicyFlags: () => ({
        categoryId: 'C001',
        sensitive: 'false',
        identityHiding: false,
        autoResolutionAllowed: true,
      }),
    }
    const observed = observeDuplicates(incoming(), { lookups: malformed, at: AT })
    assert.equal(observed.decision, 'HUMAN_REVIEW')
    assert.equal(suggestions().length, 0)
  })

  it('a sensitive category stores nothing', () => {
    setLookups(SENSITIVE_LOOKUPS)
    seed('GRV-OLD', SIMILAR_TEXT, { categoryId: 'C018' })
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const observed = observeDuplicates(incoming({ categoryId: 'C018' }), {
      lookups: SENSITIVE_LOOKUPS,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.SENSITIVE_CATEGORY)
    assert.equal(suggestions().length, 0)
  })

  it('an identity-hidden category stores nothing', () => {
    setLookups(SENSITIVE_LOOKUPS)
    seed('GRV-OLD', SIMILAR_TEXT, { categoryId: 'C020' })
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const observed = observeDuplicates(incoming({ categoryId: 'C020' }), {
      lookups: SENSITIVE_LOOKUPS,
      at: AT,
    })
    assert.equal(observed.status, OBSERVE_OUTCOMES.IDENTITY_HIDDEN_CATEGORY)
    assert.equal(suggestions().length, 0)
  })

  it('an unresolved category stores nothing', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    observeDuplicates(incoming({ categoryId: 'C999' }), { lookups: LOOKUPS, at: AT })
    assert.equal(suggestions().length, 0)
  })

  it('no candidates means nothing to store', () => {
    seed('GRV-OLD', 'The lamp outside the community hall has been dark for three nights')
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.notEqual(observed.status, OBSERVE_OUTCOMES.OBSERVED)
    assert.equal(suggestions().length, 0)
  })

  it('a failed audit stores nothing - the audit gates persistence', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    db.exec('ALTER TABLE audit_log RENAME TO audit_log_parked')
    try {
      const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
      assert.equal(observed.status, OBSERVE_OUTCOMES.AUDIT_FAILED)
      assert.equal(suggestions().length, 0, 'no evidence, no stored suggestion')
    } finally {
      db.exec('ALTER TABLE audit_log_parked RENAME TO audit_log')
    }
  })
})

describe('persisting changes nothing else', () => {
  it('neither grievance is altered and both reference numbers survive', () => {
    seed('GRV-2026-0001', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const before = grievanceRow('GRV-2026-0001')
    const timelineBefore = countTimeline()
    const notificationsBefore = countNotifications()

    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    assert.deepEqual(grievanceRow('GRV-2026-0001'), before, 'not one column may change')
    assert.equal(grievanceRow('GRV-2026-0001').status, 'open')
    assert.equal(countTimeline(), timelineBefore, 'no timeline event')
    assert.equal(countNotifications(), notificationsBefore, 'no notification')
  })

  it('exactly one audit row, unchanged by persistence', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })

    assert.equal(countAudit(), 1)
    const row = db.prepare('SELECT * FROM audit_log').get()
    assert.equal(row.action, 'SUGGEST_DUPLICATE')
    assert.equal(row.decision, 'ALLOW')
    // The audit row still does not name the candidate - that is Stage 2B-2.
    assert.ok(!JSON.stringify({ ...row }).includes('GRV-OLD'))
  })

  it('review-queue membership is unchanged', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    const before = listReviewQueue().length
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    assert.equal(suggestions().length, 1, 'the suggestion really was stored')
    assert.equal(listReviewQueue().length, before, 'an ALLOW must not enqueue a case')
  })

  it('P5 still refuses a merge, whoever asks', () => {
    for (const actor of ['AI_SYSTEM', 'HUMAN_OFFICER', 'CITIZEN']) {
      const merge = evaluatePolicy({
        actor,
        requestedAction: 'MERGE_DUPLICATE',
        categoryId: 'C001',
        policySource: LOOKUPS.getPolicyFlags('C001'),
      })
      assert.notEqual(merge.decision, 'ALLOW', `${actor} must never be allowed to merge`)
    }
    assert.equal(
      evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'MERGE_DUPLICATE',
        categoryId: 'C001',
        policySource: LOOKUPS.getPolicyFlags('C001'),
      }).ruleId,
      'P5',
    )
  })

  it('the stored row carries no complaint text, name or location', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
    const serialised = JSON.stringify(suggestions().map((row) => ({ ...row })))
    assert.ok(!serialised.includes('pothole'))
    assert.ok(!serialised.includes('Test Citizen'))
    assert.ok(!serialised.includes('Ward 7'))
  })
})

describe('a storage failure never costs a citizen their complaint', () => {
  it('observeDuplicates reports the failure instead of throwing', () => {
    seed('GRV-OLD', SIMILAR_TEXT)
    seed('GRV-NEW', BASE_TEXT, { createdAt: AT })
    db.exec('ALTER TABLE duplicate_suggestions RENAME TO duplicate_suggestions_parked')
    try {
      const observed = observeDuplicates(incoming(), { lookups: LOOKUPS, at: AT })
      assert.equal(observed.status, OBSERVE_OUTCOMES.OBSERVED, 'the observation still stands')
      assert.equal(observed.suggestionsRecorded, false, 'and says the storage failed')
      assert.equal(countAudit(), 1, 'the audit row is still written')
      assert.equal(grievanceRow('GRV-OLD').status, 'open')
    } finally {
      db.exec('ALTER TABLE duplicate_suggestions_parked RENAME TO duplicate_suggestions')
    }
  })

  it('a real intake still completes when suggestions cannot be stored', async () => {
    await runIntake({
      title: '',
      description: BASE_TEXT,
      citizen: 'Citizen One',
      email: null,
      phone: null,
      category: 'Infrastructure',
      location: 'Ward 7',
      channel: 'Web',
    })

    db.exec('ALTER TABLE duplicate_suggestions RENAME TO duplicate_suggestions_parked')
    let second
    try {
      second = await runIntake({
        title: '',
        description: SIMILAR_TEXT,
        citizen: 'Citizen Two',
        email: null,
        phone: null,
        category: 'Infrastructure',
        location: 'Ward 7',
        channel: 'Web',
      })
    } finally {
      db.exec('ALTER TABLE duplicate_suggestions_parked RENAME TO duplicate_suggestions')
    }

    assert.ok(second.id, 'the citizen still gets a reference number')
    assert.equal(grievanceRow(second.id).status, 'open')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 2)
  })
})

describe('end to end through runIntake', () => {
  const payload = (description, citizen) => ({
    title: '',
    description,
    citizen,
    email: null,
    phone: null,
    category: 'Infrastructure',
    location: 'Ward 7',
    channel: 'Web',
  })

  it('a real repeat intake stores exactly one suggestion, new-to-old', async () => {
    const first = await runIntake(payload(BASE_TEXT, 'Citizen One'))
    assert.equal(suggestions().length, 0, 'a first complaint suggests nothing')

    const second = await runIntake(payload(SIMILAR_TEXT, 'Citizen Two'))
    const rows = suggestions()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].grievance_id, second.id)
    assert.equal(rows[0].candidate_id, first.id)
    assert.equal(rows[0].category_id, 'C001')

    // Both complaints survive intact.
    assert.equal(grievanceRow(first.id).status, 'open')
    assert.equal(grievanceRow(second.id).status, 'open')
    assert.notEqual(first.id, second.id)
  })

  it('a third identical intake adds a new pair but never a duplicate row', async () => {
    const first = await runIntake(payload(BASE_TEXT, 'Citizen One'))
    const second = await runIntake(payload(SIMILAR_TEXT, 'Citizen Two'))
    const third = await runIntake(payload(SIMILAR_TEXT, 'Citizen Three'))

    const keys = suggestions().map((row) => `${row.grievance_id}->${row.candidate_id}`)
    assert.equal(new Set(keys).size, keys.length, 'no pair may be stored twice')
    assert.ok(keys.every((key) => !key.includes(`${first.id}->${second.id}`)))
    assert.ok(third.id)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 3)
  })
})
