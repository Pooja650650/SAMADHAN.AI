import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// MULTI-CATEGORY / MULTI-DEPARTMENT INTAKE, END TO END (schema version 7).
//
// Same approved harness as departmentRouting.test.js and pipelineAudit.test.js:
// createTemporaryDatabase points DATABASE_PATH at a fresh temp directory BEFORE
// the first dynamic import and aborts unless the resolved path IS that
// database, so db.js can never open the live samadhan.db. No server is started.
//
// THE OFFICIAL DATASETS, NOT A FIXTURE. Every category and department in the
// assertions below is resolved by the shipped V4 Category Master through the
// existing resolver and policy gate. Nothing here hardcodes a routing rule.
// ---------------------------------------------------------------------------

const { dbPath: TEMP_DB, config, openDatabase } = await createTemporaryDatabase({
  label: 'multi-issue-intake',
  env: { LLM_API_KEY: undefined },
})

const { db } = await openDatabase()
assert.equal(config.dbPath, TEMP_DB, 'every write in this suite goes to the temporary database')

const { runIntake, persistIssuePlan } = await import('../src/agents/pipeline.js')
const { getGrievance, listIssues, listTasks, getGrievanceRouting } = await import(
  '../src/repository.js'
)
const { setLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { readCsvFile } = await import('../src/data/csv.js')
const { CATEGORY_MASTER_SCHEMA, DEPARTMENT_DIRECTORY_SCHEMA, applySchema } = await import(
  '../src/data/schema.js'
)
const { toCitizenGrievance } = await import('../src/citizen.js')

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const V4 = path.join(PROJECT_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates', 'V4')

const categories = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(path.join(V4, 'grievance_category_master.csv'), {
    requiredColumns: CATEGORY_MASTER_SCHEMA.required,
  }).rows,
)
const departments = applySchema(
  DEPARTMENT_DIRECTORY_SCHEMA,
  readCsvFile(path.join(V4, 'department_directory.csv'), {
    requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
  }).rows,
)
setLookups(buildLookupsFromRows({ categories, departments }))

// No real person's details. The e-mail domain is .invalid and can never resolve.
const base = (overrides = {}) => ({
  title: '',
  description: '',
  citizen: 'Test Citizen',
  email: 'test.citizen@example.invalid',
  phone: '+91 00000 00000',
  location: 'Ward 1, Nanded',
  category: 'Infrastructure',
  channel: 'Web',
  ...overrides,
})

// Wording whose category the OFFICIAL master resolves on its own. Asserted to
// resolve before it is used, so a dataset change fails loudly rather than
// quietly turning these cases into "unresolved" and passing vacuously.
const POTHOLES = 'Potholes damaged roads on the main street'
const PIPELINE_LEAK = 'Water pipeline leakage near the market'
const FOOTPATH = 'Footpath sidewalk damage near school'
const UNKNOWN = 'There is some civic trouble near my home'

const issueTextsOf = (id) => listIssues(id).map((issue) => issue.issueText)
const timelineActors = (id) =>
  db
    .prepare('SELECT actor, COUNT(*) AS n FROM timeline_events WHERE grievance_id = ? GROUP BY actor')
    .all(id)

// ===========================================================================
// 1. One complaint, one issue - the ordinary case is unchanged
// ===========================================================================

describe('a single-issue complaint keeps every existing guarantee', () => {
  it('produces one parent, one issue record and no automatic tasks', async () => {
    const grievance = await runIntake(base({ title: 'Pothole', description: POTHOLES }))

    const issues = listIssues(grievance.id)
    assert.equal(issues.length, 1, 'one issue, durably recorded')
    assert.equal(issues[0].grievanceId, grievance.id, 'the parent reference number is preserved')
    assert.equal(listTasks(grievance.id).length, 0, 'no task is auto-created for one issue')

    const routing = getGrievanceRouting(grievance.id)
    assert.equal(routing.routingMode, 'SINGLE')
    assert.equal(routing.primaryIssueId, issues[0].id)
    assert.equal(issues[0].reviewState, 'CONFIRMED')
    assert.ok(issues[0].categoryId, 'the official master resolved this wording')
    assert.ok(issues[0].departmentId)
  })

  it('adds no new timeline event and no new citizen-facing field', async () => {
    // A descriptive title summarising the same single problem must NOT become
    // a second issue: the description is what gets segmented.
    const grievance = await runIntake(
      base({ title: 'Damaged road near the junction', description: POTHOLES }),
    )
    assert.equal(listIssues(grievance.id).length, 1, 'the title is a summary, not a second issue')

    const actors = timelineActors(grievance.id).map((row) => row.actor)
    assert.ok(!actors.includes('Issue Router'), 'a one-issue complaint gets no extra note')
    for (const row of timelineActors(grievance.id)) {
      assert.ok(row.n <= 1, `${row.actor} wrote ${row.n} timeline events for one intake`)
    }

    // The citizen projection's key set is pinned elsewhere; this proves the
    // issue model did not widen it.
    const keys = Object.keys(toCitizenGrievance(getGrievance(grievance.id))).sort()
    assert.ok(!keys.includes('issues'), 'the legacy citizen projection is unchanged')
    assert.ok(!keys.includes('routingMode'))
  })

  it('preserves the parent complaint text, category, department and deadline', async () => {
    const created = await runIntake(
      base({ title: 'Road surface complaint', description: POTHOLES, priority: 'high' }),
    )
    // The row as the policy assessment left it, BEFORE any issue work is
    // repeated over it. runIntake's return value is read before the
    // assessment publishes the official deadline, which is existing
    // behaviour and not what this test is about.
    const before = getGrievance(created.id)
    persistIssuePlan(before, new Date().toISOString())
    const after = getGrievance(created.id)

    assert.equal(after.id, created.id, 'one parent grievance id')
    assert.equal(after.title, created.title)
    assert.equal(after.description, created.description)
    assert.equal(after.category, before.category, 'the primary category is untouched')
    assert.equal(after.department, before.department, 'the primary department is untouched')
    assert.equal(after.dueAt, before.dueAt, 'the published deadline is untouched')
    assert.equal(after.status, before.status)
    assert.equal(after.assignedTo, before.assignedTo)
    assert.equal(after.priority, before.priority)
  })
})

// ===========================================================================
// 2. Several issues, several departments, one reference number
// ===========================================================================

describe('a multi-issue complaint is decomposed, not split', () => {
  it('keeps one parent and records three independently resolved issues', async () => {
    const grievance = await runIntake(
      base({
        description: `${POTHOLES}. ${PIPELINE_LEAK}. ${FOOTPATH}.`,
      }),
    )

    const issues = listIssues(grievance.id)
    assert.equal(issues.length, 3, 'three issues from one complaint')
    assert.ok(
      issues.every((issue) => issue.grievanceId === grievance.id),
      'every issue hangs off the one parent reference number',
    )
    assert.equal(
      new Set(issues.map((issue) => issue.issueKey)).size,
      3,
      'issue keys are distinct and stable',
    )

    const confirmed = issues.filter((issue) => issue.reviewState === 'CONFIRMED')
    assert.equal(confirmed.length, 3, 'the official master resolved all three')
    assert.equal(getGrievanceRouting(grievance.id).routingMode, 'MULTI')

    const tasks = listTasks(grievance.id)
    assert.equal(tasks.length, 3, 'one independent department task per resolved issue')
    assert.deepEqual(
      tasks.map((task) => task.departmentId).sort(),
      confirmed.map((issue) => issue.departmentId).sort(),
      'each task carries its own issue’s official department',
    )
    assert.ok(
      tasks.every((task) => issues.some((issue) => issue.id === task.issueId)),
      'every task is linked to the issue it came from',
    )
    assert.ok(
      tasks.every((task) => task.dueAt),
      'each task carries the SLA of its own issue, from the official master',
    )
  })

  it('routes two different categories of the same department to separate issues', async () => {
    // Both of these resolve through the master; whether they share a
    // department is the master's business, not this suite's. What is asserted
    // is that sharing one does NOT merge two issues into one.
    const grievance = await runIntake(
      base({ description: `${PIPELINE_LEAK}. Sewage drainage blockage overflow in the lane.` }),
    )
    const issues = listIssues(grievance.id)
    assert.ok(issues.length >= 2, 'both issues are preserved')
    assert.equal(
      new Set(issues.map((issue) => issue.issueKey)).size,
      issues.length,
      'two issues are never collapsed into one, same department or not',
    )
  })

  it('writes exactly one summary note, by its own actor', async () => {
    const grievance = await runIntake(
      base({ description: `${POTHOLES}. ${PIPELINE_LEAK}.` }),
    )
    const rows = timelineActors(grievance.id)
    const router = rows.find((row) => row.actor === 'Issue Router')
    assert.ok(router, 'the multi-issue note exists')
    assert.equal(router.n, 1)
    for (const row of rows) assert.ok(row.n <= 1, `${row.actor} wrote ${row.n} events`)
  })
})

// ===========================================================================
// 3. Nothing is guessed, and unsafe dispatch is blocked
// ===========================================================================

describe('unresolved, ambiguous and mixed complaints go to a human', () => {
  it('stores an unresolved issue with NULL category and department', async () => {
    const grievance = await runIntake(base({ description: UNKNOWN }))
    const issues = listIssues(grievance.id)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].categoryId, null, 'no category is ever guessed')
    assert.equal(issues[0].departmentId, null, 'no department is ever guessed')
    assert.equal(issues[0].slaDays, null, 'no SLA is ever guessed')
    assert.equal(issues[0].dueAt, null)
    assert.equal(issues[0].reviewState, 'NEEDS_REVIEW')
    assert.equal(getGrievanceRouting(grievance.id).routingMode, 'NEEDS_REVIEW')
    assert.equal(listTasks(grievance.id).length, 0, 'an unresolved issue gets no actionable task')
  })

  it('preserves every issue of a mixed complaint and blocks sibling dispatch', async () => {
    const grievance = await runIntake(
      base({ description: `${POTHOLES}. ${PIPELINE_LEAK}. ${UNKNOWN}.` }),
    )
    const issues = listIssues(grievance.id)
    assert.equal(issues.length, 3, 'the resolved issues are not dropped with the unresolved one')
    assert.ok(
      issues.some((issue) => issue.reviewState === 'CONFIRMED'),
      'the clear issues are still recognised',
    )
    assert.ok(
      issues.some((issue) => issue.reviewState === 'NEEDS_REVIEW' && issue.categoryId === null),
      'the unclear issue is kept, unresolved',
    )
    assert.equal(getGrievanceRouting(grievance.id).routingMode, 'NEEDS_REVIEW')
    assert.equal(
      listTasks(grievance.id).length,
      0,
      'no sibling is auto-dispatched while the parent needs a human decision',
    )
    const note = db
      .prepare("SELECT note FROM timeline_events WHERE grievance_id = ? AND actor = 'Issue Router'")
      .get(grievance.id)
    assert.match(note.note, /review/i, 'the citizen is told a human will look at it')
  })

  it('sends a sensitive category to review rather than routing it', async () => {
    const sensitive = categories.find((row) => row.sensitive === true || row.sensitive === 'True')
    assert.ok(sensitive, 'the official master has at least one sensitive category')
    const grievance = await runIntake(
      base({
        description: `${sensitive.category} ${sensitive.subcategory} reported near the ward office`,
      }),
    )
    const issues = listIssues(grievance.id)
    assert.ok(
      issues.every((issue) => issue.reviewState === 'NEEDS_REVIEW'),
      'a sensitive issue is never auto-routed',
    )
    assert.equal(listTasks(grievance.id).length, 0)
  })

  it('never invents routing when the official lookups are unusable', async () => {
    const { resetLookups } = await import('../src/data/lookupStore.js')
    resetLookups()
    try {
      const grievance = await runIntake(
        base({ description: `${POTHOLES}. ${PIPELINE_LEAK}.` }),
      )
      const issues = listIssues(grievance.id)
      assert.ok(issues.length >= 1)
      assert.ok(
        issues.every((issue) => issue.categoryId === null && issue.departmentId === null),
        'unusable policy data produces no routing at all, not a default one',
      )
      assert.equal(getGrievanceRouting(grievance.id).routingMode, 'NEEDS_REVIEW')
      assert.equal(listTasks(grievance.id).length, 0)
    } finally {
      setLookups(buildLookupsFromRows({ categories, departments }))
    }
  })
})

