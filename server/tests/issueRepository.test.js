import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// ISSUES, TASK LINKAGE AND TASK ESCALATION STORAGE (schema version 7).
//
// Uses createTemporaryDatabase() before importing repository.js. Every write
// goes to a verified disposable file; the protected database is never opened.
// ---------------------------------------------------------------------------

const isolated = await createTemporaryDatabase({ label: 'issue-repo' })
const { db } = await isolated.openDatabase()
const repo = await import('../src/repository.js')

const NOW = '2026-12-30T00:00:00.000Z'
let seq = 0
const id = (prefix) => `${prefix}-${String(++seq).padStart(4, '0')}`

function newGrievance(over = {}) {
  const gid = id('GRV')
  return repo.createGrievance({
    id: gid,
    userId: null,
    title: 'Multiple civic problems',
    description: 'A burst pipe and a damaged footpath.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Water Supply',
    department: 'Water Supply Department',
    location: 'Ward 4',
    status: 'open',
    priority: 'high',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-31T00:00:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'Summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Duty Officer',
    tags: [],
    timeline: [],
    ...over,
  })
}

function newUser() {
  const uid = id('USR')
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(uid, 'Officer', `${uid}@example.invalid`, null, 's:h', 'officer', NOW, NOW)
  return uid
}

describe('issue repository: durable source of truth', () => {
  it('defaults parent routing to SINGLE with no primary issue', () => {
    const g = newGrievance()
    assert.deepEqual(repo.getGrievanceRouting(g.id), {
      routingMode: 'SINGLE',
      primaryIssueId: null,
    })
  })

  it('creates issues idempotently by issue_key and allows unresolved NULLs', () => {
    const g = newGrievance()
    const first = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'unresolved|txt:abc',
      source: 'AI_DETECTED',
      reviewState: 'NEEDS_REVIEW',
      status: 'pending_review',
      issueText: 'unclear civic problem',
      categoryId: null,
      departmentId: null,
      ambiguous: true,
      createdAt: NOW,
    })
    assert.ok(first.id.startsWith('ISS-'))
    assert.equal(first.categoryId, null)
    assert.equal(first.departmentId, null)
    assert.equal(first.ambiguous, true)
    const again = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'unresolved|txt:abc',
      issueText: 'different text',
      createdAt: NOW,
    })
    assert.equal(again.id, first.id)
    assert.equal(repo.listIssues(g.id).length, 1)

    const resolved = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'cat:C003|dept:D022|txt:leak',
      reviewState: 'CONFIRMED',
      status: 'ready',
      issueText: 'pipeline leakage',
      categoryId: 'C003',
      departmentId: 'D022',
      createdAt: NOW,
    })
    repo.setGrievanceRouting(g.id, { routingMode: 'MULTI', primaryIssueId: resolved.id })
    assert.deepEqual(repo.getGrievanceRouting(g.id), {
      routingMode: 'MULTI',
      primaryIssueId: resolved.id,
    })
    const updated = repo.setIssue(resolved.id, { status: 'in_progress', resolutionReason: 'officer' })
    assert.equal(updated.status, 'in_progress')
    assert.equal(repo.listIssues(g.id).length, 2)
  })

  it('links tasks to issues without breaking manual tasks or original deadlines', () => {
    const g = newGrievance()
    const issue = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'cat:C003|dept:D022|txt:pipe',
      reviewState: 'CONFIRMED',
      status: 'ready',
      issueText: 'burst pipe',
      categoryId: 'C003',
      departmentId: 'D022',
      createdAt: NOW,
    })
    const linked = repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D022',
        title: 'Repair burst pipe',
        status: 'ready',
        required: true,
        dueAt: '2027-01-02T00:00:00.000Z',
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    assert.equal(linked.issueId, issue.id)
    assert.equal(linked.ownerLevel, 'DUTY_OFFICER')
    assert.equal(linked.ownerDueAt, null)
    const manual = repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D001',
        title: 'Manual inspection',
        status: 'ready',
        required: false,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    assert.equal(manual.issueId, null)
    assert.equal(repo.listTasks(g.id).length, 2)
  })
})

