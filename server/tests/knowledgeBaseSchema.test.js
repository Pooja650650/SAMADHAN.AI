import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Schema version 2: the knowledge base.
//
// Every database here is either :memory: or a disposable file inside the
// temporary root owned by createTemporaryDatabase(), which verifies the path
// and removes it afterwards. The protected application database is never
// named, opened or inspected.
//
// The version-1 to version-2 UPGRADE path is exercised through a real child
// process against a temporary file, because that is the only way to prove the
// behaviour a deployed database will actually take.
// ---------------------------------------------------------------------------

import { SERVER_ROOT, spawnIsolatedNode } from '../testing/childProcess.js'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'
import {
  KB_CHUNKS_TABLE,
  KB_DOCUMENTS_TABLE,
  KB_FTS,
  KB_INDEXES,
  TIERS,
  countChunks,
  createKnowledgeBaseSchema,
  isFts5Available,
  isTier,
  listCurrentDocuments,
  listDocumentVersions,
  repairKnowledgeBaseIndex,
} from '../src/data/knowledgeBase.js'
import {
  SCHEMA_VERSION,
  applyPhase1Migration,
  applyPhase2Migration,
  readSchemaVersion,
  writeSchemaVersion,
} from '../src/data/migrations.js'

// Every temporary database file here lives inside the root the approved
// isolation helper created and owns, so paths are verified and cleanup is the
// helper's. This suite needs SEVERAL independent databases - fresh, version 1,
// version-from-the-future - so it does not open the helper's own database; it
// uses its temp root and hands each path to a child explicitly.
const isolation = await createTemporaryDatabase({ label: 'kbschema' })

const tempDb = (label) => path.join(isolation.tempRoot, `${label}.db`)

/** A scratch in-memory database with foreign keys enforced, as production has. */
function scratch() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  return db
}

const tableNames = (dbPath) => {
  const h = new DatabaseSync(dbPath)
  try {
    return h
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name)
  } finally {
    h.close()
  }
}

const NOW = '2026-12-17T10:00:00.000Z'
const SHA = 'a'.repeat(64)

function insertDocument(db, over = {}) {
  const row = {
    title: 'Doc',
    source_file: 'doc.txt',
    source_type: 'text',
    sha256: SHA,
    tier: TIERS.PUBLIC,
    version: 1,
    supersedes: null,
    category_id: null,
    department_id: null,
    language: 'en',
    chunk_count: 1,
    ...over,
  }
  return db
    .prepare(
      `INSERT INTO kb_documents
         (title, source_file, source_type, sha256, tier, version,
          supersedes_document_id, category_id, department_id, language, chunk_count, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.title, row.source_file, row.source_type, row.sha256, row.tier, row.version,
      row.supersedes, row.category_id, row.department_id, row.language, row.chunk_count, NOW,
    ).lastInsertRowid
}

function insertChunk(db, documentId, over = {}) {
  const row = {
    ordinal: 0,
    text: 'some retrievable content',
    token_count: 3,
    tier: TIERS.PUBLIC,
    category_id: null,
    department_id: null,
    embedding: null,
    embedding_model: null,
    embedding_dim: null,
    ...over,
  }
  return db
    .prepare(
      `INSERT INTO kb_chunks
         (document_id, ordinal, text, token_count, tier, category_id, department_id,
          embedding, embedding_model, embedding_dim, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      documentId, row.ordinal, row.text, row.token_count, row.tier, row.category_id,
      row.department_id, row.embedding, row.embedding_model, row.embedding_dim, NOW,
    ).lastInsertRowid
}

// ===========================================================================

describe('kb schema: creation is additive and idempotent', () => {
  it('creates both tables, the indexes and the lexical index', () => {
    const db = scratch()
    const applied = createKnowledgeBaseSchema(db)

    assert.deepEqual(applied.tablesCreated, ['kb_documents', 'kb_chunks'])
    assert.equal(applied.indexesCreated.length, KB_INDEXES.length)
    assert.equal(applied.ftsAvailable, true, 'this runtime has FTS5')
    assert.equal(applied.ftsCreated, true)
    db.close()
  })

  it('re-running creates nothing and reports nothing new', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const second = createKnowledgeBaseSchema(db)

    assert.deepEqual(second.tablesCreated, [])
    assert.deepEqual(second.indexesCreated, [])
    assert.equal(second.ftsCreated, false, 'the lexical index already existed')
    assert.equal(second.ftsAvailable, true)
    db.close()
  })

  it('skips only the lexical index when FTS5 is unavailable', () => {
    // The real tables must still be created: a missing optional SQLite module
    // may not take the whole migration - and therefore startup - down with it.
    const db = scratch()
    const applied = createKnowledgeBaseSchema(db, {
      openProbeDatabase: () => {
        throw new Error('no fts5 in this runtime')
      },
    })

    assert.equal(applied.ftsAvailable, false)
    assert.equal(applied.ftsCreated, false)
    assert.deepEqual(applied.tablesCreated, ['kb_documents', 'kb_chunks'])

    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name)
    assert.ok(names.includes('kb_documents'))
    assert.ok(names.includes('kb_chunks'))
    assert.ok(!names.includes('kb_chunks_fts'))
    db.close()
  })

  it('isFts5Available reports true on this build and false on a failing probe', () => {
    assert.equal(isFts5Available(), true)
    assert.equal(
      isFts5Available(() => {
        throw new Error('unavailable')
      }),
      false,
    )
  })
})

