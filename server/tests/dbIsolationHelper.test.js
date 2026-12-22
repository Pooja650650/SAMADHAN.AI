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

import {
  TEST_NODE_ENV,
  createTemporaryDatabase,
  findLiveCredential,
  removeTemporaryRoot,
} from '../testing/dbIsolation.js'
import { SERVER_ROOT, spawnIsolatedNode } from '../testing/childProcess.js'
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

// ---------------------------------------------------------------------------
// A-4: an ad-hoc script cannot load real credentials
//
// The hazard these pin: config.js reads server/.env unless it can tell it is
// under a test, and `node scratch.mjs` gives it no way to tell. Reaching for
// this helper - the project's own recommended way to get a disposable
// database - used to isolate the DATABASE and leave the PROCESS holding
// whatever .env contained.
//
// NOTHING HERE READS server/.env, AND NOTHING HERE PRINTS A CREDENTIAL. The
// child below is given an obviously-synthetic key through its environment and
// asserts only that it was CLEARED. The "before" state is demonstrated by
// NODE_ENV, not by loading the real file: the child reports NODE_ENV as it
// found it (absent - a genuinely ad-hoc process) and as the helper left it.
// configTestIsolation.test.js already proves the rest of the chain, that
// NODE_ENV === 'test' means .env is not read.
// ---------------------------------------------------------------------------

