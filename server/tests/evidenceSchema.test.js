import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  EVIDENCE_STATUS,
  EVIDENCE_STATUS_VALUES,
  GRIEVANCE_EVIDENCE_INDEXES,
  GRIEVANCE_EVIDENCE_TABLE,
  createEvidenceSchema,
} from '../src/data/evidenceStore.js'
import {
  SCHEMA_VERSION,
  applyPhase1Migration,
  applyPhase3Migration,
  applyPhase3MigrationBody,
  readSchemaVersion,
  writeSchemaVersion,
} from '../src/data/migrations.js'
import {
  ALLOWED_MIME_TYPES,
  MAX_ACCURACY_METRES,
  MAX_FILE_BYTES,
  MAX_LATITUDE,
  MAX_LONGITUDE,
} from '../src/evidence/validate.js'
import { buildStorageKey, newEvidenceId } from '../src/evidence/storage.js'

// ---------------------------------------------------------------------------
// Batch 1: schema version 3 - the grievance_evidence table.
//
// ISOLATION, AND WHY NO FILE IS USED. Every database here is `:memory:`,
// created by this suite and discarded with it. No DATABASE_PATH is set, no
// temporary directory is needed, src/db.js is never imported - statically or
// dynamically - and the application database is never named, opened or
// reached. migrations.js and evidenceStore.js take an injected handle, which
// is what makes that possible.
//
// WHAT THESE TESTS ARE FOR. Three claims, in order of importance:
//
//   1. THE MIGRATION ADDS AND NEVER TOUCHES. Existing tables, columns and rows
//      must be bit-identical afterwards - in particular `grievances`, whose
//      column list is the INSERT contract in repository.js.
//   2. IT IS IDEMPOTENT. Running it twice creates nothing the second time, so
//      an interrupted or repeated migration is safe.
//   3. A ROW THAT NEVER PASSED THE VALIDATOR CANNOT SIT IN THE TABLE LOOKING
//      LIKE ONE THAT DID. The CHECK constraints are the last line, and these
//      tests fire each of them.
//
// NO REAL CITIZEN DATA. Every name is invented, addresses are ward numbers and
// e-mail domains are .invalid, which cannot resolve.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '..', 'src')
const NOW = '2026-01-15T10:00:00.000Z'
const SHA = 'a'.repeat(64)

