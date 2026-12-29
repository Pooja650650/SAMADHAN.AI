import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3.1 - corrective hardening.
//
// BEHAVIOUR, NOT SOURCE TEXT. The architecture suite asserts that db.js LOOKS
// like it has no import-time side effect; this file proves it by importing it
// in a real process and checking that nothing appeared on disk. A refactor
// that kept the shape but reintroduced the side effect passes the first and
// fails this one.
//
// Every database is a disposable file under os.tmpdir(). The protected
// application database is never named, opened, stat-ed or reached: every child
// is handed an explicit temporary DATABASE_PATH.
// ---------------------------------------------------------------------------

import { SERVER_ROOT, spawnIsolatedNode } from '../testing/childProcess.js'
import {
  createProductionMigrationCapability,
  createTestMigrationCapability,
  isMigrationAuthorized,
  isProductionMigrationCapability,
} from '../src/migrationCapability.js'
import { SCHEMA_VERSION, readSchemaVersion } from '../src/data/migrations.js'

const tempRoots = []

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true })
})

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-h31-${label}-`))
  tempRoots.push(root)
  return root
}

const tempDb = (label) => path.join(tempRoot(label), `${label}.db`)

function inspect(dbPath, fn) {
  const handle = new DatabaseSync(dbPath)
  try {
    return fn(handle)
  } finally {
    handle.close()
  }
}

const tableNames = (dbPath) =>
  inspect(dbPath, (h) =>
    h
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name),
  )

// ===========================================================================
// T-1: importing db.js must do nothing at all
// ===========================================================================

const IMPORT_ONLY = `
  const fs = await import('node:fs')
  const path = await import('node:path')
  const mod = await import('./src/db.js')

  const target = process.env.DATABASE_PATH
  let requireThrew = false
  let requireMessage = ''
  try {
    mod.requireDatabase()
  } catch (error) {
    requireThrew = true
    requireMessage = error.message
  }

  process.stdout.write(JSON.stringify({
    dbIsNull: mod.db === null,
    statusIsNull: mod.getMigrationStatus() === null,
    fileExists: fs.existsSync(target),
    dirExists: fs.existsSync(path.dirname(target)),
    requireThrew,
    requireMessage,
  }))