describe('dbIsolation: A-4 credential isolation', () => {
  it('this process was forced into test context by the helper', () => {
    assert.equal(process.env.NODE_ENV, TEST_NODE_ENV)
  })

  it('and therefore carries no model or embedding credential', () => {
    assert.equal(isolation.config.llm.apiKey, '')
    assert.equal(isolation.config.embedding.apiKey, '')
    assert.equal(findLiveCredential(isolation.config), null)
  })

  it('NODE_ENV is set BEFORE config.js is imported, which is the whole point', () => {
    // Ordering, not presence. Setting it afterwards would be decoration:
    // config.js is evaluated at import and never re-reads the variable.
    const source = fs.readFileSync(path.join(SERVER_ROOT, 'testing', 'dbIsolation.js'), 'utf8')

    const assignment = source.indexOf('process.env.NODE_ENV = TEST_NODE_ENV')
    const configImport = source.indexOf("await import('../src/config.js')")

    assert.notEqual(assignment, -1, 'the helper must force NODE_ENV')
    assert.notEqual(configImport, -1, 'the helper must still pin config.js')
    assert.ok(
      assignment < configImport,
      'NODE_ENV must be set before config.js is evaluated, or it does nothing at all',
    )

    // And it must come after the caller-supplied env, so it cannot be overridden.
    const callerEnv = source.indexOf('for (const [name, value] of Object.entries(env))')
    assert.ok(callerEnv < assignment, 'a caller must not be able to override test context')
  })

  // Every value below is obviously synthetic and placed by this test. Nothing
  // is read from server/.env, and no assertion ever compares a value - only
  // the FIELD NAMES the guard reports.
  const LLM_KEY = 'sk-proj-obviously-synthetic-llm'
  const EMBEDDING_KEY = 'sk-emb-obviously-synthetic-embedding'

  it('LLM-ONLY: reports llm.apiKey', () => {
    assert.equal(
      findLiveCredential({ llm: { apiKey: LLM_KEY }, embedding: { apiKey: '' } }),
      'llm.apiKey',
    )
    // And with the embedding block absent entirely.
    assert.equal(findLiveCredential({ llm: { apiKey: LLM_KEY } }), 'llm.apiKey')
  })

  it('EMBEDDING-ONLY: reports embedding.apiKey', () => {
    // The case the first version of this guard missed. config.js calls it the
    // worse hazard: an embedding call sends the query text to the provider.
    assert.equal(
      findLiveCredential({ llm: { apiKey: '' }, embedding: { apiKey: EMBEDDING_KEY } }),
      'embedding.apiKey',
    )
    assert.equal(findLiveCredential({ embedding: { apiKey: EMBEDDING_KEY } }), 'embedding.apiKey')
  })

  it('BOTH: reports both fields, in a fixed order', () => {
    assert.equal(
      findLiveCredential({ llm: { apiKey: LLM_KEY }, embedding: { apiKey: EMBEDDING_KEY } }),
      'llm.apiKey, embedding.apiKey',
    )
  })

  it('EMPTY or MISSING: reports nothing', () => {
    const clean = [
      { llm: { apiKey: '' }, embedding: { apiKey: '' } },
      { llm: { apiKey: '' } },
      { embedding: { apiKey: '' } },
      { llm: {}, embedding: {} },
      { llm: {} },
      {},
    ]
    for (const config of clean) {
      assert.equal(findLiveCredential(config), null, JSON.stringify(config))
    }
    for (const junk of [null, undefined, 'x', 7, [], true]) {
      assert.equal(findLiveCredential(junk), null, String(junk))
    }
  })

  it('a non-string is not a credential, and does not throw', () => {
    assert.equal(findLiveCredential({ llm: { apiKey: 12345 } }), null)
    assert.equal(findLiveCredential({ embedding: { apiKey: 12345 } }), null)
    assert.equal(findLiveCredential({ llm: { apiKey: {} }, embedding: { apiKey: [] } }), null)
  })

  it('the report NEVER contains a credential value, under any combination', () => {
    // The property that matters most: whatever it returns is field names only.
    const combinations = [
      { llm: { apiKey: LLM_KEY } },
      { embedding: { apiKey: EMBEDDING_KEY } },
      { llm: { apiKey: LLM_KEY }, embedding: { apiKey: EMBEDDING_KEY } },
    ]
    for (const config of combinations) {
      const reported = String(findLiveCredential(config))
      assert.ok(!reported.includes(LLM_KEY), reported)
      assert.ok(!reported.includes(EMBEDDING_KEY), reported)
      assert.ok(!reported.includes('sk-'), reported)
      assert.match(reported, /^(llm\.apiKey|embedding\.apiKey)(, (llm|embedding)\.apiKey)?$/)
    }
  })

  it('REGRESSION: an ad-hoc `node script.mjs` using the helper gets a cleared key', () => {
    // A genuinely production-shaped child: every test marker stripped, no
    // --test flag, and a synthetic credential in its environment.
    const script = `
      const before = process.env.NODE_ENV ?? null
      const keyBefore = process.env.LLM_API_KEY ?? null
      const embeddingBefore = process.env.EMBEDDING_API_KEY ?? null
      const { createTemporaryDatabase, findLiveCredential } =
        await import('./testing/dbIsolation.js')
      const { config, cleanup } = await createTemporaryDatabase({ label: 'adhocprobe' })
      console.log(JSON.stringify({
        before,
        keyWasPresent: keyBefore !== null,
        embeddingKeyWasPresent: embeddingBefore !== null,
        after: process.env.NODE_ENV ?? null,
        apiKey: config.llm.apiKey,
        embeddingApiKey: config.embedding.apiKey,
        offenders: findLiveCredential(config),
        dbUnderTmp: config.dbPath.includes('adhocprobe'),
      }))
      cleanup()
    `
    const result = spawnIsolatedNode({
      script,
      label: 'adhoccred',
      stripTestMarkers: true,
      env: {
        LLM_API_KEY: 'sk-proj-obviously-synthetic-not-a-real-key',
        EMBEDDING_API_KEY: 'sk-emb-obviously-synthetic-not-a-real-key',
      },
    })

    assert.equal(result.status, 0, `child failed: ${result.stderr}`)
    const out = JSON.parse(result.stdout)

    assert.equal(out.before, null, 'the child must genuinely NOT be in test context to start with')
    assert.equal(out.keyWasPresent, true, 'the child must really have been given a model key')
    assert.equal(out.embeddingKeyWasPresent, true, 'and really have been given an embedding key')
    assert.equal(out.after, TEST_NODE_ENV, 'the helper must force test context')
    assert.equal(out.apiKey, '', 'the model credential must not survive into config')
    assert.equal(out.embeddingApiKey, '', 'nor the embedding credential')
    assert.equal(out.offenders, null, 'and the guard must agree the process is clean')
    assert.equal(out.dbUnderTmp, true, 'the database isolation must still work')
  })

  it('REGRESSION: without the helper the same child is NOT in test context', () => {
    // The control. It proves the previous test is not passing because the
    // child was somehow already isolated. It deliberately does NOT import
    // config.js, so server/.env is never read by this suite.
    const script = `
      console.log(JSON.stringify({
        nodeEnv: process.env.NODE_ENV ?? null,
        testContext: process.env.NODE_TEST_CONTEXT ?? null,
        testFlag: process.execArgv.some((a) => a === '--test' || a.startsWith('--test-')),
      }))
    `
    const result = spawnIsolatedNode({ script, label: 'adhocctl', stripTestMarkers: true })
    assert.equal(result.status, 0, result.stderr)
    const out = JSON.parse(result.stdout)
    assert.equal(out.nodeEnv, null)
    assert.equal(out.testContext, null)
    assert.equal(out.testFlag, false, 'no --test flag: config.js would take its production branch')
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