describe('RV-3: recovering a lexical index that was never created', () => {
  const NO_FTS = () => {
    throw new Error('no fts5 in this runtime')
  }

  /** A database migrated on a runtime WITHOUT FTS5, holding real chunks. */
  function withoutIndex(chunkTexts) {
    const db = scratch()
    createKnowledgeBaseSchema(db, { openProbeDatabase: NO_FTS })
    const id = insertDocument(db)
    chunkTexts.forEach((text, ordinal) => insertChunk(db, id, { ordinal, text }))
    assert.ok(
      !db.prepare("SELECT name FROM sqlite_master WHERE name='kb_chunks_fts'").get(),
      'arrange: there is no lexical index',
    )
    return db
  }

  it('creates the table and the trigger, and indexes what is already stored', () => {
    // The gap this closes: the migration records version 2 even when FTS5 was
    // missing, so migrateIfNeeded short-circuits for ever and nothing would
    // create the index later. Chunks stored in the meantime would stay
    // invisible even if the table appeared, because the trigger only sees new
    // rows - which is why a rebuild is required, not just a CREATE.
    const db = withoutIndex([
      'pothole on the main road near the market',
      'streetlight outage in the north ward',
    ])

    const repair = repairKnowledgeBaseIndex(db)

    assert.equal(repair.available, true)
    assert.equal(repair.created, true)
    assert.equal(repair.triggerCreated, true)
    assert.equal(repair.rebuilt, true, 'existing chunks must be indexed, not just future ones')
    assert.equal(repair.indexed, 2)

    const hits = db
      .prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
      .all('pothole')
    assert.equal(hits.length, 1, 'a chunk written BEFORE the repair is now searchable')
    db.close()
  })

  it('indexes new chunks normally once repaired', () => {
    const db = withoutIndex(['drainage blockage cleared in the east ward'])
    repairKnowledgeBaseIndex(db)

    const id = insertDocument(db, { source_file: 'later.txt', sha256: 'b'.repeat(64) })
    insertChunk(db, id, { ordinal: 0, text: 'garbage collection restored in ward nine' })

    const hits = db
      .prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
      .all('garbage')
    assert.equal(hits.length, 1, 'the trigger works after repair')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get().n, countChunks(db))
    db.close()
  })

  it('is idempotent: repeating it rebuilds nothing', () => {
    const db = withoutIndex(['waterlogging reported and cleared near the school'])
    const first = repairKnowledgeBaseIndex(db)
    assert.equal(first.rebuilt, true)

    const second = repairKnowledgeBaseIndex(db)
    assert.equal(second.created, false)
    assert.equal(second.triggerCreated, false)
    assert.equal(second.rebuilt, false, 'nothing was missing, so nothing is rebuilt')
    assert.equal(second.indexed, 1)

    const third = repairKnowledgeBaseIndex(db)
    assert.deepEqual(third, second)
    db.close()
  })

  it('repairs a table that exists but lost its trigger', () => {
    // Chunks inserted while the trigger was absent are invisible until a
    // rebuild, so a missing trigger must trigger one too.
    const db = scratch()
    createKnowledgeBaseSchema(db)
    db.exec(`DROP TRIGGER ${KB_FTS.triggerName}`)

    const id = insertDocument(db)
    insertChunk(db, id, { ordinal: 0, text: 'unindexed sanitation complaint resolution' })
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
        .get('sanitation').n,
      0,
      'arrange: the chunk is not in the index',
    )

    const repair = repairKnowledgeBaseIndex(db)
    assert.equal(repair.created, false, 'the table was already there')
    assert.equal(repair.triggerCreated, true)
    assert.equal(repair.rebuilt, true)

    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
        .get('sanitation').n,
      1,
      'the previously unindexed chunk is now searchable',
    )
    db.close()
  })

  it('stays honest when FTS5 is still unavailable', () => {
    const db = withoutIndex(['a stored chunk with no index to find it'])
    const repair = repairKnowledgeBaseIndex(db, { openProbeDatabase: NO_FTS })

    assert.equal(repair.available, false)
    assert.equal(repair.created, false)
    assert.equal(repair.rebuilt, false)
    assert.equal(repair.indexed, null, 'no count is invented for an index that does not exist')
    assert.ok(
      !db.prepare("SELECT name FROM sqlite_master WHERE name='kb_chunks_fts'").get(),
      'and nothing was created',
    )
    db.close()
  })

  it('repairs atomically: a failure leaves no half-built index', () => {
    // The table is created, the trigger is not: a half repair would stop
    // indexing new chunks silently, with no error to notice. The failure is
    // injected at the call site rather than built into the module, so no
    // production seam exists for a caller to trip over.
    const db = withoutIndex(['a chunk waiting to be indexed'])
    const failOnTrigger = {
      exec: (sql) => {
        if (/CREATE TRIGGER/i.test(sql)) throw new Error('injected trigger failure')
        return db.exec(sql)
      },
      prepare: (sql) => db.prepare(sql),
    }

    assert.throws(() => repairKnowledgeBaseIndex(failOnTrigger), /injected trigger failure/)
    assert.ok(
      !db.prepare("SELECT name FROM sqlite_master WHERE name='kb_chunks_fts'").get(),
      'the virtual table must have been rolled back with the failed trigger',
    )
    db.close()
  })

  it('nests inside a transaction the caller already owns', () => {
    const db = withoutIndex(['a chunk ingested before the index existed'])
    db.exec('BEGIN')
    const repair = repairKnowledgeBaseIndex(db)
    assert.equal(repair.rebuilt, true)
    db.exec('COMMIT')

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get().n, 1)
    db.close()
  })

  it('refuses to repair a database that has no knowledge base at all', () => {
    const db = scratch()
    assert.throws(() => repairKnowledgeBaseIndex(db), /kb_chunks does not exist/)
    db.close()
  })
})

