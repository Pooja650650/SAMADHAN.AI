import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 07 AT TASK LEVEL, END TO END.
//
// THE PROPERTY THIS SUITE EXISTS TO PROTECT. A multi-department complaint is
// ONE case with SEVERAL independent pieces of work. Water Supply missing its
// window must move Water Supply's task up the chain and do NOTHING ELSE: not
// to the Roads task beside it, not to the complaint's status, owner or
// deadline, and not to any officer outside the department that owes the work.
//
// Real temporary database, real repository writes, real sweep out of
// agents/pipeline.js, real notification rows read back from the real table.
// The only simulated thing is the clock, which the sweep takes as an argument.
// ---------------------------------------------------------------------------

const { dbPath: TEMP_DB, config, openDatabase } = await createTemporaryDatabase({
  label: 'task-ladder',
})
const { db } = await openDatabase()
assert.equal(config.dbPath, TEMP_DB, 'every write in this suite goes to the temporary database')

const {
  createGrievance,
  createIssue,
  createTask,
  getGrievance,
  getTask,
  getTaskEscalations,
  listEscalatableTasks,
  listNotifications,
  newTaskId,
} = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { runEscalationSweep, sweepTaskOwnership } = await import('../src/agents/pipeline.js')
const { OWNERSHIP_LEVELS, ESCALATION_TRIGGERS } = await import(
  '../src/policy/ownershipLadder.js'
)
const { escalateTaskOwnership, reconcileTaskNotices, TASK_NOTICE_TYPE } = await import(
  '../src/agents/taskOwnershipEscalation.js'
)
const { getLookups } = await import('../src/data/lookupStore.js')

// C001 and C003 both carry `12|6`, exactly as the V4 category master does:
// twelve hours at supervisor level, six at senior.
const category = (id, departmentId) => ({
  category_id: id,
  category: `Category ${id}`,
  subcategory: 'Sub',
  responsible_department_id: departmentId,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'MEDIUM',
  escalation_hours: '12|6',
})

setLookups(
  buildLookupsFromRows({
    categories: [category('C001', 'D021'), category('C003', 'D022')],
    departments: [
      { department_id: 'D021', department_name: 'Roads' },
      { department_id: 'D022', department_name: 'Water Supply' },
    ],
  }),
)
after(() => resetLookups())

const CREATED = '2026-12-01T00:00:00.000Z'
const TASK_DUE = '2026-12-02T00:00:00.000Z'
// Well past the task deadline, so the duty officer's window has expired.
const LATE = '2026-12-05T00:00:00.000Z'
// Past the twelve hours a supervisor then gets.
const LATER = '2026-12-06T00:00:00.000Z'
// Past the six hours a senior officer then gets.
const LATEST = '2026-12-07T00:00:00.000Z'

let seq = 0
const nextId = (prefix) => `${prefix}-${String(++seq).padStart(4, '0')}`

function user(role, departmentId) {
  const id = nextId('USR')
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,department_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(id, `${role} ${id}`, `${id}@example.invalid`, null, 's:h', role, departmentId, CREATED, CREATED)
  return id
}

function complaint(over = {}) {
  const id = nextId('GRV')
  return createGrievance({
    id,
    userId: null,
    title: 'Road and water problems',
    description: 'A damaged road and a burst pipe.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    categoryId: 'C001',
    departmentId: 'D021',
    location: 'Ward 4',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: CREATED,
    updatedAt: CREATED,
    slaHours: 48,
    dueAt: TASK_DUE,
    sentiment: 'neutral',
    aiSummary: 'Summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Duty Officer',
    tags: [],
    timeline: [],
    routingMode: 'MULTI',
    ...over,
  })
}

/** One issue plus its department task, exactly as the router would create them. */
function issueWithTask(grievanceId, { categoryId, departmentId, dueAt = TASK_DUE, status = 'ready' }) {
  const issue = createIssue({
    grievanceId,
    issueKey: `cat:${categoryId}|dept:${departmentId}|txt:${nextId('k')}`,
    reviewState: 'CONFIRMED',
    status: 'ready',
    issueText: 'A problem for one department',
    categoryId,
    departmentId,
    slaDays: 1,
    dueAt,
    createdAt: CREATED,
  })
  const task = createTask(
    {
      id: newTaskId(),
      grievanceId,
      departmentId,
      title: 'Departmental work',
      status,
      required: true,
      dueAt,
      issueId: issue.id,
      createdAt: CREATED,
    },
    { actorUserId: null },
  )
  return { issue, task }
}

