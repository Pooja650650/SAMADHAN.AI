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
  applyPhase6Migration,
  applyPhase6MigrationBody,
  applyPhase7MigrationBody,
  readSchemaVersion,
  writeSchemaVersion,
} from '../src/data/migrations.js'
import { ANSWER_EVENT_SOURCES } from '../src/data/answerStore.js'

// ---------------------------------------------------------------------------
// SCHEMA VERSION 6: the dynamic intake answers and their permanent history.
//
// THE CLAIMS THIS SUITE DEFENDS:
//
//   IT IS ADDITIVE.       One column, one table, two indexes. Nothing else.
//   IT IS IDEMPOTENT.     A second run creates nothing - and because an ALTER
//                         THROWS on a repeat, that is a real guarantee.
//   EVERY VERSION ARRIVES. A database at 0..5 reaches 6 in one pass, with
//                         every row intact.
//   THE BOUND IS IN THE SCHEMA. 8 KB is a CHECK constraint, not only a
//                         service-layer rule, so a future writer that forgets
//                         to ask still cannot store an unbounded blob.
//   HISTORY IS APPEND-ONLY. There is no UPDATE and no DELETE in the module
//                         that owns the table, and a test asserts that.
//
// NO MIGRATION IS EXECUTED AGAINST ANY REAL DATABASE. Every test builds its
// own in-memory database and throws it away.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '..', 'src')
const NOW = '2026-12-30T00:00:00.000Z'

function baseDatabase({ through = 5 } = {}) {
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
  return db
}