describe('kb schema: constraints are enforced by the database', () => {
  it('rejects a tier outside A and B', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    assert.throws(() => insertDocument(db, { tier: 'C' }), /CHECK|constraint/i)
    assert.throws(() => insertDocument(db, { tier: '' }), /CHECK|constraint/i)
    const id = insertDocument(db)
    assert.throws(() => insertChunk(db, id, { tier: 'Z' }), /CHECK|constraint/i)
    db.close()
  })

  it('accepts exactly the two declared tiers', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    assert.ok(insertDocument(db, { tier: TIERS.PUBLIC, source_file: 'a.txt' }))
    assert.ok(insertDocument(db, { tier: TIERS.OFFICER, source_file: 'b.txt' }))
    assert.equal(isTier('A') && isTier('B'), true)
    assert.equal(isTier('C') || isTier(null), false)
    db.close()
  })

  it('enforces the chunk foreign key', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    assert.throws(() => insertChunk(db, 9999), /FOREIGN KEY|constraint/i)
    db.close()
  })

  it('refuses to delete a document that still has chunks', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const id = insertDocument(db)
    insertChunk(db, id)
    // NO ACTION, deliberately: history must not vanish as a side effect.
    assert.throws(() => db.prepare('DELETE FROM kb_documents WHERE id = ?').run(id), /constraint/i)
    db.close()
  })

  it('rejects an embedding without its model and dimension', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const id = insertDocument(db)
    assert.throws(
      () => insertChunk(db, id, { embedding: new Uint8Array([1, 2, 3, 4]) }),
      /CHECK|constraint/i,
    )
    assert.throws(
      () => insertChunk(db, id, { embedding_model: 'm', embedding_dim: 3 }),
      /CHECK|constraint/i,
    )
    db.close()
  })

  it('accepts a complete embedding triple, and NULL for all three', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const id = insertDocument(db)
    assert.ok(insertChunk(db, id, { ordinal: 0 }))
    assert.ok(
      insertChunk(db, id, {
        ordinal: 1,
        embedding: new Uint8Array(12),
        embedding_model: 'test-model',
        embedding_dim: 3,
      }),
    )
    db.close()
  })

  it('rejects a duplicate ordinal within one document, and a duplicate version', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const id = insertDocument(db)
    insertChunk(db, id, { ordinal: 0 })
    assert.throws(() => insertChunk(db, id, { ordinal: 0 }), /UNIQUE|constraint/i)
    assert.throws(
      () => insertDocument(db, { version: 1, source_file: 'doc.txt', tier: TIERS.PUBLIC }),
      /UNIQUE|constraint/i,
    )
    db.close()
  })

  it('rejects an empty title, a short sha and a zero version', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    assert.throws(() => insertDocument(db, { title: '' }), /CHECK|constraint/i)
    assert.throws(() => insertDocument(db, { sha256: 'short' }), /CHECK|constraint/i)
    assert.throws(() => insertDocument(db, { version: 0 }), /CHECK|constraint/i)
    db.close()
  })
})

