import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// The knowledge-base ingestion command.
//
// Every run targets a DISPOSABLE database inside the temporary root owned by
// createTemporaryDatabase(), which verifies the path is not the protected
// application database and removes the directory afterwards. Each path is
// handed to the child explicitly by spawnIsolatedNode. The protected
// application database is never named by any child here.
//
// ONE REFUSAL IS ASSERTED FROM SOURCE, NOT EXECUTED: "refuses the protected
// application database without --force". Executing it would require pointing
// a real child process at the protected path, and a defect in the very guard
// under test is exactly the circumstance in which that would open it. The
// static assertions below pin the two independent layers that prevent it, and
// the limitation is reported rather than papered over.
// ---------------------------------------------------------------------------

import { SERVER_ROOT, spawnIsolatedNode } from '../testing/childProcess.js'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'
import { SCHEMA_VERSION } from '../src/data/migrations.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_SOURCE = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'kbIngestCli.js'), 'utf8')

// The approved isolation helper owns the temporary space, verifies it is not
// the protected database, and removes it on exit. This suite spawns MANY
// independent children, each needing its own database file, so it does not
// open the helper's own handle; it allocates each child's file inside the
// root the helper created and cleans up.
const isolation = await createTemporaryDatabase({ label: 'kbcli' })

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

const cli = (databasePath, args) =>
  spawnIsolatedNode({ args: ['src/kbIngestCli.js', ...args], databasePath, cwd: SERVER_ROOT })

function writeSource(name, text) {
  const file = path.join(tempRoot('src'), name)
  fs.writeFileSync(file, text, 'utf8')
  return file
}

/** Seed eligible history rows: [grievance_id, resolution_text] pairs. */
function seedHistory(dbPath, rows) {
  const h = new DatabaseSync(dbPath)
  try {
    const insert = h.prepare(
      `INSERT INTO grievance_history
         (grievance_id, complaint_text, category_id, department_id, resolution_text,
          status, sensitive, identity_hiding, source_file, loaded_at)
       VALUES (?, 'citizen text', 'C001', 'D001', ?, 'resolved', 0, 0, 'test.csv',
               '2026-12-17T00:00:00.000Z')`,
    )
    for (const [id, resolution] of rows) insert.run(id, resolution)
  } finally {
    h.close()
  }
}

const chunkCount = (dbPath) => {
  const h = new DatabaseSync(dbPath)
  try {
    return h.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n
  } finally {
    h.close()
  }
}

// ===========================================================================

