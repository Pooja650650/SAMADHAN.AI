import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// THE WHOLE FEATURE, ON ONE COMPLAINT, IN ORDER (schema version 7).
//
// The other suites each prove one layer. This one walks a single complaint
// through all of them in the order a real one would travel: intake splits it,
// routing places each part, tasks are created per department, one department
// runs out of time and climbs its own ladder, and the complaint is finally
// deleted with every dependent row going with it.
//
// WHY THAT IS WORTH A SUITE OF ITS OWN. Each layer is correct in isolation and
// could still be wrong together: an escalation that quietly rewrote the
// parent, a delete that left a task behind, a second intake that merged two
// citizens' complaints. Those failures only appear end to end.
//
// Temporary database only, verified before anything is written. The live
// database is never opened.
// ---------------------------------------------------------------------------

const { dbPath: TEMP_DB, config, openDatabase } = await createTemporaryDatabase({
  label: 'multi-issue-e2e',
  env: { LLM_API_KEY: undefined },
})
const { db } = await openDatabase()

// STATED, NOT ASSUMED. The helper already aborts unless the resolved path is
// the temporary one; this records which file the suite actually used.
assert.equal(config.dbPath, TEMP_DB, 'the resolved database must be the temporary one')
assert.ok(!/samadhan\.db$/i.test(config.dbPath), 'never the protected application database')
console.log(`[multiIssueEndToEnd] temporary database: ${config.dbPath}`)

