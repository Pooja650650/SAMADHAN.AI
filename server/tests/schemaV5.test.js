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
  applyPhase5Migration,
  applyPhase5MigrationBody,
  applyPhase6MigrationBody,
  readSchemaVersion,
  writeSchemaVersion,
} from '../src/data/migrations.js'
import { TASK_EVENT_VALUES, TASK_STATUS_VALUES } from '../src/data/taskStore.js'
import { VERIFICATION_OUTCOME_VALUES } from '../src/data/verificationStore.js'

// ---------------------------------------------------------------------------
// SCHEMA VERSION 5: linked tasks, field verification, idempotent submission.
//
// THE CLAIMS THIS SUITE DEFENDS:
//
//   IT IS ADDITIVE.      No existing row, column or value changes.
//   IT IS IDEMPOTENT.    A second run creates nothing - and because an ALTER
//                        THROWS on a repeat, that is a real guarantee, not a
//                        tidy one.
//   EVERY VERSION ARRIVES. A database at 0, 1, 2, 3 or 4 reaches 5 in one pass.
//   THE CONSTRAINTS BITE. Foreign keys and CHECKs are asserted by trying to
//                        violate them, not by reading the DDL.
//   NOTHING CLAIMS PROOF. No outcome value may assert a repair happened.
//
// NO MIGRATION IS EXECUTED AGAINST ANY REAL DATABASE. Every test here builds
// its own in-memory database and throws it away.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '..', 'src')

const NOW = '2026-12-30T00:00:00.000Z'

/** The pre-v5 base schema, as db.js builds it, in memory. */
function baseDatabase({ through = 4 } = {}) {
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
  return db
}

