import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// The isolation convention, enforced instead of documented.
//
// STATIC SOURCE ASSERTIONS. Nothing here imports an application module, opens
// a database, spawns a process or reads an environment variable. It reads test
// and source files as TEXT and asserts properties of the text, which is the
// same technique reviewQueueUi.test.js and agentRegistry.test.js already use.
//
// WHY. Phase 2 moved 30 suites onto one helper. A convention that lives only
// in review comments decays the first time someone copies an old preamble, and
// the failure mode - a suite quietly opening the application database - is the
// one this project has already paid for once.
//
// The protected database is referred to only as a path string. It is never
// opened, read, stat-ed or created.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const SRC_ROOT = path.join(SERVER_ROOT, 'src')
const TESTING_ROOT = path.join(SERVER_ROOT, 'testing')

const read = (file) => fs.readFileSync(file, 'utf8')

/** Source with block and line comments removed, so prose cannot match code. */
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

const testFiles = fs
  .readdirSync(HERE)
  .filter((name) => name.endsWith('.test.js'))
  .sort()

/** Every .js file under src/, as paths relative to src/. */
function sourceFiles(dir = SRC_ROOT, collected = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, collected)
    else if (entry.name.endsWith('.js')) collected.push(full)
  }
  return collected
}

/** Relative specifiers imported by a file, statically or dynamically. */
function importedSpecifiers(source) {
  const specifiers = []
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1])
  }
  return specifiers
}