`

describe('T-1: importing db.js has no side effect (behavioural)', () => {
  it('creates no database file and no directory', () => {
    // Deliberately inside a directory that does not exist, so even mkdirSync
    // would leave evidence.
    const root = tempRoot('importonly')
    const target = path.join(root, 'never-created', 'untouched.db')

    const result = spawnIsolatedNode({ script: IMPORT_ONLY, databasePath: target })
    assert.equal(result.status, 0, `child crashed: ${result.stderr}`)
    const r = JSON.parse(result.stdout)

    assert.equal(r.fileExists, false, 'importing db.js must not create a database file')
    assert.equal(r.dirExists, false, 'importing db.js must not create its directory')
  })

  it('performs no initialization or migration', () => {
    const root = tempRoot('importonly2')
    const target = path.join(root, 'never-created', 'untouched.db')

    const r = JSON.parse(
      spawnIsolatedNode({ script: IMPORT_ONLY, databasePath: target }).stdout,
    )

    assert.equal(r.dbIsNull, true, 'the exported handle must still be null')
    assert.equal(r.statusIsNull, true, 'no migration status may exist')
  })

  it('and requireDatabase() explains what the caller forgot', () => {
    const root = tempRoot('importonly3')
    const target = path.join(root, 'never-created', 'untouched.db')

    const r = JSON.parse(
      spawnIsolatedNode({ script: IMPORT_ONLY, databasePath: target }).stdout,
    )

    assert.equal(r.requireThrew, true)
    assert.match(r.requireMessage, /has not been initialized/)
    assert.match(r.requireMessage, /npm run migrate|createTemporaryDatabase/)
  })
})

// ===========================================================================
// R-5: a test capability may not migrate the protected database
// ===========================================================================

describe('R-5: capability origin decides what may be migrated', () => {
  // PURE. The decision is taken on a boolean, so every case can be covered
  // without naming - let alone opening - the protected database.
  const production = createProductionMigrationCapability()
  const test = createTestMigrationCapability()

  it('distinguishes production from test authority by identity', () => {
    assert.equal(isProductionMigrationCapability(production), true)
    assert.equal(isProductionMigrationCapability(test), false)
    assert.equal(isProductionMigrationCapability({ origin: 'production:migrate-command' }), false)
  })

  it('a TEST capability may migrate an ordinary database', () => {
    assert.equal(isMigrationAuthorized({ targetIsProtected: false, capability: test }), true)
  })

  it('a TEST capability may NOT migrate the protected database', () => {
    assert.equal(isMigrationAuthorized({ targetIsProtected: true, capability: test }), false)
  })

  it('a PRODUCTION capability may migrate either', () => {
    assert.equal(isMigrationAuthorized({ targetIsProtected: false, capability: production }), true)
    assert.equal(isMigrationAuthorized({ targetIsProtected: true, capability: production }), true)
  })

  it('no capability authorizes nothing, protected or not', () => {
    for (const capability of [null, undefined, {}, { origin: 'production:migrate-command' }]) {
      assert.equal(isMigrationAuthorized({ targetIsProtected: false, capability }), false)
      assert.equal(isMigrationAuthorized({ targetIsProtected: true, capability }), false)
    }
  })
})

// ===========================================================================
// R-4: handle and status lifecycle, in a real process
// ===========================================================================

const LIFECYCLE = `
  const { DatabaseSync } = await import('node:sqlite')
  const mod = await import('./src/db.js')
  const cap = await import('./src/migrationCapability.js')
  const trace = {}

  trace.dbBeforeInit = mod.db === null
  trace.statusBeforeInit = mod.getMigrationStatus() === null

  try {
    mod.initializeDatabase()
    trace.refused = false
  } catch (error) {
    trace.refused = true
    trace.refusalMessage = error.message
  }
  trace.dbAfterRefusal = mod.db === null
  trace.statusAfterRefusal = mod.getMigrationStatus() === null

  // A refusal must leave no lock behind: another connection should take the
  // write lock at once rather than waiting out a busy timeout.
  const probe = new DatabaseSync(process.env.DATABASE_PATH)
  probe.exec('PRAGMA busy_timeout = 500;')
  const probeStarted = Date.now()
  try {
    probe.exec('BEGIN IMMEDIATE')
    probe.exec('COMMIT')
    trace.lockFreeAfterRefusal = true
  } catch (error) {
    trace.lockFreeAfterRefusal = false
  }
  trace.lockProbeMs = Date.now() - probeStarted
  probe.close()

  const first = mod.initializeDatabase({
    migrationCapability: cap.createTestMigrationCapability(),
  })
  trace.migrated = first.migration.migrated
  trace.statusAfterMigrate = mod.getMigrationStatus()?.migrated === true

  const second = mod.initializeDatabase({
    migrationCapability: cap.createProductionMigrationCapability(),
  })
  trace.sameHandle = second.db === first.db
  trace.firstAlreadyInitialized = first.alreadyInitialized
  trace.secondAlreadyInitialized = second.alreadyInitialized

  mod.closeDatabase()
  trace.dbAfterClose = mod.db === null
  trace.statusAfterClose = mod.getMigrationStatus() === null

  const third = mod.initializeDatabase()
  trace.reinitSucceeded = third.db !== null
  trace.reinitMigrated = third.migration.migrated
  trace.reinitVersion = third.migration.version
  mod.closeDatabase()

  process.stdout.write(JSON.stringify(trace))