describe('task-level escalation storage', () => {
  it('advances one task ladder and never touches the parent grievance or task SLA', () => {
    const g = newGrievance()
    const issue = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'cat:C003|dept:D022|txt:leak2',
      reviewState: 'CONFIRMED',
      status: 'ready',
      issueText: 'leak',
      categoryId: 'C003',
      departmentId: 'D022',
      createdAt: NOW,
    })
    const task = repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D022',
        title: 'Fix leak',
        status: 'in_progress',
        required: true,
        dueAt: '2027-01-02T00:00:00.000Z',
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    const decision = {
      from: 'DUTY_OFFICER',
      to: 'SUPERVISOR',
      trigger: 'DEADLINE_MISSED',
      dueAt: '2027-01-03T12:00:00.000Z',
      note: 'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DEADLINE_MISSED). next deadline 2027-01-03T12:00:00.000Z',
    }
    const first = repo.applyTaskEscalation(task.id, decision, { at: NOW })
    assert.equal(first.ok, true)
    assert.equal(first.task.ownerLevel, 'SUPERVISOR')
    assert.equal(first.task.ownerDueAt, decision.dueAt)
    assert.equal(first.task.dueAt, task.dueAt, 'original task SLA deadline is never overwritten')

    const parent = repo.getGrievance(g.id)
    assert.equal(parent.status, 'open')
    assert.equal(parent.assignedTo, 'Duty Officer')
    assert.equal(parent.dueAt, '2026-12-31T00:00:00.000Z')

    // A repeated sweep sees the same decision but does not escalate twice.
    const repeat = repo.applyTaskEscalation(task.id, decision, { at: NOW })
    assert.equal(repeat.ok, false)
    assert.equal(repeat.reason, 'LEVEL_CHANGED')
    assert.equal(repo.getTaskEscalations(task.id).length, 1)
  })
})

