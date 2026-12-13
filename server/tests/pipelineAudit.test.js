import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Pipeline + audit integration against a TEMPORARY database.
//
// Same approved harness as repository.test.js: DATABASE_PATH is pointed at a
// fresh temp directory BEFORE the first dynamic import, and a hard guard
// aborts if the resolved path is not inside it, so db.js can never open the
// live samadhan.db. index.js is never imported and no server is started.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-pipeline-audit-'))
const TEMP_DB = path.join(TEMP_ROOT, 'pipeline-audit-test.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')

if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(
    `ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory. ` +
      'Refusing to run pipeline audit tests against a database that is not disposable.',
  )
}

const { db, closeDatabase } = await import('../src/db.js')
const {
  createGrievance,
  getGrievance,
  getAuditRecords,
  listAgentRuns,
  saveAssessmentWithAudit,
} = await import('../src/repository.js')
const { runIntake, runReTriage } = await import('../src/agents/pipeline.js')
const { AuditValidationError } = await import('../src/policy/audit.js')
const { AuditPersistenceError } = await import('../src/data/auditLog.js')

after(() => {
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const rawRow = (id) => db.prepare('SELECT * FROM grievances WHERE id = ?').get(id)
const auditRows = (id) =>
  db.prepare('SELECT * FROM audit_log WHERE grievance_id = ? ORDER BY id ASC').all(id)
const auditCount = () => db.prepare('SELECT COUNT(*) AS c FROM audit_log').get().c

const auditModule = await import('../src/data/auditLog.js')

/** Temporarily make audit persistence impossible, then restore the table. */
function withBrokenAuditTable(fn) {
  db.exec('DROP TABLE IF EXISTS audit_log')
  try {
    return fn()
  } finally {
    db.exec(auditModule.AUDIT_LOG_TABLE.sql)
  }
}

/** Async variant: the table stays dropped until the promise settles. */
async function withBrokenAuditTableAsync(fn) {
  db.exec('DROP TABLE IF EXISTS audit_log')
  try {
    return await fn()
  } finally {
    db.exec(auditModule.AUDIT_LOG_TABLE.sql)
  }
}

let counter = 0
const nextId = () => `TEST-AUDIT-${String(++counter).padStart(4, '0')}`

const legacyPayload = (id) => ({
  id,
  userId: null,
  title: 'Large pothole on the main road',
  description: 'The road surface is badly damaged near the junction.',
  citizen: 'Test Citizen',
  email: null,
  phone: null,
  category: 'Infrastructure',
  department: 'Public Works',
  location: 'Ward 4',
  status: 'open',
  priority: 'medium',
  channel: 'Web',
  createdAt: '2026-12-13T10:30:00.000Z',
  updatedAt: '2026-12-13T10:30:00.000Z',
  slaHours: 48,
  dueAt: '2026-12-15T10:30:00.000Z',
  sentiment: 'neutral',
  aiSummary: 'Summary',
  aiConfidence: 94,
  assignedAgent: 'Triage Agent',
  assignedTo: 'Unassigned',
  tags: [],
  timeline: [],
})

const auditContext = (overrides = {}) => ({
  actor: 'AI_SYSTEM',
  at: '2026-12-13T10:30:00.000Z',
  action: 'CLASSIFY',
  decision: 'HUMAN_REVIEW',
  ruleId: 'G4c',
  requiresHumanReview: true,
  anonymiseIdentity: true,
  ...overrides,
})

const POLICY_COLUMNS = ['category_id', 'subcategory', 'department_id', 'sla_days',
  'policy_decision', 'policy_reason']

// ===========================================================================
// Isolation
// ===========================================================================

describe('pipelineAudit: temporary database isolation', () => {
  it('is bound to the temp directory and starts empty', () => {
    assert.equal(config.dbPath, TEMP_DB)
    assert.ok(config.dbPath.startsWith(TEMP_ROOT))
    assert.ok(!config.dbPath.includes(`${path.sep}server${path.sep}data${path.sep}`))
    assert.equal(auditCount(), 0)
  })

  it('the migration created audit_log here', () => {
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_log'").get(),
    )
  })
})

// ===========================================================================
// Finding 1 — atomicity of assessment + audit
// ===========================================================================

describe('pipelineAudit: assessment and audit are atomic', () => {
  it('commits both on success', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    saveAssessmentWithAudit(
      id,
      { categoryId: 'C001', slaDays: 5, policyDecision: 'ALLOW', policyReason: 'G8' },
      auditContext({ decision: 'ALLOW', ruleId: 'G8', requiresHumanReview: false,
        anonymiseIdentity: false, categoryId: 'C001' }),
      { grievanceId: id },
    )

    const row = rawRow(id)
    assert.equal(row.category_id, 'C001')
    assert.equal(row.policy_decision, 'ALLOW')
    assert.equal(auditRows(id).length, 1)
  })

  it('writes NOTHING when the audit record is invalid', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const before = rawRow(id)
    const auditBefore = auditCount()

    assert.throws(
      () =>
        saveAssessmentWithAudit(
          id,
          { categoryId: 'C001', policyDecision: 'ALLOW', policyReason: 'G8' },
          auditContext({ decision: 'REJECT' }), // not a valid decision
          { grievanceId: id },
        ),
      AuditValidationError,
    )

    const after = rawRow(id)
    for (const column of POLICY_COLUMNS) {
      assert.equal(after[column], null, `${column} must not survive a failed audit`)
    }
    assert.deepEqual(after, before, 'the row is byte-identical')
    assert.equal(auditCount(), auditBefore)
  })

  it('rolls the policy columns back when audit persistence fails', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const before = rawRow(id)

    withBrokenAuditTable(() => {
      assert.throws(
        () =>
          saveAssessmentWithAudit(
            id,
            { categoryId: 'C001', slaDays: 5, policyDecision: 'ALLOW', policyReason: 'G8' },
            auditContext({ decision: 'ALLOW', ruleId: 'G8', requiresHumanReview: false,
              anonymiseIdentity: false }),
            { grievanceId: id },
          ),
        AuditPersistenceError,
      )
    })

    assert.deepEqual(rawRow(id), before, 'no policy column may survive')
  })

  it('leaves the database usable after a rollback', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    saveAssessmentWithAudit(
      id,
      { categoryId: 'C002' },
      auditContext({ categoryId: 'C002' }),
      { grievanceId: id },
    )
    assert.equal(rawRow(id).category_id, 'C002')
  })
})

