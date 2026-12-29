import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3 - explicit migration authorization.
//
// EVERY DATABASE HERE IS A DISPOSABLE FILE UNDER os.tmpdir(), created by this
// file and removed in after(). The protected application database is never
// named, opened, stat-ed or reached: the child processes below are all given
// an explicit temporary DATABASE_PATH by the isolation helper.
//
// This suite deliberately does NOT use createTemporaryDatabase for its own
// process. It needs several INDEPENDENT databases in different states - fresh,
// already migrated, corrupted, version-from-the-future - and config.js is
// evaluated once per process, so each case runs in its own child.
// ---------------------------------------------------------------------------

import { SERVER_ROOT, buildChildEnv, spawnIsolatedNode } from '../testing/childProcess.js'
import {
  createProductionMigrationCapability,
  createTestMigrationCapability,
  describeMigrationCapability,
  isMigrationCapability,
} from '../src/migrationCapability.js'
import {
  SCHEMA_VERSION,
  applyPhase1Migration,
  applyPhase1MigrationBody,
  readSchemaVersion,
  writeSchemaVersion,
} from '../src/data/migrations.js'

const tempRoots = []

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true })
})

/** A fresh temporary directory plus an (as yet non-existent) database path. */
function tempDb(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-mig-${label}-`))
  tempRoots.push(root)
  return path.join(root, `${label}.db`)
}

/** Open a temp database directly, for arranging or inspecting a fixture. */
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

// ---- child programs -------------------------------------------------------
// Written with `await import(...)` only: no static import statement appears in
// these strings, so the architecture scan cannot mistake them for this file's
// own imports.

const INIT_WITHOUT_CAPABILITY = `
  const { initializeDatabase } = await import('./src/db.js')
  try {
    const { migration } = initializeDatabase()
    process.stdout.write(JSON.stringify({ ok: true, migrated: migration.migrated, version: migration.version }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: error.message }))
  }
`

const INIT_WITH_CAPABILITY = `
  const { createTestMigrationCapability } = await import('./src/migrationCapability.js')
  const { initializeDatabase, closeDatabase } = await import('./src/db.js')
  try {
    const { migration } = initializeDatabase({
      migrationCapability: createTestMigrationCapability(),
    })
    process.stdout.write(JSON.stringify({ ok: true, migrated: migration.migrated, version: migration.version }))
    closeDatabase()
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: error.message }))
  }
`

const FORGED_CAPABILITY = `
  const { initializeDatabase } = await import('./src/db.js')
  try {
    initializeDatabase({ migrationCapability: { origin: 'production:migrate-command' } })
    process.stdout.write(JSON.stringify({ ok: true }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: error.message }))
  }
`

const run = (script, databasePath) => {
  const result = spawnIsolatedNode({ script, databasePath })
  assert.equal(result.status, 0, `child crashed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

/**
 * Run a child script with a hard wall-clock bound and guaranteed cleanup.
 *
 * Node's test runner does not kill a spawned child when a test times out or
 * throws, so every child launched below goes through this wrapper: SIGTERM,
 * then SIGKILL if it ignores SIGTERM, and both signals are sent only to the
 * child this call created. The bounded wait also makes a lost barrier fail as
 * a clear assertion instead of hanging a safety-critical test.
 */
function runManagedChild({ script, databasePath, env, timeoutMs = 15000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('child launch was aborted'))
      return
    }
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: SERVER_ROOT,
      env: buildChildEnv({ databasePath, env }),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer = null
    let killBackstop = null

    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killBackstop)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(value)
    }

    // SIGTERM first, SIGKILL as a backstop. 'close' may fire after 'exit' when
    // stdio drains; waiting for it avoids reading a truncated message.
    const kill = (nextSignal) => {
      // child.killed only means "kill() was called", not "the process exited".
      // Checking exitCode/signalCode is what lets the SIGKILL backstop reach a
      // child that ignored SIGTERM.
      if (child.exitCode === null && child.signalCode === null) child.kill(nextSignal)
    }
    function onAbort() {
      kill('SIGTERM')
      killBackstop = setTimeout(() => kill('SIGKILL'), 2000)
      killBackstop.unref()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      onAbort()
    }, timeoutMs)
    timer.unref()

    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => finish(error))
    child.on('close', (code, closeSignal) => {
      finish(
        timedOut
          ? new Error(`child timed out after ${timeoutMs}ms (signal=${closeSignal}): ${stderr}`)
          : null,
        { code, signal: closeSignal, stdout, stderr },
      )
    })
  })
}

