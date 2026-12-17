import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The isolated child-process helper.
//
// NO DATABASE IS OPENED HERE, by the parent or by any child. The children
// below print environment values and exit; the point of the suite is the
// ENVIRONMENT they are handed, not what they do with it.
//
// The protected application database is named only as a string, for
// comparison. It is never opened, read, stat-ed or created.
// ---------------------------------------------------------------------------

import { TEST_MARKERS, buildChildEnv, spawnIsolatedNode } from '../testing/childProcess.js'
import { isProtectedDbPath, normaliseDbPath } from '../src/dbPath.js'

/** A child that reports the parts of its environment this suite cares about. */
const REPORT = `
  process.stdout.write(JSON.stringify({
    databasePath: process.env.DATABASE_PATH ?? null,
    optIn: process.env.SAMADHAN_ALLOW_APP_DB ?? null,
    testContext: process.env.NODE_TEST_CONTEXT ?? null,
    nodeEnv: process.env.NODE_ENV ?? null,
    datasetAutoload: process.env.DATASET_AUTOLOAD ?? null,
    marker: process.env.CHILD_HELPER_MARKER ?? null,
  }))
`

const report = (options) => {
  const result = spawnIsolatedNode({ script: REPORT, label: 'reportprobe', ...options })
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`)
  return { ...JSON.parse(result.stdout), returnedPath: result.databasePath }
}

describe('childProcess: every child gets an explicit disposable database path', () => {
  it('sets DATABASE_PATH even though the parent never did', () => {
    const r = report()
    assert.ok(r.databasePath, 'a child must never be left without DATABASE_PATH')
    assert.equal(r.databasePath, r.returnedPath)
    assert.equal(
      normaliseDbPath(r.databasePath).startsWith(normaliseDbPath(os.tmpdir())),
      true,
      'the child database must be under os.tmpdir()',
    )
  })

  it('that path is never the protected application database', () => {
    assert.equal(isProtectedDbPath(report().databasePath), false)
  })

  it('removes its own temporary root once the child has exited', () => {
    const r = report()
    assert.equal(
      fs.existsSync(path.dirname(r.databasePath)),
      false,
      'the helper must clean up the temporary root it created',
    )
  })

  it('an explicit databasePath is passed through untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-explicitchild-'))
    try {
      const mine = path.join(dir, 'explicit.db')
      assert.equal(report({ databasePath: mine }).databasePath, mine)
      assert.equal(fs.existsSync(dir), true, 'a caller-owned root is the caller’s to remove')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('buildChildEnv refuses to build an environment without one', () => {
    assert.throws(() => buildChildEnv({}), /databasePath is required/)
  })
})

describe('childProcess: the application opt-in can never reach a child', () => {
  const DB = path.join(os.tmpdir(), 'samadhan-optin-probe', 'child.db')

  it('is stripped when the parent process has it set', () => {
    const env = buildChildEnv({
      databasePath: DB,
      baseEnv: { ...process.env, SAMADHAN_ALLOW_APP_DB: '1' },
    })
    assert.equal(env.SAMADHAN_ALLOW_APP_DB, undefined)
  })

  it('is stripped even when a caller passes it explicitly', () => {
    // Removed LAST, so no caller can reinstate it.
    const env = buildChildEnv({ databasePath: DB, env: { SAMADHAN_ALLOW_APP_DB: '1' } })
    assert.equal(env.SAMADHAN_ALLOW_APP_DB, undefined)
  })

  it('is absent in a real spawned child', () => {
    assert.equal(report().optIn, null)
  })
})

describe('childProcess: test markers', () => {
  it('are preserved by default, so config.js still isolates the child', () => {
    // configTestIsolation asserts this as defence in depth: a child spawned
    // from a test is still treated as a test.
    assert.equal(typeof report().testContext, 'string')
  })

  it('are stripped only when explicitly requested', () => {
    const r = report({ stripTestMarkers: true })
    assert.equal(r.testContext, null)
    assert.equal(r.nodeEnv, null)
  })

  it('a production-shaped child STILL receives a disposable database path', () => {
    // The whole point: removing the test markers must not make the child
    // resolve to the protected application database.
    const r = report({ stripTestMarkers: true })
    assert.ok(r.databasePath)
    assert.equal(isProtectedDbPath(r.databasePath), false)
  })

  it('names exactly the three markers config.js reacts to', () => {
    assert.deepEqual([...TEST_MARKERS], ['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_ENV'])
  })
})

describe('childProcess: ordinary environment handling', () => {
  it('passes extra variables through', () => {
    assert.equal(report({ env: { CHILD_HELPER_MARKER: 'present' } }).marker, 'present')
  })

  it('an undefined value deletes a variable', () => {
    const env = buildChildEnv({
      databasePath: 'x',
      baseEnv: { ...process.env, CHILD_HELPER_MARKER: 'inherited' },
      env: { CHILD_HELPER_MARKER: undefined },
    })
    assert.equal(env.CHILD_HELPER_MARKER, undefined)
  })

  it('unsetEnv deletes an inherited variable', () => {
    const env = buildChildEnv({
      databasePath: 'x',
      baseEnv: { ...process.env, CHILD_HELPER_MARKER: 'inherited' },
      unsetEnv: ['CHILD_HELPER_MARKER'],
    })
    assert.equal(env.CHILD_HELPER_MARKER, undefined)
  })

  it('DATASET_AUTOLOAD defaults to false and can be turned on', () => {
    assert.equal(report().datasetAutoload, 'false')
    assert.equal(buildChildEnv({ databasePath: 'x', datasetAutoload: true }).DATASET_AUTOLOAD, 'true')
  })

  it('requires either a script or an argv', () => {
    assert.throws(() => spawnIsolatedNode({}), /either script or args is required/)
  })
})