// A TASK notice, which is a different type from the complaint-level ladder's
// 'escalated' on purpose: the two notify the same officers about the same
// complaint, and when both move on one sweep only the type tells them apart.
const escalationNotices = (userId, grievanceId) =>
  listNotifications(userId, 50).filter(
    (row) => row.grievanceId === grievanceId && row.type === TASK_NOTICE_TYPE,
  )

const noticesFor = (userId, grievanceId, taskId) =>
  escalationNotices(userId, grievanceId).filter((row) => row.message.includes(taskId))

// ===========================================================================
// 1. One task climbs its own ladder
// ===========================================================================

describe('a task escalates on its own deadline', () => {
  it('moves the duty officer’s task to a supervisor and records the move', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')

    assert.equal(task.ownerLevel, OWNERSHIP_LEVELS.DUTY_OFFICER, 'tasks start with a duty officer')

    const result = escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )

    assert.equal(result.applied, true)
    assert.equal(result.from, OWNERSHIP_LEVELS.DUTY_OFFICER)
    assert.equal(result.to, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(getTask(task.id).ownerLevel, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(getTaskEscalations(task.id).length, 1, 'one history row, appended')
  })

  it('climbs rung by rung and stops at human intervention', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')
    user('admin', null)

    const climb = (now) =>
      escalateTaskOwnership(
        { task: getTask(task.id), trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
        { lookups: getLookups() },
        { now },
      )

    assert.equal(climb(LATE).to, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(climb(LATER).to, OWNERSHIP_LEVELS.SENIOR_OFFICER)
    const top = climb(LATEST)
    assert.equal(top.to, OWNERSHIP_LEVELS.HUMAN_INTERVENTION)
    assert.equal(getTask(task.id).ownerLevel, OWNERSHIP_LEVELS.HUMAN_INTERVENTION)

    // And it stops: there is no rung above a person deciding.
    const beyond = climb('2026-12-20T00:00:00.000Z')
    assert.equal(beyond.applied, false)
    assert.equal(getTaskEscalations(task.id).length, 3, 'three moves, three history rows')
  })

  it('never overwrites the task’s original deadline', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')

    escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )
    const after = getTask(task.id)
    assert.equal(after.dueAt, TASK_DUE, 'the deadline the work was given is still on the record')
    assert.ok(after.ownerDueAt, 'the new owner has a window of their own')
    assert.notEqual(after.ownerDueAt, after.dueAt, 'and it is a different fact, in its own column')
  })

  it('leaves the parent complaint completely untouched', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')
    const before = getGrievance(parent.id)

    escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )

    const after = getGrievance(parent.id)
    assert.equal(after.status, before.status, 'status unchanged')
    assert.equal(after.assignedTo, before.assignedTo, 'owner unchanged')
    assert.equal(after.dueAt, before.dueAt, 'deadline unchanged')
    assert.equal(after.priority, before.priority)
    assert.equal(
      after.timeline.length,
      before.timeline.length,
      'the complaint’s own timeline gained nothing',
    )
  })

  it('declines a task that is already done', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, {
      categoryId: 'C003',
      departmentId: 'D022',
      status: 'done',
    })
    const result = escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )
    assert.equal(result.applied, false)
    assert.equal(getTaskEscalations(task.id).length, 0, 'and writes nothing at all')
  })
})

// ===========================================================================
// 2. Siblings are independent, and departments are isolated
// ===========================================================================