/** Only static `import ... from '...'` / bare `import '...'` specifiers. */
function staticSpecifiers(source) {
  const specifiers = []
  // A static import statement starts a line; a dynamic import never does in
  // this codebase's style, and is excluded by requiring `import` + whitespace
  // rather than `import(`.
  for (const match of source.matchAll(/^\s*import\s[^(][^'"]*?from\s*['"]([^'"]+)['"]/gm)) {
    specifiers.push(match[1])
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    specifiers.push(match[1])
  }
  return specifiers
}

// ---------------------------------------------------------------------------
// Which application modules reach db.js? Computed, never hard-coded, so the
// rule cannot go stale when a new module imports the repository.
// ---------------------------------------------------------------------------

const DB_MODULE = path.join(SRC_ROOT, 'db.js')

const directDeps = new Map()
for (const file of sourceFiles()) {
  const deps = []
  for (const specifier of importedSpecifiers(read(file))) {
    if (!specifier.startsWith('.')) continue // node: builtins and packages
    deps.push(path.resolve(path.dirname(file), specifier))
  }
  directDeps.set(file, deps)
}

/** Transitive closure: modules whose import graph contains db.js. */
const dbReaching = new Set([DB_MODULE])
let grew = true
while (grew) {
  grew = false
  for (const [file, deps] of directDeps) {
    if (dbReaching.has(file)) continue
    if (deps.some((dep) => dbReaching.has(dep))) {
      dbReaching.add(file)
      grew = true
    }
  }
}

const relativeToServer = (file) => path.relative(SERVER_ROOT, file).replace(/\\/g, '/')

describe('architecture: the DB-reaching module set is correctly computed', () => {
  it('includes db.js, repository.js and everything built on them', () => {
    const names = [...dbReaching].map(relativeToServer).sort()
    for (const expected of [
      'src/db.js',
      'src/repository.js',
      'src/auth.js',
      'src/duplicatePolicy.js',
      'src/notifyPolicy.js',
      'src/seed.js',
      'src/index.js',
      'src/agents/pipeline.js',
      'src/routes/grievances.js',
      'src/routes/duplicates.js',
      'src/routes/auth.js',
      'src/routes/my.js',
    ]) {
      assert.ok(names.includes(expected), `${expected} must be known to reach db.js`)
    }
  })

  it('excludes the pure modules the injected-handle suites rely on', () => {
    // If any of these ever starts importing db.js this test fails LOUDLY,
    // which is the point: loader/master/historyQuery/auditLog pass their own
    // handle precisely because these take one as a parameter.
    for (const safe of [
      'src/dbPath.js',
      'src/config.js',
      'src/data/loader.js',
      'src/data/migrations.js',
      'src/data/lookupStore.js',
      'src/data/auditLog.js',
      'src/data/historyQuery.js',
      'src/routes/master.js',
      'src/policy/gate.js',
      'src/agents/triage.js',
      'src/llm.js',
    ]) {
      const full = path.join(SERVER_ROOT, safe)
      assert.ok(fs.existsSync(full), `${safe} should exist`)
      assert.ok(!dbReaching.has(full), `${safe} must NOT reach db.js`)
    }
  })
})

describe('architecture: no test statically imports a DB-reaching module', () => {
  it('every static import in every suite resolves outside the DB-reaching set', () => {
    const violations = []
    for (const name of testFiles) {
      const file = path.join(HERE, name)
      for (const specifier of staticSpecifiers(read(file))) {
        if (!specifier.startsWith('.')) continue
        const resolved = path.resolve(HERE, specifier)
        if (dbReaching.has(resolved)) {
          violations.push(`${name} statically imports ${relativeToServer(resolved)}`)
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      'ES module static imports are hoisted above every statement, so they would ' +
        'open a database before isolation could be established. Use ' +
        'createTemporaryDatabase() and then await import(...).',
    )
  })
})

describe('architecture: isolation goes through the central helper', () => {
  it('no suite imports src/db.js directly, statically or dynamically', () => {
    const offenders = testFiles.filter((name) => {
      const source = read(path.join(HERE, name))
      return importedSpecifiers(source).some(
        (specifier) =>
          specifier.startsWith('.') && path.resolve(HERE, specifier) === DB_MODULE,
      )
    })
    assert.deepEqual(
      offenders,
      [],
      'open the database with openDatabase() from createTemporaryDatabase() instead',
    )
  })

  it('no suite assigns DATABASE_PATH by hand', () => {
    const offenders = testFiles.filter((name) =>
      /process\.env\.DATABASE_PATH\s*=/.test(read(path.join(HERE, name))),
    )
    assert.deepEqual(
      offenders,
      [],
      'createTemporaryDatabase() sets DATABASE_PATH and then VERIFIES the resolved path',
    )
  })

  it('no suite re-implements the temp-root dance', () => {
    // mkdtemp is still legitimate for fixtures and probes; naming a database
    // file next to it is the pattern that belongs in the helper.
    const offenders = testFiles.filter((name) => {
      const source = read(path.join(HERE, name))
      return /mkdtempSync/.test(source) && /config\.dbPath\s*!==/.test(source)
    })
    assert.deepEqual(offenders, [], 'the hand-written isolation preamble has been centralised')
  })
})

describe('architecture: the application opt-in never leaks into tests', () => {
  // The two helper self-tests legitimately set it, to prove it is stripped.
  // Any OTHER file doing so is the exact mistake the Phase 1 guard exists to
  // prevent, so the allowlist is asserted to be exactly these two.
  const ALLOWED = ['childProcessHelper.test.js', 'dbIsolationHelper.test.js']

  it('only the helper self-tests mention setting it', () => {
    const setters = testFiles
      .filter((name) => /SAMADHAN_ALLOW_APP_DB\s*[:=]/.test(read(path.join(HERE, name))))
      .sort()
    assert.deepEqual(setters, ALLOWED)
  })

  it('those two assert that it is REMOVED, never honoured', () => {
    for (const name of ALLOWED) {
      const source = read(path.join(HERE, name))
      assert.match(
        source,
        /assert\.equal\([^)]*SAMADHAN_ALLOW_APP_DB[^)]*,\s*undefined/s,
        `${name} must assert the opt-in is stripped`,
      )
    }
  })

  it('the child-process helper strips it unconditionally, as the LAST step', () => {
    const source = read(path.join(TESTING_ROOT, 'childProcess.js'))
    const deleteAt = source.indexOf(`delete env[ALLOW_APP_DB_ENV]`)
    assert.notEqual(deleteAt, -1, 'the helper must delete the opt-in')
    const lastCallerWrite = Math.max(
      source.indexOf('for (const [name, value] of Object.entries(extraEnv))'),
      source.indexOf('for (const name of unsetEnv)'),
    )
    assert.ok(
      deleteAt > lastCallerWrite,
      'the opt-in must be removed after caller-supplied values, so none can reinstate it',
    )
  })
})

describe('architecture: helpers live outside the test directory', () => {
  it('node’s test discovery cannot mistake them for suites', () => {
    for (const helper of ['dbIsolation.js', 'childProcess.js']) {
      assert.ok(fs.existsSync(path.join(TESTING_ROOT, helper)), `testing/${helper} must exist`)
      assert.ok(
        !fs.existsSync(path.join(HERE, helper)),
        `${helper} must not live in tests/, where it could be collected as a suite`,
      )
    }
    assert.deepEqual(
      fs.readdirSync(TESTING_ROOT).filter((name) => name.endsWith('.test.js')),
      [],
      'testing/ holds helpers, not suites',
    )
  })
})

describe('architecture: the Phase 1 guard is still in front of every side effect', () => {
  const dbSource = read(DB_MODULE)

  it('refuses before mkdir and before DatabaseSync', () => {
    const guard = dbSource.indexOf('isProtectedDbPath(config.dbPath)')
    const mkdir = dbSource.indexOf('mkdirSync')
    const open = dbSource.indexOf('new DatabaseSync')

    assert.notEqual(guard, -1, 'the guard must exist')
    assert.notEqual(mkdir, -1)
    assert.notEqual(open, -1)
    assert.ok(guard < mkdir, 'the guard must run before the data directory is created')
    assert.ok(guard < open, 'the guard must run before the database is opened')
  })

  it('shares one path comparison with the test helper', () => {
    assert.match(dbSource, /from '\.\/dbPath\.js'/)
    assert.match(read(path.join(TESTING_ROOT, 'dbIsolation.js')), /from '\.\.\/src\/dbPath\.js'/)
    // The comparison itself must exist in exactly one place.
    assert.ok(
      !/toLowerCase\(\)/.test(stripComments(dbSource)),
      'db.js must not re-implement path normalisation; dbPath.js owns it',
    )
  })

  it('still requires the opt-in to be exactly "1"', () => {
    assert.match(dbSource, /process\.env\[ALLOW_APP_DB_ENV\]\s*!==\s*'1'/)
  })

  it('uses equality, never a prefix test, to identify the protected database', () => {
    const pathSource = read(path.join(SRC_ROOT, 'dbPath.js'))
    // Comments are stripped first: this module's own documentation explains
    // why startsWith was rejected, and matching that prose would fail the test
    // for the wrong reason.
    const code = stripComments(pathSource)
    assert.ok(!/startsWith/.test(code), 'a prefix test would match unrelated siblings')
    assert.match(code, /normaliseDbPath\(a\)\s*===\s*normaliseDbPath\(b\)/)
  })
})

// ===========================================================================
// Phase 3 - migration authorization
// ===========================================================================

describe('architecture: importing db.js has no side effect', () => {
  const dbSource = stripComments(read(DB_MODULE))

  it('opens nothing at module scope', () => {
    // `new DatabaseSync` must live INSIDE initializeDatabase, never at the top
    // level where an import would trigger it. That was the original fault.
    const init = dbSource.indexOf('export function initializeDatabase')
    const open = dbSource.indexOf('new DatabaseSync')
    assert.notEqual(init, -1, 'initializeDatabase must exist')
    assert.notEqual(open, -1)
    assert.ok(init < open, 'the database may only be opened inside initializeDatabase')
  })

  it('exports a mutable handle that starts as null', () => {
    assert.match(dbSource, /export let db = null/)
    assert.ok(
      !/export const db\s*=/.test(dbSource),
      'an eagerly constructed export would reintroduce the import-time side effect',
    )
  })

  it('runs no statement at module scope', () => {
    // Any unindented executable line is a module-scope side effect. Imports,
    // exports, declarations and block structure are allowed; calls are not.
    const offenders = dbSource
      .split('\n')
      .filter((line) => /^[a-z_$][\w$.]*\s*\(/i.test(line))
      .filter((line) => !/^(import|export)\b/.test(line))
    assert.deepEqual(offenders, [], 'db.js must do nothing until initializeDatabase is called')
  })

  it('migrates only through the transaction-aware body, never the public entry point', () => {
    assert.match(dbSource, /applyPhase1MigrationBody\(/)
    assert.ok(
      !/[^a-zA-Z]applyPhase1Migration\(/.test(dbSource),
      'db.js must not call the self-transacting entry point; it holds its own transaction',
    )
  })

  it('takes the write lock before reading the version, and commits atomically', () => {
    const begin = dbSource.indexOf('BEGIN IMMEDIATE')
    const readVersion = dbSource.indexOf('readSchemaVersion(handle)')
    const writeVersion = dbSource.indexOf('writeSchemaVersion(handle')
    // The FIRST commit after the marker is written. An earlier commit exists
    // for the already-current case, which writes no marker.
    const commit = dbSource.indexOf("handle.exec('COMMIT')", writeVersion)

    assert.notEqual(begin, -1, 'BEGIN IMMEDIATE is what makes two processes safe')
    assert.ok(begin < readVersion, 'reading the version before the lock would be a race')
    assert.ok(readVersion < writeVersion)
    assert.notEqual(commit, -1, 'the version marker must be followed by a commit')
    assert.ok(writeVersion < commit, 'the version marker must commit with the schema')
    assert.match(dbSource, /busy_timeout/, 'a waiting process must wait, not fail immediately')
  })

  it('arms the busy timeout BEFORE any other pragma', () => {
    // Switching into WAL writes the header and needs a lock of its own. With
    // the timeout armed afterwards, that one statement has no timeout at all,
    // and a second process starting against a fresh file fails outright.
    const busy = dbSource.indexOf('busy_timeout')
    const wal = dbSource.indexOf('journal_mode = WAL')
    const foreignKeys = dbSource.indexOf('foreign_keys = ON')
    const begin = dbSource.indexOf('BEGIN IMMEDIATE')

    assert.ok(busy < wal, 'busy_timeout must be set before journal_mode')
    assert.ok(busy < foreignKeys, 'busy_timeout must be set before foreign_keys')
    assert.ok(wal < begin, 'WAL must be configured outside the transaction')
    assert.ok(foreignKeys < begin, 'foreign keys must be configured before the transaction')
  })

  it('delegates the authorization decision and tells it what the target is', () => {
    assert.match(dbSource, /isMigrationAuthorized\(\{\s*targetIsProtected,\s*capability\s*\}\)/)
    assert.match(dbSource, /isProtectedDbPath\(config\.dbPath\)/)
  })

  it('the refusal message no longer overstates what did not happen', () => {
    assert.match(dbSource, /No schema was created or modified/)
    assert.ok(
      !/Nothing was created, opened for writing or modified/.test(dbSource),
      'SQLite creates an empty file when a connection is opened; the message must say so',
    )
  })
})

describe('architecture: who may authorize a migration', () => {
  const CAPABILITY_MODULE = 'migrationCapability.js'

  /** Files under a root that mention a factory, excluding its own module. */
  const mentions = (root, factory, files) =>
    files
      .filter((file) => path.basename(file) !== CAPABILITY_MODULE)
      .filter((file) => new RegExp(`\\b${factory}\\b`).test(read(file)))
      .map((file) => path.basename(file))
      .sort()

  const srcFileList = sourceFiles()
  const testingFileList = fs
    .readdirSync(TESTING_ROOT)
    .map((name) => path.join(TESTING_ROOT, name))
  const testFileList = testFiles.map((name) => path.join(HERE, name))

  it('production authority is minted only by the migration command', () => {
    assert.deepEqual(mentions(SRC_ROOT, 'createProductionMigrationCapability', srcFileList), [
      'migrate.js',
    ])
    assert.deepEqual(
      mentions(TESTING_ROOT, 'createProductionMigrationCapability', testingFileList),
      [],
      'no test helper may mint production authority',
    )
  })

  it('test authority is minted only by the isolation helper', () => {
    assert.deepEqual(
      mentions(TESTING_ROOT, 'createTestMigrationCapability', testingFileList),
      ['dbIsolation.js'],
    )
    assert.deepEqual(
      mentions(SRC_ROOT, 'createTestMigrationCapability', srcFileList),
      [],
      'no application module may mint test authority',
    )
  })

  it('only the suites that test the mechanism name a capability factory', () => {
    // Everything else must obtain its database through createTemporaryDatabase,
    // which scopes the capability to its own disposable file.
    const named = testFileList
      // This file names them in the rules above; excluding it keeps the rule
      // about suites that USE a capability, not about the one enforcing it.
      .filter((file) => path.basename(file) !== 'testArchitecture.test.js')
      .filter((file) => /create(Production|Test)MigrationCapability/.test(read(file)))
      .map((file) => path.basename(file))
      .sort()
    assert.deepEqual(named, ['migrationAuthorization.test.js', 'migrationHardening.test.js'])
  })

  it('ordinary startup carries no migration authority at all', () => {
    const bootSource = read(path.join(SRC_ROOT, 'boot.js'))
    assert.match(bootSource, /initializeDatabase\(\)/, 'boot must initialize explicitly')
    assert.ok(
      !/MigrationCapability/.test(bootSource),
      'starting the server must never be able to change the schema',
    )
    assert.ok(!/MigrationCapability/.test(read(path.join(SRC_ROOT, 'index.js'))))
  })

  it('the capability is validated by identity, not by shape', () => {
    const source = stripComments(read(path.join(SRC_ROOT, CAPABILITY_MODULE)))
    assert.match(source, /new WeakSet\(\)/)
    assert.match(source, /issued\.has\(value\)/)
    assert.ok(
      !/origin\s*===/.test(source),
      'comparing a property would let a look-alike object through',
    )
  })

  it('no capability is ever read from the environment', () => {
    const source = read(path.join(SRC_ROOT, CAPABILITY_MODULE))
    assert.ok(
      !/process\.env/.test(source),
      'an environment variable is inherited by children; a token is not',
    )
  })
})
