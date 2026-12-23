import assert from 'node:assert/strict'
import { after, beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Phase 4 Step 1 - duplicate observation inside a REAL intake.
//
// The unit tests prove the search and the gate behave; this proves that
// wiring them into runIntake added exactly one thing - an audit row - and
// changed nothing else about an intake. Every assertion here is of the form
// "the same as it was before duplicate detection existed", except the one
// that checks the new row is actually written.
//
// Temporary database only, guarded before the first DB-dependent import.
// index.js is never imported and no server is started. Lookups are SYNTHETIC
// rows built in memory; no official dataset file is read and nothing is loaded
// into any database.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'duppipeline' })

const { db } = await openDatabase()
const { runIntake } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const auditModule = await import('../src/data/auditLog.js')

after(() => {
  resetLookups()
})

// A small but REALISTIC category master.
//
// A single-row master cannot resolve anything: the keyword tier weights a
// token by log(rowCount / documentFrequency), so with one row every weight is
// the 0.1 floor and no text can reach MIN_KEYWORD_SCORE. Five rows with
// distinct vocabulary is the smallest fixture that exercises the real
// resolution path instead of a degenerate one.
const category = (id, name, subcategory, over = {}) => ({
  category_id: id,
  category: name,
  subcategory,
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

// Both of these resolve to C001 (they contain 'road' and 'pothole') and
// describe the same problem.
const POTHOLE =
  'A large pothole has opened on the main road near the bus stop and vehicles are swerving ' +
  'around it every morning, which is causing accidents'
const POTHOLE_AGAIN =
  'Large pothole on the main road near the bus stop, vehicles swerving around it every ' +
  'morning and causing accidents'

// Also resolves to C001 - the same category, the same location - but is a
// different problem. This is the case that must NOT be suggested, and the only
// thing separating it from the pair above is the similarity threshold.
const ROADWORKS =
  'The pothole repair crew dug up the road last month and left loose gravel behind, so ' +
  'dust blows into the shops all day'

// Resolves to nothing at all, and is used only as an untouched control.
const STREETLIGHT =
  'The lamp outside the community hall has been dark for three nights and nobody has come'

let counter = 0
const payload = (description, over = {}) => ({
  title: '',
  description,
  citizen: `Citizen ${++counter}`,
  email: null,
  phone: null,
  category: 'Infrastructure',
  location: 'Ward 7',
  channel: 'Web',
  ...over,
})

const rawRow = (id) => db.prepare('SELECT * FROM grievances WHERE id = ?').get(id)
const auditRows = (id) =>
  db.prepare('SELECT * FROM audit_log WHERE grievance_id = ? ORDER BY id ASC').all(id)
const actionsFor = (id) => auditRows(id).map((row) => row.action)
const countGrievances = () => db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n
const countTimeline = (id) =>
  db.prepare('SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ?').get(id).n
const countNotifications = () => db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n
const countAgentRuns = (id) =>
  db.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE grievance_id = ?').get(id).n

beforeEach(() => {
  db.exec('DELETE FROM audit_log')
  db.exec('DELETE FROM timeline_events')
  db.exec('DELETE FROM agent_runs')
  // Stage 2B-1: suggestions reference `grievances` with NO ACTION, so the
  // child rows must go first. The constraint firing here is the retention
  // guarantee working as designed.
  db.exec('DELETE FROM duplicate_suggestions')
  db.exec('DELETE FROM grievances')
  setLookups(LOOKUPS)
})

// ---------------------------------------------------------------------------

describe('an intake still does exactly what it always did', () => {
  it('one intake creates exactly one grievance, with its own reference number', async () => {
    const first = await runIntake(payload(POTHOLE))
    assert.equal(countGrievances(), 1)
    assert.match(first.id, /^GRV-\d{4}-/)

    const second = await runIntake(payload(POTHOLE_AGAIN))
    assert.equal(countGrievances(), 2, 'a duplicate is still a complaint in its own right')
    assert.notEqual(second.id, first.id, 'both reference numbers exist, and differ')
    assert.equal(rawRow(first.id).id, first.id)
    assert.equal(rawRow(second.id).id, second.id)
  })

  it('the earlier complaint is byte-for-byte unchanged by being matched', async () => {
    const first = await runIntake(payload(POTHOLE))
    const before = rawRow(first.id)
    const timelineBefore = countTimeline(first.id)
    const agentRunsBefore = countAgentRuns(first.id)
    const auditBefore = auditRows(first.id)

    const second = await runIntake(payload(POTHOLE_AGAIN))
    assert.ok(actionsFor(second.id).includes('SUGGEST_DUPLICATE'), 'it really was matched')

    assert.deepEqual(rawRow(first.id), before, 'not one column of the earlier row may change')
    assert.equal(countTimeline(first.id), timelineBefore, 'no timeline event on the earlier case')
    assert.equal(countAgentRuns(first.id), agentRunsBefore)
    assert.deepEqual(auditRows(first.id), auditBefore, 'no audit row is added to the earlier case')
  })

  it('no status change, no notification, no extra timeline event on the new complaint', async () => {
    const control = await runIntake(payload(STREETLIGHT))
    const controlTimeline = countTimeline(control.id)
    const controlRuns = countAgentRuns(control.id)

    await runIntake(payload(POTHOLE))
    const duplicate = await runIntake(payload(POTHOLE_AGAIN))

    assert.ok(actionsFor(duplicate.id).includes('SUGGEST_DUPLICATE'))
    assert.equal(rawRow(duplicate.id).status, 'open', 'status is untouched by a suggestion')
    assert.equal(countNotifications(), 0, 'observation notifies nobody')
    assert.equal(
      countTimeline(duplicate.id),
      controlTimeline,
      'a matched intake gets exactly the timeline an unmatched one gets',
    )
    assert.equal(countAgentRuns(duplicate.id), controlRuns, 'and exactly the same agent runs')
  })

  it('pipeline side effects are not duplicated', async () => {
    await runIntake(payload(POTHOLE))
    const duplicate = await runIntake(payload(POTHOLE_AGAIN))

    const runs = db
      .prepare('SELECT agent, action FROM agent_runs WHERE grievance_id = ? ORDER BY id')
      .all(duplicate.id)
      // node:sqlite returns null-prototype rows; compare on plain objects.
      .map((row) => ({ agent: row.agent, action: row.action }))
    assert.deepEqual(runs, [
      { agent: 'Triage Agent', action: 'classified' },
      { agent: 'Routing Agent', action: 'assigned' },
    ])
    assert.equal(
      actionsFor(duplicate.id).filter((action) => action === 'CLASSIFY').length,
      1,
      'the assessment must still be recorded exactly once',
    )
    assert.equal(
      actionsFor(duplicate.id).filter((action) => action === 'SUGGEST_DUPLICATE').length,
      1,
      'and the suggestion exactly once',
    )
  })
})

// M2-T1 NOTE, and it applies to every exact action list in this suite.
//
// An intake now also records an AUTO_RESOLVE row: the Resolution Agent asks
// the policy gate whether a drafted resolution may be shown to an officer, and
// the gate's answer is audited whether it is yes or no. These lists are kept
// EXACT rather than relaxed to "contains SUGGEST_DUPLICATE", because their job
// is to make a new audit action a conscious act - which is exactly how this
// one was noticed.
//
// Ordering is the pipeline's: CLASSIFY, then AUTO_RESOLVE, then
// SUGGEST_DUPLICATE, because duplicate observation runs last of all.
describe('what the new step adds, and only that', () => {
  it('a first complaint produces no duplicate suggestion', async () => {
    const first = await runIntake(payload(POTHOLE))
    assert.deepEqual(actionsFor(first.id), ['CLASSIFY', 'AUTO_RESOLVE'])
  })

  it('a different problem in the SAME category and location is not suggested', async () => {
    const first = await runIntake(payload(POTHOLE))
    const other = await runIntake(payload(ROADWORKS))

    // Same category, same ward, same week: only the similarity threshold
    // separates this from a suggestion, which is exactly what is being tested.
    assert.equal(rawRow(first.id).category_id, 'C001')
    assert.equal(rawRow(other.id).category_id, 'C001')
    assert.equal(rawRow(other.id).location, rawRow(first.id).location)
    assert.deepEqual(actionsFor(other.id), ['CLASSIFY', 'AUTO_RESOLVE'])
  })

  it('a repeat of the same problem produces exactly one suggestion row', async () => {
    const first = await runIntake(payload(POTHOLE))
    const second = await runIntake(payload(POTHOLE_AGAIN))

    assert.deepEqual(actionsFor(second.id), ['CLASSIFY', 'AUTO_RESOLVE', 'SUGGEST_DUPLICATE'])
    const suggestion = auditRows(second.id).find((row) => row.action === 'SUGGEST_DUPLICATE')
    assert.equal(suggestion.actor, 'AI_SYSTEM')
    assert.equal(suggestion.agent, 'duplicate-agent')
    assert.equal(suggestion.category_id, 'C001')
    assert.equal(suggestion.grievance_id, second.id)
    assert.equal(suggestion.model, null, 'no model took part')
    assert.equal(suggestion.decision, 'ALLOW')
    assert.equal(suggestion.rule_id, 'G8')
    assert.ok(first.id !== second.id)
  })

  it('the suggestion is recorded against the NEW complaint, never the old one', async () => {
    const first = await runIntake(payload(POTHOLE))
    const second = await runIntake(payload(POTHOLE_AGAIN))
    assert.equal(auditRows(first.id).filter((r) => r.action === 'SUGGEST_DUPLICATE').length, 0)
    assert.equal(auditRows(second.id).filter((r) => r.action === 'SUGGEST_DUPLICATE').length, 1)
  })

  it('MERGE_DUPLICATE is never recorded by any intake', async () => {
    await runIntake(payload(POTHOLE))
    await runIntake(payload(POTHOLE_AGAIN))
    await runIntake(payload(POTHOLE_AGAIN))
    const all = db.prepare('SELECT DISTINCT action FROM audit_log').all().map((r) => r.action)
    assert.deepEqual(all.sort(), ['AUTO_RESOLVE', 'CLASSIFY', 'SUGGEST_DUPLICATE'])
  })

  it('a complaint in a different location is not suggested as a duplicate', async () => {
    await runIntake(payload(POTHOLE))
    const elsewhere = await runIntake(payload(POTHOLE_AGAIN, { location: 'Ward 12' }))
    assert.deepEqual(actionsFor(elsewhere.id), ['CLASSIFY', 'AUTO_RESOLVE'])
  })
})

describe('duplicate observation can never cost a citizen their complaint', () => {
  it('an intake survives, and is still returned, when the audit table is unusable', async () => {
    await runIntake(payload(POTHOLE))

    db.exec('DROP TABLE IF EXISTS audit_log')
    try {
      const second = await runIntake(payload(POTHOLE_AGAIN))
      assert.ok(second.id, 'the citizen still gets a reference number')
      assert.equal(rawRow(second.id).status, 'open')
      assert.equal(countGrievances(), 2)
      // The assessment could not be persisted, so the policy columns stay NULL
      // - and with no stored category the suggestion is correctly skipped.
      assert.equal(rawRow(second.id).category_id, null)
    } finally {
      db.exec(auditModule.AUDIT_LOG_TABLE.sql)
    }
  })

  it('an intake with no official lookups loaded still completes, suggesting nothing', async () => {
    resetLookups()
    try {
      await runIntake(payload(POTHOLE))
      const second = await runIntake(payload(POTHOLE_AGAIN))
      assert.equal(countGrievances(), 2)
      assert.equal(
        actionsFor(second.id).filter((a) => a === 'SUGGEST_DUPLICATE').length,
        0,
        'D1: with no policy to apply, nothing is claimed',
      )
    } finally {
      setLookups(LOOKUPS)
    }
  })

  it('a sensitive category produces no suggestion from an intake, twice over', async () => {
    // TWO independent defences, and this asserts the outcome of both.
    //
    // First, categoryResolver.js refuses to let the weakest tier select a
    // sensitive row at all, so citizen free text can never resolve to one -
    // which means the category id never even reaches duplicate detection.
    // Second, if it somehow did, duplicatePolicy.js refuses to search a
    // sensitive category before retrieval; that defence is asserted directly
    // in duplicatePolicy.test.js, where the id can be injected.
    setLookups(
      buildLookupsFromRows({
        categories: [
          category('C001', 'Road', 'Pothole', { sensitive: true, auto_resolution_allowed: false }),
          ...CATEGORY_ROWS.slice(1),
        ],
        departments: DEPARTMENTS,
      }),
    )

    await runIntake(payload(POTHOLE))
    const second = await runIntake(payload(POTHOLE_AGAIN))

    assert.equal(countGrievances(), 2, 'the complaints are still accepted')
    assert.equal(rawRow(second.id).category_id, null, 'a sensitive row is unreachable from text')
    assert.equal(
      actionsFor(second.id).filter((a) => a === 'SUGGEST_DUPLICATE').length,
      0,
      'and so nothing is suggested',
    )
  })
})
