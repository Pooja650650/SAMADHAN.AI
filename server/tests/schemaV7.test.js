import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  SCHEMA_VERSION,
  applyPhase1MigrationBody,
  applyPhase2MigrationBody,
  applyPhase3MigrationBody,
  applyPhase4MigrationBody,
  applyPhase5MigrationBody,
  applyPhase6MigrationBody,
  applyPhase7Migration,
  applyPhase7MigrationBody,
} from '../src/data/migrations.js'

// ---------------------------------------------------------------------------
// SCHEMA VERSION 7: issue-level routing and independent task-level escalation.
//
// CLAIMS DEFENDED HERE:
//   ADDITIVE.      Two tables, their indexes, two nullable/defaulted grievance
//                  columns and three nullable/defaulted task columns. No DROP,
//                  DELETE or UPDATE anywhere in the migration source.
//   IDEMPOTENT.    Repeating the body creates nothing; guarded ALTERs do not
//                  throw.
//   FAIL CLOSED.   CHECKs and FKs refuse invalid routing modes, review states,
//                  owner levels, duplicate active issue keys and orphan rows.
//   UNRESOLVED OK. An unrecognised issue may keep NULL category/department;
//                  nothing is guessed just to satisfy NOT NULL.
//   NO SIDE EFFECT. Migrating a v6 database preserves every legacy row and
//                  leaves the original task due_at untouched.
//
// Every test uses an in-memory database. No real database is opened.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '..', 'src')
const NOW = '2026-12-30T00:00:00.000Z'

function baseDatabase({ through = 6 } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT,
      password_hash TEXT NOT NULL, role TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE grievances (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      citizen TEXT NOT NULL, email TEXT, phone TEXT, category TEXT NOT NULL,
      department TEXT NOT NULL, location TEXT NOT NULL, status TEXT NOT NULL,
      priority TEXT NOT NULL, channel TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, sla_hours INTEGER NOT NULL, due_at TEXT NOT NULL,
      sentiment TEXT, ai_summary TEXT, ai_confidence INTEGER,
      assigned_agent TEXT, assigned_to TEXT, tags TEXT, user_id TEXT
    );
    CREATE TABLE timeline_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, grievance_id TEXT NOT NULL,
      at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
      note TEXT, type TEXT NOT NULL
    );
  `)
  if (through >= 1) applyPhase1MigrationBody(db)
  if (through >= 2) applyPhase2MigrationBody(db)
  if (through >= 3) applyPhase3MigrationBody(db)
  if (through >= 4) applyPhase4MigrationBody(db)
  if (through >= 5) applyPhase5MigrationBody(db)
  if (through >= 6) applyPhase6MigrationBody(db)
  return db
}

function seedLegacy(db) {
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,created_at,updated_at)
     VALUES ('USR-C','Citizen','c@example.invalid',NULL,'s:h','citizen',?,?)`,
  ).run(NOW, NOW)
  db.prepare(
    `INSERT INTO grievances (id,title,description,citizen,email,phone,category,department,
       location,status,priority,channel,created_at,updated_at,sla_hours,due_at,sentiment,
       ai_summary,ai_confidence,assigned_agent,assigned_to,tags,user_id)
     VALUES ('GRV-1','Streetlight out','Dark for three nights.','Citizen',NULL,NULL,
       'Infrastructure','Public Works','Ward 7','open','medium','Web',?,?,48,?,NULL,NULL,NULL,
       NULL,NULL,'[]','USR-C')`,
  ).run(NOW, NOW, NOW)
  db.prepare(
    `INSERT INTO grievance_tasks (id,grievance_id,department_id,title,status,due_at,created_at,updated_at)
     VALUES ('TSK-1','GRV-1','D001','Inspect streetlight','ready',?,?,?)`,
  ).run(NOW, NOW, NOW)
}

const tablesOf = (db) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name)
const indexesOf = (db) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all().map((r) => r.name)
const columnsOf = (db, table) =>
  db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)

