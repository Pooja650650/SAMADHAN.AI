import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ALLOW_APP_DB_ENV,
  PROTECTED_DB_PATH,
  isProtectedDbPath,
  isSameDbPath,
} from '../src/dbPath.js'

// ---------------------------------------------------------------------------
// CENTRALIZED TEST DATABASE ISOLATION
//
// WHY THIS LIVES OUTSIDE server/tests/. Node's test runner discovers test
// files by filename pattern. A helper sitting among the suites risks being
// collected and executed as one. Keeping it in server/testing/ removes the
// question entirely.
//
// THE CONTRACT, which the architecture test enforces:
//
//   1. `await createTemporaryDatabase(...)` is the FIRST thing a DB-dependent
//      suite does, at module scope.
//   2. The suite STATICALLY imports nothing that reaches src/db.js. ES module
//      static imports are hoisted and evaluated before any statement in the
//      file, so a static import of repository.js, auth.js, a route or the
//      pipeline would open a database before isolation existed.
//   3. Every application import afterwards is `await import(...)`.
//
// WHAT IT GUARANTEES. DATABASE_PATH points at a unique, disposable file under
// the OS temp directory before config.js is ever evaluated; the resolved path
// is verified to BE that file and verified NOT to be the protected
// application database; the Phase 1 opt-in is not active; and the temp
// directory is removed afterwards, including SQLite's -wal and -shm sidecars.
//
// WHAT IT IS NOT. It does not make the application database unreachable. A
// suite that creates its own DatabaseSync handle bypasses all of this, by
// design - the four injected-handle suites do exactly that against :memory:.
// ---------------------------------------------------------------------------