`

describe('R-4: handle and migration-status lifecycle', () => {
  const dbPath = tempDb('lifecycle')
  let trace = null

  const run = () => {
    if (trace) return trace
    const result = spawnIsolatedNode({ script: LIFECYCLE, databasePath: dbPath })
    assert.equal(result.status, 0, `child crashed: ${result.stderr}`)
    trace = JSON.parse(result.stdout)
    return trace
  }

  it('starts uninitialized, with no status', () => {
    const t = run()
    assert.equal(t.dbBeforeInit, true)
    assert.equal(t.statusBeforeInit, true)
  })

  it('a refusal leaves no handle, no status and no lock', () => {
    const t = run()
    assert.equal(t.refused, true, 'a pending migration with no capability must refuse')
    assert.equal(t.dbAfterRefusal, true, 'the handle must not be retained')
    assert.equal(t.statusAfterRefusal, true, 'no status may be recorded for a refusal')
    assert.equal(t.lockFreeAfterRefusal, true, 'the refusal must not leave a write lock held')
    assert.ok(t.lockProbeMs < 400, `the lock was free immediately (took ${t.lockProbeMs}ms)`)
  })

  it('the refusal message is accurate about the empty file', () => {
    const t = run()
    assert.match(t.refusalMessage, /No schema was created or modified/)
    assert.match(t.refusalMessage, /empty database file may now exist/)
    assert.ok(
      !/Nothing was created, opened for writing or modified/.test(t.refusalMessage),
      'the old, inaccurate wording must be gone',
    )
  })

  it('migrating records a status', () => {
    const t = run()
    assert.equal(t.migrated, true)
    assert.equal(t.statusAfterMigrate, true)
  })

  it('is idempotent: a second call returns the same handle and migrates nothing', () => {
    const t = run()
    assert.equal(t.sameHandle, true, 'the existing handle must be reused')
    assert.equal(t.firstAlreadyInitialized, false, 'the first call did the work')
    assert.equal(
      t.secondAlreadyInitialized,
      true,
      'a repeat call must say so, so a caller cannot mistake the recorded ' +
        'migration for one this call performed',
    )
  })

  it('closing clears both the handle and the stale status', () => {
    const t = run()
    assert.equal(t.dbAfterClose, true)
    assert.equal(t.statusAfterClose, true, 'a closed database must not report a migration status')
  })

  it('re-initialization after a close is a full, explicit re-open', () => {
    const t = run()
    assert.equal(t.reinitSucceeded, true)
    assert.equal(t.reinitMigrated, false, 'nothing was pending the second time')
    assert.equal(t.reinitVersion, SCHEMA_VERSION)
  })
})

// ===========================================================================
// R-10: startup refuses before index.js is evaluated
// ===========================================================================

describe('R-10: boot refuses cleanly and never reaches index.js', () => {
  const result = spawnIsolatedNode({
    args: ['src/boot.js'],
    databasePath: tempDb('bootrefuse'),
    cwd: SERVER_ROOT,
  })

  it('exits non-zero', () => {
    assert.equal(result.status, 1, `expected a refusal, got ${result.status}: ${result.stderr}`)
  })

  it('reports the reason as a message, not an unhandled rejection', () => {
    assert.match(result.stderr, /Cannot start:/)
    assert.match(result.stderr, /schema version 0/)
    assert.match(result.stderr, /npm run migrate/)
    assert.ok(
      !/UnhandledPromiseRejection|unhandled rejection/i.test(result.stderr),
      'a refusal must not surface as an unhandled rejection',
    )
  })

  it('never starts the server', () => {
    assert.ok(
      !/Samadhan API listening/.test(result.stdout),
      'index.js must not be imported when the database is not ready',
    )
  })
})

// ===========================================================================
// R-6: the migration command and custom targets
// ===========================================================================

describe('R-6: the migration CLI names its target and guards custom ones', () => {
  const cli = (databasePath, args = []) =>
    spawnIsolatedNode({ args: ['src/migrate.js', ...args], databasePath, cwd: SERVER_ROOT })

  it('refuses a custom target without --force, and changes nothing', () => {
    const dbPath = tempDb('cli-noforce')
    const r = cli(dbPath)

    assert.equal(r.status, 1, 'a custom target without --force must fail')
    assert.match(r.stderr, /Refusing to migrate a custom target/)
    assert.match(r.stderr, /--force/)
    assert.deepEqual(tableNames(dbPath), [], 'nothing may be created')
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), 0))
  })

  it('states the target path and warns that it is not the application database', () => {
    const r = cli(tempDb('cli-warn'))
    assert.match(r.stdout, /target database:/)
    assert.match(r.stderr, /NOT the application database/)
  })

  it('migrates a custom target when --force is supplied', () => {
    const dbPath = tempDb('cli-force')
    const r = cli(dbPath, ['--force'])

    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(
      r.stdout,
      new RegExp(`applied\\. schema version is now ${SCHEMA_VERSION}`),
      'the CLI must report the version it actually reached',
    )
    assert.ok(tableNames(dbPath).includes('duplicate_decisions'))
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION))
  })

  it('a second forced run reports nothing to do', () => {
    const dbPath = tempDb('cli-twice')
    assert.equal(cli(dbPath, ['--force']).status, 0)

    const again = cli(dbPath, ['--force'])
    assert.equal(again.status, 0)
    assert.match(again.stdout, /nothing to do/)
  })

  it('R-7: a future-version rejection is reported as a rolled-back transaction', () => {
    // SCOPE. This is a POST-transaction failure: the version is read at
    // db.js's BEGIN IMMEDIATE, so a connection was open and a transaction was
    // started and rolled back. The transactional wording is therefore the
    // CORRECT one here, and the pre-transaction wording must not appear.
    //
    // This test does NOT cover the pre-transaction branch ("failed before any
    // schema work began"). Reaching it through the CLI would need a path-guard
    // refusal, and the CLI sets the opt-in itself, so the only way to trigger
    // it would be to aim the command at the protected database. That is out of
    // bounds, and the branch is left honestly untested rather than tested
    // unsafely.
    const dbPath = tempDb('cli-future')
    inspect(dbPath, (h) => h.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`))
    const before = tableNames(dbPath)

    const r = cli(dbPath, ['--force'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /FAILED/)
    assert.match(r.stderr, /only understands version/)

    // Precise, not an alternation: the exact wording the transactional branch
    // emits. An alternation accepting either branch could never fail.
    assert.match(
      r.stderr,
      /the schema changes run in a single transaction, which was rolled back, so nothing was half-applied\./,
    )
    assert.ok(
      !/before any schema work began/.test(r.stderr),
      'a failure inside the transaction must not be described as pre-transaction',
    )

    // And the database is untouched: no schema, version left as we set it.
    assert.deepEqual(tableNames(dbPath), before, 'nothing may have been created')
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION + 1))
  })

  it('reports a post-commit FTS repair failure as committed, never as "nothing changed"', () => {
    // Test-only module loader: redirect ONLY migrate.js's knowledgeBase import
    // to a stub whose repair function throws. Production source is untouched.
    // The stub re-exports the real module so the migration itself still runs.
    const dbPath = tempDb('cli-repair-failure')
    const root = path.dirname(dbPath)
    const loaderPath = path.join(root, 'repair-loader.mjs')
    const stubPath = path.join(root, 'repair-stub.mjs')
    const migrateUrl = pathToFileURL(path.join(SERVER_ROOT, 'src/migrate.js')).href
    const stubUrl = pathToFileURL(stubPath).href
    const realUrl = `${pathToFileURL(path.join(SERVER_ROOT, 'src/data/knowledgeBase.js')).href}?real`

    fs.writeFileSync(
      loaderPath,
      `export async function resolve(specifier, context, nextResolve) {\n` +
        `  if (context.parentURL === ${JSON.stringify(migrateUrl)} && ` +
        `specifier === './data/knowledgeBase.js') {\n` +
        `    return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true }\n` +
        `  }\n` +
        `  return nextResolve(specifier, context)\n` +
        `}\n`,
    )
    fs.writeFileSync(
      stubPath,
      `export * from ${JSON.stringify(realUrl)}\n` +
        `export function repairKnowledgeBaseIndex() {\n` +
        `  throw new Error('injected FTS repair failure')\n` +
        `}\n`,
    )

    const r = spawnIsolatedNode({
      args: ['src/migrate.js', '--force'],
      databasePath: dbPath,
      cwd: SERVER_ROOT,
      nodeArgs: ['--experimental-loader', pathToFileURL(loaderPath).href],
    })

    assert.equal(r.status, 1, 'a repair failure must fail the command')
    assert.match(
      r.stdout,
      new RegExp(`applied\\. schema version is now ${SCHEMA_VERSION}`),
      'migration must have committed',
    )
    assert.match(r.stderr, /FAILED: injected FTS repair failure/)
    assert.match(r.stderr, /schema migration was ALREADY COMMITTED before this failure/)
    assert.ok(
      !/before any schema work began/.test(r.stderr),
      'a post-commit failure must never be described as pre-transaction',
    )
    assert.ok(
      !/rolled back, so nothing was half-applied/.test(r.stderr),
      'a post-commit failure must never be described as a migration rollback',
    )

    // The schema really did commit: the repair failure did not roll it back.
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION))
    assert.ok(tableNames(dbPath).includes('kb_documents'))
  })
})