/**
 * Bounded wait for files written by child processes. Returns false on timeout
 * rather than hanging; callers decide what assertion that should become.
 */
async function waitForFiles(files, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!files.every((file) => fs.existsSync(file))) {
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 10))
  }
  return true
}

/** Returns the first file that appears, or null on timeout. */
async function waitForEither(files, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const found = files.find((file) => fs.existsSync(file))
    if (found) return found
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ===========================================================================

describe('capability: identity, not shape', () => {
  it('accepts only tokens this module minted', () => {
    assert.equal(isMigrationCapability(createProductionMigrationCapability()), true)
    assert.equal(isMigrationCapability(createTestMigrationCapability()), true)
  })

  it('rejects a look-alike object', () => {
    assert.equal(isMigrationCapability({ origin: 'production:migrate-command' }), false)
    assert.equal(isMigrationCapability({ origin: 'test:isolation-helper' }), false)
  })

  it('rejects everything that is not an object', () => {
    for (const value of [null, undefined, true, 1, 'production', Symbol('x'), () => {}]) {
      assert.equal(isMigrationCapability(value), false, String(String(value)))
    }
  })

  it('two tokens are distinct objects, so one cannot be reused as another', () => {
    const a = createTestMigrationCapability()
    const b = createTestMigrationCapability()
    assert.notEqual(a, b)
    assert.equal(Object.isFrozen(a), true)
  })

  it('describes a token without revealing anything secret', () => {
    assert.equal(describeMigrationCapability(createProductionMigrationCapability()), 'production:migrate-command')
    assert.equal(describeMigrationCapability({}), 'none')
  })
})

describe('schema version helpers', () => {
  it('an untouched database reports version 0', () => {
    inspect(tempDb('version-zero'), (h) => assert.equal(readSchemaVersion(h), 0))
  })

  it('writes and reads the version back', () => {
    inspect(tempDb('version-rw'), (h) => {
      writeSchemaVersion(h, SCHEMA_VERSION)
      assert.equal(readSchemaVersion(h), SCHEMA_VERSION)
    })
  })

  it('refuses to write a value that is not a non-negative integer', () => {
    inspect(tempDb('version-bad'), (h) => {
      for (const bad of [1.5, -1, Number.NaN, '1; DROP TABLE users', null]) {
        assert.throws(() => writeSchemaVersion(h, bad), /non-integer schema version/)
      }
      assert.equal(readSchemaVersion(h), 0, 'nothing was written')
    })
  })
})

describe('the migration body is transaction-neutral', () => {
  it('runs inside a transaction the CALLER already opened', () => {
    // This is what lets db.js commit the base schema and the migration
    // together. A nested BEGIN would throw here.
    inspect(tempDb('body-in-tx'), (h) => {
      h.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')
      h.exec('BEGIN IMMEDIATE')
      const applied = applyPhase1MigrationBody(h)
      h.exec('COMMIT')
      assert.ok(applied.tablesCreated.includes('category_master'))
    })
  })

  it('the public applyPhase1Migration still opens its own transaction', () => {
    // The API six existing suites call directly must keep working unchanged.
    inspect(tempDb('public-api'), (h) => {
      h.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')
      const first = applyPhase1Migration(h)
      assert.ok(first.tablesCreated.includes('audit_log'))
      const second = applyPhase1Migration(h)
      assert.deepEqual(second.tablesCreated, [], 'a repeat run creates nothing')
      assert.deepEqual(second.columnsAdded, [])
    })
  })

  it('the public entry point does NOT record a schema version', () => {
    // Version marking belongs to initializeDatabase, so a fixture database
    // built by a test helper is not mistaken for a migrated application one.
    inspect(tempDb('public-no-version'), (h) => {
      h.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')
      applyPhase1Migration(h)
      assert.equal(readSchemaVersion(h), 0)
    })
  })
})

describe('refusal: no capability, no schema change', () => {
  it('a pending migration is refused and names the command', () => {
    const dbPath = tempDb('refuse')
    const r = run(INIT_WITHOUT_CAPABILITY, dbPath)

    assert.equal(r.ok, false, 'startup must refuse')
    assert.match(r.message, /schema version 0/)
    assert.match(r.message, /npm run migrate/)
  })

  it('and NOTHING was created - not one table, not the version marker', () => {
    const dbPath = tempDb('refuse-clean')
    run(INIT_WITHOUT_CAPABILITY, dbPath)

    assert.deepEqual(tableNames(dbPath), [], 'the refusal must not write schema')
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), 0))
  })

  it('a forged capability object is refused exactly like none at all', () => {
    const dbPath = tempDb('forged')
    const r = run(FORGED_CAPABILITY, dbPath)

    assert.equal(r.ok, false)
    assert.match(r.message, /npm run migrate/)
    assert.deepEqual(tableNames(dbPath), [])
  })
})

