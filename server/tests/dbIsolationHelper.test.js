import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The centralized isolation helper, tested against itself.
//
// NOTHING DB-REACHING IS IMPORTED STATICALLY HERE. testing/dbIsolation.js
// imports only node builtins and src/dbPath.js, which is pure - no config, no
// database, no filesystem. That is what makes a static import of the helper
// safe while a static import of repository.js would not be.
//
// Every path below is under the OS temp directory. The protected application
// database is named only as a STRING, for comparison; it is never opened,
// read, stat-ed or created.
// ---------------------------------------------------------------------------

import { createTemporaryDatabase, removeTemporaryRoot } from '../testing/dbIsolation.js'
import {
  PROTECTED_DB_PATH,
  isProtectedDbPath,
  isSameDbPath,
  normaliseDbPath,
} from '../src/dbPath.js'

const isolation = await createTemporaryDatabase({ label: 'helperselftest' })
const { db } = await isolation.openDatabase()

/** Temp directories this file makes by hand, outside the helper. */
const scratchDirs = []
const scratchDir = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-${name}-`))
  scratchDirs.push(dir)
  return dir
}

describe('dbIsolation: the temporary database', () => {
  it('lives under the OS temp directory, never in the repository', () => {
    assert.ok(isSameDbPath(path.dirname(isolation.dbPath), isolation.tempRoot))
    assert.equal(
      normaliseDbPath(isolation.dbPath).startsWith(normaliseDbPath(os.tmpdir())),
      true,
      'the database must be under os.tmpdir()',
    )
    assert.equal(path.basename(isolation.dbPath), 'helperselftest.db')
  })

  it('is unique per call: the root is an mkdtemp directory', () => {
    assert.match(path.basename(isolation.tempRoot), /^samadhan-helperselftest-.+/)
    assert.notEqual(path.basename(isolation.tempRoot), 'samadhan-helperselftest-')
  })

  it('DATABASE_PATH was established before config.js was evaluated', () => {
    assert.equal(process.env.DATABASE_PATH, isolation.dbPath)
    assert.ok(isSameDbPath(isolation.config.dbPath, isolation.dbPath))
  })

  it('is NOT the protected application database', () => {
    assert.equal(isProtectedDbPath(isolation.config.dbPath), false)
    assert.equal(isProtectedDbPath(isolation.dbPath), false)
  })

  it('the application opt-in is not active in this process', () => {
    assert.equal(process.env.SAMADHAN_ALLOW_APP_DB, undefined)
  })

  it('the handle really works and really is that file', () => {
    db.exec('CREATE TABLE IF NOT EXISTS helper_probe (id INTEGER PRIMARY KEY, note TEXT)')
    db.prepare('INSERT INTO helper_probe (note) VALUES (?)').run('written by the helper test')
    const row = db.prepare('SELECT note FROM helper_probe').get()
    assert.equal(row.note, 'written by the helper test')
    assert.equal(fs.existsSync(isolation.dbPath), true, 'the temporary database file exists')
  })
})

describe('dbIsolation: path comparison is equality, not prefix', () => {
  it('normalises relative paths, dot segments and separators', () => {
    const viaDots = path.join(path.dirname(PROTECTED_DB_PATH), '..', 'data', 'samadhan.db')
    assert.equal(isProtectedDbPath(viaDots), true)
    assert.equal(isProtectedDbPath(PROTECTED_DB_PATH.split(path.sep).join('/')), true)
  })

  it('handles Windows case-insensitivity only on Windows', () => {
    const upper = PROTECTED_DB_PATH.toUpperCase()
    assert.equal(isProtectedDbPath(upper), process.platform === 'win32')
  })

  it('a sibling sharing a textual prefix is NOT the protected database', () => {
    // The whole reason startsWith was rejected.
    assert.equal(isProtectedDbPath(`${PROTECTED_DB_PATH}.backup`), false)
    assert.equal(isProtectedDbPath(`${PROTECTED_DB_PATH}2`), false)
    assert.equal(
      isProtectedDbPath(path.join(path.dirname(PROTECTED_DB_PATH), 'samadhan.db.tmp')),
      false,
    )
  })
})

describe('dbIsolation: cleanup', () => {
  it('removes a .db together with its -wal and -shm sidecars', () => {
    const dir = scratchDir('sidecars')
    const base = path.join(dir, 'fixture.db')
    for (const suffix of ['', '-wal', '-shm']) fs.writeFileSync(`${base}${suffix}`, 'x')

    assert.equal(fs.existsSync(`${base}-wal`), true)
    assert.equal(fs.existsSync(`${base}-shm`), true)

    removeTemporaryRoot(dir)

    assert.equal(fs.existsSync(`${base}-wal`), false, 'the -wal sidecar must be removed')
    assert.equal(fs.existsSync(`${base}-shm`), false, 'the -shm sidecar must be removed')
    assert.equal(fs.existsSync(dir), false, 'the temporary root must be removed')
  })

  it('a cleanup failure is reported, not thrown, so it cannot mask a test failure', () => {
    // A path that cannot be removed because it is not a directory we own:
    // removeTemporaryRoot must swallow whatever rmSync does with it.
    assert.doesNotThrow(() => removeTemporaryRoot(path.join(os.tmpdir(), 'samadhan-does-not-exist')))
    assert.doesNotThrow(() => removeTemporaryRoot(undefined))
  })
})

describe('dbIsolation: refusing to proceed', () => {
  /** Temp roots the helper created for a given label, still on disk. */
  const leftBehind = (label) =>
    fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith(`samadhan-${label}-`))

  it('a second call in the same process is refused, because config is pinned', async () => {
    // config.js is evaluated once per process. A suite that called the helper
    // twice - or that let something import config.js first - would otherwise
    // run against a database it did not create.
    const before = leftBehind('secondcall')
    await assert.rejects(
      () => createTemporaryDatabase({ label: 'secondcall' }),
      /is not the temporary database/,
    )
    assert.deepEqual(
      leftBehind('secondcall').filter((entry) => !before.includes(entry)),
      [],
      'a failed setup must remove its temporary directory before throwing',
    )
  })

  it('an inherited application opt-in is removed, never honoured', async () => {
    process.env.SAMADHAN_ALLOW_APP_DB = '1'
    try {
      await assert.rejects(() => createTemporaryDatabase({ label: 'optinprobe' }))
    } finally {
      const stillSet = process.env.SAMADHAN_ALLOW_APP_DB
      delete process.env.SAMADHAN_ALLOW_APP_DB
      assert.equal(stillSet, undefined, 'the helper must strip the opt-in before doing anything')
    }
  })

  it('rejects a label that is not a simple slug', async () => {
    await assert.rejects(() => createTemporaryDatabase({ label: '../escape' }), /label must be/)
  })

  it('left no stray temporary directory behind', () => {
    assert.deepEqual(leftBehind('optinprobe'), [])
    assert.deepEqual(leftBehind('escape'), [])
  })
})

describe('dbIsolation: teardown contract', () => {
  it('cleanup is idempotent and removes the root', () => {
    // Last test in the file: the handle is not used after this point, and the
    // registered after() hook will call cleanup a third time harmlessly.
    for (const dir of scratchDirs) removeTemporaryRoot(dir)

    isolation.cleanup()
    assert.equal(fs.existsSync(isolation.tempRoot), false, 'the temporary root is gone')

    assert.doesNotThrow(() => isolation.cleanup(), 'a second cleanup must be a no-op')
    assert.equal(fs.existsSync(isolation.tempRoot), false)
  })
})
