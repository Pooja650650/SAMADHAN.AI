import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOW_APP_DB_ENV } from '../src/dbPath.js'
import { removeTemporaryRoot } from './dbIsolation.js'

// ---------------------------------------------------------------------------
// ISOLATED TEST CHILD PROCESSES
//
// WHY THIS EXISTS. Several suites load config.js in a fresh process, because
// it is evaluated once per process and they need to vary one variable at a
// time. The established pattern passed `{ ...process.env }` and set no
// DATABASE_PATH, so the child's config.dbPath resolved to the PROTECTED
// application database. Those children only ever imported config.js, so
// nothing was opened - but that is a property of the script they happen to
// run, not a property of the environment they were given.
//
// This helper makes it a property of the environment: every child gets an
// explicit, disposable DATABASE_PATH, and the Phase 1 opt-in is always
// stripped so a child can never inherit permission to open the real database.
//
// TEST MARKERS ARE PRESERVED BY DEFAULT. config.js clears credentials when it
// detects the test runner, and NODE_TEST_CONTEXT is inherited by children -
// which configTestIsolation.test.js asserts as defence in depth. Stripping
// them is available but must be asked for, because one test deliberately
// needs a production-shaped child.
// ---------------------------------------------------------------------------

export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The variables that tell config.js it is running under the test runner. */
export const TEST_MARKERS = Object.freeze(['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_ENV'])

/**
 * Build the environment a test child process should receive.
 *
 * Exported separately so it can be asserted directly, without spawning.
 *
 * @param {object}   [options]
 * @param {string}   options.databasePath        Explicit, disposable DB path.
 * @param {object}   [options.env]               Extra variables; undefined deletes.
 * @param {string[]} [options.unsetEnv]          Names to delete.
 * @param {boolean}  [options.stripTestMarkers]  Produce a production-shaped child.
 * @param {boolean}  [options.datasetAutoload]
 * @param {object}   [options.baseEnv]           Defaults to process.env.
 */
export function buildChildEnv(options = {}) {
  const {
    databasePath,
    env: extraEnv = {},
    unsetEnv = [],
    stripTestMarkers = false,
    datasetAutoload = false,
    baseEnv = process.env,
  } = options

  if (typeof databasePath !== 'string' || databasePath.length === 0) {
    throw new Error('[childProcess] databasePath is required; a child must never inherit one')
  }

  const env = { ...baseEnv, DATASET_AUTOLOAD: String(datasetAutoload) }

  // Always explicit. Never inherited, never absent - not even when the child
  // is deliberately shaped like production.
  env.DATABASE_PATH = databasePath

  if (stripTestMarkers) for (const marker of TEST_MARKERS) delete env[marker]
  for (const name of unsetEnv) delete env[name]
  for (const [name, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[name]
    else env[name] = String(value)
  }

  // LAST, so no caller and no inherited value can reinstate it.
  delete env[ALLOW_APP_DB_ENV]

  return env
}

/**
 * Run a Node child process with an explicitly isolated database path.
 *
 * Either `script` (evaluated as an ES module) or `args` (a full argv) must be
 * given. When no databasePath is supplied the helper creates and removes its
 * own temporary root; supply one to inspect the path after the child exits.
 *
 * @returns the spawnSync result, plus the databasePath the child received.
 */
export function spawnIsolatedNode(options = {}) {
  const {
    script,
    args,
    nodeArgs = [],
    label = 'child',
    databasePath,
    cwd = SERVER_ROOT,
    encoding = 'utf8',
    ...envOptions
  } = options

  if (script === undefined && args === undefined) {
    throw new Error('[childProcess] either script or args is required')
  }

  const ownsTempRoot = databasePath === undefined
  const tempRoot = ownsTempRoot
    ? fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-${label}-child-`))
    : null

  try {
    const childDbPath = databasePath ?? path.join(tempRoot, `${label}.db`)
    const env = buildChildEnv({ ...envOptions, databasePath: childDbPath })
    const argv = args ?? ['--input-type=module', '--eval', script]

    const result = spawnSync(process.execPath, [...nodeArgs, ...argv], { cwd, env, encoding })

    return { ...result, databasePath: childDbPath }
  } finally {
    // Runs on the error path too, so a throwing assertion cannot leak the
    // directory.
    if (ownsTempRoot) removeTemporaryRoot(tempRoot)
  }
}