describe('kb schema: FTS5 stays consistent with the chunks', () => {
  it('indexes every inserted chunk automatically', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const id = insertDocument(db)
    insertChunk(db, id, { ordinal: 0, text: 'pothole on the main road near the market' })
    insertChunk(db, id, { ordinal: 1, text: 'streetlight outage in the north ward' })

    const hits = db
      .prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
      .all('pothole')
    assert.equal(hits.length, 1, 'the chunk was indexed without any explicit call')

    const total = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get().n
    assert.equal(total, countChunks(db), 'the index and the table hold the same number of rows')
    db.close()
  })

  it('the trigger is the only thing that writes the index', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    const trigger = db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name = ?")
      .get(KB_FTS.triggerName)
    assert.ok(trigger, 'the AFTER INSERT trigger must exist')
    db.close()
  })
})

describe('kb schema: supersession is append-only', () => {
  it('a new version points back at what it replaces, and the old row is untouched', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)

    const first = insertDocument(db, { version: 1, sha256: 'a'.repeat(64) })
    const second = insertDocument(db, {
      version: 2,
      sha256: 'b'.repeat(64),
      supersedes: first,
    })

    const versions = listDocumentVersions(db, 'doc.txt', TIERS.PUBLIC)
    assert.equal(versions.length, 2, 'both versions are kept')
    assert.equal(versions[0].id, first)
    assert.equal(versions[0].sha256, 'a'.repeat(64), 'the old text is unchanged')
    assert.equal(versions[1].supersedes_document_id, first)

    const current = listCurrentDocuments(db, TIERS.PUBLIC)
    assert.equal(current.length, 1, 'only the newest version is current')
    assert.equal(current[0].id, second)
    db.close()
  })

  it('listCurrentDocuments can be scoped by tier', () => {
    const db = scratch()
    createKnowledgeBaseSchema(db)
    insertDocument(db, { source_file: 'public.txt', tier: TIERS.PUBLIC })
    insertDocument(db, { source_file: 'officer.txt', tier: TIERS.OFFICER })

    assert.equal(listCurrentDocuments(db, TIERS.PUBLIC).length, 1)
    assert.equal(listCurrentDocuments(db, TIERS.OFFICER).length, 1)
    assert.equal(listCurrentDocuments(db).length, 2)
    db.close()
  })
})