/** A database shaped like the application's, before schema version 3. */
function baseDatabase({ withPhase1 = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(`
    CREATE TABLE users (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL COLLATE NOCASE UNIQUE,
      phone         TEXT,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'citizen',
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE TABLE grievances (
      id             TEXT PRIMARY KEY,
      user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
      title          TEXT NOT NULL,
      description    TEXT NOT NULL,
      citizen        TEXT NOT NULL,
      email          TEXT,
      phone          TEXT,
      category       TEXT NOT NULL,
      department     TEXT NOT NULL,
      location       TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'open',
      priority       TEXT NOT NULL DEFAULT 'medium',
      channel        TEXT NOT NULL DEFAULT 'Web',
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      sla_hours      INTEGER NOT NULL,
      due_at         TEXT NOT NULL,
      sentiment      TEXT,
      ai_summary     TEXT,
      ai_confidence  INTEGER,
      assigned_agent TEXT,
      assigned_to    TEXT,
      tags           TEXT NOT NULL DEFAULT '[]'
    );
  `)
  if (withPhase1) applyPhase1Migration(db)
  return db
}

const CITIZEN = 'USR-CITIZEN-1'
const GRIEVANCE = 'GRV-2026-0042'

/** Seed one citizen and one complaint, so the foreign keys have something. */
function seed(db) {
  db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(CITIZEN, 'Test Citizen', 'citizen.1@example.invalid', null, 'salt:hash', 'citizen', NOW, NOW)

  db.prepare(
    `INSERT INTO grievances
       (id, user_id, title, description, citizen, category, department, location,
        status, priority, channel, created_at, updated_at, sla_hours, due_at, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 'medium', 'Citizen Portal', ?, ?, 48, ?, '[]')`,
  ).run(
    GRIEVANCE,
    CITIZEN,
    'Street light out at ward 7',
    'The light has been out for three nights.',
    'Test Citizen',
    'Infrastructure',
    'Public Works',
    'Ward 7',
    NOW,
    NOW,
    NOW,
  )
}

const COLUMNS = [
  'id',
  'grievance_id',
  'uploader_id',
  'storage_key',
  'mime_type',
  'byte_size',
  'sha256',
  'display_name',
  'created_at',
  'captured_at',
  'gps_latitude',
  'gps_longitude',
  'gps_accuracy_m',
  'gps_source',
  'status',
  'withdrawn_at',
]

const INSERT_EVIDENCE = `INSERT INTO grievance_evidence (${COLUMNS.join(', ')})
  VALUES (${COLUMNS.map(() => '?').join(', ')})`

/** A row that passes every constraint, with any field overridable. */
function evidenceRow(overrides = {}) {
  const evidenceId = overrides.id ?? newEvidenceId()
  const row = {
    id: evidenceId,
    grievance_id: GRIEVANCE,
    uploader_id: CITIZEN,
    storage_key: buildStorageKey({
      grievanceId: GRIEVANCE,
      evidenceId: /^EVD-[0-9a-f]{32}$/.test(evidenceId) ? evidenceId : newEvidenceId(),
      mimeType: 'image/jpeg',
      now: new Date(NOW),
    }),
    mime_type: 'image/jpeg',
    byte_size: 2048,
    sha256: SHA,
    display_name: 'IMG_0042.jpg',
    created_at: NOW,
    captured_at: null,
    gps_latitude: null,
    gps_longitude: null,
    gps_accuracy_m: null,
    gps_source: null,
    status: EVIDENCE_STATUS.STORED,
    withdrawn_at: null,
    ...overrides,
  }
  return COLUMNS.map((column) => row[column])
}

const insert = (db, overrides) => db.prepare(INSERT_EVIDENCE).run(...evidenceRow(overrides))

/** The CHECK/FK/UNIQUE failure the database must raise for a bad row. */
function rejects(db, overrides, pattern = /constraint failed/i) {
  assert.throws(() => insert(db, overrides), pattern, `this row should have been refused: ${
    JSON.stringify(overrides)
  }`)
}

const tableNames = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => row.name)

const columnsOf = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => `${row.name}:${row.type}:${row.notnull}:${row.dflt_value}:${row.pk}`)

// ===========================================================================
// The migration itself
// ===========================================================================

