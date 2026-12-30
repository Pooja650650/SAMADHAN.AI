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
  // A file may NAME the opt-in only to prove something about how it is
  // constrained. Any other file doing so is the exact mistake the Phase 1
  // guard exists to prevent.
  //
  // Each entry carries the claim that file must actually make, so being on the
  // list is not a free pass: an allowlisted file that stops proving its point
  // fails the second test below.
  const ALLOWED = Object.freeze({
    // Prove the child helper strips an inherited opt-in.
    'childProcessHelper.test.js': /assert\.equal\([^)]*SAMADHAN_ALLOW_APP_DB[^)]*,\s*undefined/s,
    // Prove the isolation helper strips it from the test process.
    'dbIsolationHelper.test.js': /assert\.equal\([^)]*SAMADHAN_ALLOW_APP_DB[^)]*,\s*undefined/s,
    // Names it only inside source-matching patterns, to prove the ingestion
    // command sets it under --force and nowhere else. It never assigns one.
    'kbIngestCli.test.js': /exactly one assignment, and it is the guarded one/,
    // The same claim for the embedding backfill command, which additionally
    // proves the opt-in is set only AFTER every argument has been validated
    // and BEFORE the first database import.
    'kbEmbedCli.test.js': /exactly one assignment, and it is the guarded one/,
  })

  const ALLOWED_NAMES = Object.freeze(Object.keys(ALLOWED).sort())

  it('only the allowlisted suites mention setting it', () => {
    const setters = testFiles
      .filter((name) => /SAMADHAN_ALLOW_APP_DB\s*[:=]/.test(read(path.join(HERE, name))))
      .sort()
    assert.deepEqual(setters, ALLOWED_NAMES)
  })

  it('each of them proves the specific claim that earned it a place', () => {
    for (const [name, required] of Object.entries(ALLOWED)) {
      assert.match(read(path.join(HERE, name)), required, `${name} no longer proves its claim`)
    }
  })

  it('no allowlisted suite actually assigns the opt-in to a live process', () => {
    // The helper self-tests assign it deliberately, to prove it is stripped
    // again; the two COMMAND suites must not assign it at all.
    for (const name of ['kbIngestCli.test.js', 'kbEmbedCli.test.js']) {
      assert.ok(
        !/process\.env\.SAMADHAN_ALLOW_APP_DB\s*=/.test(read(path.join(HERE, name))),
        `${name} must only match on source text, never set the opt-in`,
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
    //
    // The allowlist is exact, so a NEW file minting a capability fails this
    // test and has to justify itself here. Each entry needs a reason:
    //
    //   migrationAuthorization  tests the authorization mechanism itself
    //   migrationHardening      tests its corrective hardening
    //   knowledgeBaseSchema     needs a child process at a known schema
    //                           version to prove the 1 -> 2 upgrade path
    //   kbIngestCli             needs an already-migrated temporary database
    //                           to ingest into, and asserts that the ingestion
    //                           command itself carries NO capability
    //   kbEmbedCli              needs an already-migrated temporary database
    //                           to backfill into, and asserts that the
    //                           embedding command itself carries NO capability
    const ALLOWED = [
      'kbEmbedCli.test.js',
      'kbIngestCli.test.js',
      'knowledgeBaseSchema.test.js',
      'migrationAuthorization.test.js',
      'migrationHardening.test.js',
    ]

    const named = testFileList
      // This file names them in the rules above; excluding it keeps the rule
      // about suites that USE a capability, not about the one enforcing it.
      .filter((file) => path.basename(file) !== 'testArchitecture.test.js')
      .filter((file) => /create(Production|Test)MigrationCapability/.test(read(file)))
      .map((file) => path.basename(file))
      .sort()
    assert.deepEqual(named, ALLOWED)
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

// ---------------------------------------------------------------------------
// RV-7: the knowledge base is split into tiers, and Tier B is officer-only.
//
// These rules exist because the leak they prevent is a FUTURE one. There is no
// retrieval surface yet; the point is that building one has to pass through
// here first.
// ---------------------------------------------------------------------------

describe('architecture: Tier B never escapes through a query or a route', () => {
  const KB_MODULE = path.join(SRC_ROOT, 'data', 'knowledgeBase.js')

  /**
   * Every string literal in a source file, comments removed first so that
   * prose about SQL is never mistaken for SQL.
   */
  const stringLiterals = (source) => [
    ...stripComments(source)
      .matchAll(/`[^`]*`|'[^'\n]*'|"[^"\n]*"/g),
  ].map((match) => match[0])

  /** Literals that read from a knowledge-base table. */
  const kbQueries = () => {
    const found = []
    for (const file of sourceFiles()) {
      for (const literal of stringLiterals(read(file))) {
        if (/FROM\s+kb_(documents|chunks)/i.test(literal)) {
          found.push({ file: relativeToServer(file), literal })
        }
      }
    }
    return found
  }

  it('there are knowledge-base queries to check', () => {
    // Guards against the rule below passing vacuously if the tables are
    // renamed or the queries are built some other way.
    assert.ok(kbQueries().length >= 5, 'the rule must have something to assert about')
  })

  it('every knowledge-base read constrains tier, or names ONE document', () => {
    // The two legitimate shapes:
    //
    //   a SEARCH - the caller supplies the filter - must constrain `tier` in
    //   the SAME statement, so Tier B text is never loaded into the process
    //   and filtered afterwards in JavaScript;
    //
    //   a BY-IDENTIFIER read - "the chunks of document 7" - is not retrieval.
    //   The caller already holds the identifier and was authorised upstream.
    const offenders = kbQueries()
      .filter(({ literal }) => !/\btier\b/i.test(literal))
      .filter(({ literal }) => !/\b(document_id|id)\s*=\s*\?/i.test(literal))
      .map(({ file, literal }) => `${file}: ${literal.replace(/\s+/g, ' ').slice(0, 90)}`)

    assert.deepEqual(
      offenders,
      [],
      'an unconstrained knowledge-base read can return Tier B rows to a citizen-facing caller',
    )
  })

  // -------------------------------------------------------------------------
  // SUCCESSOR TO "no route touches the knowledge base yet" (Phase 4.4).
  //
  // The original rule existed so that adding a retrieval endpoint would FAIL a
  // test and force whoever added it to read the tier contract first. Phase 4.4
  // added one, that rule fired as designed, and it is replaced here rather
  // than deleted - by a STRICTER one.
  //
  // The old rule said "no route may reach the knowledge base". The new rule
  // says "a route may reach it through exactly one module, which owns the tier
  // decision". That is narrower in the direction that matters: there is now
  // precisely one file where tier binding, department scoping, current-version
  // filtering and citation construction can be got wrong, and the rules below
  // pin what that file may do.
  // -------------------------------------------------------------------------

  /** The single module permitted to query the knowledge base for a caller. */
  const RETRIEVAL_SERVICE = path.join(SRC_ROOT, 'data', 'rag.js')

  /**
   * Knowledge-base modules a route must NOT reach around the service for.
   *
   * kbEmbed is listed for a stronger reason than the others: it WRITES. A
   * route importing it could start a backfill - a long, provider-contacting,
   * database-writing operation - from an HTTP request.
   */
  const KB_MODULE_PATTERN =
    /data[/\\](knowledgeBase|kbRetrieval|kbIngest|kbEmbed|embeddingProvider)\.js$/

  it('a route reaches the knowledge base ONLY through data/rag.js', () => {
    const offenders = []

    for (const file of sourceFiles()) {
      const relative = relativeToServer(file)
      if (!relative.startsWith('src/routes/')) continue

      const source = stripComments(read(file))

      // Naming a table means this route would be building its own query, and
      // therefore owning a tier decision the service exists to own.
      if (/kb_(documents|chunks)/.test(source)) {
        offenders.push(`${relative}: names a knowledge-base table directly`)
      }

      for (const specifier of importedSpecifiers(source)) {
        if (!specifier.startsWith('.')) continue
        const resolved = path.resolve(path.dirname(file), specifier)
        if (KB_MODULE_PATTERN.test(resolved)) {
          offenders.push(`${relative}: imports ${relativeToServer(resolved)} directly`)
        }
      }
    }

    assert.deepEqual(
      offenders,
      [],
      'a route must go through src/data/rag.js, which binds the tier in SQL before ranking',
    )
  })

  it('the rule is not vacuous: a retrieval route exists and uses the service', () => {
    // Without this, deleting the route would make the rule above pass for the
    // wrong reason and nobody would notice the surface had gone.
    const route = path.join(SRC_ROOT, 'routes', 'knowledge.js')
    assert.ok(fs.existsSync(route), 'the knowledge retrieval route must exist')
    assert.ok(fs.existsSync(RETRIEVAL_SERVICE), 'the retrieval service must exist')
    assert.match(
      read(route),
      /from '\.\.\/data\/rag\.js'/,
      'the route must obtain retrieval from the service',
    )
  })

  it('the retrieval route never takes a department from the request', () => {
    // Department is what scopes officer-only knowledge. Reading it from a body
    // would let a caller nominate which department they would like to be.
    const source = stripComments(read(path.join(SRC_ROOT, 'routes', 'knowledge.js')))
    assert.match(source, /getUserDepartmentId\(req\.user\.id\)/, 'it must be read from the session')
    assert.ok(
      !/body\.departmentId|body\['departmentId'\]|req\.query\.departmentId/.test(source),
      'a department must never be read from a request body or query string',
    )
  })

  it('retrieval sits OUTSIDE the policy gate and writes nothing', () => {
    const source = stripComments(read(RETRIEVAL_SERVICE))

    // Retrieval takes no action, so "may this action proceed?" does not apply.
    // Recording an ALLOW for a search would create an authorisation record a
    // later reader could mistake for permission to act on what was found.
    assert.ok(
      !/policy\/(gate|rules)\.js/.test(source),
      'retrieval must not consult the policy gate',
    )
    assert.ok(
      !/from '\.\.\/repository\.js'/.test(source),
      'retrieval must not reach the grievance write paths',
    )
    // No statement that could change anything, in any casing.
    for (const write of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i]) {
      assert.ok(!write.test(source), `the retrieval service must contain no ${write}`)
    }
  })

  it('the tier reaches SQL as a scalar, never as a caller-supplied list', () => {
    const retrieval = stripComments(read(path.join(SRC_ROOT, 'data', 'kbRetrieval.js')))
    // `tier = ?` binds exactly one value. `tier IN (...)` would let a caller
    // widen one search to cover both tiers, which is the single failure this
    // whole separation exists to prevent.
    assert.match(retrieval, /c\.tier = \?/, 'the tier must be bound as one scalar')
    assert.ok(
      !/tier\s+IN\s*\(/i.test(retrieval),
      'a tier list would let one search span both tiers',
    )
  })

  it('the embedding provider cannot read the knowledge base', () => {
    // It takes a string and returns a vector. Keeping it unable to read a
    // chunk is what makes "Tier B never leaves this machine" enforceable:
    // it cannot fetch Tier B text even if a caller asked it to.
    const provider = path.join(SRC_ROOT, 'data', 'embeddingProvider.js')
    const source = stripComments(read(provider))
    assert.ok(!/kb_(documents|chunks)/.test(source), 'the provider must name no KB table')
    assert.ok(!/db\.js/.test(source), 'the provider must not import a database module')
    assert.ok(
      !dbReaching.has(provider),
      'the embedding provider must never reach db.js',
    )
  })

  it('the tier contract is written down where the queries are', () => {
    // A comment is weak enforcement on its own, which is why the rules above
    // exist; but it is what tells the next author WHY they failed one.
    const source = read(KB_MODULE)
    assert.match(source, /THE TIER CONTRACT FOR RETRIEVAL/, 'the contract must stay in the module')
    assert.match(source, /must constrain `tier` IN SQL/)
    assert.match(source, /citizen-facing projections must filter by tier/)
  })

  // -------------------------------------------------------------------------
  // Phase 4.6: the narrow append-only exception, enforced rather than trusted.
  // -------------------------------------------------------------------------

  it('ONLY the backfill module updates kb_chunks, and only three columns', () => {
    const offenders = []

    for (const file of sourceFiles()) {
      const relative = relativeToServer(file)
      const source = stripComments(read(file))

      for (const match of source.matchAll(/UPDATE\s+kb_chunks\b[\s\S]*?(?=`|'|")/gi)) {
        const statement = match[0]
        if (relative !== 'src/data/kbEmbed.js') {
          offenders.push(`${relative}: updates kb_chunks`)
          continue
        }
        // Inside kbEmbed, the SET list may name ONLY the three embedding
        // columns. Anything that identifies or locates a chunk stays immutable.
        const assigned = [...statement.matchAll(/(\w+)\s*=\s*\?/g)]
          .map((m) => m[1])
          .filter((name) => name !== 'id')
        for (const column of assigned) {
          if (!['embedding', 'embedding_model', 'embedding_dim'].includes(column)) {
            offenders.push(`src/data/kbEmbed.js: updates forbidden column "${column}"`)
          }
        }
      }

      // No module may DELETE from either knowledge-base table, ever.
      if (/DELETE\s+FROM\s+kb_(documents|chunks)/i.test(source)) {
        offenders.push(`${relative}: deletes from a knowledge-base table`)
      }
      // Only ingestion inserts chunks; the backfill must never behave like one.
      if (relative === 'src/data/kbEmbed.js' && /INSERT\s+INTO\s+kb_/i.test(source)) {
        offenders.push('src/data/kbEmbed.js: must never insert into a knowledge-base table')
      }
    }

    assert.deepEqual(
      offenders,
      [],
      'kb_chunks is append-only apart from the three embedding columns, which only ' +
        'data/kbEmbed.js may write - see the doctrine note in data/knowledgeBase.js',
    )
  })

  it('the backfill never overwrites an embedding that already exists', () => {
    // The NULL guard must be in the WRITE, not only in the read: between the
    // select and the update another process may have embedded the row.
    const source = stripComments(read(path.join(SRC_ROOT, 'data', 'kbEmbed.js')))
    assert.match(
      source,
      /UPDATE\s+kb_chunks[\s\S]*?WHERE\s+id\s*=\s*\?\s+AND\s+embedding\s+IS\s+NULL/i,
      'the UPDATE must carry its own embedding IS NULL predicate',
    )
  })

  it('the narrow exception is written down where the schema is', () => {
    const source = read(path.join(SRC_ROOT, 'data', 'knowledgeBase.js'))
    assert.match(source, /THE ONE NARROW EXCEPTION: THE THREE EMBEDDING COLUMNS/)
    assert.match(source, /never writes text, tier, ordinal, document_id/)
    assert.match(source, /AN EXISTING EMBEDDING IS NEVER OVERWRITTEN/)
  })

  it('ingestion never reads citizen-written complaint text', () => {
    // Tier B is built from resolution_text alone. complaint_text is written by
    // the citizen and must not become officer-searchable knowledge.
    const source = stripComments(read(path.join(SRC_ROOT, 'data', 'kbIngest.js')))
    assert.ok(
      !/complaint_text/.test(source),
      'kbIngest must not name complaint_text anywhere, not even in a projection',
    )
    assert.match(source, /resolution_text/, 'and it does read the resolution')
  })
})

// ===========================================================================
// M0-T4: the limiter is in front of everything it is supposed to be
//
// rateLimit.test.js proves the limiter BEHAVES. It cannot prove that index.js
// actually mounts it, because index.js calls app.listen() at module scope and
// no test may import it. Express matches layers in registration ORDER, so
// mounting is entirely a question of where these lines sit relative to each
// other - which is a property of the source, and is checked here.
// ===========================================================================

describe('architecture: throttling is mounted in front of every router', () => {
  const INDEX = path.join(SRC_ROOT, 'index.js')

  /** Index of a snippet in index.js, asserted to exist. */
  const at = (source, needle) => {
    const i = source.indexOf(needle)
    assert.notEqual(i, -1, `index.js must contain: ${needle}`)
    return i
  }

  it('security headers are applied before any route, health included', () => {
    const source = read(INDEX)
    assert.ok(
      at(source, 'app.use(securityHeaders)') < at(source, "app.get('/api/health'"),
      'a header that is only sometimes present is a header nobody can rely on',
    )
  })

  it('the global limiter is mounted AFTER health, so a probe cannot exhaust it', () => {
    const source = read(INDEX)
    assert.ok(
      at(source, "app.get('/api/health'") < at(source, "app.use('/api', globalLimiter)"),
      'health must be reached before the limiter layer, or a monitor spends the budget',
    )
  })

  it('EVERY authenticated router is mounted after the global limiter', () => {
    const source = read(INDEX)
    const limiter = at(source, "app.use('/api', globalLimiter)")

    // Read the mounts out of the source rather than listing them here, so a
    // router added later is covered without anyone remembering to add it.
    const mounts = [...source.matchAll(/app\.use\('(\/api\/[a-z]+)',\s*require/g)]
    assert.ok(mounts.length >= 8, `expected the authenticated mounts, found ${mounts.length}`)

    const early = mounts.filter((m) => m.index < limiter).map((m) => m[1])
    assert.deepEqual(early, [], `these routers are mounted before the limiter: ${early.join(', ')}`)
  })

  it('the three credential routes carry the strict bucket', () => {
    const source = read(INDEX)
    for (const route of ['/api/auth/login', '/api/auth/register', '/api/auth/password']) {
      assert.match(
        source,
        new RegExp(`app\\.use\\('${route}',\\s*credentialLimiter\\)`),
        `${route} must be covered by the credential bucket`,
      )
    }
  })

  it('the credential bucket is NOT applied to the whole /api/auth mount', () => {
    // A tight bucket over the whole mount would throttle GET /api/auth/me,
    // which the frontend calls on every page load, and the symptom would be
    // users being logged out rather than an attack being stopped.
    const source = read(INDEX)
    assert.ok(
      !/app\.use\('\/api\/auth',\s*credentialLimiter\)/.test(source),
      'the strict bucket must cover the password-accepting routes only',
    )
  })

  it('the agent-pipeline and chat routes carry the expensive bucket', () => {
    const source = read(INDEX)
    assert.match(source, /app\.post\('\/api\/my\/grievances',\s*expensiveLimiter\)/)
    assert.match(source, /app\.use\('\/api\/chat',\s*expensiveLimiter\)/)
  })

  it('the limiter reads no request header, in any source file', () => {
    // The whole guarantee: a bucket chosen by an attacker-controlled header is
    // worse than no limiter, because it looks like protection.
    const source = stripComments(read(path.join(SRC_ROOT, 'rateLimit.js')))
    for (const header of ['x-forwarded-for', 'x-real-ip', 'forwarded', 'req.headers']) {
      assert.ok(!source.includes(header), `rateLimit.js must not read ${header}`)
    }
  })

  it('throttling added no runtime dependency', () => {
    // THE WHOLE LIST, DELIBERATELY. A subset check would let an unreviewed
    // package in silently; asserting the exact set forces every addition to be
    // argued for here.
    //
    // socket.io is listed because the real-time notification feature brought
    // it, NOT the rate limiter - and that is still what this test proves:
    // throttling is implemented with what was already present.
    const manifest = JSON.parse(read(path.join(SERVER_ROOT, 'package.json')))
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
      'cors',
      'csv-parse',
      'dotenv',
      'express',
      'nodemailer',
      'socket.io',
    ])
  })
})