describe('kb schema: the public migration entry point', () => {
  it('applyPhase2Migration creates the schema in its own transaction', () => {
    const db = scratch()
    const applied = applyPhase2Migration(db)
    assert.deepEqual(applied.tablesCreated, ['kb_documents', 'kb_chunks'])

    const again = applyPhase2Migration(db)
    assert.deepEqual(again.tablesCreated, [])
    db.close()
  })

  it('does NOT record a schema version of its own', () => {
    // Version marking belongs to initializeDatabase, so a fixture database is
    // never mistaken for a migrated application one.
    const db = scratch()
    applyPhase2Migration(db)
    assert.equal(readSchemaVersion(db), 0)
    db.close()
  })

  it('composes with the Phase 1 migration on one database', () => {
    const db = scratch()
    db.exec('CREATE TABLE grievances (id TEXT PRIMARY KEY)')
    applyPhase1Migration(db)
    applyPhase2Migration(db)

    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name)
    assert.ok(names.includes('category_master'), 'phase 1 objects survive')
    assert.ok(names.includes('kb_documents'), 'phase 2 objects are added')
    db.close()
  })
})

// ===========================================================================
// The real upgrade path, in child processes against temporary files.
// ===========================================================================

const INIT_WITH_CAPABILITY = `
  const { createTestMigrationCapability } = await import('./src/migrationCapability.js')
  const { initializeDatabase, closeDatabase } = await import('./src/db.js')
  try {
    const { migration } = initializeDatabase({
      migrationCapability: createTestMigrationCapability(),
    })
    process.stdout.write(JSON.stringify({
      ok: true,
      migrated: migration.migrated,
      version: migration.version,
      kb: migration.applied ? migration.applied.knowledgeBase : null,
    }))
    closeDatabase()
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: error.message }))
  }
`

const INIT_WITHOUT_CAPABILITY = `
  const { initializeDatabase } = await import('./src/db.js')
  try {
    const { migration } = initializeDatabase()
    process.stdout.write(JSON.stringify({ ok: true, migrated: migration.migrated, version: migration.version }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: error.message }))
  }
`