/** One citizen, one officer and one complaint, filed before v5 existed. */
function seed(db) {
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run('USR-C', 'Citizen', 'c@example.invalid', null, 's:h', 'citizen', NOW, NOW)
  db.prepare(
    `INSERT INTO users (id,name,email,phone,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run('USR-O', 'Officer', 'o@example.invalid', null, 's:h', 'officer', NOW, NOW)
  db.prepare(
    `INSERT INTO grievances (id,title,description,citizen,email,phone,category,department,
       location,status,priority,channel,created_at,updated_at,sla_hours,due_at,sentiment,
       ai_summary,ai_confidence,assigned_agent,assigned_to,tags,user_id)
     VALUES ('GRV-1','Streetlight out','It has been dark for three nights.','Citizen',NULL,NULL,
       'Infrastructure','Public Works','Ward 7','open','medium','Web',?,?,48,?,NULL,NULL,NULL,
       NULL,NULL,'[]','USR-C')`,
  ).run(NOW, NOW, NOW)
}

const columnsOf = (db, table) =>
  db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
const tablesOf = (db) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name)
const indexesOf = (db) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all().map((r) => r.name)

const refused = (fn) => {
  try {
    fn()
    return null
  } catch (error) {
    return error.message
  }
}

// ===========================================================================
// 1. The version constant and the migration shape
// ===========================================================================

describe('schema v5: the migration creates exactly what it claims', () => {
  it('the version constant has moved past this migration, which still applies', () => {
    // v5 is no longer the CURRENT version - v6 added the dynamic intake
    // answers and v7 added issue-level routing - and that is exactly why this
    // assertion reads `>= 5` instead of being deleted. Every object v5
    // introduced is still asserted by the tests below; what changed is only
    // which migration is last.
    assert.ok(SCHEMA_VERSION >= 5, 'v5 objects survive every later migration')
    assert.equal(SCHEMA_VERSION, 7, 'schema version 7 adds issue-level routing')
  })

  it('reports the tables, indexes and columns it created', () => {
    const db = baseDatabase()
    const applied = applyPhase5MigrationBody(db)

    assert.deepEqual(applied.tablesCreated, [
      'grievance_tasks',
      'grievance_task_events',
      'evidence_verifications',
    ])
    assert.deepEqual(applied.grievanceColumnsAdded, [
      'client_submission_id',
      'applied_policy_version',
    ])
    assert.deepEqual(applied.evidenceColumnsAdded, ['evidence_role', 'task_id'])
    for (const index of [
      'idx_grievance_tasks_grievance',
      'idx_grievance_tasks_department',
      'idx_grievance_tasks_depends',
      'idx_task_events_task',
      'idx_verifications_grievance',
      'idx_verifications_pending',
      'idx_verifications_task',
      'idx_grievances_client_submission',
      'idx_evidence_sha256',
      'idx_evidence_task',
    ]) {
      assert.ok(applied.indexesCreated.includes(index), index)
    }
    db.close()
  })

  it('IS IDEMPOTENT: a second run creates nothing', () => {
    const db = baseDatabase()
    applyPhase5MigrationBody(db)
    const tablesBefore = tablesOf(db)
    const indexesBefore = indexesOf(db)

    const again = applyPhase5MigrationBody(db)
    assert.deepEqual(again.tablesCreated, [])
    assert.deepEqual(again.indexesCreated, [])
    assert.deepEqual(again.grievanceColumnsAdded, [])
    assert.deepEqual(again.evidenceColumnsAdded, [])
    assert.deepEqual(tablesOf(db), tablesBefore)
    assert.deepEqual(indexesOf(db), indexesBefore)
    db.close()
  })

  it('THE ALTER GUARD IS LOad-BEARING: an unguarded repeat would throw', () => {
    // Proves hasColumn() is doing real work rather than decorating the body.
    const db = baseDatabase()
    applyPhase5MigrationBody(db)
    const message = refused(() =>
      db.exec('ALTER TABLE grievances ADD COLUMN client_submission_id TEXT'),
    )
    assert.match(message ?? '', /duplicate column name/i)
    db.close()
  })

  it('the standalone entry point wraps it in its own transaction', () => {
    const db = baseDatabase()
    assert.deepEqual(applyPhase5Migration(db).tablesCreated, [
      'grievance_tasks',
      'grievance_task_events',
      'evidence_verifications',
    ])
    assert.deepEqual(applyPhase5Migration(db).tablesCreated, [])
    db.close()
  })

  it('db.js applies it inside the single transaction, before the marker', () => {
    const source = fs.readFileSync(path.join(SRC, 'db.js'), 'utf8')
    const begin = source.indexOf("handle.exec('BEGIN IMMEDIATE')")
    const phase5 = source.indexOf('applyPhase5MigrationBody(handle)')
    const marker = source.indexOf('writeSchemaVersion(handle, SCHEMA_VERSION)')
    assert.ok(phase5 > begin, 'it runs inside the transaction')
    assert.ok(marker > phase5, 'the version marker is written last')
  })

  it('THE MIGRATION IS NOT DESTRUCTIVE: no UPDATE, DELETE, DROP or rebuild', () => {
    for (const file of ['data/taskStore.js', 'data/verificationStore.js']) {
      const sql = fs
        .readFileSync(path.join(SRC, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^[ \t]*\/\/.*$/gm, ' ')
        .replace(/--[^\n]*/g, ' ')
      for (const forbidden of ['DROP ', 'DELETE FROM', 'UPDATE ', 'ALTER TABLE']) {
        assert.ok(!sql.includes(forbidden), `${file} must not contain ${forbidden}`)
      }
    }
  })
})

// ===========================================================================
// 2. Every earlier version reaches 5
// ===========================================================================

describe('schema v5: a database at any earlier version upgrades', () => {
  for (const from of [0, 1, 2, 3, 4]) {
    it(`version ${from} reaches version 5 with its data intact`, () => {
      const db = baseDatabase({ through: from })
      seed(db)
      writeSchemaVersion(db, from)

      // The same order db.js uses, from whichever version this database is at.
      if (from < 1) applyPhase1MigrationBody(db)
      if (from < 2) applyPhase2MigrationBody(db)
      if (from < 3) applyPhase3MigrationBody(db)
      if (from < 4) applyPhase4MigrationBody(db)
      applyPhase5MigrationBody(db)
      // v6 runs too, because db.js runs every body in order and this test
      // exists to prove that an old database reaches the CURRENT schema. What
      // it then asserts is that the v5 objects are all present, which is the
      // claim this suite is actually about.
      applyPhase6MigrationBody(db)
      writeSchemaVersion(db, SCHEMA_VERSION)

      assert.equal(readSchemaVersion(db), SCHEMA_VERSION)
      for (const table of ['grievance_tasks', 'grievance_task_events', 'evidence_verifications']) {
        assert.ok(tablesOf(db).includes(table), table)
      }

      // THE DATA SURVIVED, UNCHANGED.
      const row = db.prepare('SELECT * FROM grievances WHERE id = ?').get('GRV-1')
      assert.equal(row.title, 'Streetlight out')
      assert.equal(row.status, 'open')
      assert.equal(row.user_id, 'USR-C')
      assert.equal(row.client_submission_id, null, 'a legacy complaint has no retry key')
      assert.equal(row.applied_policy_version, null, 'and no recorded policy version')
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, 2)
      db.close()
    })
  }

  it('the new grievance columns are NULLABLE with no default', () => {
    const db = baseDatabase()
    applyPhase5MigrationBody(db)
    const info = db.prepare('PRAGMA table_info(grievances)').all()
    for (const name of ['client_submission_id', 'applied_policy_version']) {
      const column = info.find((c) => c.name === name)
      assert.equal(column.notnull, 0, `${name} must be nullable`)
      assert.equal(column.dflt_value, null, `${name} must have no default`)
    }
    db.close()
  })

  it('EXISTING COLUMNS ARE UNTOUCHED', () => {
    const db = baseDatabase()
    seed(db)
    const before = columnsOf(db, 'grievances')
    applyPhase5MigrationBody(db)
    const after = columnsOf(db, 'grievances')
    assert.deepEqual(after.slice(0, before.length), before, 'nothing was reordered or removed')
    assert.deepEqual(after.slice(before.length), ['client_submission_id', 'applied_policy_version'])
    db.close()
  })
})

// ===========================================================================
// 3. Extension 05 - the idempotency constraint
// ===========================================================================

describe('schema v5: idempotent submission is citizen-scoped', () => {
  function ready() {
    const db = baseDatabase()
    seed(db)
    applyPhase5MigrationBody(db)
    return db
  }

  const addGrievance = (db, id, userId, key) =>
    db
      .prepare(
        `INSERT INTO grievances (id,title,description,citizen,category,department,location,
           status,priority,channel,created_at,updated_at,sla_hours,due_at,tags,user_id,
           client_submission_id)
         VALUES (?,'t','d','Citizen','Infrastructure','Public Works','Ward 7','open','medium',
           'Web',?,?,48,?,'[]',?,?)`,
      )
      .run(id, NOW, NOW, NOW, userId, key)

  it('THE SAME KEY FOR THE SAME CITIZEN IS REFUSED', () => {
    const db = ready()
    addGrievance(db, 'GRV-A', 'USR-C', 'sub-1')
    const message = refused(() => addGrievance(db, 'GRV-B', 'USR-C', 'sub-1'))
    assert.match(message ?? '', /UNIQUE constraint failed/)
    db.close()
  })

  it('the same key for a DIFFERENT citizen is allowed', () => {
    const db = ready()
    db.prepare(
      `INSERT INTO users (id,name,email,phone,password_hash,role,created_at,updated_at)
       VALUES ('USR-C2','Other','c2@example.invalid',NULL,'s:h','citizen',?,?)`,
    ).run(NOW, NOW)
    addGrievance(db, 'GRV-A', 'USR-C', 'sub-1')
    addGrievance(db, 'GRV-B', 'USR-C2', 'sub-1')
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM grievances').get().c, 3)
    db.close()
  })

  it('MANY COMPLAINTS WITHOUT A KEY REMAIN ALLOWED', () => {
    // The partial index must not turn "no retry key" into a uniqueness rule.
    const db = ready()
    addGrievance(db, 'GRV-A', 'USR-C', null)
    addGrievance(db, 'GRV-B', 'USR-C', null)
    addGrievance(db, 'GRV-C', 'USR-C', null)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM grievances').get().c, 4)
    db.close()
  })

  it('the index is PARTIAL and composite, as designed', () => {
    const db = ready()
    const sql = db
      .prepare(`SELECT sql FROM sqlite_master WHERE name = 'idx_grievances_client_submission'`)
      .get().sql
    assert.match(sql, /UNIQUE/i)
    assert.match(sql, /user_id, client_submission_id/)
    assert.match(sql, /WHERE client_submission_id IS NOT NULL/i)
    db.close()
  })

  it('THE NULL-user_id GAP IS REAL, which is why the admin route refuses the field', () => {
    // Documented rather than hidden: SQLite treats NULL user_ids as distinct,
    // so the index CANNOT deduplicate admin-created rows. routes/grievances.js
    // rejects clientSubmissionId outright for exactly this reason.
    const db = ready()
    addGrievance(db, 'GRV-A', null, 'sub-1')
    addGrievance(db, 'GRV-B', null, 'sub-1')
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM grievances WHERE client_submission_id = ?').get('sub-1').c,
      2,
      'storage cannot enforce this; the route must',
    )
    db.close()
  })

  it('client_submission_id is NOT updatable through the field allowlist', () => {
    // Scoped to the FIELD_TO_COLUMN object literal alone. A wider slice would
    // also catch INSERT_FIELDS, which legitimately DOES name the key - it is
    // written once at creation; what must not exist is an UPDATE path.
    const source = fs.readFileSync(path.join(SRC, 'repository.js'), 'utf8')
    const start = source.indexOf('const FIELD_TO_COLUMN')
    assert.ok(start > -1, 'the allowlist must exist')
    const allowlist = source.slice(start, source.indexOf('\n}', start))
    assert.ok(allowlist.includes('appliedPolicyVersion'), 'the slice really is the allowlist')
    assert.ok(
      !allowlist.includes('clientSubmissionId'),
      'a retry key that could be rewritten would not be a retry key',
    )
  })
})

// ===========================================================================
// 4. Extension 03 - tasks and hand-off history
// ===========================================================================

describe('schema v5: linked tasks', () => {
  function ready() {
    const db = baseDatabase()
    seed(db)
    applyPhase5MigrationBody(db)
    return db
  }

  const insertTask = (db, over = {}) => {
    const t = {
      id: 'TSK-1', grievance_id: 'GRV-1', department_id: 'D002', title: 'Fix the pipe',
      status: 'ready', depends_on_task_id: null, owner_user_id: null, ...over,
    }
    return db
      .prepare(
        `INSERT INTO grievance_tasks (id,grievance_id,department_id,title,status,
           depends_on_task_id,owner_user_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(t.id, t.grievance_id, t.department_id, t.title, t.status,
        t.depends_on_task_id, t.owner_user_id, NOW, NOW)
  }

  it('A TASK IS CREATED UNASSIGNED', () => {
    const db = ready()
    insertTask(db)
    const row = db.prepare('SELECT * FROM grievance_tasks WHERE id = ?').get('TSK-1')
    assert.equal(row.owner_user_id, null, 'no assignment rule exists, so none is invented')
    assert.equal(row.required, 1, 'a task counts towards completion unless told otherwise')
    db.close()
  })

  it('the default status is the SAFE one', () => {
    const db = ready()
    db.prepare(
      `INSERT INTO grievance_tasks (id,grievance_id,department_id,title,created_at,updated_at)
       VALUES ('TSK-9','GRV-1','D002','x',?,?)`,
    ).run(NOW, NOW)
    assert.equal(db.prepare('SELECT status FROM grievance_tasks WHERE id = ?').get('TSK-9').status, 'blocked')
    db.close()
  })

  it('a dependency between two tasks is recorded', () => {
    const db = ready()
    insertTask(db)
    insertTask(db, { id: 'TSK-2', department_id: 'D001', title: 'Repair road', status: 'blocked', depends_on_task_id: 'TSK-1' })
    const blocked = db.prepare('SELECT depends_on_task_id FROM grievance_tasks WHERE id = ?').get('TSK-2')
    assert.equal(blocked.depends_on_task_id, 'TSK-1')
    db.close()
  })

  it('THE CONSTRAINTS BITE', () => {
    const db = ready()
    insertTask(db)
    assert.match(refused(() => insertTask(db, { id: 'TSK-X', grievance_id: 'GRV-NOPE' })) ?? '', /FOREIGN KEY/)
    assert.match(refused(() => insertTask(db, { id: 'TSK-X', status: 'elsewhere' })) ?? '', /CHECK/)
    assert.match(refused(() => insertTask(db, { id: 'BAD-1' })) ?? '', /CHECK/)
    assert.match(refused(() => insertTask(db, { id: 'TSK-X', depends_on_task_id: 'TSK-X' })) ?? '', /CHECK/)
    assert.match(refused(() => insertTask(db, { id: 'TSK-X', depends_on_task_id: 'TSK-NOPE' })) ?? '', /FOREIGN KEY/)
    assert.match(refused(() => insertTask(db, { id: 'TSK-X', owner_user_id: 'USR-NOPE' })) ?? '', /FOREIGN KEY/)
    db.close()
  })

  it('DELETING A GRIEVANCE THAT OWNS A TASK IS REFUSED (no orphans)', () => {
    const db = ready()
    insertTask(db)
    assert.match(
      refused(() => db.prepare('DELETE FROM grievances WHERE id = ?').run('GRV-1')) ?? '',
      /FOREIGN KEY/,
    )
    db.close()
  })

  it('AN A -> B -> A LOOP IS STORABLE, which is what a detector reads', () => {
    const db = ready()
    insertTask(db)
    const event = db.prepare(
      `INSERT INTO grievance_task_events (task_id,at,event,from_department_id,to_department_id,actor_user_id,note)
       VALUES (?,?,?,?,?,?,?)`,
    )
    event.run('TSK-1', NOW, 'CREATED', null, 'D002', null, null)
    event.run('TSK-1', NOW, 'TRANSFERRED', 'D002', 'D001', 'USR-O', 'over to roads')
    event.run('TSK-1', NOW, 'TRANSFERRED', 'D001', 'D002', 'USR-O', 'back again')
    event.run('TSK-1', NOW, 'LOOP_STOPPED', 'D002', null, 'USR-O', 'escalated to a senior officer')

    const transfers = db
      .prepare(`SELECT COUNT(*) AS c FROM grievance_task_events WHERE task_id = ? AND event = 'TRANSFERRED'`)
      .get('TSK-1').c
    assert.equal(transfers, 2, 'the full hand-off history is preserved')
    assert.match(refused(() => event.run('TSK-1', NOW, 'TELEPORTED', null, null, null, null)) ?? '', /CHECK/)
    assert.match(refused(() => event.run('TSK-NOPE', NOW, 'CREATED', null, null, null, null)) ?? '', /FOREIGN KEY/)
    db.close()
  })

  it('the status and event vocabularies are the exported ones', () => {
    const db = ready()
    const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'grievance_tasks'`).get().sql
    for (const status of TASK_STATUS_VALUES) assert.ok(sql.includes(`'${status}'`), status)
    const eventSql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'grievance_task_events'`).get().sql
    for (const event of TASK_EVENT_VALUES) assert.ok(eventSql.includes(`'${event}'`), event)
    db.close()
  })

  it('department_id is NOT a foreign key, because that table is reloadable', () => {
    const db = ready()
    // D999 is in no directory, and the task is still storable - validation of
    // a department belongs to code reading the ACTIVE lookups.
    insertTask(db, { id: 'TSK-7', department_id: 'D999' })
    assert.equal(db.prepare('SELECT department_id FROM grievance_tasks WHERE id = ?').get('TSK-7').department_id, 'D999')
    db.close()
  })
})