describe('authorized migration', () => {
  it('creates the schema and records the version', () => {
    const dbPath = tempDb('authorized')
    const r = run(INIT_WITH_CAPABILITY, dbPath)

    assert.equal(r.ok, true, r.message)
    assert.equal(r.migrated, true)
    assert.equal(r.version, SCHEMA_VERSION)

    const tables = tableNames(dbPath)
    for (const expected of [
      'users',
      'grievances',
      'sessions',
      'timeline_events',
      'agent_runs',
      'notifications',
      'category_master',
      'department_directory',
      'grievance_history',
      'dataset_loads',
      'audit_log',
      'duplicate_suggestions',
      'duplicate_decisions',
    ]) {
      assert.ok(tables.includes(expected), `${expected} must exist after migration`)
    }
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION))
  })

  it('an already-migrated database opens with NO capability at all', () => {
    // The ordinary boot: nothing pending, so startup needs no authority.
    const dbPath = tempDb('already')
    assert.equal(run(INIT_WITH_CAPABILITY, dbPath).migrated, true)

    const second = run(INIT_WITHOUT_CAPABILITY, dbPath)
    assert.equal(second.ok, true, second.message)
    assert.equal(second.migrated, false, 'nothing left to do')
    assert.equal(second.version, SCHEMA_VERSION)
  })

  it('re-running an authorized migration changes nothing', () => {
    const dbPath = tempDb('repeat')
    run(INIT_WITH_CAPABILITY, dbPath)
    const before = tableNames(dbPath)

    const again = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(again.migrated, false)
    assert.deepEqual(tableNames(dbPath), before)
  })
})

describe('a schema version from the future is refused', () => {
  it('is rejected even WITH authorization, and nothing is altered', () => {
    const dbPath = tempDb('future')
    inspect(dbPath, (h) => {
      h.exec('CREATE TABLE marker (id TEXT)')
      writeSchemaVersion(h, SCHEMA_VERSION + 1)
    })

    const r = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(r.ok, false)
    assert.match(r.message, /only understands version/)

    assert.deepEqual(tableNames(dbPath), ['marker'], 'nothing was created')
    inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION + 1))
  })
})

describe('failure rolls the WHOLE migration back, base schema included', () => {
  it('leaves no half-built database', () => {
    // A table occupying the name of an index the migration creates makes
    // CREATE INDEX fail partway through - after the base schema and most of
    // the Phase 1 tables have been written inside the same transaction.
    const dbPath = tempDb('rollback')
    inspect(dbPath, (h) => h.exec('CREATE TABLE idx_users_department (id TEXT)'))

    const r = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(r.ok, false, 'the migration must fail')

    // The failure must be the collision we arranged. Without this, an
    // unrelated breakage would also leave an un-migrated database and the
    // rollback assertions below would pass for the wrong reason.
    assert.match(
      r.message,
      /idx_users_department|already another table or index/i,
      `the failure must be the index/table name collision, not something else: ${r.message}`,
    )

    assert.deepEqual(
      tableNames(dbPath),
      ['idx_users_department'],
      'users, grievances and every Phase 1 table must have been rolled back',
    )
    inspect(dbPath, (h) =>
      assert.equal(readSchemaVersion(h), 0, 'the version marker must roll back too'),
    )
  })
})

// ---------------------------------------------------------------------------
// Deterministic concurrency.
//
// Timing alone proves nothing: two children launched back to back may simply
// run one after the other, and "exactly one migrated" would hold trivially.
// These tests therefore make one process HOLD the write lock while the other
// attempts initialization, so the waiting behaviour is forced rather than
// hoped for.
// ---------------------------------------------------------------------------