const { runIntake, sweepTaskOwnership } = await import('../src/agents/pipeline.js')
const {
  deleteGrievance,
  getGrievance,
  getGrievanceRouting,
  getTask,
  getTaskEscalations,
  listIssues,
  listTasks,
} = await import('../src/repository.js')
const { setLookups } = await import('../src/data/lookupStore.js')
const { getLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { readCsvFile } = await import('../src/data/csv.js')
const { OWNERSHIP_LEVELS } = await import('../src/policy/ownershipLadder.js')

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const V4 = path.join(PROJECT_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates', 'V4')

// THE REAL OFFICIAL DATASETS, READ WHOLE. Nothing here hardcodes a routing
// rule.
//
// NOT PUT THROUGH applySchema(), and that is the point of this comment.
// CATEGORY_MASTER_SCHEMA names the columns the policy GATE needs and drops the
// rest, including `escalation_hours` - the `12|6` that says how long a
// supervisor and then a senior officer get. A suite that loaded the master
// through it would find the ladder declining every promotion for want of a
// policy, pass anyway, and prove nothing about escalation. The application
// itself builds its lookups from the loaded category_master TABLE, which keeps
// every column, so reading the file whole is the faithful equivalent.
const categories = readCsvFile(path.join(V4, 'grievance_category_master.csv')).rows
const departments = readCsvFile(path.join(V4, 'department_directory.csv')).rows
setLookups(buildLookupsFromRows({ categories, departments }))
assert.equal(
  getLookups().getPolicyFlags('C001')?.escalationHours,
  '12|6',
  'the escalation policy really is loaded, so the ladder test below is not vacuous',
)

const POTHOLES = 'Potholes damaged roads on the main street'
const PIPELINE_LEAK = 'Water pipeline leakage near the market'
const FOOTPATH = 'Footpath sidewalk damage near school'

const base = (description) => ({
  title: '',
  description,
  citizen: 'Test Citizen',
  email: 'test.citizen@example.invalid',
  phone: '+91 00000 00000',
  location: 'Ward 1, Nanded',
  category: 'Infrastructure',
  priority: 'high',
  channel: 'Web',
})

let seq = 0
function officer(departmentId) {
  const id = `USR-e2e-${++seq}`
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,department_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    `Officer ${id}`,
    `${id}@example.invalid`,
    null,
    's:h',
    'officer',
    departmentId,
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
  )
  return id
}

const fkViolations = () => db.prepare('PRAGMA foreign_key_check').all()

describe('one complaint, all the way through', () => {
  it('splits, routes, dispatches, escalates one department and deletes cleanly', async () => {
    const roads = officer('D021')
    const water = officer('D022')

    // --- 1. intake splits it, keeping ONE reference number ------------------
    const grievance = await runIntake(
      base(`${POTHOLES}. ${PIPELINE_LEAK}. ${FOOTPATH}.`),
    )
    const issues = listIssues(grievance.id)
    assert.equal(issues.length, 3, 'three reported problems, three issue records')
    assert.ok(
      issues.every((issue) => issue.grievanceId === grievance.id),
      'one parent reference number for all of them',
    )
    assert.equal(getGrievanceRouting(grievance.id).routingMode, 'MULTI')

    // --- 2. each part is placed by the official master ---------------------
    for (const issue of issues) {
      assert.equal(issue.reviewState, 'CONFIRMED')
      assert.ok(issue.categoryId && issue.departmentId, 'resolved, never guessed')
      assert.ok(issue.dueAt, 'with the SLA of its own category')
    }

    // --- 3. one task per part, in its own department -----------------------
    const tasks = listTasks(grievance.id)
    assert.equal(tasks.length, 3)
    assert.deepEqual(
      tasks.map((task) => task.departmentId).sort(),
      issues.map((issue) => issue.departmentId).sort(),
    )
    assert.ok(tasks.every((task) => task.issueId), 'each linked to the issue it answers')

    // --- 4. one department runs out of time; only that one moves -----------
    const parentBefore = getGrievance(grievance.id)
    const late = tasks[0]
    const siblings = tasks.slice(1)

    // Everything else is given a deadline far in the future, so the sweep's
    // choice is about deadlines and not about which row it happened to read.
    for (const sibling of siblings) {
      db.prepare('UPDATE grievance_tasks SET due_at = ? WHERE id = ?').run(
        '2035-01-01T00:00:00.000Z',
        sibling.id,
      )
    }
    const wellPastTheDeadline = '2030-06-01T00:00:00.000Z'
    db.prepare('UPDATE grievance_tasks SET due_at = ? WHERE id = ?').run(
      '2026-01-01T00:00:00.000Z',
      late.id,
    )

    sweepTaskOwnership(wellPastTheDeadline, getLookups())

    assert.equal(getTask(late.id).ownerLevel, OWNERSHIP_LEVELS.SUPERVISOR, 'the late task climbed')
    assert.equal(getTaskEscalations(late.id).length, 1)
    assert.equal(
      getTask(late.id).dueAt,
      '2026-01-01T00:00:00.000Z',
      'and its original deadline is still on the record',
    )
    for (const sibling of siblings) {
      assert.equal(
        getTask(sibling.id).ownerLevel,
        OWNERSHIP_LEVELS.DUTY_OFFICER,
        'a sibling inside its own window did not move',
      )
      assert.equal(getTaskEscalations(sibling.id).length, 0)
    }

    // --- 5. the parent complaint was never written to ----------------------
    const parentAfter = getGrievance(grievance.id)
    assert.equal(parentAfter.status, parentBefore.status)
    assert.equal(parentAfter.assignedTo, parentBefore.assignedTo)
    assert.equal(parentAfter.dueAt, parentBefore.dueAt)
    assert.equal(parentAfter.timeline.length, parentBefore.timeline.length)

    // --- 6. running the sweep again changes nothing ------------------------
    sweepTaskOwnership(wellPastTheDeadline, getLookups())
    assert.equal(getTaskEscalations(late.id).length, 1, 'no duplicate escalation')

    // --- 7. and it all deletes together, leaving no orphan -----------------
    assert.equal(deleteGrievance(grievance.id), true)
    assert.equal(getGrievance(grievance.id), null)
    assert.deepEqual(listIssues(grievance.id), [])
    assert.deepEqual(listTasks(grievance.id), [])
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM grievance_task_escalations WHERE grievance_id = ?')
        .get(grievance.id).n,
      0,
    )
    assert.deepEqual(fkViolations(), [], 'the database is internally consistent afterwards')

    // The accounts the notifications went to are untouched by the delete.
    for (const id of [roads, water]) {
      assert.ok(db.prepare('SELECT id FROM users WHERE id = ?').get(id), 'officers survive')
    }
  })

  it('keeps two complaints of the same wording entirely separate, to the end', async () => {
    const first = await runIntake(base(`${POTHOLES}. ${PIPELINE_LEAK}.`))
    const second = await runIntake(base(`${POTHOLES}. ${PIPELINE_LEAK}.`))

    assert.notEqual(first.id, second.id)
    const firstIssues = new Set(listIssues(first.id).map((issue) => issue.id))
    assert.ok(
      listIssues(second.id).every((issue) => !firstIssues.has(issue.id)),
      'no issue is shared between two complaints',
    )

    // Deleting one leaves the other complete.
    const keptIssues = listIssues(second.id).length
    const keptTasks = listTasks(second.id).length
    assert.equal(deleteGrievance(first.id), true)
    assert.equal(listIssues(second.id).length, keptIssues, 'the other complaint is untouched')
    assert.equal(listTasks(second.id).length, keptTasks)
    assert.ok(getGrievance(second.id))
    assert.deepEqual(fkViolations(), [])
  })
})