describe('one late department does not drag the others up', () => {
  it('escalates only the overdue sibling', () => {
    const parent = complaint()
    const late = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const onTime = issueWithTask(parent.id, {
      categoryId: 'C001',
      departmentId: 'D021',
      // Comfortably in the future at the moment of the sweep.
      dueAt: '2027-06-01T00:00:00.000Z',
    })
    user('officer', 'D021')
    user('officer', 'D022')

    sweepTaskOwnership(LATE, getLookups())

    assert.equal(getTask(late.task.id).ownerLevel, OWNERSHIP_LEVELS.SUPERVISOR, 'the late one moved')
    assert.equal(
      getTask(onTime.task.id).ownerLevel,
      OWNERSHIP_LEVELS.DUTY_OFFICER,
      'the sibling inside its window did not',
    )
    assert.equal(getTaskEscalations(onTime.task.id).length, 0)
  })

  it('tells only the officers of that task’s department', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const water = user('officer', 'D022')
    const roads = user('officer', 'D021')

    const result = escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )

    assert.equal(result.recipientRole, 'DEPARTMENT_OFFICERS')
    assert.ok(result.notified.includes(water), 'the department that owes the work is told')
    assert.ok(
      !result.notified.includes(roads),
      'and an officer of another department is not among the recipients',
    )
    // Every recipient really is an officer of this task's department - the
    // list is never wider than the department that owes the work.
    const inWater = new Set(
      db
        .prepare("SELECT id FROM users WHERE role = 'officer' AND department_id = 'D022'")
        .all()
        .map((row) => row.id),
    )
    for (const id of result.notified) {
      assert.ok(inWater.has(id), `${id} is not an officer of the task’s department`)
    }
    assert.equal(escalationNotices(water, parent.id).length, 1)
    assert.equal(
      escalationNotices(roads, parent.id).length,
      0,
      'no other department is told about work that is not theirs',
    )
  })

  it('carries no complaint text into the notification', () => {
    const parent = complaint({ description: 'Secret detail a notification must never carry.' })
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const officer = user('officer', 'D022')

    escalateTaskOwnership(
      { task, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId: 'C003' },
      { lookups: getLookups() },
      { now: LATE },
    )
    const notice = escalationNotices(officer, parent.id)[0]
    assert.ok(notice, 'the officer was told')
    const text = `${notice.title} ${notice.message}`
    assert.ok(!text.includes('Secret detail'), 'no complaint description')
    assert.ok(!text.includes('Test Citizen'), 'no citizen name')
    assert.ok(!text.includes('Departmental work'), 'not even the task title')
  })
})

// ===========================================================================
// 3. Doing it again changes nothing
// ===========================================================================

describe('repeated sweeps are idempotent', () => {
  it('escalates once however many times the sweep runs in the same window', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const officer = user('officer', 'D022')

    sweepTaskOwnership(LATE, getLookups())
    sweepTaskOwnership(LATE, getLookups())
    sweepTaskOwnership(LATE, getLookups())

    assert.equal(getTaskEscalations(task.id).length, 1, 'one move, one history row')
    assert.equal(getTask(task.id).ownerLevel, OWNERSHIP_LEVELS.SUPERVISOR)
    assert.equal(
      escalationNotices(officer, parent.id).length,
      1,
      'and the officer is told exactly once',
    )
  })

  it('does not let one sibling’s notice stand in for another’s', () => {
    // THE BUG THIS PINS. Two tasks of one complaint, in one department,
    // escalating on the SAME sweep share a timestamp exactly. A reconcile that
    // asked only "was this officer told about this complaint since then" would
    // find the first task's notification and conclude the second task's
    // officer had already been told - so the second escalation would never be
    // announced, which is the precise gap the reconcile pass exists to close.
    const parent = complaint()
    const a = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const b = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    const officer = user('officer', 'D022')

    sweepTaskOwnership(LATE, getLookups())

    assert.equal(getTaskEscalations(a.task.id).length, 1, 'both tasks escalated')
    assert.equal(getTaskEscalations(b.task.id).length, 1)
    assert.equal(noticesFor(officer, parent.id, a.task.id).length, 1, 'told about the first')
    assert.equal(noticesFor(officer, parent.id, b.task.id).length, 1, 'and about the second')

    // Now simulate the real failure: the second task's notice never landed.
    db.prepare('DELETE FROM notifications WHERE user_id = ? AND instr(message, ?) > 0').run(
      officer,
      b.task.id,
    )
    assert.equal(noticesFor(officer, parent.id, b.task.id).length, 0)

    // The backstop must notice, even though a notification for the SAME
    // complaint, user, type and timestamp still exists for task A.
    reconcileTaskNotices(getTask(b.task.id), { now: LATE })

    assert.equal(
      noticesFor(officer, parent.id, b.task.id).length,
      1,
      'the missing notice was sent, not masked by the sibling',
    )
    assert.equal(
      noticesFor(officer, parent.id, a.task.id).length,
      1,
      'and the sibling was not told a second time',
    )
  })

  it('keeps the escalation history append-only', () => {
    const parent = complaint()
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')
    user('admin', null)

    sweepTaskOwnership(LATE, getLookups())
    const first = getTaskEscalations(task.id)
    sweepTaskOwnership(LATER, getLookups())
    const second = getTaskEscalations(task.id)

    assert.equal(second.length, 2)
    assert.deepEqual(second[0], first[0], 'the earlier row is never rewritten')
    assert.equal(second[0].fromLevel, OWNERSHIP_LEVELS.DUTY_OFFICER)
    assert.equal(second[1].fromLevel, OWNERSHIP_LEVELS.SUPERVISOR)
  })
})