const run = (script, databasePath) => {
  const result = spawnIsolatedNode({ script, databasePath, cwd: SERVER_ROOT })
  assert.equal(result.status, 0, `child crashed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

describe('schema version 2: migration from scratch', () => {
  it('a new database reaches version 2 with the knowledge base present', () => {
    const dbPath = tempDb('fresh')
    const r = run(INIT_WITH_CAPABILITY, dbPath)

    assert.equal(r.ok, true, r.message)
    assert.equal(r.migrated, true)
    // THE CONSTANT AND THE BEHAVIOUR AGREE. This used to read
    // `assert.equal(SCHEMA_VERSION, 2)` beside a literal `r.version` of 2,
    // which meant every additive migration had to edit this suite. The
    // comparison against the constant makes the same statement and does not
    // go stale; the literal pin on the CURRENT version now lives in
    // evidenceSchema.test.js, the suite that introduced it.
    //
    // What this suite still proves by NAME, and must keep proving, is that the
    // knowledge-base objects are present after the upgrade.
    assert.equal(r.version, SCHEMA_VERSION)

    const tables = tableNames(dbPath)
    assert.ok(tables.includes('kb_documents'))
    assert.ok(tables.includes('kb_chunks'))
    assert.ok(tables.includes('kb_chunks_fts'))
    // Version 1 objects must still be there.
    assert.ok(tables.includes('category_master'))
    assert.ok(tables.includes('duplicate_decisions'))
  })

  it('reports what the knowledge-base step created', () => {
    const r = run(INIT_WITH_CAPABILITY, tempDb('reports'))
    assert.ok(r.kb, 'the migration summary must carry a knowledgeBase section')
    assert.deepEqual(r.kb.tablesCreated, ['kb_documents', 'kb_chunks'])
    assert.equal(r.kb.ftsCreated, true)
  })

  it('is idempotent: a second run migrates nothing', () => {
    const dbPath = tempDb('idempotent')
    assert.equal(run(INIT_WITH_CAPABILITY, dbPath).migrated, true)
    const before = tableNames(dbPath)

    const again = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(again.migrated, false)
    assert.equal(again.version, SCHEMA_VERSION)
    assert.deepEqual(tableNames(dbPath), before)
  })
})

describe('schema version 2: upgrade from a version-1 database', () => {
  /** Build a realistic version-1 database: full v1 schema, user_version = 1. */
  function buildVersionOne(dbPath) {
    const h = new DatabaseSync(dbPath)
    try {
      h.exec('PRAGMA foreign_keys = ON;')
      h.exec(`CREATE TABLE users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL,
        password_hash TEXT NOT NULL, role TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
      h.exec(`CREATE TABLE grievances (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
        citizen TEXT NOT NULL, category TEXT NOT NULL, department TEXT NOT NULL,
        location TEXT NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL,
        channel TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        sla_hours INTEGER NOT NULL, due_at TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]')`)
      applyPhase1Migration(h)
      writeSchemaVersion(h, 1)
      assert.equal(readSchemaVersion(h), 1)
      assert.ok(
        !h.prepare("SELECT name FROM sqlite_master WHERE name='kb_documents'").get(),
        'arrange: a version-1 database has no knowledge base',
      )
    } finally {
      h.close()
    }
  }

  it('upgrades 1 -> 2, adding the knowledge base and keeping version-1 data', () => {
    const dbPath = tempDb('upgrade')
    buildVersionOne(dbPath)

    // Seed a version-1 row so the upgrade can be shown to preserve data.
    const seed = new DatabaseSync(dbPath)
    seed
      .prepare(
        `INSERT INTO category_master
           (category_id, category, subcategory, responsible_department_id, sla_days, source_file, loaded_at)
         VALUES ('C001','Roads','Potholes','D001',5,'seed.csv',?)`,
      )
      .run(NOW)
    seed.close()

    const r = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(r.ok, true, r.message)
    assert.equal(r.migrated, true, 'a version-1 database still has work to do')
    assert.equal(r.version, SCHEMA_VERSION)

    const tables = tableNames(dbPath)
    assert.ok(tables.includes('kb_documents'), 'the knowledge base was added')
    assert.ok(tables.includes('kb_chunks_fts'))

    const check = new DatabaseSync(dbPath)
    try {
      assert.equal(readSchemaVersion(check), SCHEMA_VERSION)
      const row = check.prepare('SELECT category FROM category_master WHERE category_id = ?').get('C001')
      assert.equal(row.category, 'Roads', 'version-1 data survived the upgrade')
    } finally {
      check.close()
    }
  })

  it('an upgraded database then opens with no capability at all', () => {
    const dbPath = tempDb('upgrade-then-open')
    buildVersionOne(dbPath)
    assert.equal(run(INIT_WITH_CAPABILITY, dbPath).migrated, true)

    const second = run(INIT_WITHOUT_CAPABILITY, dbPath)
    assert.equal(second.ok, true, second.message)
    assert.equal(second.migrated, false)
    assert.equal(second.version, SCHEMA_VERSION)
  })

  it('a version-1 database is REFUSED without migration authorization', () => {
    const dbPath = tempDb('upgrade-refused')
    buildVersionOne(dbPath)

    const r = run(INIT_WITHOUT_CAPABILITY, dbPath)
    assert.equal(r.ok, false, 'a pending upgrade must refuse, not proceed')
    assert.match(r.message, new RegExp(`schema version 1; version ${SCHEMA_VERSION} is required`))
    assert.match(r.message, /npm run migrate/)

    assert.ok(!tableNames(dbPath).includes('kb_documents'), 'nothing was created')
    const check = new DatabaseSync(dbPath)
    try {
      assert.equal(readSchemaVersion(check), 1, 'the version marker is unchanged')
    } finally {
      check.close()
    }
  })
})

describe('schema version: a future version is still refused', () => {
  it('a version newer than this build understands is rejected even with authorization', () => {
    const dbPath = tempDb('future')
    const h = new DatabaseSync(dbPath)
    h.exec('CREATE TABLE marker (id TEXT)')
    writeSchemaVersion(h, SCHEMA_VERSION + 1)
    h.close()

    const r = run(INIT_WITH_CAPABILITY, dbPath)
    assert.equal(r.ok, false)
    assert.match(r.message, new RegExp(`only understands version ${SCHEMA_VERSION}`))
    assert.deepEqual(tableNames(dbPath), ['marker'], 'nothing was created')
  })
})

describe('kb schema: the module opens nothing by itself', () => {
  it('exports DDL as data, not as executed statements', () => {
    assert.match(KB_DOCUMENTS_TABLE.sql, /CREATE TABLE IF NOT EXISTS kb_documents/)
    assert.match(KB_CHUNKS_TABLE.sql, /CREATE TABLE IF NOT EXISTS kb_chunks/)
    assert.match(KB_FTS.sql, /CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts/)
    assert.equal(KB_DOCUMENTS_TABLE.name, 'kb_documents')
  })
})