/** Takes BEGIN IMMEDIATE, signals a barrier file, holds, then commits. */
const HOLD_LOCK = `
  const fs = await import('node:fs')
  const { DatabaseSync } = await import('node:sqlite')
  const handle = new DatabaseSync(process.env.DATABASE_PATH)
  handle.exec('PRAGMA busy_timeout = 10000;')
  handle.exec('PRAGMA journal_mode = WAL;')
  handle.exec('BEGIN IMMEDIATE')
  fs.writeFileSync(process.env.BARRIER_FILE, 'held')
  const until = Date.now() + Number(process.env.HOLD_MS)
  while (Date.now() < until) { /* hold the lock synchronously */ }
  handle.exec('COMMIT')
  handle.close()
  process.stdout.write('released')
`

/**
 * Deterministic concurrency instrumentation, confined to the child process.
 *
 * It wraps node:sqlite's exec BEFORE db.js is imported and pauses only at the
 * exact `BEGIN IMMEDIATE` statement. The parent therefore knows when both
 * children have reached the migration lock, releases them together, and keeps
 * the winner paused until the loser is demonstrably blocked on SQLite's lock.
 * No production module is modified and no test seam is added to db.js.
 */
const DETERMINISTIC_INIT = `
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { DatabaseSync } = await import('node:sqlite')

  const dir = process.env.HOOK_DIR
  const id = process.env.CHILD_ID
  const hookFile = (name) => path.join(dir, name)
  const waitFor = (name) => {
    const deadline = Date.now() + 10_000
    while (!fs.existsSync(hookFile(name))) {
      if (Date.now() > deadline) throw new Error('timed out waiting for ' + name)
    }
  }

  const originalExec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (sql === 'BEGIN IMMEDIATE') {
      fs.writeFileSync(hookFile('begin-' + id), 'ready')
      waitFor('begin-release')
      const result = originalExec.call(this, sql, ...args)
      fs.writeFileSync(hookFile('locked-' + id), 'ready')
      waitFor('continue-' + id)
      return result
    }
    return originalExec.call(this, sql, ...args)
  }
${INIT_WITH_CAPABILITY}
`

describe('a process waits for a lock it cannot take', () => {
  /** Spawns a holder and resolves once the lock is demonstrably held. */
  async function holdLockOn(dbPath, holdMs) {
    const barrier = path.join(path.dirname(dbPath), `held-${Math.random().toString(36).slice(2)}`)
    const child = spawn(process.execPath, ['--input-type=module', '--eval', HOLD_LOCK], {
      cwd: SERVER_ROOT,
      env: buildChildEnv({
        databasePath: dbPath,
        env: { BARRIER_FILE: barrier, HOLD_MS: String(holdMs) },
      }),
    })
    let stderr = ''
    child.stderr.on('data', (c) => (stderr += c))
    const finished = new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })))

    const deadline = Date.now() + 15_000
    while (!fs.existsSync(barrier)) {
      if (Date.now() > deadline) throw new Error(`the holder never took the lock: ${stderr}`)
      await new Promise((r) => setTimeout(r, 10))
    }

    // WRAPPED, not returned bare. An async function adopts a returned promise,
    // so `return finished` would make awaiting this helper wait for the holder
    // to EXIT - releasing the lock before the waiter ever starts, which is
    // precisely the contention this test exists to create.
    return { finished }
  }

  it('blocks until the holder commits, then migrates', async () => {
    const dbPath = tempDb('lockwait')
    const HOLD_MS = 1200

    const holder = await holdLockOn(dbPath, HOLD_MS)
    const started = Date.now()
    const r = run(INIT_WITH_CAPABILITY, dbPath) // spawnSync: blocks until done
    const waited = Date.now() - started

    assert.equal((await holder.finished).code, 0, 'the holder must exit cleanly')
    assert.equal(r.ok, true, `the waiter must succeed, not fail busy: ${r.message}`)
    assert.equal(r.migrated, true)
    assert.equal(r.version, SCHEMA_VERSION)
    assert.ok(
      waited >= HOLD_MS * 0.5,
      `the waiter must have blocked on the lock, but returned after ${waited}ms`,
    )
  })

  it('re-reads the version after acquiring the lock and skips an already-done migration', async () => {
    // The decisive case for D-6: the loser of a race must not repeat the work.
    const dbPath = tempDb('lockwait-done')
    assert.equal(run(INIT_WITH_CAPABILITY, dbPath).migrated, true, 'arrange: migrate first')
    const before = tableNames(dbPath)

    const holder = await holdLockOn(dbPath, 800)
    const started = Date.now()
    const r = run(INIT_WITHOUT_CAPABILITY, dbPath) // no capability needed: nothing pending
    const waited = Date.now() - started

    assert.equal((await holder.finished).code, 0)
    assert.equal(r.ok, true, `the waiter must succeed: ${r.message}`)
    assert.equal(r.migrated, false, 'it must find the work already committed')
    assert.equal(r.version, SCHEMA_VERSION)
    assert.ok(waited >= 400, `it must have waited for the lock, but returned after ${waited}ms`)
    assert.deepEqual(tableNames(dbPath), before, 'and must have changed nothing')
  })
})