const refused = (fn) => {
  try {
    fn()
    return null
  } catch (error) {
    return error.message
  }
}

function addIssue(db, over = {}) {
  const i = {
    id: 'ISS-1',
    grievance_id: 'GRV-1',
    issue_key: 'cat:C003|dept:D022|txt:abc12345',
    source: 'AI_DETECTED',
    review_state: 'CONFIRMED',
    status: 'ready',
    issue_text: 'water pipeline leakage',
    category_id: 'C003',
    department_id: 'D022',
    created_at: NOW,
    updated_at: NOW,
    ...over,
  }
  return db
    .prepare(
      `INSERT INTO grievance_issues
        (id,grievance_id,issue_key,source,review_state,status,issue_text,category_id,
         department_id,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      i.id, i.grievance_id, i.issue_key, i.source, i.review_state, i.status,
      i.issue_text, i.category_id, i.department_id, i.created_at, i.updated_at,
    )
}

function addEscalation(db, over = {}) {
  const e = {
    task_id: 'TSK-1',
    grievance_id: 'GRV-1',
    from_level: 'DUTY_OFFICER',
    to_level: 'SUPERVISOR',
    trigger: 'DEADLINE_MISSED',
    due_at: '2026-12-31T12:00:00.000Z',
    note: 'Ownership moved from[DUTY_OFFICER] to [SUPERVISOR] (DEADLINE_MISSED). next deadline 2026-12-31T12:00:00.000Z',
    actor: 'AI_SYSTEM',
    dedupe_key: 'TSK-1|DUTY_OFFICER>SUPERVISOR|DEADLINE_MISSED',
    created_at: NOW,
    ...over,
  }
  return db
    .prepare(
      `INSERT INTO grievance_task_escalations
        (task_id,grievance_id,from_level,to_level,trigger,due_at,note,actor,dedupe_key,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      e.task_id, e.grievance_id, e.from_level, e.to_level, e.trigger, e.due_at,
      e.note, e.actor, e.dedupe_key, e.created_at,
    )
}

describe('schema v7: the migration creates exactly what it claims', () => {
  it('the version constant names this migration', () => {
    assert.equal(SCHEMA_VERSION, 7)
  })

  it('reports the tables, indexes and columns it created', () => {
    const db = baseDatabase()
    const applied = applyPhase7MigrationBody(db)
    assert.deepEqual(applied.tablesCreated, ['grievance_issues', 'grievance_task_escalations'])
    assert.deepEqual(applied.grievanceColumnsAdded, ['routing_mode', 'primary_issue_id'])
    assert.deepEqual(applied.taskColumnsAdded, ['issue_id', 'owner_level', 'owner_due_at'])
    for (const index of [
      'idx_grievance_issues_dedupe',
      'idx_grievance_issues_parent',
      'idx_grievance_issues_department',
      'idx_grievance_issues_review',
      'idx_grievance_tasks_issue',
      'idx_grievance_task_escalations_task',
    ]) {
      assert.ok(applied.indexesCreated.includes(index), index)
    }
    assert.ok(columnsOf(db, 'grievance_issues').includes('sensitive'))
    assert.ok(columnsOf(db, 'grievance_issues').includes('ambiguous'))
    assert.ok(columnsOf(db, 'grievance_task_escalations').includes('dedupe_key'))
    db.close()
  })

  it('IS IDEMPOTENT: a second run creates nothing and guarded ALTERs do not throw', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    const tables = tablesOf(db)
    const indexes = indexesOf(db)
    const grievanceColumns = columnsOf(db, 'grievances')
    const taskColumns = columnsOf(db, 'grievance_tasks')

    const again = applyPhase7MigrationBody(db)
    assert.deepEqual(again.tablesCreated, [])
    assert.deepEqual(again.indexesCreated, [])
    assert.deepEqual(again.grievanceColumnsAdded, [])
    assert.deepEqual(again.taskColumnsAdded, [])
    assert.deepEqual(tablesOf(db), tables)
    assert.deepEqual(indexesOf(db), indexes)
    assert.deepEqual(columnsOf(db, 'grievances'), grievanceColumns)
    assert.deepEqual(columnsOf(db, 'grievance_tasks'), taskColumns)
    db.close()
  })

  it('THE ALTER GUARD IS LOAD-BEARING: an unguarded repeat throws', () => {
    const db = baseDatabase()
    applyPhase7MigrationBody(db)
    const message = refused(() => db.exec(`ALTER TABLE grievances ADD COLUMN routing_mode TEXT`))
    assert.match(message ?? '', /duplicate column name/i)
    db.close()
  })

  it('the standalone entry point wraps it in its own transaction', () => {
    const db = baseDatabase()
    seedLegacy(db)
    assert.deepEqual(applyPhase7Migration(db).tablesCreated, [
      'grievance_issues',
      'grievance_task_escalations',
    ])
    assert.deepEqual(applyPhase7Migration(db).tablesCreated, [])
    db.close()
  })

  it('db.js applies it inside the single transaction, before the marker', () => {
    const source = fs.readFileSync(path.join(SRC, 'db.js'), 'utf8')
    const begin = source.indexOf("handle.exec('BEGIN IMMEDIATE')")
    const phase6 = source.indexOf('applyPhase6MigrationBody(handle)')
    const phase7 = source.indexOf('applyPhase7MigrationBody(handle)')
    const marker = source.indexOf('writeSchemaVersion(handle, SCHEMA_VERSION)')
    assert.ok(phase7 > begin, 'it runs inside the transaction')
    assert.ok(phase7 > phase6, 'after version 6')
    assert.ok(marker > phase7, 'the version marker is written last')
  })

  it('THE MIGRATION IS NOT DESTRUCTIVE: no UPDATE, DELETE, DROP or table rebuild', () => {
    const sql = fs
      .readFileSync(path.join(SRC, 'data', 'issueStore.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^[ \t]*\/\/.*$/gm, ' ')
      .replace(/--[^\n]*/g, ' ')
    for (const forbidden of ['DROP ', 'DELETE FROM', 'UPDATE ', 'ALTER TABLE']) {
      assert.ok(!sql.includes(forbidden), `issueStore.js must not contain ${forbidden}`)
    }
    const migrations = fs.readFileSync(path.join(SRC, 'data', 'migrations.js'), 'utf8')
    const v7 = migrations.slice(migrations.indexOf('export const NEW_GRIEVANCE_COLUMNS_V7'))
    assert.ok(!v7.includes('DROP '), 'v7 must not drop anything')
    assert.ok(!v7.includes('DELETE FROM'), 'v7 must not delete anything')
    assert.ok(!v7.includes('UPDATE '), 'v7 must not update anything')
  })
})

describe('schema v7: legacy rows survive and constraints hold', () => {
  it('migrating a populated v6 database preserves data and defaults', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    const g = db.prepare('SELECT * FROM grievances WHERE id = ?').get('GRV-1')
    assert.equal(g.routing_mode, 'SINGLE')
    assert.equal(g.primary_issue_id, null)
    const t = db.prepare('SELECT * FROM grievance_tasks WHERE id = ?').get('TSK-1')
    assert.equal(t.due_at, NOW, 'original task deadline is never overwritten')
    assert.equal(t.issue_id, null)
    assert.equal(t.owner_level, 'DUTY_OFFICER')
    assert.equal(t.owner_due_at, null)
    db.close()
  })

  it('stores unresolved issues with NULL category and department', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    addIssue(db, { category_id: null, department_id: null, review_state: 'NEEDS_REVIEW', status: 'pending_review' })
    const row = db.prepare('SELECT * FROM grievance_issues WHERE id = ?').get('ISS-1')
    assert.equal(row.category_id, null)
    assert.equal(row.department_id, null)
    assert.equal(row.review_state, 'NEEDS_REVIEW')
    db.close()
  })

  it('links tasks to an issue without breaking the task graph', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    addIssue(db)
    db.prepare('UPDATE grievance_tasks SET issue_id = ? WHERE id = ?').run('ISS-1', 'TSK-1')
    // Dependent tasks may share one issue while preserving the dependency graph.
    db.prepare(
      `INSERT INTO grievance_tasks
        (id,grievance_id,department_id,title,status,depends_on_task_id,issue_id,created_at,updated_at)
       VALUES ('TSK-2','GRV-1','D022','Follow-up work','blocked','TSK-1','ISS-1',?,?)`,
    ).run(NOW, NOW)
    const rows = db.prepare('SELECT id, issue_id, depends_on_task_id FROM grievance_tasks ORDER BY id').all()
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.issue_id === 'ISS-1'))
    assert.equal(rows[1].depends_on_task_id, 'TSK-1')
    db.close()
  })

  it('dedupes active issues but allows a rejected issue key to be replaced', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    addIssue(db)
    const message = refused(() => addIssue(db, { id: 'ISS-2' }))
    assert.match(message ?? '', /UNIQUE constraint failed/i)
    db.prepare(`UPDATE grievance_issues SET review_state = 'REJECTED' WHERE id = 'ISS-1'`).run()
    addIssue(db, { id: 'ISS-2' })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievance_issues').get().n, 2)
    db.close()
  })

  it('refuses invalid routing modes, review states, owner levels and orphan FKs', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    assert.match(
      refused(() => db.prepare(`UPDATE grievances SET routing_mode = 'GUESSED' WHERE id = 'GRV-1'`).run()) ?? '',
      /CHECK constraint failed/i,
    )
    assert.match(
      refused(() => addIssue(db, { review_state: 'APPROVED' })) ?? '',
      /CHECK constraint failed/i,
    )
    assert.match(
      refused(() => db.prepare(`UPDATE grievance_tasks SET owner_level = 'MINISTER' WHERE id = 'TSK-1'`).run()) ?? '',
      /CHECK constraint failed/i,
    )
    assert.match(
      refused(() => addIssue(db, { id: 'ISS-ORPHAN', grievance_id: 'GRV-MISSING' })) ?? '',
      /FOREIGN KEY constraint failed/i,
    )
    assert.match(
      refused(() => addEscalation(db, { task_id: 'TSK-MISSING' })) ?? '',
      /FOREIGN KEY constraint failed/i,
    )
    db.close()
  })

  it('enforces append-only escalation dedupe at the schema level', () => {
    const db = baseDatabase()
    seedLegacy(db)
    applyPhase7MigrationBody(db)
    addEscalation(db)
    const message = refused(() => addEscalation(db))
    assert.match(message ?? '', /UNIQUE constraint failed/i)
    db.close()
  })

  it('ROLLBACK of a failed v7 body leaves the v6 schema untouched', () => {
    const db = baseDatabase()
    seedLegacy(db)
    const tablesBefore = tablesOf(db)
    const indexesBefore = indexesOf(db)
    const columnsBefore = columnsOf(db, 'grievances')
    db.exec('BEGIN')
    try {
      applyPhase7MigrationBody(db)
      // Force a failure inside the same transaction after DDL was executed.
      db.prepare(
        `INSERT INTO grievance_issues (id,grievance_id,issue_key,created_at,updated_at)
         VALUES (?,?,?,?,?)`,
      ).run('ISS-BAD', 'GRV-MISSING', 'orphan', NOW, NOW)
      db.exec('COMMIT')
      assert.fail('the orphan insert should have been refused')
    } catch (error) {
      assert.match(error.message, /FOREIGN KEY constraint failed/i)
      db.exec('ROLLBACK')
    }
    assert.deepEqual(tablesOf(db), tablesBefore)
    assert.deepEqual(indexesOf(db), indexesBefore)
    assert.deepEqual(columnsOf(db, 'grievances'), columnsBefore)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
    db.close()
  })
})
