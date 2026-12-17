import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DATASET_FILES,
  DATASET_STATE,
  getDatasetStatus,
  latestSuccessfulLoads,
  loadDatasets,
  readDatasets,
  referenceCounts,
} from '../src/data/loader.js'
import { applyPhase1Migration } from '../src/data/migrations.js'

// ---------------------------------------------------------------------------
// Every test runs against an in-memory database and temporary CSV fixtures.
// db.js is NEVER imported: importing it would open the live database.
// ---------------------------------------------------------------------------

// fileURLToPath handles the platform differences. Hand-rolling it with
// `new URL(...).pathname.slice(1)` works on Windows (/C:/x -> C:/x) but breaks
// on Linux and macOS (/home/x -> home/x, a relative path).
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** Copies the three official CSVs into a temp dir, optionally omitting/mutating some. */
function fixtureDir({ omit = [], mutate = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-ds-'))
  tempDirs.push(dir)
  for (const [key, file] of Object.entries(DATASET_FILES)) {
    if (omit.includes(key)) continue
    let content = fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8')
    if (mutate[key]) content = mutate[key](content)
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

/** In-memory database with the pre-Phase-1 schema plus the Phase 1 migration. */
function tempDb({ withLegacyRows = false } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL,
      phone TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'citizen',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    CREATE TABLE grievances (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      citizen TEXT NOT NULL, email TEXT, phone TEXT, category TEXT NOT NULL,
      department TEXT NOT NULL, location TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'medium', channel TEXT NOT NULL DEFAULT 'Web',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sla_hours INTEGER NOT NULL,
      due_at TEXT NOT NULL, sentiment TEXT, ai_summary TEXT, ai_confidence INTEGER,
      assigned_agent TEXT, assigned_to TEXT, tags TEXT NOT NULL DEFAULT '[]', user_id TEXT);
    CREATE TABLE timeline_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, grievance_id TEXT NOT NULL, at TEXT NOT NULL,
      actor TEXT NOT NULL, action TEXT NOT NULL, note TEXT, type TEXT NOT NULL);
    CREATE TABLE agent_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, grievance_id TEXT,
      action TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL);
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, grievance_id TEXT,
      title TEXT NOT NULL, message TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'update',
      read_at TEXT, created_at TEXT NOT NULL);
  `)
  if (withLegacyRows) {
    db.exec(`
      INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES ('USR-1','A','a@x.test',NULL,'salt:hash','admin','2026-01-01','2026-01-01');
      INSERT INTO grievances (id,title,description,citizen,category,department,location,created_at,updated_at,sla_hours,due_at)
        VALUES ('GRV-1','Legacy','Existing case','Citizen A','Infrastructure','Public Works','Ward 4','2026-01-01','2026-01-01',48,'2026-01-03');
      INSERT INTO timeline_events (grievance_id,at,actor,action,type)
        VALUES ('GRV-1','2026-01-01','Citizen','Grievance submitted','citizen');
    `)
  }
  applyPhase1Migration(db)
  return db
}

const appFingerprint = (db) =>
  crypto.createHash('sha256').update(JSON.stringify({
    g: db.prepare('SELECT * FROM grievances ORDER BY id').all(),
    u: db.prepare('SELECT * FROM users ORDER BY id').all(),
    t: db.prepare('SELECT * FROM timeline_events ORDER BY id').all(),
  })).digest('hex')

const auditRows = (db) => db.prepare('SELECT * FROM dataset_loads ORDER BY id').all()

// ===========================================================================

describe('loader: first load', () => {
  it('loads all three datasets', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: fixtureDir() })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.state, DATASET_STATE.LOADED)
    assert.deepEqual(result.counts, { categories: 30, departments: 20, history: 800 })
  })

  it('persists coerced types, not raw strings', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const c018 = db.prepare("SELECT * FROM category_master WHERE category_id='C018'").get()
    assert.equal(c018.sla_days, 1)
    assert.equal(typeof c018.sla_days, 'number')
    assert.equal(c018.sensitive, 1)
    assert.equal(c018.identity_hiding, 1)
    assert.equal(c018.auto_resolution_allowed, 0)
  })

  it('keeps synthetic data clearly identified by provenance columns', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const row = db.prepare("SELECT * FROM category_master WHERE category_id='C001'").get()
    assert.equal(row.source_file, 'grievance_category_master.csv')
    assert.ok(row.loaded_at)
    const missingOrigin = db.prepare(
      "SELECT COUNT(*) AS c FROM grievance_history WHERE data_origin IS NOT 'SYNTHETIC_DEMO'",
    ).get().c
    assert.equal(missingOrigin, 0)
  })

  it('writes one successful audit row per file', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const rows = auditRows(db)
    assert.equal(rows.length, 3)
    assert.ok(rows.every((r) => r.validation_passed === 1))
    assert.deepEqual(rows.map((r) => r.row_count).sort((a, b) => a - b), [20, 30, 800])
  })

  it('preserves the quoted service_scope field end to end', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const d001 = db.prepare("SELECT * FROM department_directory WHERE department_id='D001'").get()
    assert.equal(d001.service_scope, 'Road maintenance, potholes, street infrastructure')
    assert.equal(d001.is_real_contact, 0)
  })
})

describe('loader: change detection', () => {
  it('skips an identical reload without writing', () => {
    const db = tempDb()
    const dir = fixtureDir()
    loadDatasets(db, { datasetDir: dir })
    const auditBefore = auditRows(db).length

    const second = loadDatasets(db, { datasetDir: dir })
    assert.equal(second.state, DATASET_STATE.SKIPPED)
    assert.equal(second.ok, true)
    assert.equal(auditRows(db).length, auditBefore, 'a skipped load must not write audit rows')
    assert.deepEqual(second.counts, { categories: 30, departments: 20, history: 800 })
  })

  it('reloads all three when any single file changes', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const changed = fixtureDir({
      mutate: { departments: (text) => text.replace('Public Works Department', 'Public Works Dept (v2)') },
    })
    const result = loadDatasets(db, { datasetDir: changed })
    assert.equal(result.state, DATASET_STATE.LOADED)
    assert.equal(auditRows(db).length, 6, 'all three files are re-audited, not just the changed one')
    assert.equal(
      db.prepare("SELECT department_name FROM department_directory WHERE department_id='D001'").get().department_name,
      'Public Works Dept (v2)',
    )
  })

  it('removes rows that disappear from a newer file (replace, not upsert)', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    assert.ok(db.prepare("SELECT 1 FROM category_master WHERE category_id='C030'").get())

    // C030 must be dropped from the history too, otherwise R4 correctly refuses
    // the whole dataset and nothing is replaced.
    const trimmed = fixtureDir({
      mutate: {
        categories: (text) => text.split('\n').filter((l) => !l.startsWith('C030,')).join('\n'),
        history: (text) => text.split('\n').filter((l) => !l.includes(',C030,')).join('\n'),
      },
    })
    const result = loadDatasets(db, { datasetDir: trimmed })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(db.prepare("SELECT 1 FROM category_master WHERE category_id='C030'").get(), undefined)
    assert.equal(referenceCounts(db).categories, 29)
  })

  it('refuses a master that drops a category the history still references', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const orphaning = fixtureDir({
      mutate: { categories: (text) => text.split('\n').filter((l) => !l.startsWith('C030,')).join('\n') },
    })
    const result = loadDatasets(db, { datasetDir: orphaning })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'integrity')
    assert.ok(result.integrity.failed.some((f) => f.id === 'R4'))
    assert.equal(referenceCounts(db).categories, 30, 'the previous dataset survives intact')
  })

  it('self-heals when hashes match but a table was emptied', () => {
    const db = tempDb()
    const dir = fixtureDir()
    loadDatasets(db, { datasetDir: dir })
    db.exec('DELETE FROM category_master')

    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.state, DATASET_STATE.LOADED, 'row-count mismatch must force a reload')
    assert.equal(referenceCounts(db).categories, 30)
  })
})

describe('loader: ALL-OR-NONE', () => {
  it('loads nothing when ONLY the history file is missing', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['history'] }) })
    assert.equal(result.ok, false)
    assert.equal(result.state, DATASET_STATE.FAILED)
    assert.equal(result.reason, 'read-or-schema')
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 })
  })

  it('loads nothing when only the category master is missing', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['categories'] }) })
    assert.equal(result.ok, false)
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 })
  })

  it('loads nothing when only the department directory is missing', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['departments'] }) })
    assert.equal(result.ok, false)
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 })
  })

  it('reports every missing file, not just the first', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['categories', 'history'] }) })
    assert.equal(result.errors.length, 2)
    assert.deepEqual(result.errors.map((e) => e.stage), ['missing', 'missing'])
  })
})

describe('loader: invalid datasets are refused', () => {
  it('refuses an R1 violation (sensitive category allowing auto-resolution)', () => {
    const db = tempDb()
    const dir = fixtureDir({
      mutate: {
        categories: (text) => text.split('\n').map((l) =>
          l.startsWith('C018,') ? l.replace(',1,True,True,CRITICAL,False,', ',1,True,True,CRITICAL,True,') : l).join('\n'),
      },
    })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'integrity')
    assert.ok(result.integrity.failed.some((f) => f.id === 'R1'))
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 })
  })

  it('refuses an R4 violation (history pointing at an unknown category)', () => {
    const db = tempDb()
    const dir = fixtureDir({
      mutate: { history: (text) => text.replace(',C021,', ',C999,') },
    })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'integrity')
    assert.ok(result.integrity.failed.some((f) => f.id === 'R4'))
    assert.equal(referenceCounts(db).categories, 0)
  })

  it('refuses a malformed CSV', () => {
    const db = tempDb()
    const dir = fixtureDir({ mutate: { departments: (text) => `${text}\nD999,only,two\n` } })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'read-or-schema')
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 })
  })

  it('refuses a bad type and names the file and line', () => {
    const db = tempDb()
    const dir = fixtureDir({ mutate: { categories: (text) => text.replace(',5,False,False,HIGH,True,', ',five,False,False,HIGH,True,') } })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.match(result.errors[0].message, /grievance_category_master\.csv line \d+/)
  })

  it('refuses a duplicate id', () => {
    const db = tempDb()
    const dir = fixtureDir({
      mutate: {
        categories: (text) => {
          const lines = text.trimEnd().split('\n')
          return [...lines, lines[1]].join('\n')
        },
      },
    })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.match(result.errors[0].message, /duplicate category_id/)
  })

  it('rolls back when an insert fails mid-transaction', () => {
    const db = tempDb()
    // complaint_text is NOT NULL in the table but merely optional in the schema,
    // so a blank value passes validation and fails at INSERT time.
    const dir = fixtureDir({
      mutate: {
        history: (text) => {
          const lines = text.split('\n')
          const cells = lines[1].split(',')
          cells[1] = ''
          lines[1] = cells.join(',')
          return lines.join('\n')
        },
      },
    })
    const result = loadDatasets(db, { datasetDir: dir })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'write')
    assert.deepEqual(result.counts, { categories: 0, departments: 0, history: 0 },
      'a failed write must leave every reference table empty')
  })
})

describe('loader: a failed reload preserves the previous dataset exactly', () => {
  it('keeps the previous successful dataset byte-for-byte', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })

    const snapshot = crypto.createHash('sha256').update(JSON.stringify({
      c: db.prepare('SELECT * FROM category_master ORDER BY category_id').all(),
      d: db.prepare('SELECT * FROM department_directory ORDER BY department_id').all(),
      h: db.prepare('SELECT * FROM grievance_history ORDER BY grievance_id').all(),
    })).digest('hex')

    // An integrity-breaking reload attempt
    const bad = fixtureDir({
      mutate: { history: (text) => text.replace(',D012,', ',D999,') },
    })
    const result = loadDatasets(db, { datasetDir: bad })
    assert.equal(result.ok, false)

    const after = crypto.createHash('sha256').update(JSON.stringify({
      c: db.prepare('SELECT * FROM category_master ORDER BY category_id').all(),
      d: db.prepare('SELECT * FROM department_directory ORDER BY department_id').all(),
      h: db.prepare('SELECT * FROM grievance_history ORDER BY grievance_id').all(),
    })).digest('hex')

    assert.equal(after, snapshot, 'previous dataset must survive a failed reload untouched')
    assert.deepEqual(referenceCounts(db), { categories: 30, departments: 20, history: 800 })
  })

  it('keeps the previous dataset when a file goes missing', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['history'] }) })
    assert.equal(result.ok, false)
    assert.deepEqual(referenceCounts(db), { categories: 30, departments: 20, history: 800 })
  })

  it('does not promote a failed attempt to the change-detection baseline', () => {
    const db = tempDb()
    const good = fixtureDir()
    loadDatasets(db, { datasetDir: good })
    loadDatasets(db, { datasetDir: fixtureDir({ mutate: { history: (t) => t.replace(',D012,', ',D999,') } }) })

    const baseline = latestSuccessfulLoads(db)
    assert.equal(Object.keys(baseline).length, 3)
    assert.ok(Object.values(baseline).every((row) => row.row_count > 0))
    // Re-running the original good directory is still a no-op.
    assert.equal(loadDatasets(db, { datasetDir: good }).state, DATASET_STATE.SKIPPED)
  })
})

describe('loader: failure auditing', () => {
  it('audits a failure without touching reference tables', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const refsBefore = referenceCounts(db)

    loadDatasets(db, { datasetDir: fixtureDir({ omit: ['history'] }) })

    assert.deepEqual(referenceCounts(db), refsBefore)
    const failed = auditRows(db).filter((r) => r.validation_passed === 0)
    assert.ok(failed.length > 0)
    assert.match(failed[0].notes, /missing/)
  })

  it('records the failing rule ids for an integrity failure', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir({ mutate: { history: (t) => t.replace(',C021,', ',C999,') } }) })
    const failed = auditRows(db).filter((r) => r.validation_passed === 0)
    assert.equal(failed.length, 3, 'one audit row per file')
    assert.match(failed[0].notes, /R4/)
  })

  it('reports an audit-write failure without claiming the load succeeded', () => {
    const db = tempDb()
    db.exec('DROP TABLE dataset_loads')
    const result = loadDatasets(db, { datasetDir: fixtureDir({ omit: ['history'] }) })
    assert.equal(result.ok, false, 'the real outcome is still reported')
    assert.equal(result.audited, false)
    assert.ok(result.auditError)
    assert.deepEqual(referenceCounts(db), { categories: 0, departments: 0, history: 0 })
  })
})

describe('loader: existing application data is never touched', () => {
  it('leaves grievances, users and timeline_events identical', () => {
    const db = tempDb({ withLegacyRows: true })
    const before = appFingerprint(db)
    const counts = {
      g: db.prepare('SELECT COUNT(*) AS c FROM grievances').get().c,
      u: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      t: db.prepare('SELECT COUNT(*) AS c FROM timeline_events').get().c,
    }

    loadDatasets(db, { datasetDir: fixtureDir() })
    loadDatasets(db, { datasetDir: fixtureDir({ omit: ['history'] }) })

    assert.equal(appFingerprint(db), before)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM grievances').get().c, counts.g)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, counts.u)
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM timeline_events').get().c, counts.t)
  })

  it('leaves the legacy policy columns NULL', () => {
    const db = tempDb({ withLegacyRows: true })
    loadDatasets(db, { datasetDir: fixtureDir() })
    const row = db.prepare("SELECT category_id, sensitive, policy_decision FROM grievances WHERE id='GRV-1'").get()
    assert.equal(row.category_id, null)
    assert.equal(row.sensitive, null)
    assert.equal(row.policy_decision, null)
  })

  it('contains no SQL referencing an application table', () => {
    const source = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'src', 'data', 'loader.js'), 'utf8')
    const code = source.split('\n').filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*')).join('\n')
    for (const table of ['grievances', 'users', 'sessions', 'timeline_events', 'agent_runs', 'notifications']) {
      assert.equal(new RegExp(`\\b${table}\\b`).test(code), false, `loader must not reference ${table}`)
    }
  })

  it('performs no network access', () => {
    const source = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'src', 'data', 'loader.js'), 'utf8')
    for (const banned of ['fetch(', 'node:http', 'node:https', 'axios', 'XMLHttpRequest']) {
      assert.equal(source.includes(banned), false, `loader must not use ${banned}`)
    }
  })
})

describe('loader: status reporting', () => {
  it('reports not-ready before any load', () => {
    const db = tempDb()
    const status = getDatasetStatus(db)
    assert.equal(status.ready, false)
    assert.deepEqual(status.counts, { categories: 0, departments: 0, history: 0 })
    assert.equal(status.loadedAt, null)
  })

  it('reports ready with counts after a load', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const status = getDatasetStatus(db)
    assert.equal(status.ready, true)
    assert.deepEqual(status.counts, { categories: 30, departments: 20, history: 800 })
    assert.ok(status.loadedAt)
  })

  it('exposes no file system paths', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: fixtureDir() })
    const serialised = JSON.stringify(getDatasetStatus(db))
    assert.equal(/[A-Za-z]:\\|\/tmp\/|\/Users\//.test(serialised), false)
  })
})

describe('loader: regression - portable test paths (fix 1)', () => {
  it('resolves PROJECT_ROOT to an absolute path on any platform', () => {
    assert.equal(path.isAbsolute(PROJECT_ROOT), true,
      'a relative PROJECT_ROOT means the path was built non-portably')
  })

  it('finds all three official CSVs from PROJECT_ROOT', () => {
    for (const file of Object.values(DATASET_FILES)) {
      assert.equal(fs.existsSync(path.join(PROJECT_ROOT, file)), true, `${file} must resolve`)
    }
  })
})

describe('loader: regression - rollback never masks the original error (fix 3)', () => {
  // A row whose complaint_text is blank passes schema validation but violates
  // the NOT NULL column, so the INSERT fails and a rollback is required.
  const rollbackFixture = () => fixtureDir({
    mutate: {
      history: (text) => {
        const lines = text.split('\n')
        const cells = lines[1].split(',')
        cells[1] = ''
        lines[1] = cells.join(',')
        return lines.join('\n')
      },
    },
  })

  it('reports the original SQLite error, not a rollback error', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: rollbackFixture() })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'write')
    assert.match(result.errors[0].message, /NOT NULL|constraint/i,
      'the surfaced error must describe the real cause')
    assert.equal(/cannot rollback|no transaction/i.test(result.errors[0].message), false)
  })

  it('leaves no open transaction, so the failure audit still succeeds', () => {
    const db = tempDb()
    const result = loadDatasets(db, { datasetDir: rollbackFixture() })
    assert.equal(result.audited, true, 'auditing requires BEGIN to work after the rollback')
    const failed = auditRows(db).filter((r) => r.validation_passed === 0)
    assert.equal(failed.length, 3)
    assert.match(failed[0].notes, /write failed/)
  })

  it('allows a later good load to succeed after a rolled-back failure', () => {
    const db = tempDb()
    loadDatasets(db, { datasetDir: rollbackFixture() })
    const recovery = loadDatasets(db, { datasetDir: fixtureDir() })
    assert.equal(recovery.ok, true, JSON.stringify(recovery.errors))
    assert.deepEqual(recovery.counts, { categories: 30, departments: 20, history: 800 })
  })
})

describe('loader: readDatasets is side-effect free', () => {
  it('parses without any database handle', () => {
    const read = readDatasets(fixtureDir())
    assert.equal(read.ok, true)
    assert.equal(read.datasets.categories.rows.length, 30)
    assert.equal(read.datasets.departments.rows.length, 20)
    assert.equal(read.datasets.history.rows.length, 800)
    assert.match(read.datasets.categories.sha256, /^[0-9a-f]{64}$/)
  })

  it('requires an explicit datasetDir', () => {
    const db = tempDb()
    assert.throws(() => loadDatasets(db, {}), /requires options\.datasetDir/)
  })
})