// ===========================================================================
// A-2: the decision rationale has exactly ONE derivation point
//
// WHY THIS RULE EXISTS. The acceptance audit of M0-T1 showed that the
// observability allowlist validates attributes INDEPENDENTLY: it accepts
// `ruleId` and it accepts `decisionRationale`, and it has no way to notice
// that a hand-built span paired G8 with the rationale for P1. A rationale
// that contradicts the rule beside it is worse than no rationale at all,
// because a reader has no reason to distrust it.
//
// The allowlist cannot close that, and should not try - cross-field
// consistency is not what an allowlist is for. What closes it is that the
// value has a single producer: decisionAttributes() in
// observability/decisionEvents.js derives the rationale FROM the rule id, so
// the two cannot disagree. This rule keeps that true by forbidding the
// pipeline from naming the attribute itself.
// ===========================================================================

describe('architecture: decisionRationale is derived, never hand-built', () => {
  const PIPELINE = path.join(SRC_ROOT, 'agents', 'pipeline.js')

  it('pipeline.js does not name decisionRationale anywhere', () => {
    // Comments stripped first: prose ABOUT the attribute is fine, a key is
    // not. Checked across the whole file rather than per call site, because
    // the guarantee wanted is "there is no other way for this value to
    // appear", not "the current call sites happen to be correct".
    const source = stripComments(read(PIPELINE))
    assert.ok(
      !/decisionRationale/.test(source),
      'pipeline.js must obtain the rationale from decisionAttributes(), never set it directly',
    )
  })

  it('pipeline.js obtains it through the approved derivation path', () => {
    // Guards against the rule above passing vacuously: if the pipeline stopped
    // calling decisionAttributes entirely, "does not name decisionRationale"
    // would still pass while no rationale was exported at all.
    const source = stripComments(read(PIPELINE))
    assert.match(
      source,
      /import \{[^}]*decisionAttributes[^}]*\} from '\.\.\/observability\/decisionEvents\.js'/,
    )
    assert.ok(
      (source.match(/decisionAttributes\(/g) ?? []).length >= 4,
      'the decision-bearing spans must still go through the derivation point',
    )
  })

  it('decisionEvents.js is the only module that produces the value', () => {
    const producers = sourceFiles()
      .filter((file) => /decisionRationale/.test(stripComments(read(file))))
      .map(relativeToServer)
      .sort()
    assert.deepEqual(
      producers,
      ['src/observability/decisionEvents.js', 'src/observability/redact.js'],
      'only the derivation point may build it, and only the allowlist may admit it',
    )
  })
})