/** Remove a temporary root, including any -wal/-shm sidecars inside it. */
export function removeTemporaryRoot(tempRoot) {
  if (!tempRoot) return
  try {
    // maxRetries covers Windows, where a just-closed SQLite file can stay
    // briefly locked. force suppresses ENOENT but NOT EBUSY, so the retry
    // matters.
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch (error) {
    // A cleanup failure must never replace the real reason a test failed. It
    // is reported and swallowed; a leaked temp directory is a housekeeping
    // problem, a masked assertion is a correctness problem.
    console.warn(`[dbIsolation] could not remove ${tempRoot}: ${error.message}`)
  }
}

/**
 * Establish a disposable, verified database for one test file.
 *
 * @param {object}   [options]
 * @param {string}   [options.label]           Short slug used in the temp name.
 * @param {boolean}  [options.datasetAutoload] DATASET_AUTOLOAD, default false.
 * @param {object}   [options.env]             Extra variables to set BEFORE
 *                                             config.js is evaluated. A value
 *                                             of undefined deletes the name.
 * @param {string[]} [options.unsetEnv]        Names to delete before config.js.
 */
export async function createTemporaryDatabase(options = {}) {
  const { label = 'suite', datasetAutoload = false, env = {}, unsetEnv = [] } = options

  if (typeof label !== 'string' || !/^[a-z0-9-]+$/i.test(label)) {
    throw new Error(`[dbIsolation] label must be a short slug; received ${JSON.stringify(label)}`)
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-${label}-`))
  const dbPath = path.join(tempRoot, `${label}.db`)

  /** Fail without leaving the temp directory behind. */
  const abort = (message) => {
    removeTemporaryRoot(tempRoot)
    throw new Error(`[dbIsolation] ${message}`)
  }

  // The application opt-in disarms the Phase 1 guard. It must never be active
  // in a test process, however it arrived - an exported shell variable, a CI
  // secret, or a parent that set it. Removed rather than honoured, and never
  // silently: the whole point of the guard is that a test cannot reach the
  // protected database by accident.
  if (process.env[ALLOW_APP_DB_ENV] !== undefined) {
    delete process.env[ALLOW_APP_DB_ENV]
    console.warn(
      `[dbIsolation] ${ALLOW_APP_DB_ENV} was set in this test process and has been removed. ` +
        'The Phase 1 guard must stay armed while tests run.',
    )
  }

  // Isolation FIRST, imports second.
  process.env.DATABASE_PATH = dbPath
  process.env.DATASET_AUTOLOAD = String(datasetAutoload)
  for (const name of unsetEnv) delete process.env[name]
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = String(value)
  }

  // config.js is evaluated once per process. This import pins it.
  let config
  try {
    ;({ config } = await import('../src/config.js'))
  } catch (error) {
    removeTemporaryRoot(tempRoot)
    throw error
  }

  // Exact normalized equality - never startsWith, and shared with the
  // production guard so the two cannot drift.
  if (!isSameDbPath(config.dbPath, dbPath)) {
    abort(
      `config.dbPath (${config.dbPath}) is not the temporary database (${dbPath}). ` +
        'config.js is evaluated once per process, so this usually means something ' +
        'imported it - directly or through a static import of a DB-dependent module - ' +
        'before isolation was established.',
    )
  }
  if (isProtectedDbPath(config.dbPath)) {
    abort('config.dbPath resolved to the PROTECTED application database. Refusing to continue.')
  }
  if (process.env[ALLOW_APP_DB_ENV] !== undefined) {
    abort(`${ALLOW_APP_DB_ENV} reappeared after isolation was established.`)
  }

  let closeHandle = null
  let closed = false
  let cleanedUp = false

  /** Close the handle, then remove the temp root. Safe to call twice. */
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    if (closeHandle && !closed) {
      closed = true
      try {
        closeHandle()
      } catch (error) {
        console.warn(`[dbIsolation] could not close the database: ${error.message}`)
      }
    }
    removeTemporaryRoot(tempRoot)
  }

  /**
   * Open and migrate the isolated database.
   *
   * THE CAPABILITY IS SCOPED TO THIS FILE'S OWN TEMPORARY DATABASE. The token
   * is minted here and handed to this one initializeDatabase() call, against a
   * path that was just verified to be a disposable temp file and verified NOT
   * to be the protected application database. A suite therefore gains the
   * authority to migrate ITS OWN throwaway file and nothing else - it never
   * acquires production migration authorization, and nothing is written to the
   * environment where a child process could inherit it.
   *
   * The returned closeDatabase is idempotent, so a suite that closes early
   * does not make the registered cleanup throw.
   */
  const openDatabase = async () => {
    const { initializeDatabase, closeDatabase } = await import('../src/db.js')
    const { createTestMigrationCapability } = await import('../src/migrationCapability.js')

    const { db, migration } = initializeDatabase({
      migrationCapability: createTestMigrationCapability(),
    })

    closeHandle = closeDatabase
    return {
      db,
      migration,
      closeDatabase: () => {
        if (closed) return
        closed = true
        closeDatabase()
      },
    }
  }

  // Registered only now that setup has fully succeeded.
  //
  // WHY process exit AND NOT node:test's after().
  //
  // A top-level after() registered AFTER some describe() blocks does not run
  // at the end of the file: node:test fires it as soon as the suites that were
  // already registered have finished. A file with two sections - validation
  // describes first, then the database setup, then integration describes -
  // therefore had its database CLOSED between its own tests, and every later
  // test failed with "database is not open". Reproduced directly; this is not
  // a theory about hook semantics.
  //
  // The exit handler cannot fire early, runs after a failing run as well as a
  // passing one, and both operations it performs - close() and rmSync - are
  // synchronous, which is what an exit handler requires. cleanup() stays
  // idempotent and exported, so a suite may still tear down earlier on purpose.
  //
  // WHAT IT DOES NOT COVER. 'exit' does not fire on SIGKILL, and it does not
  // fire on SIGINT or SIGTERM unless something installs a handler that exits
  // deliberately. A test run that is killed - Ctrl-C, a CI timeout, a crashed
  // worker - therefore leaves this directory behind with its .db, -wal and
  // -shm files. That is a housekeeping leak in os.tmpdir() and nothing more:
  // the files are disposable, outside the repository, and can never be the
  // application database, because the path was verified before any of this ran.
  // Cleanup is NOT guaranteed on every form of termination, and no asynchronous
  // work may be added here - an exit handler cannot await anything.
  process.on('exit', cleanup)

  return { tempRoot, dbPath, config, openDatabase, cleanup, protectedDbPath: PROTECTED_DB_PATH }
}