// ===========================================================================
// 3b. The sweep's own limit
// ===========================================================================

describe('the escalatable-task query reports its cap', () => {
  it('says when more tasks were eligible than it returned', () => {
    const parent = complaint()
    for (let i = 0; i < 4; i += 1) {
      issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    }

    const small = listEscalatableTasks({ limit: 2 })
    assert.equal(small.tasks.length, 2, 'it returns no more than the limit')
    assert.equal(small.limit, 2)
    assert.equal(small.truncated, true, 'and reports that some were not looked at')

    const roomy = listEscalatableTasks({ limit: 500 })
    assert.equal(roomy.truncated, false, 'and says so honestly when there is room')
    assert.ok(roomy.tasks.length >= 4)
  })

  it('loads no terminal task and no task without a deadline', () => {
    const parent = complaint()
    const done = issueWithTask(parent.id, {
      categoryId: 'C003',
      departmentId: 'D022',
      status: 'done',
    })
    const undated = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    db.prepare('UPDATE grievance_tasks SET due_at = NULL, owner_due_at = NULL WHERE id = ?').run(
      undated.task.id,
    )

    const ids = listEscalatableTasks({ limit: 500 }).tasks.map((task) => task.id)
    assert.ok(!ids.includes(done.task.id), 'a finished task is never assessed')
    assert.ok(!ids.includes(undated.task.id), 'nor one with no deadline to miss')
  })
})

// ===========================================================================
// 4. The grievance-level ladder is untouched
// ===========================================================================

describe('the existing grievance-level ladder still works on its own', () => {
  it('a legacy complaint with no tasks is escalated exactly as before', () => {
    const parent = complaint({
      categoryId: 'C001',
      departmentId: 'D021',
      routingMode: 'SINGLE',
      dueAt: TASK_DUE,
    })
    user('officer', 'D021')

    const before = getGrievance(parent.id).timeline.length
    runEscalationSweep(Date.parse(LATE))
    const after = getGrievance(parent.id)

    assert.ok(
      after.timeline.length > before,
      'the complaint’s own ladder still writes its own event',
    )
    assert.ok(
      after.timeline.some((event) => event.action === 'Ownership escalated'),
      'and it is still the grievance-level ladder event that is written',
    )
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM agent_runs WHERE grievance_id = ? AND agent = 'Ownership Escalation Agent'",
        )
        .get(parent.id).n,
      1,
      'recorded by the grievance-level agent, not the task one',
    )
  })

  it('a task escalation adds nothing to the complaint’s timeline', () => {
    const parent = complaint({ dueAt: '2027-06-01T00:00:00.000Z' })
    const { task } = issueWithTask(parent.id, { categoryId: 'C003', departmentId: 'D022' })
    user('officer', 'D022')
    const before = getGrievance(parent.id).timeline.length

    sweepTaskOwnership(LATE, getLookups())

    assert.equal(getTaskEscalations(task.id).length, 1, 'the task did escalate')
    assert.equal(
      getGrievance(parent.id).timeline.length,
      before,
      'and the complaint’s timeline is untouched by it',
    )
  })

  it('declines a manual task that has no issue and therefore no official hours', () => {
    const parent = complaint()
    const manual = createTask(
      {
        id: newTaskId(),
        grievanceId: parent.id,
        departmentId: 'D022',
        title: 'Manual inspection an officer asked for',
        status: 'ready',
        required: false,
        dueAt: TASK_DUE,
        createdAt: CREATED,
      },
      { actorUserId: null },
    )
    user('officer', 'D022')

    sweepTaskOwnership(LATE, getLookups())

    assert.equal(manual.issueId, null)
    assert.equal(
      getTaskEscalations(manual.id).length,
      0,
      'no category means no official escalation hours, so nothing is invented',
    )
    assert.equal(getTask(manual.id).ownerLevel, OWNERSHIP_LEVELS.DUTY_OFFICER)
  })
})