// ===========================================================================
// 5. Extension 04 - evidence roles and verification outcomes
// ===========================================================================

describe('schema v5: evidence roles and verification', () => {
  function ready() {
    const db = baseDatabase()
    seed(db)
    applyPhase5MigrationBody(db)
    db.prepare(
      `INSERT INTO grievance_evidence (id,grievance_id,uploader_id,storage_key,mime_type,
         byte_size,sha256,created_at,status)
       VALUES ('EVD-00000000000000000000000000000001','GRV-1','USR-C','2026/12/GRV-1/a.jpg',
         'image/jpeg',1024,?,?,'stored')`,
    ).run('a'.repeat(64), NOW)
    return db
  }

  const EVD = 'EVD-00000000000000000000000000000001'

  it('an existing photograph keeps NULL for the new columns', () => {
    const db = ready()
    const row = db.prepare('SELECT * FROM grievance_evidence WHERE id = ?').get(EVD)
    assert.equal(row.evidence_role, null, 'a citizen attachment predates before/after entirely')
    assert.equal(row.task_id, null)
    db.close()
  })

  it('a valid role is accepted and an invented one is refused', () => {
    const db = ready()
    for (const role of ['complaint', 'before', 'after']) {
      db.prepare('UPDATE grievance_evidence SET evidence_role = ? WHERE id = ?').run(role, EVD)
    }
    assert.match(
      refused(() => db.prepare('UPDATE grievance_evidence SET evidence_role = ? WHERE id = ?').run('selfie', EVD)) ?? '',
      /CHECK/,
    )
    db.close()
  })

  it('REUSE DETECTION: the same bytes on two cases is one query away', () => {
    const db = ready()
    db.prepare(
      `INSERT INTO grievances (id,title,description,citizen,category,department,location,status,
         priority,channel,created_at,updated_at,sla_hours,due_at,tags,user_id)
       VALUES ('GRV-2','t','d','Citizen','Infrastructure','Public Works','Ward 8','open','medium',
         'Web',?,?,48,?,'[]','USR-C')`,
    ).run(NOW, NOW, NOW)
    db.prepare(
      `INSERT INTO grievance_evidence (id,grievance_id,uploader_id,storage_key,mime_type,
         byte_size,sha256,created_at,status)
       VALUES ('EVD-00000000000000000000000000000002','GRV-2','USR-O','2026/12/GRV-2/b.jpg',
         'image/jpeg',1024,?,?,'stored')`,
    ).run('a'.repeat(64), NOW)

    const reused = db
      .prepare(
        `SELECT sha256, COUNT(DISTINCT grievance_id) AS cases
         FROM grievance_evidence GROUP BY sha256 HAVING cases > 1`,
      )
      .all()
    assert.equal(reused.length, 1, 'the same photograph on two complaints is findable')
    assert.equal(reused[0].cases, 2)
    db.close()
  })

  it('NO OUTCOME MAY CLAIM A REPAIR HAPPENED', () => {
    assert.deepEqual([...VERIFICATION_OUTCOME_VALUES], ['MATCHED', 'SUSPICIOUS', 'UNCERTAIN'])
    for (const forbidden of ['VERIFIED', 'PROVEN', 'CONFIRMED', 'GENUINE', 'AUTHENTIC']) {
      assert.ok(!VERIFICATION_OUTCOME_VALUES.includes(forbidden), forbidden)
    }
    const db = ready()
    const insert = db.prepare(
      `INSERT INTO evidence_verifications (id,grievance_id,outcome,findings_json,created_at)
       VALUES (?, 'GRV-1', ?, '{}', ?)`,
    )
    for (const outcome of VERIFICATION_OUTCOME_VALUES) {
      insert.run(`VER-${outcome}`, outcome, NOW)
    }
    for (const forbidden of ['VERIFIED', 'PROVEN', 'CONFIRMED']) {
      assert.match(refused(() => insert.run(`VER-${forbidden}`, forbidden, NOW)) ?? '', /CHECK/)
    }
    db.close()
  })

  it('REVIEW IS REQUIRED BY DEFAULT', () => {
    const db = ready()
    db.prepare(
      `INSERT INTO evidence_verifications (id,grievance_id,outcome,findings_json,created_at)
       VALUES ('VER-1','GRV-1','UNCERTAIN','{}',?)`,
    ).run(NOW)
    const row = db.prepare('SELECT * FROM evidence_verifications WHERE id = ?').get('VER-1')
    assert.equal(row.reviewer_required, 1, 'the permissive direction must be chosen deliberately')
    assert.equal(row.reviewed_by, null)
    assert.equal(row.reviewed_at, null)
    db.close()
  })

  it('A REVIEW IS RECORDED WHOLE OR NOT AT ALL', () => {
    const db = ready()
    const insert = db.prepare(
      `INSERT INTO evidence_verifications (id,grievance_id,outcome,reviewer_required,
         findings_json,created_at,reviewed_by,reviewed_at)
       VALUES (?, 'GRV-1','MATCHED',0,'{}',?,?,?)`,
    )
    assert.match(refused(() => insert.run('VER-A', NOW, 'USR-O', null)) ?? '', /CHECK/)
    assert.match(refused(() => insert.run('VER-B', NOW, null, NOW)) ?? '', /CHECK/)
    insert.run('VER-C', NOW, 'USR-O', NOW)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM evidence_verifications').get().c, 1)
    db.close()
  })

  it('a verification cannot point at records that do not exist', () => {
    const db = ready()
    const insert = db.prepare(
      `INSERT INTO evidence_verifications (id,grievance_id,task_id,before_evidence_id,outcome,
         findings_json,created_at)
       VALUES (?,?,?,?,'UNCERTAIN','{}',?)`,
    )
    assert.match(refused(() => insert.run('VER-X', 'GRV-NOPE', null, null, NOW)) ?? '', /FOREIGN KEY/)
    assert.match(refused(() => insert.run('VER-X', 'GRV-1', 'TSK-NOPE', null, NOW)) ?? '', /FOREIGN KEY/)
    assert.match(refused(() => insert.run('VER-X', 'GRV-1', null, 'EVD-NOPE', NOW)) ?? '', /FOREIGN KEY/)
    db.close()
  })
})