describe('two processes migrating the same database at once', () => {
  it('exactly one migrates, the other waits and finds the work done', async () => {
    const dbPath = tempDb('concurrent')
    // Establish WAL mode BEFORE the two children start. Switching journal mode
    // writes the file header; doing that in both children at once can fail with
    // "database is locked" before either reaches the migration lock, which is
    // an unrelated startup race rather than the migration race under test.
    inspect(dbPath, (h) => {
      h.exec('PRAGMA busy_timeout = 10000;')
      h.exec('PRAGMA journal_mode = WAL;')
    })
    const hookDir = path.join(path.dirname(dbPath), 'hooks')
    fs.mkdirSync(hookDir, { recursive: true })
    const hookFile = (name) => path.join(hookDir, name)
    const controller = new AbortController()
    let running = []

    try {
      const launch = (id) =>
        runManagedChild({
          script: DETERMINISTIC_INIT,
          databasePath: dbPath,
          env: { HOOK_DIR: hookDir, CHILD_ID: id },
          timeoutMs: 30000,
          signal: controller.signal,
        })

      running = [launch('a'), launch('b')]

      // Both children stop at BEGIN IMMEDIATE before either can commit.
      assert.ok(
        await waitForFiles([hookFile('begin-a'), hookFile('begin-b')], 10000),
        'both children must reach the migration lock before the race is released',
      )
      fs.writeFileSync(hookFile('begin-release'), 'go')

      // Hold whichever child wins inside its transaction until the loser is
      // provably waiting on SQLite's lock, then let both finish. Which PID wins
      // is irrelevant; the observable ordering is what matters.
      const winner = await waitForEither([hookFile('locked-a'), hookFile('locked-b')])
      assert.ok(winner, 'one child must take the migration lock')
      const winnerId = path.basename(winner).replace('locked-', '')
      const loserId = winnerId === 'a' ? 'b' : 'a'
      fs.writeFileSync(hookFile(`continue-${winnerId}`), 'go')
      assert.ok(
        await waitForFiles([hookFile(`locked-${loserId}`)]),
        'the loser must acquire the lock only after the winner commits',
      )
      fs.writeFileSync(hookFile(`continue-${loserId}`), 'go')

      const results = await Promise.all(running)
      for (const r of results) {
        assert.equal(r.code, 0, `child exited ${r.code}: ${r.stderr}`)
      }

      const parsed = results.map((r) => JSON.parse(r.stdout))
      for (const p of parsed) {
        assert.equal(p.ok, true, `a concurrent migration failed: ${p.message}`)
        assert.equal(p.version, SCHEMA_VERSION)
      }

      const migrated = parsed.filter((p) => p.migrated).length
      assert.equal(migrated, 1, 'exactly one process may perform the migration')

      // And the result is a single, correct schema - not a doubled one.
      const tables = tableNames(dbPath)
      assert.equal(new Set(tables).size, tables.length, 'no table was created twice')
      assert.ok(tables.includes('duplicate_decisions'))
      inspect(dbPath, (h) => assert.equal(readSchemaVersion(h), SCHEMA_VERSION))
    } finally {
      // Covers assertion failures and bounded-wait timeouts: no child is left
      // spinning on a hook or holding a SQLite lock after this test ends.
      controller.abort()
      await Promise.allSettled(running)
    }
  })
})