describe('schema version 3: the migration adds one table and its indexes', () => {
  it('reports exactly what it created', () => {
    const db = baseDatabase()
    const applied = applyPhase3MigrationBody(db)

    assert.deepEqual(applied.tablesCreated, ['grievance_evidence'])
    assert.deepEqual(applied.indexesCreated, [
      'idx_grievance_evidence_grievance',
      'idx_grievance_evidence_uploader',
    ])
    assert.ok(tableNames(db).includes('grievance_evidence'))
    db.close()
  })

  it('IS IDEMPOTENT: a second run creates nothing', () => {
    const db = baseDatabase()
    applyPhase3MigrationBody(db)
    const before = tableNames(db)

    const again = applyPhase3MigrationBody(db)
    assert.deepEqual(again.tablesCreated, [])
    assert.deepEqual(again.indexesCreated, [])
    assert.deepEqual(tableNames(db), before)
    db.close()
  })

  it('the standalone entry point wraps it in its own transaction', () => {
    const db = baseDatabase()
    const applied = applyPhase3Migration(db)
    assert.deepEqual(applied.tablesCreated, ['grievance_evidence'])
    // A second call inside a committed state is still safe.
    assert.deepEqual(applyPhase3Migration(db).tablesCreated, [])
    db.close()
  })

  it('runs on a database that has only the base schema, with no Phase 1 tables', () => {
    const db = baseDatabase({ withPhase1: false })
    assert.deepEqual(applyPhase3MigrationBody(db).tablesCreated, ['grievance_evidence'])
    db.close()
  })

  it('the version constant names this migration', () => {
    // THE ONE PLACE THE CURRENT SCHEMA VERSION IS PINNED AS A LITERAL.
    //
    // Every other assertion in the suite - here and in knowledgeBaseSchema -
    // compares against the constant, so a future additive migration changes
    // this single line. Keeping one literal somewhere is what stops the
    // constant being raised by accident with every test still green.
    // Moved 3 -> 4 by the policy version store and 4 -> 5 by linked tasks,
    // field verification and idempotent submission. Exactly what the paragraph
    // above describes: one literal, changed deliberately, once per additive
    // migration. Evidence is still version 3 - the assertions below prove its
    // objects survive - and 5 is now the current schema.
    assert.equal(SCHEMA_VERSION, 5, 'schema version 5 is tasks, verification and idempotency')
  })

  it('db.js applies it inside the single migration transaction, before the marker', () => {
    // Read as text: importing db.js from a suite is forbidden, and would open
    // a database. The ORDER is the property that matters - the version marker
    // must not be written before the objects it claims exist.
    const source = fs.readFileSync(path.join(SRC, 'db.js'), 'utf8')
    const phase3 = source.indexOf('applyPhase3MigrationBody(handle)')
    const marker = source.indexOf('writeSchemaVersion(handle, SCHEMA_VERSION)')
    const begin = source.indexOf("handle.exec('BEGIN IMMEDIATE')")
    assert.ok(phase3 > -1, 'db.js must apply the version 3 body')
    assert.ok(begin > -1 && phase3 > begin, 'it must run inside the transaction')
    assert.ok(marker > phase3, 'the version marker is written last')
  })

  it('the store module never reaches for a database of its own', () => {
    // CODE ONLY. Comments exist precisely to discuss why the handle is
    // injected and why bytes are not kept in SQLite, so the prose is allowed
    // to name DatabaseSync; the executable text is not.
    const source = fs
      .readFileSync(path.join(SRC, 'data', 'evidenceStore.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^[ \t]*\/\/.*$/gm, ' ')
      .replace(/--[^\n]*/g, ' ')
    assert.ok(!/from '\.\.\/db\.js'/.test(source), 'the handle must always be injected')
    assert.ok(!/new DatabaseSync/.test(source), 'this module opens nothing')
    assert.ok(!/require\(/.test(source), 'no runtime require')
  })
})

// ===========================================================================
// Additive: nothing that already existed may change
// ===========================================================================

describe('schema version 3: existing data and tables are untouched', () => {
  it('EVERY EXISTING ROW SURVIVES THE MIGRATION UNCHANGED', () => {
    const db = baseDatabase()
    seed(db)
    const usersBefore = db.prepare('SELECT * FROM users ORDER BY id').all()
    const grievancesBefore = db.prepare('SELECT * FROM grievances ORDER BY id').all()

    applyPhase3MigrationBody(db)

    assert.deepEqual(db.prepare('SELECT * FROM users ORDER BY id').all(), usersBefore)
    assert.deepEqual(db.prepare('SELECT * FROM grievances ORDER BY id').all(), grievancesBefore)
    db.close()
  })

  it('THE GRIEVANCES COLUMN LIST IS BYTE-IDENTICAL, which is the INSERT contract', () => {
    // repository.js builds its INSERT and its mapRow projection from this
    // column list. A migration that added a column here - even a nullable one
    // nobody reads - would change what SELECT * returns to every caller.
    const db = baseDatabase()
    const before = columnsOf(db, 'grievances')
    applyPhase3MigrationBody(db)
    assert.deepEqual(columnsOf(db, 'grievances'), before)
    db.close()
  })

  it('the users column list is unchanged too', () => {
    const db = baseDatabase()
    const before = columnsOf(db, 'users')
    applyPhase3MigrationBody(db)
    assert.deepEqual(columnsOf(db, 'users'), before)
    db.close()
  })

  it('no existing table is dropped or replaced', () => {
    const db = baseDatabase()
    const before = tableNames(db)
    applyPhase3MigrationBody(db)
    const after = tableNames(db)
    for (const name of before) assert.ok(after.includes(name), `${name} disappeared`)
    assert.deepEqual(
      after.filter((name) => !before.includes(name)),
      ['grievance_evidence'],
    )
    db.close()
  })

  it('a version-2 database upgrades without losing its version-1 data', () => {
    const db = baseDatabase()
    seed(db)
    db.prepare(
      `INSERT INTO category_master
         (category_id, category, subcategory, responsible_department_id, sla_days, source_file, loaded_at)
       VALUES ('C001','Roads','Potholes','D001',5,'seed.csv',?)`,
    ).run(NOW)
    writeSchemaVersion(db, 2)

    applyPhase3MigrationBody(db)
    writeSchemaVersion(db, SCHEMA_VERSION)

    // Compared against the constant, like every other assertion in this file
    // except the single pinned literal above: what is being checked is that
    // the marker written on line 357 round-trips, not what its value is.
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION)
    assert.equal(
      db.prepare('SELECT category FROM category_master WHERE category_id = ?').get('C001').category,
      'Roads',
    )
    assert.equal(db.prepare('SELECT title FROM grievances WHERE id = ?').get(GRIEVANCE).title,
      'Street light out at ward 7')
    db.close()
  })

  it('the DDL contains no UPDATE, DELETE, DROP or table rebuild', () => {
    const sql = GRIEVANCE_EVIDENCE_TABLE.sql + GRIEVANCE_EVIDENCE_INDEXES.map((i) => i.sql).join('')
    for (const forbidden of ['UPDATE ', 'DELETE ', 'DROP ', 'ALTER ', 'INSERT ']) {
      assert.ok(!sql.toUpperCase().includes(forbidden), `the migration must not ${forbidden.trim()}`)
    }
    assert.match(GRIEVANCE_EVIDENCE_TABLE.sql, /CREATE TABLE IF NOT EXISTS grievance_evidence/)
    for (const index of GRIEVANCE_EVIDENCE_INDEXES) {
      assert.match(index.sql, /CREATE INDEX IF NOT EXISTS/)
    }
  })
})

// ===========================================================================
// Ownership and referential integrity
// ===========================================================================

describe('grievance_evidence: ownership is enforced by the database', () => {
  function migrated() {
    const db = baseDatabase()
    seed(db)
    createEvidenceSchema(db)
    return db
  }

  it('a well-formed row is accepted', () => {
    const db = migrated()
    insert(db)
    const row = db.prepare('SELECT * FROM grievance_evidence').get()
    assert.equal(row.grievance_id, GRIEVANCE)
    assert.equal(row.uploader_id, CITIZEN)
    assert.equal(row.status, 'stored')
    assert.equal(row.withdrawn_at, null)
    db.close()
  })

  it('EVIDENCE CANNOT EXIST FOR A COMPLAINT OR AN ACCOUNT THAT DOES NOT', () => {
    const db = migrated()
    rejects(db, { grievance_id: 'GRV-2026-9999' }, /FOREIGN KEY constraint failed/)
    rejects(db, { uploader_id: 'USR-NOBODY' }, /FOREIGN KEY constraint failed/)
    db.close()
  })

  it('DELETING A REFERENCED COMPLAINT FAILS RATHER THAN ERASING THE EVIDENCE', () => {
    // NO ACTION, not CASCADE. Losing evidence as a side effect of an unrelated
    // deletion is the opposite of retention; this makes it a visible failure
    // during maintenance instead of a silent loss.
    const db = migrated()
    insert(db)
    assert.throws(
      () => db.prepare('DELETE FROM grievances WHERE id = ?').run(GRIEVANCE),
      /FOREIGN KEY constraint failed/,
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievance_evidence').get().n, 1)
    db.close()
  })

  it('deleting the uploading account fails the same way', () => {
    const db = migrated()
    insert(db)
    assert.throws(
      () => db.prepare('DELETE FROM users WHERE id = ?').run(CITIZEN),
      /FOREIGN KEY constraint failed/,
    )
    db.close()
  })

  it('two rows cannot claim the same stored file', () => {
    const db = migrated()
    const key = buildStorageKey({
      grievanceId: GRIEVANCE,
      evidenceId: newEvidenceId(),
      mimeType: 'image/png',
      now: new Date(NOW),
    })
    insert(db, { storage_key: key, mime_type: 'image/png' })
    rejects(db, { storage_key: key, mime_type: 'image/png' }, /UNIQUE constraint failed/)
    db.close()
  })

  it('WITHDRAWAL IS A STATUS CHANGE: the complaint and the row both survive', () => {
    const db = migrated()
    insert(db)
    const id = db.prepare('SELECT id FROM grievance_evidence').get().id

    db.prepare('UPDATE grievance_evidence SET status = ?, withdrawn_at = ? WHERE id = ?').run(
      EVIDENCE_STATUS.WITHDRAWN,
      NOW,
      id,
    )

    const row = db.prepare('SELECT * FROM grievance_evidence WHERE id = ?').get(id)
    assert.equal(row.status, 'withdrawn')
    assert.equal(row.withdrawn_at, NOW)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1, 'complaint intact')
    db.close()
  })
})

// ===========================================================================
// The constraints: a row that never passed the validator cannot look like one
// ===========================================================================

describe('grievance_evidence: the constraints refuse an unvalidated row', () => {
  function migrated() {
    const db = baseDatabase()
    seed(db)
    createEvidenceSchema(db)
    return db
  }

  it('the identifier must be one this application generated', () => {
    const db = migrated()
    insert(db, { id: newEvidenceId() })
    for (const bad of ['abc', 'EVD-short', `evd-${'a'.repeat(32)}`, `EVD-${'a'.repeat(40)}`]) {
      rejects(db, { id: bad })
    }
    db.close()
  })

  it('the storage key must be a relative path with no traversal', () => {
    const db = migrated()
    for (const bad of [
      '/2026/01/GRV-2026-0042/EVD.jpg',
      '2026/01/../../EVD.jpg',
      '2026\\01\\EVD.jpg',
      'short.jpg',
    ]) {
      rejects(db, { storage_key: bad })
    }
    db.close()
  })

  it('only the three allowed image types may be recorded', () => {
    const db = migrated()
    for (const mime of ALLOWED_MIME_TYPES) insert(db, { mime_type: mime })
    for (const bad of ['image/gif', 'image/svg+xml', 'application/pdf', 'text/html', 'image/JPEG']) {
      rejects(db, { mime_type: bad })
    }
    db.close()
  })

  it('a stored file has bytes, and never more than the validated ceiling', () => {
    const db = migrated()
    insert(db, { byte_size: 1 })
    insert(db, { byte_size: MAX_FILE_BYTES })
    for (const bad of [0, -1, MAX_FILE_BYTES + 1]) rejects(db, { byte_size: bad })
    db.close()
  })

  it('the hash must be 64 lower-case hex digits', () => {
    const db = migrated()
    insert(db, { sha256: 'f'.repeat(64) })
    for (const bad of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${'a'.repeat(63)}z`, '']) {
      rejects(db, { sha256: bad })
    }
    db.close()
  })

  it('the status vocabulary is closed', () => {
    const db = migrated()
    insert(db, { status: 'stored' })
    insert(db, { status: 'quarantined' })
    insert(db, { status: 'withdrawn', withdrawn_at: NOW })
    for (const bad of ['deleted', 'STORED', 'pending', '']) {
      rejects(db, { status: bad, withdrawn_at: null })
    }
    assert.deepEqual([...EVIDENCE_STATUS_VALUES].sort(), ['quarantined', 'stored', 'withdrawn'])
    db.close()
  })

  it('a withdrawal has a time, and a time means a withdrawal', () => {
    const db = migrated()
    rejects(db, { status: 'withdrawn', withdrawn_at: null })
    rejects(db, { status: 'stored', withdrawn_at: NOW })
    db.close()
  })

  it('HALF A COORDINATE CANNOT BE STORED', () => {
    const db = migrated()
    insert(db, { gps_latitude: null, gps_longitude: null })
    insert(db, { gps_latitude: 19.1383, gps_longitude: 77.321 })
    rejects(db, { gps_latitude: 19.1383, gps_longitude: null })
    rejects(db, { gps_latitude: null, gps_longitude: 77.321 })
    db.close()
  })

  it('coordinates outside their range are refused', () => {
    const db = migrated()
    insert(db, { gps_latitude: MAX_LATITUDE, gps_longitude: MAX_LONGITUDE })
    insert(db, { gps_latitude: -MAX_LATITUDE, gps_longitude: -MAX_LONGITUDE })
    for (const bad of [
      { gps_latitude: 90.5, gps_longitude: 0 },
      { gps_latitude: -90.5, gps_longitude: 0 },
      { gps_latitude: 0, gps_longitude: 180.5 },
      { gps_latitude: 0, gps_longitude: -180.5 },
    ]) {
      rejects(db, bad)
    }
    db.close()
  })

  it('an accuracy or a source without a position describes nothing', () => {
    const db = migrated()
    rejects(db, { gps_accuracy_m: 10 })
    rejects(db, { gps_source: 'device' })
    insert(db, { gps_latitude: 0, gps_longitude: 0, gps_accuracy_m: 0, gps_source: 'device' })
    db.close()
  })

  it('accuracy is bounded the same way the validator bounds it', () => {
    const db = migrated()
    const at = (accuracy) => ({ gps_latitude: 19.1, gps_longitude: 77.3, gps_accuracy_m: accuracy })
    insert(db, at(MAX_ACCURACY_METRES))
    rejects(db, at(-1))
    rejects(db, at(MAX_ACCURACY_METRES + 1))
    db.close()
  })

  it('the GPS source vocabulary is closed', () => {
    const db = migrated()
    const withSource = (source) => ({ gps_latitude: 19.1, gps_longitude: 77.3, gps_source: source })
    insert(db, withSource('device'))
    insert(db, withSource('manual'))
    for (const bad of ['satellite', 'DEVICE', 'guess']) rejects(db, withSource(bad))
    db.close()
  })

  it('the optional metadata really is optional', () => {
    const db = migrated()
    insert(db, {
      display_name: null,
      captured_at: null,
      gps_latitude: null,
      gps_longitude: null,
      gps_accuracy_m: null,
      gps_source: null,
    })
    const row = db.prepare('SELECT * FROM grievance_evidence').get()
    assert.equal(row.display_name, null)
    assert.equal(row.captured_at, null)
    assert.equal(row.gps_latitude, null)
    db.close()
  })
})

// ===========================================================================
// The two layers must agree
// ===========================================================================

describe('grievance_evidence: the DDL and the validator state the same bounds', () => {
  const sql = GRIEVANCE_EVIDENCE_TABLE.sql

  it('the type allowlist matches', () => {
    for (const mime of ALLOWED_MIME_TYPES) assert.ok(sql.includes(`'${mime}'`), mime)
    assert.match(sql, /mime_type IN \('image\/jpeg', 'image\/png', 'image\/webp'\)/)
  })

  it('the size ceiling matches', () => {
    assert.ok(sql.includes(String(MAX_FILE_BYTES)), `the DDL must bound bytes at ${MAX_FILE_BYTES}`)
  })

  it('the coordinate and accuracy bounds match', () => {
    assert.ok(sql.includes(`BETWEEN -${MAX_LATITUDE} AND ${MAX_LATITUDE}`))
    assert.ok(sql.includes(`BETWEEN -${MAX_LONGITUDE} AND ${MAX_LONGITUDE}`))
    assert.ok(sql.includes(String(MAX_ACCURACY_METRES)))
  })

  it('the status vocabulary matches', () => {
    for (const status of EVIDENCE_STATUS_VALUES) assert.ok(sql.includes(`'${status}'`), status)
  })

  it('NOTHING IN THE SCHEMA CLAIMS A COMPLAINT IS GENUINE', () => {
    // A column called verified, trusted, authentic or confidence would be read
    // as corroboration by the officer screens that will display these rows. A
    // photograph proves that a photograph exists.
    const db = baseDatabase()
    createEvidenceSchema(db)
    const columns = db
      .prepare('PRAGMA table_info(grievance_evidence)')
      .all()
      .map((row) => row.name)
    assert.deepEqual(columns, COLUMNS)
    for (const forbidden of ['verified', 'trust', 'authentic', 'confidence', 'genuine', 'proof']) {
      assert.ok(
        !columns.some((name) => name.includes(forbidden)),
        `no column may be called ${forbidden}`,
      )
    }
    db.close()
  })
})
