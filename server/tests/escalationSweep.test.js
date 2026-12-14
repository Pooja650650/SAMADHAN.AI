import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// runEscalationSweep integration tests against a TEMPORARY database.
//
// Same approved harness as repository.test.js and pipelineAudit.test.js:
// DATABASE_PATH is pointed at a fresh temp directory BEFORE the first dynamic
// import, with a hard guard that aborts if the resolved path is not inside it.
// index.js is never imported and no server is started.
//
// Lookups are supplied in memory via setLookups() from CSVs parsed in this
// process. No dataset is loaded into any database.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-sweep-'))
const TEMP_DB = path.join(TEMP_ROOT, 'sweep-test.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')

if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(
    `ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory. ` +
      'Refusing to run sweep tests against a database that is not disposable.',
  )
}

const { db, closeDatabase } = await import('../src/db.js')
const { createGrievance } = await import('../src/repository.js')
const { runEscalationSweep } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { readCsvFile } = await import('../src/data/csv.js')
const { CATEGORY_MASTER_SCHEMA, DEPARTMENT_DIRECTORY_SCHEMA, applySchema } = await import(
  '../src/data/schema.js'
)
const auditModule = await import('../src/data/auditLog.js')

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const realLookups = buildLookupsFromRows({
  categories: applySchema(
    CATEGORY_MASTER_SCHEMA,
    readCsvFile(path.join(PROJECT_ROOT, 'grievance_category_master.csv'), {
      requiredColumns: CATEGORY_MASTER_SCHEMA.required,
    }).rows,
  ),
  departments: applySchema(
    DEPARTMENT_DIRECTORY_SCHEMA,
    readCsvFile(path.join(PROJECT_ROOT, 'department_directory.csv'), {
      requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
    }).rows,
  ),
})

