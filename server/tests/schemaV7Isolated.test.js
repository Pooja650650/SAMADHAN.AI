import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// FULL MIGRATION PATH ON A DISPOSABLE DATABASE.
//
// The in-memory suites prove the v7 body is additive and idempotent. This one
// proves db.js actually reaches version 7 through the normal initialization
// path with its migration capability, on a verified temporary file - never the
// protected application database.
// ---------------------------------------------------------------------------

const isolated = await createTemporaryDatabase({ label: 'schema-v7' })
const { SCHEMA_VERSION, readSchemaVersion } = await import('../src/data/migrations.js')
const opened = await isolated.openDatabase()

describe('isolated full migration to schema v7', () => {
  it('points at the disposable database, never the protected one', () => {
    assert.equal(isolated.config.dbPath, isolated.dbPath)
    assert.notEqual(isolated.dbPath, isolated.protectedDbPath)
  })

  it('reaches version 7 with all issue and escalation objects in place', () => {
    assert.equal(SCHEMA_VERSION, 7)
    assert.equal(readSchemaVersion(opened.db), 7)
    assert.equal(opened.migration.migrated, true)
    assert.equal(opened.migration.version, 7)
    assert.ok(opened.migration.applied.issues.tablesCreated.includes('grievance_issues'))
    assert.ok(opened.migration.applied.issues.tablesCreated.includes('grievance_task_escalations'))
    const cols = opened.db.prepare('PRAGMA table_info(grievances)').all().map((c) => c.name)
    assert.ok(cols.includes('routing_mode'))
    assert.ok(cols.includes('primary_issue_id'))
    const taskCols = opened.db.prepare('PRAGMA table_info(grievance_tasks)').all().map((c) => c.name)
    assert.ok(taskCols.includes('issue_id'))
    assert.ok(taskCols.includes('owner_level'))
    assert.ok(taskCols.includes('owner_due_at'))
  })

  it('reports the v7 objects once, in the single migration transaction', () => {
    assert.deepEqual(opened.migration.applied.issues.tablesCreated, [
      'grievance_issues',
      'grievance_task_escalations',
    ])
    assert.deepEqual(opened.migration.applied.issues.grievanceColumnsAdded, [
      'routing_mode',
      'primary_issue_id',
    ])
    assert.deepEqual(opened.migration.applied.issues.taskColumnsAdded, [
      'issue_id',
      'owner_level',
      'owner_due_at',
    ])
    assert.equal(readSchemaVersion(opened.db), 7)
  })
})
