import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The embedding backfill command.
//
// Every run targets a DISPOSABLE database inside the temporary root owned by
// createTemporaryDatabase(), which verifies the path is not the protected
// application database and removes the directory afterwards. Each path is
// handed to the child explicitly by spawnIsolatedNode. The protected
// application database is never named by any child here.
//
// ONE REFUSAL IS ASSERTED FROM SOURCE, NOT EXECUTED: "refuses the protected
// application database without --force". Executing it would require pointing a
// real child process at the protected path, and a defect in the very guard
// under test is exactly the circumstance in which that would open it. The
// static assertions below pin the two independent layers that prevent it, and
// the limitation is reported rather than papered over.
//
// NO PROVIDER IS CONFIGURED in a test process, so the command refuses before
// any provider call. That is the realistic default and it is asserted.
// ---------------------------------------------------------------------------

import { SERVER_ROOT, spawnIsolatedNode } from '../testing/childProcess.js'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'
import { SCHEMA_VERSION } from '../src/data/migrations.js'

const CLI_SOURCE = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'kbEmbedCli.js'), 'utf8')

const isolation = await createTemporaryDatabase({ label: 'kbembedcli' })

let seq = 0
function tempRoot(label) {
  const root = path.join(isolation.tempRoot, `${label}-${(seq += 1)}`)
  fs.mkdirSync(root, { recursive: true })
  return root
}

/** A temporary database already migrated to the current schema version. */
function migratedDb(label) {
  const dbPath = path.join(tempRoot(label), `${label}.db`)
  const result = spawnIsolatedNode({
    script: `
      const { createTestMigrationCapability } = await import('./src/migrationCapability.js')
      const { initializeDatabase, closeDatabase } = await import('./src/db.js')
      const { migration } = initializeDatabase({
        migrationCapability: createTestMigrationCapability(),
      })
      process.stdout.write(String(migration.version))
      closeDatabase()
    `,
    databasePath: dbPath,
    cwd: SERVER_ROOT,
  })
  assert.equal(result.status, 0, `arrange failed: ${result.stderr}`)
  assert.equal(result.stdout.trim(), String(SCHEMA_VERSION))
  return dbPath
}

const cli = (databasePath, args, env = {}) =>
  spawnIsolatedNode({
    args: ['src/kbEmbedCli.js', ...args],
    databasePath,
    cwd: SERVER_ROOT,
    env,
  })

/** Seed chunks directly, so no ingestion or dataset load is involved. */
function seedChunks(dbPath, rows) {
  const h = new DatabaseSync(dbPath)
  try {
    let sha = 0
    for (const row of rows) {
      sha += 1
      const documentId = Number(
        h
          .prepare(
            `INSERT INTO kb_documents
               (title, source_file, source_type, sha256, tier, version, supersedes_document_id,
                category_id, department_id, language, chunk_count, ingested_at)
             VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, ?, 'en', 1, '2026-12-22T00:00:00.000Z')`,
          )
          .run(
            `Doc ${sha}`,
            `doc-${sha}.txt`,
            row.tier === 'B' ? 'grievance_history' : 'text',
            String(sha).padStart(64, '0'),
            row.tier,
            row.departmentId ?? null,
          ).lastInsertRowid,
      )
      h.prepare(
        `INSERT INTO kb_chunks
           (document_id, ordinal, text, token_count, tier, category_id, department_id,
            embedding, embedding_model, embedding_dim, created_at)
         VALUES (?, 0, ?, 3, ?, NULL, ?, NULL, NULL, NULL, '2026-12-22T00:00:00.000Z')`,
      ).run(documentId, row.text, row.tier, row.departmentId ?? null)
    }
  } finally {
    h.close()
  }
}

const chunkState = (dbPath) => {
  const h = new DatabaseSync(dbPath)
  try {
    return {
      total: h.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n,
      embedded: h.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE embedding IS NOT NULL').get().n,
    }
  } finally {
    h.close()
  }
}