describe('kb:ingest CLI: argument handling', () => {
  it('requires either --source or --history', () => {
    const r = cli(migratedDb('noargs'), [])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /either --source or --history is required/)
    assert.match(r.stderr, /Usage:/)
  })

  it('refuses both at once', () => {
    const r = cli(migratedDb('both'), ['--history', '--source=x.txt'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /mutually exclusive/)
  })

  it('requires a title for a file source', () => {
    const file = writeSource('untitled.txt', 'Some public guidance text for the ward office.')
    const r = cli(migratedDb('notitle'), [`--source=${file}`])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--title is required/)
  })

  it('reports a missing source file rather than creating anything', () => {
    const r = cli(migratedDb('missing'), ['--source=does-not-exist.txt', '--title=X'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /source file not found/)
  })

  it('refuses a PDF and says what to do instead', () => {
    const file = writeSource('guide.pdf', 'not really a pdf')
    const r = cli(migratedDb('pdf'), [`--source=${file}`, '--title=Guide'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /PDF is not supported/)
    assert.match(r.stderr, /Convert it to UTF-8 text externally/)
  })

  it('refuses to declare a file as Tier B', () => {
    // Officer-only knowledge must come from history, with its provenance.
    const file = writeSource('claimed.txt', 'Text claiming to be officer-only knowledge here.')
    const r = cli(migratedDb('tierb'), [`--source=${file}`, '--title=X', '--tier=B'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /Tier B is produced only from historical records/)
  })

  it('refuses an unknown tier', () => {
    const file = writeSource('tier.txt', 'Some perfectly ordinary public guidance text.')
    const r = cli(migratedDb('tierz'), [`--source=${file}`, '--title=X', '--tier=Z'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--tier must be A or B/)
  })
})

describe('kb:ingest CLI: schema must already be current', () => {
  it('refuses an unmigrated database and never migrates it itself', () => {
    const dbPath = path.join(tempRoot('pending'), 'pending.db')
    const file = writeSource('policy.txt', 'Public guidance text that will not be ingested.')

    const r = cli(dbPath, [`--source=${file}`, '--title=Policy'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /schema version 0/)
    assert.match(r.stderr, /npm run migrate/)

    // The ingestion command must not have created the schema as a side effect.
    const h = new DatabaseSync(dbPath)
    try {
      const tables = h
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((row) => row.name)
      assert.deepEqual(tables, [], 'nothing was created by a refused ingestion')
    } finally {
      h.close()
    }
  })
})

describe('kb:ingest CLI: ingesting a Tier A document', () => {
  it('ingests, reports the version, and says it is lexical-ready only', () => {
    const dbPath = migratedDb('ingest')
    const file = writeSource(
      'collection.txt',
      'Household waste is collected daily in all wards.\n\n' +
        'Bulk waste removal requires a scheduled request through the ward office.',
    )

    const r = cli(dbPath, [`--source=${file}`, '--title=Waste collection policy'])

    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(r.stdout, /ingested as version 1/)
    assert.match(r.stdout, /chunks written: 1/)
    assert.match(r.stdout, /LEXICAL-READY ONLY/)
    assert.match(r.stdout, /No embeddings were generated/)
    assert.equal(chunkCount(dbPath), 1)
  })

  it('names its target database in the output', () => {
    const dbPath = migratedDb('target')
    const file = writeSource('named.txt', 'Public guidance about ward office opening hours.')
    const r = cli(dbPath, [`--source=${file}`, '--title=Hours'])
    assert.ok(r.stdout.includes(dbPath), 'the operator must see which database was written')
  })

  it('a second identical run is idempotent', () => {
    const dbPath = migratedDb('idem')
    const file = writeSource('same.txt', 'Identical public guidance text for repeat ingestion.')

    assert.equal(cli(dbPath, [`--source=${file}`, '--title=Same']).status, 0)
    const after = chunkCount(dbPath)

    const second = cli(dbPath, [`--source=${file}`, '--title=Same'])
    assert.equal(second.status, 0)
    assert.match(second.stdout, /unchanged/)
    assert.equal(chunkCount(dbPath), after, 'no new chunks were written')
  })

  it('a changed source supersedes, keeping the old version', () => {
    const root = tempRoot('super')
    const file = path.join(root, 'evolving.txt')
    const dbPath = migratedDb('super-db')

    fs.writeFileSync(file, 'Version one of the published ward collection policy.', 'utf8')
    assert.equal(cli(dbPath, [`--source=${file}`, '--title=Evolving']).status, 0)

    fs.writeFileSync(file, 'Version two of the published ward collection policy, revised.', 'utf8')
    const second = cli(dbPath, [`--source=${file}`, '--title=Evolving'])

    assert.equal(second.status, 0)
    assert.match(second.stdout, /superseded - wrote version 2/)
    assert.match(second.stdout, /previous version was kept/)

    const h = new DatabaseSync(dbPath)
    try {
      const versions = h
        .prepare('SELECT version FROM kb_documents WHERE source_file = ? ORDER BY version')
        .all('evolving.txt')
        .map((row) => row.version)
      assert.deepEqual(versions, [1, 2])
    } finally {
      h.close()
    }
  })

  it('reports tier counts', () => {
    const dbPath = migratedDb('counts')
    const file = writeSource('counted.txt', 'Guidance text that should appear in the tier A count.')
    const r = cli(dbPath, [`--source=${file}`, '--title=Counted'])
    assert.match(r.stdout, /tier A: 1, tier B: 0/)
  })
})

describe('kb:ingest CLI: Tier B from history', () => {
  it('ingests eligible resolutions and reports skips by name', () => {
    const dbPath = migratedDb('history')

    const h = new DatabaseSync(dbPath)
    try {
      const insert = h.prepare(
        `INSERT INTO grievance_history
           (grievance_id, complaint_text, category_id, department_id, resolution_text,
            status, sensitive, identity_hiding, source_file, loaded_at)
         VALUES (?, ?, 'C001', ?, ?, 'resolved', ?, ?, 'test.csv', '2026-12-17T00:00:00.000Z')`,
      )
      insert.run(
        'H-OK', 'citizen text', 'D001',
        'The ward team cleared the blockage and restored service within the committed window.',
        0, 0,
      )
      insert.run(
        'H-SENSITIVE', 'citizen text', 'D001',
        'A sensitive matter was resolved after review by the designated officer in charge.',
        1, 0,
      )
      insert.run(
        'H-PII', 'citizen text', 'D001',
        'Resolved after confirming with the complainant on 9876543210 and a site inspection.',
        0, 0,
      )
    } finally {
      h.close()
    }

    const r = cli(dbPath, ['--history'])
    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(r.stdout, /tier B - historical resolutions \(officer-only, local only\)/)
    assert.match(r.stdout, /documents written: 1/)
    assert.match(r.stdout, /skipped PII_DETECTED: 1/)
    assert.match(r.stdout, /LEXICAL-READY ONLY/)

    const check = new DatabaseSync(dbPath)
    try {
      const sources = check
        .prepare('SELECT source_file FROM kb_documents')
        .all()
        .map((row) => row.source_file)
      assert.deepEqual(sources, ['grievance_history:H-OK'])
      assert.ok(
        !sources.some((s) => s.includes('SENSITIVE') || s.includes('PII')),
        'excluded records must leave no trace',
      )
    } finally {
      check.close()
    }
  })

  it('skips a resolution carrying a SPACED phone number (RV-1, end to end)', () => {
    // The format that used to slip through every pattern. Proven through the
    // real command, not just the detector.
    const dbPath = migratedDb('spacedphone')
    seedHistory(dbPath, [
      ['H-SPACED', 'Resolved after confirming with the complainant on 98765 43210 by phone.'],
      ['H-CLEAN', 'The ward team cleared the blockage and restored service the same week.'],
    ])

    const r = cli(dbPath, ['--history'])
    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(r.stdout, /skipped PII_DETECTED: 1/)
    assert.match(r.stdout, /documents written: 1/)

    const check = new DatabaseSync(dbPath)
    try {
      const texts = check
        .prepare('SELECT text FROM kb_chunks')
        .all()
        .map((row) => row.text)
        .join('\n')
      assert.ok(!texts.includes('98765'), 'no fragment of the number may be stored')
      assert.ok(texts.includes('cleared the blockage'), 'the clean record is still ingested')
    } finally {
      check.close()
    }
  })

  it('warns loudly when the limit leaves eligible records behind (RV-6)', () => {
    const dbPath = migratedDb('truncated')
    seedHistory(dbPath, [
      ['H-1', 'The first resolution describes the work completed by the ward team.'],
      ['H-2', 'The second resolution describes a drain cleared near the market road.'],
      ['H-3', 'The third resolution describes a streetlight restored in the north ward.'],
    ])

    const r = cli(dbPath, ['--history', '--limit=2'])
    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(r.stdout, /considered 2 of 3 eligible records/)
    assert.match(r.stderr, /TRUNCATED: 1 eligible records were NOT considered/)
    assert.match(r.stderr, /did not ingest the full history/)
  })

  it('a run that covers everything says nothing about truncation', () => {
    const dbPath = migratedDb('complete')
    seedHistory(dbPath, [
      ['H-1', 'The only resolution describes the work completed by the ward team.'],
      ['H-2', 'The other resolution describes a drain cleared near the market road.'],
    ])

    const r = cli(dbPath, ['--history', '--limit=2'])
    assert.equal(r.status, 0, `expected success: ${r.stderr}`)
    assert.match(r.stdout, /considered 2 of 2 eligible records/)
    assert.ok(!/TRUNCATED/.test(r.stderr), 'exactly at the limit is complete, not truncated')
  })

  it('refuses a limit that is not a positive integer', () => {
    const r = cli(migratedDb('badlimit'), ['--history', '--limit=abc'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /--limit must be a positive integer/)
  })
})

describe('kb:ingest CLI: protected-target refusal (asserted from source)', () => {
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

  it('refuses the protected database explicitly when not forced', () => {
    assert.match(CLI_SOURCE, /isProtectedDbPath\(config\.dbPath\) && !forced/)
    assert.match(CLI_SOURCE, /Refusing to ingest into the protected application database/)
    assert.match(CLI_SOURCE, /protected target refused/)
  })

  it('never migrates: it initializes without a capability', () => {
    assert.match(CLI_SOURCE, /initializeDatabase\(\)/)
    assert.ok(
      !/migrationCapability/.test(CLI_SOURCE),
      'the ingestion command must carry no migration authority',
    )
  })

  it('is not imported by the application or by any other suite', () => {
    // Ingestion must never happen because something was imported. Matches an
    // actual module SPECIFIER, not a bare mention: another suite may name the
    // file in a rule about it without importing it.
    const importsCli = /(?:from|import\s*\()\s*['"][^'"]*kbIngestCli/

    for (const file of ['boot.js', 'index.js', 'db.js', 'repository.js']) {
      const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', file), 'utf8')
      assert.ok(!importsCli.test(source), `${file} must not reach the ingestion command`)
    }
    for (const name of fs.readdirSync(HERE).filter((f) => f.endsWith('.test.js'))) {
      if (name === 'kbIngestCli.test.js') continue
      const source = fs.readFileSync(path.join(HERE, name), 'utf8')
      assert.ok(!importsCli.test(source), `${name} must not import the ingestion command`)
    }
  })
})