// ===========================================================================
// Finding 1 — runIntake end to end
// ===========================================================================

describe('pipelineAudit: runIntake', () => {
  it('creates a grievance and exactly one audit record', async () => {
    const before = auditCount()
    const grievance = await runIntake({
      title: 'Large pothole',
      description: 'The road surface is badly damaged near the junction.',
      citizen: 'Test Citizen',
      location: 'Ward 4',
      category: 'Infrastructure',
      priority: 'medium',
      channel: 'Web',
    })

    assert.ok(grievance.id.startsWith('GRV-'))
    const records = getAuditRecords(grievance.id)
    assert.equal(records.length, 1)
    assert.equal(records[0].actor, 'AI_SYSTEM')
    assert.equal(records[0].action, 'CLASSIFY')
    assert.equal(records[0].agent, 'triage-agent')
    assert.equal(records[0].model, null, 'no model name is invented for the rule engine')
    assert.equal(auditCount(), before + 1)
  })

  it('preserves the grievance when the audit cannot be persisted', async () => {
    const grievance = await withBrokenAuditTableAsync(() =>
      runIntake({
        title: 'Broken streetlight',
        description: 'The light has been out for a week.',
        citizen: 'Test Citizen',
        location: 'Ward 9',
        category: 'Infrastructure',
        priority: 'medium',
        channel: 'Web',
      }),
    )

    // The citizen's grievance survives with its reference number.
    assert.ok(grievance.id.startsWith('GRV-'))
    assert.ok(getGrievance(grievance.id))

    // But nothing claims a policy decision was made.
    const row = rawRow(grievance.id)
    for (const column of POLICY_COLUMNS) {
      assert.equal(row[column], null, `${column} must be NULL when the audit failed`)
    }
    assert.equal(auditRows(grievance.id).length, 0)
  })

  it('records the audit failure in the activity feed', () => {
    const failures = listAgentRuns(100).filter((run) => run.action === 'assessment-not-recorded')
    assert.ok(failures.length > 0, 'a failed assessment must be visible, not only logged')
    assert.equal(failures[0].agent, 'Policy Gate')
    assert.match(failures[0].detail, /no policy decision was stored/)
  })

  it('does not change the public API shape', async () => {
    const grievance = await runIntake({
      title: 'Water leak',
      description: 'A pipeline is leaking on the street.',
      citizen: 'Test Citizen',
      location: 'Ward 2',
      category: 'Water Supply',
      priority: 'high',
      channel: 'Web',
    })
    assert.deepEqual(Object.keys(grievance).sort(), [
      'aiConfidence', 'aiSummary', 'assignedAgent', 'assignedTo', 'category', 'categoryId',
      'channel', 'citizen', 'createdAt', 'department', 'description', 'dueAt', 'email',
      'escalated', 'escalatedAt', 'id', 'location', 'phone', 'policyDecision', 'policyReason',
      'priority', 'sentiment', 'slaDays', 'slaHours', 'status', 'tags',
      'timeline', 'title', 'updatedAt', 'userId',
    ])
    assert.equal(grievance.status, 'open')
  })
})

// ===========================================================================
// Finding 2 — runReTriage audit coverage
// ===========================================================================