// ===========================================================================

describe('kb:embed CLI: argument validation happens BEFORE any database work', () => {
  it('requires --tier', () => {
    const r = cli(migratedDb('notier'), [])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--tier is required/)
    assert.match(r.stderr, /Usage:/)
  })

  it('refuses a tier that is not exactly A or B', () => {
    for (const tier of ['C', 'a', 'b', 'AB', '', 'A,B']) {
      const r = cli(migratedDb('badtier'), [`--tier=${tier}`])
      assert.equal(r.status, 1, tier)
      assert.match(r.stderr, /--tier must be exactly A or B/)
    }
  })

  it('refuses more than one tier in a single invocation', () => {
    const r = cli(migratedDb('twotiers'), ['--tier=A', '--tier=B'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--tier was given more than once/)
  })

  it('refuses an unsupported flag rather than ignoring it', () => {
    for (const flag of ['--remodel', '--overwrite', '--teir=A', '--all', '--force-all']) {
      const r = cli(migratedDb('badflag'), ['--tier=A', flag])
      assert.equal(r.status, 1, flag)
      assert.match(r.stderr, /unknown option/)
    }
  })

  it('refuses a bare positional argument', () => {
    const r = cli(migratedDb('positional'), ['--tier=A', 'extra'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /unexpected argument/)
  })

  it('refuses an unusable batch size', () => {
    for (const size of ['0', '-1', '1.5', 'abc', '']) {
      const r = cli(migratedDb('badbatch'), ['--tier=A', `--batch-size=${size}`])
      assert.equal(r.status, 1, size)
      assert.match(r.stderr, /--batch-size must be a whole number from 1 to 200/)
    }
  })

  it('refuses a batch size above the documented maximum', () => {
    const r = cli(migratedDb('bigbatch'), ['--tier=A', '--batch-size=201'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /from 1 to 200/)
  })

  it('accepts a batch size at the maximum', () => {
    const dbPath = migratedDb('maxbatch')
    const r = cli(dbPath, ['--tier=A', '--batch-size=200'])
    // It gets past argument parsing and fails later, on the provider.
    assert.ok(!/--batch-size/.test(r.stderr), r.stderr)
  })

  it('exposes NO remodel or overwrite option at all', () => {
    assert.ok(!/remodel/i.test(CLI_SOURCE), 'a re-model option must not exist in this phase')
    assert.ok(!/--overwrite/i.test(CLI_SOURCE))
  })
})

describe('kb:embed CLI: provider preflight', () => {
  it('refuses when no embedding provider is configured, before reading rows', () => {
    const dbPath = migratedDb('noprovider')
    seedChunks(dbPath, [{ text: 'household waste is collected daily', tier: 'A' }])

    const r = cli(dbPath, ['--tier=A'])

    assert.equal(r.status, 1)
    assert.match(r.stderr, /no embedding provider is configured/)
    assert.match(r.stderr, /EMBEDDING_MODEL and EMBEDDING_DIM/)
    assert.equal(chunkState(dbPath).embedded, 0, 'nothing may be written')
  })

  it('refuses Tier B against a NON-LOCAL provider, before any provider call', () => {
    const dbPath = migratedDb('tierbremote')
    seedChunks(dbPath, [
      { text: 'the ward team cleared the blockage', tier: 'B', departmentId: 'D001' },
    ])

    const r = cli(dbPath, ['--tier=B'], {
      EMBEDDING_MODEL: 'test-model',
      EMBEDDING_DIM: '4',
      // config.js discards a non-loopback base URL under the test runner, so
      // the refusal is asserted through the source rule as well, below.
      EMBEDDING_BASE_URL: 'https://api.example.invalid/v1',
    })

    assert.equal(r.status, 1)
    assert.equal(chunkState(dbPath).embedded, 0, 'no Tier B row may be embedded')
    assert.ok(!/api\.example\.invalid/.test(r.stdout), 'no provider URL in normal output')
  })

  it('the Tier B local-only refusal precedes every provider call, in source', () => {
    // The ordering is the guarantee: the check sits before initializeDatabase
    // and before any call into kbEmbed.
    const refusal = CLI_SOURCE.indexOf('tierBSupported')
    const backfill = CLI_SOURCE.indexOf('backfillEmbeddings(')
    assert.notEqual(refusal, -1, 'the Tier B check must exist')
    assert.notEqual(backfill, -1)
    assert.ok(refusal < backfill, 'Tier B must be refused before any embedding is attempted')
    assert.match(CLI_SOURCE, /processed\s*\n\s*\/\/\s*LOCALLY ONLY|LOCALLY ONLY/)
  })
})

describe('kb:embed CLI: schema must already be current', () => {
  it('refuses an unmigrated database and never migrates it itself', () => {
    const dbPath = path.join(tempRoot('pending'), 'pending.db')

    const r = cli(dbPath, ['--tier=A'], { EMBEDDING_MODEL: 'test-model', EMBEDDING_DIM: '4' })

    assert.equal(r.status, 1)
    // EXACT, AND DERIVED FROM THE CONSTANT.
    //
    // This was an alternation - /schema version 0|version 2 is required/ - and
    // both halves described the SAME single sentence, because the database
    // here is always a brand-new one at version 0. So the alternation never
    // distinguished anything: either half passing was enough, and the second
    // half silently stopped being reachable the moment SCHEMA_VERSION moved
    // past 2. The claim this test exists to make is that the CLI refuses a
    // database whose version is behind the build's, naming both numbers, so
    // that is now asserted as one phrase with the required version read from
    // the constant rather than written out.
    assert.match(
      r.stderr,
      new RegExp(`schema version 0; version ${SCHEMA_VERSION} is required`),
      'the refusal must name the version found and the version required',
    )

    const h = new DatabaseSync(dbPath)
    try {
      const tables = h
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name)
      assert.deepEqual(tables, [], 'a refused run must create nothing')
    } finally {
      h.close()
    }
  })
})

describe('kb:embed CLI: model visibility', () => {
  it('reports pending counts, the configured model and a model mismatch', () => {
    const dbPath = migratedDb('visibility')
    seedChunks(dbPath, [
      { text: 'household waste is collected daily', tier: 'A' },
      { text: 'street lighting repair guidance', tier: 'A' },
    ])
    // One row already embedded with a DIFFERENT model.
    const h = new DatabaseSync(dbPath)
    try {
      const id = h.prepare('SELECT id FROM kb_chunks ORDER BY id LIMIT 1').get().id
      h.prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      ).run(new Uint8Array(16), 'some-other-model', 4, id)
    } finally {
      h.close()
    }

    const r = cli(dbPath, ['--tier=A'], { EMBEDDING_MODEL: 'test-model', EMBEDDING_DIM: '4' })

    assert.match(r.stdout, /tier: A/)
    assert.match(r.stdout, /model: test-model\s+dimension: 4/)
    assert.match(r.stdout, /1 chunk\(s\) awaiting an embedding/)
    assert.match(r.stdout, /already embedded: 1 with some-other-model/)
    assert.match(r.stdout, /DIFFERENT MODEL/)
    assert.match(r.stderr, /WARNING: 1 chunk\(s\) in tier A were embedded with a model/)
    assert.match(r.stderr, /NOT overwritten and NOT/)
  })

  it('says plainly when there is nothing to do', () => {
    const dbPath = migratedDb('nothing')
    const r = cli(dbPath, ['--tier=A'], { EMBEDDING_MODEL: 'test-model', EMBEDDING_DIM: '4' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /nothing to do: every tier A chunk already has an embedding/)
  })
})

describe('kb:embed CLI: protected-target refusal (asserted from source)', () => {
  // NOT EXECUTED against the real path - see the file header.
  it('does not set the application opt-in unless --force is given', () => {
    assert.match(
      CLI_SOURCE,
      /if \(forced\) process\.env\.SAMADHAN_ALLOW_APP_DB = '1'/,
      'the opt-in must be conditional on --force',
    )
    const assignments = [...CLI_SOURCE.matchAll(/SAMADHAN_ALLOW_APP_DB\s*=/g)]
    assert.equal(assignments.length, 1, 'exactly one assignment, and it is the guarded one')
  })

  it('sets the opt-in only AFTER every argument has been validated', () => {
    // Searched with an ESCAPED pattern, so this file never contains the literal
    // assignment text. The architecture suite forbids a test naming it that
    // way, because it cannot distinguish a search string from a real
    // assignment - and the rule is right to be strict.
    const optIn = CLI_SOURCE.search(/process\.env\.SAMADHAN_ALLOW_APP_DB = '1'/)
    const tierCheck = CLI_SOURCE.indexOf('--tier must be exactly A or B')
    const batchCheck = CLI_SOURCE.indexOf('--batch-size must be a whole number')
    const firstImport = CLI_SOURCE.indexOf("await import('./dbPath.js')")

    assert.ok(tierCheck < optIn, 'the tier must be validated first')
    assert.ok(batchCheck < optIn, 'the batch size must be validated first')
    assert.ok(optIn < firstImport, 'and the opt-in must precede the first database import')
  })

  it('refuses the protected database explicitly when not forced', () => {
    assert.match(CLI_SOURCE, /isProtectedDbPath\(config\.dbPath\) && !forced/)
    assert.match(CLI_SOURCE, /Refusing to write embeddings into the protected application database/)
    assert.match(CLI_SOURCE, /protected target refused/)
  })

  it('never migrates: it initializes without a capability', () => {
    assert.match(CLI_SOURCE, /initializeDatabase\(\)/)
    assert.ok(
      !/migrationCapability/i.test(CLI_SOURCE),
      'the embedding command must carry no migration authority',
    )
  })

  it('loads no database module before arguments are parsed', () => {
    const firstImport = CLI_SOURCE.indexOf('await import(')
    const parse = CLI_SOURCE.indexOf('parseArguments(args)')
    assert.notEqual(firstImport, -1)
    assert.ok(parse < firstImport, 'nothing may be imported before argv is understood')
    // And nothing database-related is imported statically at all.
    assert.ok(
      !/^import .* from '\.\/(db|config|data\/)/m.test(CLI_SOURCE),
      'every application import must be dynamic',
    )
  })

  it('is not imported by the application or by any other suite', () => {
    const importsCli = /(?:from|import\s*\()\s*['"][^'"]*kbEmbedCli/
    for (const file of ['boot.js', 'index.js', 'db.js', 'repository.js']) {
      const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', file), 'utf8')
      assert.ok(!importsCli.test(source), `${file} must not reach the embedding command`)
    }
  })

  it('reloads no dataset and starts no application', () => {
    assert.ok(!/loadDatasets|DATASET_AUTOLOAD/.test(CLI_SOURCE))
    assert.ok(!/listen\(|express/.test(CLI_SOURCE))
  })
})

describe('kb:embed CLI: npm script', () => {
  it('is registered as kb:embed', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8'))
    assert.equal(pkg.scripts['kb:embed'], 'node src/kbEmbedCli.js')
  })

  it('added no dependency', () => {
    // STILL AN EXACT ALLOWLIST, NOT A SUBSET CHECK. The guard's purpose is to
    // notice a dependency nobody approved, so it asserts the WHOLE list and
    // every addition has to be defended here in writing.
    //
    // socket.io arrived with the real-time notification feature, not with this
    // CLI - which is exactly what the assertion still proves: kb:embed adds
    // nothing of its own.
    const pkg = JSON.parse(fs.readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8'))
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
      'cors',
      'csv-parse',
      'dotenv',
      'express',
      'nodemailer',
      'socket.io',
    ])
  })
})