describe('saveIssuePlan: the whole routing plan, or none of it', () => {
  const plan = (over = {}) => ({
    routingMode: 'MULTI',
    primaryIssueKey: 'cat:C003|dept:D022|txt:plan-a',
    issues: [
      {
        issueKey: 'cat:C003|dept:D022|txt:plan-a',
        reviewState: 'CONFIRMED',
        status: 'ready',
        issueText: 'A burst pipe',
        categoryId: 'C003',
        departmentId: 'D022',
      },
      {
        issueKey: 'cat:C001|dept:D021|txt:plan-b',
        reviewState: 'CONFIRMED',
        status: 'ready',
        issueText: 'A damaged road',
        categoryId: 'C001',
        departmentId: 'D021',
      },
    ],
    tasks: [
      { issueKey: 'cat:C003|dept:D022|txt:plan-a', departmentId: 'D022', title: 'Pipe', status: 'ready', required: true, dueAt: NOW },
      { issueKey: 'cat:C001|dept:D021|txt:plan-b', departmentId: 'D021', title: 'Road', status: 'ready', required: true, dueAt: NOW },
    ],
    timelineEvent: { actor: 'Issue Router', action: 'Multi-issue routed', note: 'Two parts.', type: 'ai' },
    ...over,
  })

  it('writes issues, routing, tasks and the note together', () => {
    const g = newGrievance()
    const saved = repo.saveIssuePlan(g.id, plan(), NOW)

    assert.equal(saved.ok, true)
    assert.equal(saved.added, true)
    assert.equal(saved.issues.length, 2)
    assert.equal(saved.tasks.length, 2)
    assert.equal(repo.getGrievanceRouting(g.id).routingMode, 'MULTI')
    assert.equal(repo.getGrievanceRouting(g.id).primaryIssueId, saved.issues[0].id)
    assert.ok(saved.tasks.every((task) => task.issueId))
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ? AND actor = 'Issue Router'")
        .get(g.id).n,
      1,
    )
  })

  it('writes NOTHING when any part of it fails', () => {
    const g = newGrievance()
    // A trigger that refuses the second task, after the issues and the first
    // task have already been written inside the transaction.
    db.exec(`
      CREATE TRIGGER test_block_second_task
      BEFORE INSERT ON grievance_tasks WHEN NEW.department_id = 'D021'
      BEGIN SELECT RAISE(ABORT, 'simulated task failure'); END;
    `)
    try {
      assert.throws(() => repo.saveIssuePlan(g.id, plan(), NOW), /simulated task failure/)
    } finally {
      db.exec('DROP TRIGGER test_block_second_task')
    }

    assert.deepEqual(repo.listIssues(g.id), [], 'no issue survived the rollback')
    assert.deepEqual(repo.listTasks(g.id), [], 'and no task did either')
    assert.equal(
      repo.getGrievanceRouting(g.id).routingMode,
      'SINGLE',
      'the parent is not left claiming to be split',
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ?').get(g.id).n,
      0,
      'and the citizen was told nothing',
    )
  })

  it('a second run adds no issue, no task and no second note', () => {
    const g = newGrievance()
    const first = repo.saveIssuePlan(g.id, plan(), NOW)
    const again = repo.saveIssuePlan(g.id, plan(), '2026-12-31T00:00:00.000Z')

    assert.equal(again.added, false, 'nothing new was written')
    assert.deepEqual(
      again.issues.map((issue) => issue.id).sort(),
      first.issues.map((issue) => issue.id).sort(),
    )
    assert.equal(again.tasks.length, 0, 'an issue that already has a task gets no second one')
    assert.equal(repo.listTasks(g.id).length, 2)
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id = ? AND actor = 'Issue Router'")
        .get(g.id).n,
      1,
      'and the citizen is not told the same thing twice',
    )
  })

  it('never resurrects an issue an officer rejected, and creates no work for it', () => {
    const g = newGrievance()
    const saved = repo.saveIssuePlan(g.id, plan(), NOW)
    const rejected = saved.issues[0]

    // The officer's decision, as the review route records it.
    repo.setIssue(rejected.id, {
      reviewState: 'REJECTED',
      status: 'rejected',
      resolutionReason: 'OFFICER_REJECT:USR-1:not a separate matter',
    })
    db.prepare('DELETE FROM grievance_task_events WHERE task_id IN (SELECT id FROM grievance_tasks WHERE issue_id = ?)').run(rejected.id)
    db.prepare('DELETE FROM grievance_tasks WHERE issue_id = ?').run(rejected.id)

    const rerun = repo.saveIssuePlan(g.id, plan(), '2026-12-31T00:00:00.000Z')

    const live = repo.listIssues(g.id).filter((issue) => issue.issueKey === rejected.issueKey)
    assert.equal(live.length, 1, 'no duplicate row was inserted for the rejected key')
    assert.equal(live[0].id, rejected.id, 'it is still the officer’s own row')
    assert.equal(live[0].reviewState, 'REJECTED', 'and still rejected')
    assert.equal(
      rerun.tasks.filter((task) => task.issueId === rejected.id).length,
      0,
      'and no work was created for a part an officer set aside',
    )
  })
})