after(() => {
  resetLookups()
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------

const CREATED_AT = '2026-01-01T00:00:00.000Z'
const hoursAfter = (h) => new Date(CREATED_AT).getTime() + h * 3_600_000

let counter = 0
const nextId = () => `GRV-SWEEP-${String(++counter).padStart(4, '0')}`

db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES ('sweep-user','U','sweep@example.invalid','x','citizen',?,?)`,
).run(CREATED_AT, CREATED_AT)

/**
 * A grievance whose free text keyword-resolves to C001 (official SLA 5 days
 * = 120 h). Priority medium gives the 48-hour internal clock, so the dual
 * clock escalates at +48 h and breaches at +120 h.
 */
function makeGrievance(overrides = {}) {
  const id = overrides.id ?? nextId()
  createGrievance({
    id,
    userId: 'sweep-user',
    title: 'Large pothole on the road',
    description: 'The road surface is badly damaged near the junction.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    slaHours: 48,
    dueAt: new Date(hoursAfter(48)).toISOString(),
    sentiment: 'neutral',
    aiSummary: 'summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
    ...overrides,
  })
  return id
}

const counts = (id) => ({
  status: db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status,
  timeline: db
    .prepare("SELECT COUNT(*) c FROM timeline_events WHERE grievance_id=? AND actor='Escalation Agent'")
    .get(id).c,
  notifications: db.prepare('SELECT COUNT(*) c FROM notifications WHERE grievance_id=?').get(id).c,
  agentRuns: db
    .prepare("SELECT COUNT(*) c FROM agent_runs WHERE grievance_id=? AND action='escalated'")
    .get(id).c,
  audit: db.prepare('SELECT COUNT(*) c FROM audit_log WHERE grievance_id=?').get(id).c,
})

const withLookups = (fn) => {
  setLookups(realLookups)
  try {
    return fn()
  } finally {
    resetLookups()
  }
}

// ===========================================================================
// Isolation
// ===========================================================================

describe('escalationSweep: isolation', () => {
  it('runs against the temp database only', () => {
    assert.equal(config.dbPath, TEMP_DB)
    assert.ok(config.dbPath.startsWith(TEMP_ROOT))
    assert.ok(!config.dbPath.includes(`${path.sep}server${path.sep}data${path.sep}`))
  })
})

// ===========================================================================
// C-1 / C-2 — idempotency across repeated sweeps
// ===========================================================================

describe('escalationSweep: repeated sweeps are idempotent', () => {
  it('escalates once on the first eligible sweep', () => {
    const id = makeGrievance()
    withLookups(() => {
      assert.deepEqual(counts(id), { status: 'open', timeline: 0, notifications: 0,
        agentRuns: 0, audit: 0 })
      const escalated = runEscalationSweep(hoursAfter(50))
      assert.ok(escalated.includes(id))
    })
    // audit = 2: the escalation assessment, plus the Phase 3D NOTIFY decision
    // recorded for the citizen notification. timeline, notifications and
    // agentRuns are unchanged - observing a notification never adds or
    // removes one.
    assert.deepEqual(counts(id), { status: 'open', timeline: 1, notifications: 1,
      agentRuns: 1, audit: 2 })
  })

  it('a second sweep at the same timestamp does nothing', () => {
    const id = makeGrievance()
    withLookups(() => {
      runEscalationSweep(hoursAfter(50))
      const before = counts(id)
      const escalated = runEscalationSweep(hoursAfter(50))
      assert.ok(!escalated.includes(id), 'the case must not be escalated again')
      assert.deepEqual(counts(id), before, 'no row of any kind may be added')
    })
  })

  it('five repeated sweeps produce exactly one action for the level', () => {
    const id = makeGrievance()
    withLookups(() => {
      for (let i = 0; i < 5; i += 1) runEscalationSweep(hoursAfter(50 + i * 0.1))
    })
    // One escalation: 1 assessment audit + 1 NOTIFY audit (Phase 3D).
    assert.deepEqual(counts(id), { status: 'open', timeline: 1, notifications: 1,
      agentRuns: 1, audit: 2 })
  })

  it('PRE_BREACH then BREACHED are each recorded at most once', () => {
    const id = makeGrievance()
    withLookups(() => {
      // Pre-breach window: after the 48 h internal clock, before the 120 h deadline.
      runEscalationSweep(hoursAfter(50))
      runEscalationSweep(hoursAfter(60))
      assert.equal(counts(id).timeline, 1, 'one pre-breach alert only')

      // Past the official deadline: a genuinely new level.
      runEscalationSweep(hoursAfter(125))
      assert.equal(counts(id).timeline, 2, 'the breach escalates once more')

      runEscalationSweep(hoursAfter(130))
      runEscalationSweep(hoursAfter(200))
      assert.equal(counts(id).timeline, 2, 'and never again')
    })

    // Two escalations: 2 assessment audits + 2 NOTIFY audits (Phase 3D), one
    // per notification. Idempotency is unaffected - the notification count is
    // still exactly 2, so nothing was duplicated or suppressed.
    const final = counts(id)
    assert.deepEqual(final, { status: 'open', timeline: 2, notifications: 2,
      agentRuns: 2, audit: 4 })
  })

  it('records the level in the activity feed', () => {
    const id = makeGrievance()
    withLookups(() => {
      runEscalationSweep(hoursAfter(50))
      runEscalationSweep(hoursAfter(125))
    })
    const details = db
      .prepare("SELECT detail FROM agent_runs WHERE grievance_id=? AND action='escalated' ORDER BY id")
      .all(id)
      .map((r) => r.detail)
    assert.match(details[0], /^PRE_BREACH:/)
    assert.match(details[1], /^BREACHED:/)
  })

  it('does not escalate before either clock expires', () => {
    const id = makeGrievance()
    withLookups(() => {
      runEscalationSweep(hoursAfter(1))
      runEscalationSweep(hoursAfter(47))
    })
    assert.deepEqual(counts(id), { status: 'open', timeline: 0, notifications: 0,
      agentRuns: 0, audit: 0 })
  })
})

// ===========================================================================
// M-1 — the Step 9D assessment is authoritative
// ===========================================================================

describe('escalationSweep: Step 9D drives eligibility', () => {
  it('uses the official deadline, not the stored legacy due_at', () => {
    const id = makeGrievance()
    // The legacy due_at is +48 h, so the old predicate would call this overdue
    // at +50 h AND keep calling it overdue forever. The official C001 SLA is
    // 120 h, so +50 h is a PRE_BREACH alert and +125 h is the real breach.
    withLookups(() => runEscalationSweep(hoursAfter(50)))
    const level = db
      .prepare("SELECT detail FROM agent_runs WHERE grievance_id=? AND action='escalated'")
      .get(id).detail
    assert.match(level, /^PRE_BREACH:/, 'official SLA says this is not yet a breach')
  })

  it('preserves the original status on every path', () => {
    const open = makeGrievance({ status: 'open' })
    const inProgress = makeGrievance({ status: 'in-progress' })
    withLookups(() => {
      runEscalationSweep(hoursAfter(50))
      runEscalationSweep(hoursAfter(125))
    })
    assert.equal(counts(open).status, 'open')
    assert.equal(counts(inProgress).status, 'in-progress')
    assert.ok(counts(inProgress).timeline > 0, 'in-progress cases still escalate')
  })

  it('never escalates a resolved or closed case', () => {
    const resolved = makeGrievance({ status: 'resolved' })
    withLookups(() => {
      runEscalationSweep(hoursAfter(10_000))
    })
    assert.deepEqual(counts(resolved), { status: 'resolved', timeline: 0, notifications: 0,
      agentRuns: 0, audit: 0 })
  })

  it('does not rewrite a legacy row already marked escalated', () => {
    const legacy = makeGrievance({ status: 'escalated' })
    withLookups(() => runEscalationSweep(hoursAfter(50)))
    assert.equal(counts(legacy).status, 'escalated', 'the historical status is left alone')
  })
})

// ===========================================================================
// D1 — observe-only
// ===========================================================================

describe('escalationSweep: D1 observe-only', () => {
  it('does not escalate when the official lookups are unavailable', () => {
    const id = makeGrievance()
    resetLookups() // empty snapshot, as on a default boot
    const escalated = runEscalationSweep(hoursAfter(10_000))
    assert.ok(!escalated.includes(id))
    assert.deepEqual(counts(id), { status: 'open', timeline: 0, notifications: 0,
      agentRuns: 0, audit: 0 })
  })

  it('escalates the same case once the official lookups are available', () => {
    const id = makeGrievance()
    resetLookups()
    runEscalationSweep(hoursAfter(10_000))
    assert.equal(counts(id).timeline, 0)

    withLookups(() => runEscalationSweep(hoursAfter(10_000)))
    assert.equal(counts(id).timeline, 1, 'trusted policy data makes it eligible')
  })
})

// ===========================================================================
// Audit failure
// ===========================================================================

describe('escalationSweep: audit failure', () => {
  it('does not claim a policy decision when the audit cannot be persisted', () => {
    const id = makeGrievance()
    db.exec('DROP TABLE IF EXISTS audit_log')
    try {
      withLookups(() => runEscalationSweep(hoursAfter(50)))
    } finally {
      db.exec(auditModule.AUDIT_LOG_TABLE.sql)
    }

    const row = db.prepare('SELECT * FROM grievances WHERE id=?').get(id)
    for (const column of ['category_id', 'subcategory', 'department_id', 'sla_days',
      'policy_decision', 'policy_reason']) {
      assert.equal(row[column], null, `${column} must be NULL when the audit failed`)
    }
    assert.equal(counts(id).audit, 0)
    const failures = db
      .prepare("SELECT COUNT(*) c FROM agent_runs WHERE grievance_id=? AND action='assessment-not-recorded'")
      .get(id).c
    assert.ok(failures > 0, 'the failure must be visible in the activity feed')
  })
})

// ===========================================================================
// Safety
// ===========================================================================

describe('escalationSweep: safety', () => {
  it('writes no status anywhere in the sweep', () => {
    const ids = [makeGrievance({ status: 'open' }), makeGrievance({ status: 'in-progress' })]
    withLookups(() => {
      runEscalationSweep(hoursAfter(50))
      runEscalationSweep(hoursAfter(125))
    })
    assert.equal(counts(ids[0]).status, 'open')
    assert.equal(counts(ids[1]).status, 'in-progress')
  })

  it('audit rows carry AI_SYSTEM, no invented model, and 0-1 confidence', () => {
    const id = makeGrievance()
    withLookups(() => runEscalationSweep(hoursAfter(50)))
    const rows = db.prepare('SELECT * FROM audit_log WHERE grievance_id=?').all(id)
    assert.ok(rows.length > 0)
    // Scoped to the assessment rows. The Phase 3D NOTIFY row is written by the
    // notification path, not by the escalation agent, so claiming
    // agent='escalation-agent' for it would be an invented attribution. Its
    // own shape is asserted in the next test rather than left uncovered.
    const assessmentRows = rows.filter((row) => row.action !== 'NOTIFY')
    assert.ok(assessmentRows.length > 0)
    for (const row of assessmentRows) {
      assert.equal(row.actor, 'AI_SYSTEM')
      assert.equal(row.model, null)
      assert.equal(row.agent, 'escalation-agent')
      if (row.confidence !== null) assert.ok(row.confidence >= 0 && row.confidence <= 1)
    }
  })

  it('the NOTIFY audit row records provenance without inventing an agent', () => {
    const id = makeGrievance()
    withLookups(() => runEscalationSweep(hoursAfter(50)))
    const rows = db
      .prepare("SELECT * FROM audit_log WHERE grievance_id=? AND action='NOTIFY'")
      .all(id)
    assert.equal(rows.length, 1, 'exactly one decision per notification')
    const [row] = rows
    assert.equal(row.actor, 'AI_SYSTEM', 'the sweep is automatic')
    assert.equal(row.recipient_verification_source, 'SERVER_RECIPIENT_DIRECTORY')
    assert.equal(row.recipient_verified_asserted, 1)
    assert.equal(row.agent, null, 'no agent is invented for a notification')
    assert.equal(row.model, null)
    assert.ok(['ALLOW', 'HUMAN_REVIEW', 'BLOCK'].includes(row.decision))
  })

  it('leaks no complainant identity into the audit log', () => {
    const serialised = JSON.stringify(db.prepare('SELECT * FROM audit_log').all())
    for (const probe of ['Test Citizen', 'Ward 1', 'pothole', 'sweep@example.invalid']) {
      assert.ok(!serialised.includes(probe), probe)
    }
  })
})