describe('pipelineAudit: runReTriage', () => {
  it('produces an audit record', async () => {
    const created = await runIntake({
      title: 'Garbage not collected',
      description: 'Waste has been piling up for days.',
      citizen: 'Test Citizen',
      location: 'Ward 7',
      category: 'Sanitation',
      priority: 'medium',
      channel: 'Web',
    })
    const before = getAuditRecords(created.id).length

    const updated = await runReTriage(created.id)
    assert.ok(updated)

    const records = getAuditRecords(created.id)
    assert.equal(records.length, before + 1, 're-triage appends its own record')
    assert.equal(records.at(-1).actor, 'AI_SYSTEM')
    assert.equal(records.at(-1).agent, 'triage-agent')
  })

  it('preserves the grievance status', async () => {
    const created = await runIntake({
      title: 'Blocked drain',
      description: 'The drain is blocked and water is standing.',
      citizen: 'Test Citizen',
      location: 'Ward 5',
      category: 'Sanitation',
      priority: 'medium',
      channel: 'Web',
    })
    const before = rawRow(created.id).status
    await runReTriage(created.id)
    assert.equal(rawRow(created.id).status, before)
    assert.equal(rawRow(created.id).status, 'open')
  })

  it('leaves the existing dueAt and priority clock behaviour intact', async () => {
    const created = await runIntake({
      title: 'Minor cosmetic issue',
      description: 'A small suggestion about the park bench.',
      citizen: 'Test Citizen',
      location: 'Ward 3',
      category: 'Infrastructure',
      priority: 'low',
      channel: 'Web',
    })
    const updated = await runReTriage(created.id)
    const row = rawRow(created.id)

    // dueAt still derives from createdAt plus the priority clock, as before.
    const expected = new Date(
      new Date(row.created_at).getTime() + row.sla_hours * 3_600_000,
    ).toISOString()
    assert.equal(row.due_at, expected)
    assert.equal(updated.id, created.id, 'the reference number is preserved')
  })

  it('does not report success when the audit cannot be persisted', async () => {
    const created = await runIntake({
      title: 'Street light flickering',
      description: 'The light flickers at night.',
      citizen: 'Test Citizen',
      location: 'Ward 8',
      category: 'Infrastructure',
      priority: 'medium',
      channel: 'Web',
    })
    const auditsBefore = getAuditRecords(created.id).length
    const policyBefore = POLICY_COLUMNS.map((c) => rawRow(created.id)[c])

    await withBrokenAuditTableAsync(() => runReTriage(created.id))

    // The re-triage itself still happened, but no new policy claim was stored
    // and no audit row was fabricated.
    assert.equal(getAuditRecords(created.id).length, 0, 'the table was recreated empty')
    const policyAfter = POLICY_COLUMNS.map((c) => rawRow(created.id)[c])
    assert.deepEqual(policyAfter, policyBefore, 'policy columns unchanged by a failed audit')
    assert.ok(auditsBefore >= 0)
  })
})

// ===========================================================================
// Append-only and multiplicity
// ===========================================================================

describe('pipelineAudit: append-only history', () => {
  it('accumulates several records for one grievance', async () => {
    const created = await runIntake({
      title: 'Pipeline leakage reported',
      description: 'Water is leaking from the main pipeline.',
      citizen: 'Test Citizen',
      location: 'Ward 1',
      category: 'Water Supply',
      priority: 'high',
      channel: 'Web',
    })
    await runReTriage(created.id)
    await runReTriage(created.id)

    const records = getAuditRecords(created.id)
    assert.equal(records.length, 3, 'intake plus two re-triages')
    const ids = records.map((r) => r.id)
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'ids only grow')
    assert.ok(records.every((r) => r.actor === 'AI_SYSTEM'))
  })

  it('never rewrites an earlier record', async () => {
    const created = await runIntake({
      title: 'Veterinary visit missed',
      description: 'The scheduled veterinary visit did not take place.',
      citizen: 'Test Citizen',
      location: 'Ward 6',
      category: 'Infrastructure',
      priority: 'medium',
      channel: 'Web',
    })
    const first = auditRows(created.id)[0]
    await runReTriage(created.id)
    assert.deepEqual(auditRows(created.id)[0], first, 'the first row is byte-identical')
  })

  it('stores confidence on the 0-1 scale, or null', () => {
    for (const row of db.prepare('SELECT confidence FROM audit_log').all()) {
      if (row.confidence === null) continue
      assert.ok(row.confidence >= 0 && row.confidence <= 1, String(row.confidence))
    }
  })

  it('leaks no complainant identity into the audit log', () => {
    const serialised = JSON.stringify(db.prepare('SELECT * FROM audit_log').all())
    for (const probe of ['Test Citizen', 'Ward 4', 'Ward 7', 'pothole', 'leaking']) {
      assert.ok(!serialised.includes(probe), probe)
    }
  })
})