describe('deleteGrievance: child-first cleanup and rollback', () => {
  it('deletes every dependent row and leaves no FK violations', () => {
    const g = newGrievance()
    const user = newUser()
    const issue = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'cat:C003|dept:D022|txt:del',
      reviewState: 'CONFIRMED',
      status: 'ready',
      issueText: 'leak',
      categoryId: 'C003',
      departmentId: 'D022',
      createdAt: NOW,
    })
    const t1 = repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D022',
        title: 'Pipe repair',
        status: 'done',
        required: true,
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    const t2 = repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D001',
        title: 'Road repair',
        status: 'blocked',
        dependsOnTaskId: t1.id,
        required: true,
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    repo.applyTaskEscalation(
      t1.id,
      {
        from: 'DUTY_OFFICER',
        to: 'SUPERVISOR',
        trigger: 'DEADLINE_MISSED',
        dueAt: '2027-01-03T12:00:00.000Z',
        note: 'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DEADLINE_MISSED). next deadline 2027-01-03T12:00:00.000Z',
      },
      { at: NOW },
    )
    repo.addTimelineEvent(g.id, { at: NOW, actor: 'AI', action: 'CREATED', note: null, type: 'INTAKE' })
    repo.recordGrievanceAnswers(g.id, {
      at: NOW,
      source: 'INTAKE',
      policyVersion: 'V4',
      envelopeJson: '{"landmark":"Gate"}',
      rawJson: '{"landmark":"Gate"}',
      verdictJson: '{"invalid":[],"missing":[]}',
      satisfied: true,
    })
    const evdId = `EVD-${'a'.repeat(32)}`
    db.prepare(
      `INSERT INTO grievance_evidence
        (id,grievance_id,uploader_id,storage_key,mime_type,byte_size,sha256,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(evdId, g.id, user, `evidence/${g.id}/${evdId}`, 'image/jpeg', 100, 'a'.repeat(64), NOW)
    db.prepare(
      `INSERT INTO evidence_verifications
        (id,grievance_id,task_id,before_evidence_id,after_evidence_id,outcome,findings_json,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(`VER-${id('v')}`, g.id, t2.id, evdId, null, 'UNCERTAIN', '{}', NOW)
    db.prepare(
      `INSERT INTO notifications (user_id,grievance_id,type,title,message,created_at,read_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(user, g.id, 'ALERT', 'Test', 'Test', NOW, null)

    assert.equal(repo.deleteGrievance(g.id), true)
    assert.equal(repo.getGrievance(g.id), null)
    for (const table of [
      'grievance_issues',
      'grievance_tasks',
      'grievance_task_escalations',
      'grievance_evidence',
      'evidence_verifications',
      'grievance_answer_events',
      'notifications',
      'timeline_events',
    ]) {
      const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE grievance_id = ?`).get(g.id).n
      assert.equal(count, 0, `${table} must have no rows left for ${g.id}`)
    }
    for (const table of ['grievance_task_events', 'grievance_task_escalations']) {
      const count = db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE task_id IN (?, ?)`)
        .get(t1.id, t2.id).n
      assert.equal(count, 0, `${table} must have no rows left for the deleted tasks`)
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  })

  it('rolls back the whole delete when a later child delete fails', () => {
    const g = newGrievance()
    const issue = repo.createIssue({
      grievanceId: g.id,
      issueKey: 'cat:C003|dept:D022|txt:rb',
      reviewState: 'CONFIRMED',
      status: 'ready',
      issueText: 'leak',
      categoryId: 'C003',
      departmentId: 'D022',
      createdAt: NOW,
    })
    repo.createTask(
      {
        id: repo.newTaskId(),
        grievanceId: g.id,
        departmentId: 'D022',
        title: 'Repair',
        status: 'ready',
        required: true,
        issueId: issue.id,
        createdAt: NOW,
      },
      { actorUserId: null },
    )
    // A trigger aborts the parent delete after children have been removed.
    db.exec(`
      CREATE TRIGGER test_abort_parent_delete
      BEFORE DELETE ON grievances WHEN OLD.id = '${g.id}'
      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
    `)
    try {
      assert.throws(() => repo.deleteGrievance(g.id), /simulated failure/)
    } finally {
      db.exec('DROP TRIGGER test_abort_parent_delete')
    }
    assert.ok(repo.getGrievance(g.id), 'parent survived')
    assert.equal(repo.listIssues(g.id).length, 1, 'issues survived')
    assert.equal(repo.listTasks(g.id).length, 1, 'tasks survived')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  })
})