// ===========================================================================
// 4. Retries and repeats
// ===========================================================================

describe('repeating the work changes nothing', () => {
  it('adds no duplicate issue, task or timeline note on a second run', async () => {
    const grievance = await runIntake(
      base({ description: `${POTHOLES}. ${PIPELINE_LEAK}.` }),
    )
    const issuesBefore = listIssues(grievance.id)
    const tasksBefore = listTasks(grievance.id)
    const eventsBefore = db
      .prepare('SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ?')
      .get(grievance.id).n

    persistIssuePlan(getGrievance(grievance.id), new Date().toISOString())

    assert.deepEqual(
      listIssues(grievance.id).map((issue) => issue.id).sort(),
      issuesBefore.map((issue) => issue.id).sort(),
      'the same issue_key returns the same row',
    )
    assert.deepEqual(
      listTasks(grievance.id).map((task) => task.id).sort(),
      tasksBefore.map((task) => task.id).sort(),
      'an issue that already has a task gets no second one',
    )
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ?')
        .get(grievance.id).n,
      eventsBefore,
      'and the citizen is not told the same thing twice',
    )
  })

  it('keeps two separate submissions of the same wording completely separate', async () => {
    const first = await runIntake(base({ description: `${POTHOLES}. ${PIPELINE_LEAK}.` }))
    const second = await runIntake(base({ description: `${POTHOLES}. ${PIPELINE_LEAK}.` }))

    assert.notEqual(first.id, second.id, 'two complaints are never merged into one')
    assert.deepEqual(issueTextsOf(first.id).sort(), issueTextsOf(second.id).sort())
    for (const issue of listIssues(second.id)) {
      assert.equal(issue.grievanceId, second.id, 'no issue leaks across parents')
    }
    const firstTaskIds = new Set(listTasks(first.id).map((task) => task.id))
    assert.ok(
      listTasks(second.id).every((task) => !firstTaskIds.has(task.id)),
      'tasks are per complaint',
    )
  })
})