function seed(db) {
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

const addEvent = (db, over = {}) => {
  const e = {
    grievance_id: 'GRV-1',
    at: NOW,
    source: 'INTAKE',
    policy_version: 'V4',
    answers_json: '{"landmark":"Gate"}',
    verdict_json: '{"invalid":[],"missing":[]}',
    satisfied: 1,
    ...over,
  }
  return db
    .prepare(
      `INSERT INTO grievance_answer_events
         (grievance_id,at,source,policy_version,answers_json,verdict_json,satisfied)
       VALUES (?,?,?,?,?,?,?)`,
    )
    .run(e.grievance_id, e.at, e.source, e.policy_version, e.answers_json, e.verdict_json, e.satisfied)
}

// ===========================================================================
// 1. Shape
// ===========================================================================

describe('schema v6: the migration creates exactly what it claims', () => {
  it('the version constant names this migration', () => {
    assert.equal(SCHEMA_VERSION, 7)
  })

  it('reports the table, indexes and column it created', () => {
    const db = baseDatabase()
    const applied = applyPhase6MigrationBody(db)
    assert.deepEqual(applied.tablesCreated, ['grievance_answer_events'])
    assert.deepEqual(applied.grievanceColumnsAdded, ['answers_json'])
    for (const index of ['idx_answer_events_grievance', 'idx_answer_events_satisfied']) {
      assert.ok(applied.indexesCreated.includes(index), index)
    }
    db.close()
  })

  it('IS IDEMPOTENT: a second run creates nothing', () => {
    const db = baseDatabase()
    applyPhase6MigrationBody(db)
    const tables = tablesOf(db)
    const indexes = indexesOf(db)

    const again = applyPhase6MigrationBody(db)
    assert.deepEqual(again.tablesCreated, [])
    assert.deepEqual(again.indexesCreated, [])
    assert.deepEqual(again.grievanceColumnsAdded, [])
    assert.deepEqual(tablesOf(db), tables)
    assert.deepEqual(indexesOf(db), indexes)
    db.close()
  })

  it('THE ALTER GUARD IS LOAD-BEARING: an unguarded repeat would throw', () => {
    const db = baseDatabase()
    applyPhase6MigrationBody(db)
    const message = refused(() => db.exec('ALTER TABLE grievances ADD COLUMN answers_json TEXT'))
    assert.match(message ?? '', /duplicate column name/i)
    db.close()
  })

  it('the standalone entry point wraps it in its own transaction', () => {
    const db = baseDatabase()
    assert.deepEqual(applyPhase6Migration(db).tablesCreated, ['grievance_answer_events'])
    assert.deepEqual(applyPhase6Migration(db).tablesCreated, [])
    db.close()
  })

  it('db.js applies it inside the single transaction, before the marker', () => {
    const source = fs.readFileSync(path.join(SRC, 'db.js'), 'utf8')
    const begin = source.indexOf("handle.exec('BEGIN IMMEDIATE')")
    const phase5 = source.indexOf('applyPhase5MigrationBody(handle)')
    const phase6 = source.indexOf('applyPhase6MigrationBody(handle)')
    const marker = source.indexOf('writeSchemaVersion(handle, SCHEMA_VERSION)')
    assert.ok(phase6 > begin, 'it runs inside the transaction')
    assert.ok(phase6 > phase5, 'after version 5')
    assert.ok(marker > phase6, 'the version marker is written last')
  })

  it('THE HISTORY MODULE HAS NO UPDATE AND NO DELETE', () => {
    // The append-only promise, asserted against the source rather than
    // trusted. A DELETE here would make "preserve the original answers"
    // a convention instead of a guarantee.
    const sql = fs
      .readFileSync(path.join(SRC, 'data', 'answerStore.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^[ \t]*\/\/.*$/gm, ' ')
      .replace(/--[^\n]*/g, ' ')
    for (const forbidden of ['DROP ', 'DELETE FROM', 'UPDATE ', 'ALTER TABLE']) {
      assert.ok(!sql.includes(forbidden), `answerStore.js must not contain ${forbidden}`)
    }
  })

  it('the only UPDATE of answers_json in repository.js also appends history', () => {
    const source = fs.readFileSync(path.join(SRC, 'repository.js'), 'utf8')
    const writes = source.match(/UPDATE grievances SET answers_json/g) ?? []
    assert.equal(writes.length, 1, 'exactly one write path for the column')
    // ...and it lives inside recordGrievanceAnswers, which inserts a history
    // row in the same transaction.
    const fn = source.slice(
      source.indexOf('export function recordGrievanceAnswers'),
      source.indexOf('export function listAnswerEvents'),
    )
    assert.ok(fn.includes('UPDATE grievances SET answers_json'))
    assert.ok(fn.includes('INSERT INTO grievance_answer_events'))
    assert.ok(fn.includes("db.exec('BEGIN')"), 'both writes are one transaction')
  })

  it('answers_json is NOT reachable through the generic field allowlist', () => {
    const source = fs.readFileSync(path.join(SRC, 'repository.js'), 'utf8')
    const start = source.indexOf('const FIELD_TO_COLUMN')
    const allowlist = source.slice(start, source.indexOf('\n}', start))
    assert.ok(allowlist.includes('appliedPolicyVersion'), 'the slice really is the allowlist')
    assert.ok(
      !allowlist.includes('answersJson'),
      'updateGrievance must have no path to overwrite answers',
    )
  })
})

// ===========================================================================
// 2. Every earlier version reaches 6
// ===========================================================================

describe('schema v6: a database at any earlier version upgrades', () => {
  for (const from of [0, 1, 2, 3, 4, 5, 6]) {
    it(`version ${from} reaches version 7 with its data intact`, () => {
      const db = baseDatabase({ through: from })
      seed(db)
      writeSchemaVersion(db, from)

      if (from < 1) applyPhase1MigrationBody(db)
      if (from < 2) applyPhase2MigrationBody(db)
      if (from < 3) applyPhase3MigrationBody(db)
      if (from < 4) applyPhase4MigrationBody(db)
      if (from < 5) applyPhase5MigrationBody(db)
      applyPhase6MigrationBody(db)
      if (from < 7) applyPhase7MigrationBody(db)
      writeSchemaVersion(db, SCHEMA_VERSION)

      assert.equal(readSchemaVersion(db), 7)
      assert.ok(tablesOf(db).includes('grievance_answer_events'))

      // THE DATA SURVIVED, UNCHANGED.
      const row = db.prepare('SELECT * FROM grievances WHERE id = ?').get('GRV-1')
      assert.equal(row.title, 'Streetlight out')
      assert.equal(row.status, 'open')
      assert.equal(row.created_at, NOW, 'the ORIGINAL submission date is untouched')
      assert.equal(row.user_id, 'USR-C')
      assert.equal(row.answers_json, null, 'a complaint filed before dynamic questions has none')
      db.close()
    })
  }

  it('answers_json is NULLABLE with no default', () => {
    const db = baseDatabase()
    applyPhase6MigrationBody(db)
    const column = db
      .prepare('PRAGMA table_info(grievances)')
      .all()
      .find((c) => c.name === 'answers_json')
    assert.equal(column.notnull, 0)
    assert.equal(column.dflt_value, null)
    db.close()
  })

  it('EXISTING COLUMNS ARE UNTOUCHED, and the new one is appended', () => {
    const db = baseDatabase()
    seed(db)
    const before = columnsOf(db, 'grievances')
    applyPhase6MigrationBody(db)
    const after = columnsOf(db, 'grievances')
    assert.deepEqual(after.slice(0, before.length), before, 'nothing reordered or removed')
    assert.deepEqual(after.slice(before.length), ['answers_json'])
    db.close()
  })

  it('the v5 objects all survive the v6 migration', () => {
    const db = baseDatabase()
    applyPhase6MigrationBody(db)
    for (const table of ['grievance_tasks', 'grievance_task_events', 'evidence_verifications']) {
      assert.ok(tablesOf(db).includes(table), table)
    }
    db.close()
  })
})

// ===========================================================================
// 3. The constraints bite
// ===========================================================================

describe('schema v6: the constraints', () => {
  function ready() {
    const db = baseDatabase()
    seed(db)
    applyPhase6MigrationBody(db)
    return db
  }

  it('THE 8 KB BOUND IS ENFORCED BY THE COLUMN, not only by the service', () => {
    const db = ready()
    const big = JSON.stringify({ values: { landmark: 'x'.repeat(9000) } })
    const message = refused(() =>
      db.prepare('UPDATE grievances SET answers_json = ? WHERE id = ?').run(big, 'GRV-1'),
    )
    assert.match(message ?? '', /CHECK/)
    db.close()
  })

  it('an ordinary envelope is accepted, and NULL stays legal', () => {
    const db = ready()
    const ok = JSON.stringify({ values: { landmark: 'Gate' }, invalid: [], missing: [] })
    db.prepare('UPDATE grievances SET answers_json = ? WHERE id = ?').run(ok, 'GRV-1')
    assert.equal(db.prepare('SELECT answers_json FROM grievances WHERE id = ?').get('GRV-1').answers_json, ok)
    db.prepare('UPDATE grievances SET answers_json = NULL WHERE id = ?').run('GRV-1')
    assert.equal(db.prepare('SELECT answers_json FROM grievances WHERE id = ?').get('GRV-1').answers_json, null)
    db.close()
  })

  it('the history table bounds its payloads too', () => {
    const db = ready()
    assert.match(refused(() => addEvent(db, { answers_json: 'x'.repeat(9000) })) ?? '', /CHECK/)
    assert.match(refused(() => addEvent(db, { verdict_json: 'x'.repeat(9000) })) ?? '', /CHECK/)
    db.close()
  })

  it('THE SOURCE VOCABULARY IS CLOSED', () => {
    const db = ready()
    for (const source of ANSWER_EVENT_SOURCES) {
      addEvent(db, { source })
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM grievance_answer_events').get().c, 3)
    assert.match(refused(() => addEvent(db, { source: 'GUESSED' })) ?? '', /CHECK/)
    db.close()
  })

  it('the three sources are exactly intake, follow-up and revalidation', () => {
    assert.deepEqual([...ANSWER_EVENT_SOURCES], ['INTAKE', 'FOLLOW_UP', 'REVALIDATION'])
  })

  it('satisfied is a flag, not a number', () => {
    const db = ready()
    assert.match(refused(() => addEvent(db, { satisfied: 2 })) ?? '', /CHECK/)
    db.close()
  })

  it('a history row cannot name a grievance that does not exist', () => {
    const db = ready()
    assert.match(refused(() => addEvent(db, { grievance_id: 'GRV-NOPE' })) ?? '', /FOREIGN KEY/)
    db.close()
  })

  it('DELETING A GRIEVANCE WITH ANSWER HISTORY IS REFUSED', () => {
    // No orphans, and no quiet erasure of what a citizen told the government.
    const db = ready()
    addEvent(db)
    assert.match(
      refused(() => db.prepare('DELETE FROM grievances WHERE id = ?').run('GRV-1')) ?? '',
      /FOREIGN KEY/,
    )
    db.close()
  })

  it('policy_version is nullable: a case judged before any version was activated', () => {
    const db = ready()
    addEvent(db, { policy_version: null })
    const row = db.prepare('SELECT policy_version FROM grievance_answer_events').get()
    assert.equal(row.policy_version, null)
    db.close()
  })

  it('history accumulates and is ordered, never replaced', () => {
    const db = ready()
    addEvent(db, { at: '2026-01-01T00:00:00.000Z', source: 'INTAKE', policy_version: 'V2' })
    addEvent(db, { at: '2026-02-01T00:00:00.000Z', source: 'FOLLOW_UP', policy_version: 'V3' })
    addEvent(db, { at: '2026-03-01T00:00:00.000Z', source: 'REVALIDATION', policy_version: 'V4' })
    const rows = db
      .prepare('SELECT source, policy_version FROM grievance_answer_events ORDER BY at ASC')
      .all()
    assert.deepEqual(
      rows.map((r) => `${r.source}@${r.policy_version}`),
      ['INTAKE@V2', 'FOLLOW_UP@V3', 'REVALIDATION@V4'],
    )
    db.close()
  })
})
