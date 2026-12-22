import { DatabaseSync } from 'node:sqlite'

// ---------------------------------------------------------------------------
// Knowledge base storage for retrieval. SCHEMA ONLY - this module creates
// tables and reads them; it ingests nothing and answers nothing.
//
// TWO TIERS, AND THE DIFFERENCE IS NOT COSMETIC
//
//   Tier A  approved PUBLIC documents. Safe to quote to a citizen.
//   Tier B  historical grievance RESOLUTIONS. Officer-only, processed locally,
//           and never sent to an external service or shown to a citizen.
//
// `tier` is NOT NULL with a CHECK on both tables, so a chunk cannot exist
// without declaring which it is. Every retrieval path must pass a tier and
// filter in SQL - the same discipline the duplicate queue uses for department
// scoping, where filtering after the fact would mean another department's data
// had already been loaded.
//
// APPEND-ONLY, INCLUDING SUPERSESSION
//
// There is no UPDATE and no DELETE in this module, and no DELETE anywhere else
// in src/ against these tables. That is why supersession points FORWARD rather
// than backward: a new version carries `supersedes_document_id` naming what it
// replaces, set once at INSERT.
//
// The obvious alternative - a `superseded_by` column on the OLD row, filled in
// later - was rejected precisely because filling it in is an UPDATE, and an
// UPDATE on a history table is how history stops being history. Deriving the
// current version from MAX(version) or from "has no successor" costs one index
// and keeps the guarantee absolute.
//
// THE ONE NARROW EXCEPTION: THE THREE EMBEDDING COLUMNS
//
// data/kbEmbed.js updates EXACTLY these columns of kb_chunks, and nothing
// else, anywhere:
//
//     embedding, embedding_model, embedding_dim
//
// It never writes text, tier, ordinal, document_id, category_id,
// department_id, token_count or created_at; it never INSERTs and never
// DELETEs. The exception is narrow by design and was always anticipated -
// those three columns are declared nullable and documented below as "NULL
// until a later stage generates embeddings", because a vector cannot be
// produced at ingestion time without a provider call that ingestion refuses to
// make.
//
// NOTHING THAT IDENTIFIES OR LOCATES A CHUNK IS MUTABLE. The append-only
// guarantee that matters - that history cannot be rewritten, that a chunk's
// text and provenance are what they were when it was written - is unchanged.
// An embedding is a derived index over text that already exists, not a fact
// about the grievance; filling one in asserts nothing new about the record.
// The CHECK constraint below makes a half-written triple impossible, so the
// column set is either entirely absent or entirely present.
//
// AN EXISTING EMBEDDING IS NEVER OVERWRITTEN. kbEmbed carries
// `embedding IS NULL` in its UPDATE as well as its SELECT, so a row embedded
// between the two is left alone rather than replaced.
//
// FTS5 CONSISTENCY BY CONSTRUCTION
//
// kb_chunks_fts is an EXTERNAL CONTENT table over kb_chunks, kept in step by an
// AFTER INSERT trigger. The indexed column is `text`, which nothing ever
// updates - the embedding exception above touches no indexed column - so an
// insert trigger remains the only one that can ever be needed: there is no
// drift to correct and no delete to mirror. Verified, not assumed: after a
// backfill the rowids are unchanged and SQLite's own integrity-check on
// kb_chunks_fts passes. Application code cannot forget to index a chunk,
// because it never indexes one explicitly.
//
// FTS5 IS OPTIONAL AT MIGRATION TIME. If the runtime lacks it, the two real
// tables are still created and the migration still succeeds; only the lexical
// index is skipped, and the caller is told so by name. Making the whole
// migration - and therefore application startup - fail over an optional SQLite
// module would be a far worse outcome than a degraded search.
//
// The database handle is always INJECTED. This module never imports db.js, so
// it can be exercised against a temporary database without opening the live
// one.
// ---------------------------------------------------------------------------

/** The only two tiers. Stored as a single character, checked by the database. */
export const TIERS = Object.freeze({
  /** Approved public documents. May be quoted to a citizen. */
  PUBLIC: 'A',
  /** Historical resolutions. Officer-only, local processing only. */
  OFFICER: 'B',
})

export const TIER_VALUES = Object.freeze(Object.values(TIERS))

export function isTier(value) {
  return typeof value === 'string' && TIER_VALUES.includes(value)
}

/** Where a document came from. Deliberately small; PDF is not supported yet. */
export const SOURCE_TYPES = Object.freeze({
  TEXT: 'text',
  CSV: 'csv',
  GRIEVANCE_HISTORY: 'grievance_history',
})

export const SOURCE_TYPE_VALUES = Object.freeze(Object.values(SOURCE_TYPES))

export function isSourceType(value) {
  return typeof value === 'string' && SOURCE_TYPE_VALUES.includes(value)
}

export const KB_DOCUMENTS_TABLE = Object.freeze({
  name: 'kb_documents',
  sql: `
    CREATE TABLE IF NOT EXISTS kb_documents (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      title                  TEXT NOT NULL,
      source_file            TEXT NOT NULL,
      source_type            TEXT NOT NULL,
      sha256                 TEXT NOT NULL,
      tier                   TEXT NOT NULL,
      version                INTEGER NOT NULL,
      -- Set once, at insert, on the NEW row. Never an UPDATE of the old one.
      supersedes_document_id INTEGER REFERENCES kb_documents(id),
      category_id            TEXT,
      department_id          TEXT,
      language               TEXT NOT NULL DEFAULT 'en',
      chunk_count            INTEGER NOT NULL DEFAULT 0,
      ingested_at            TEXT NOT NULL,
      CHECK (tier IN ('A', 'B')),
      CHECK (version > 0),
      CHECK (length(sha256) = 64),
      CHECK (length(title) > 0),
      CHECK (length(source_file) > 0),
      -- One row per (source, tier, version): re-ingesting the same bytes is
      -- caught before this fires, and a changed source gets the next version.
      UNIQUE (source_file, tier, version)
    )`,
})

export const KB_CHUNKS_TABLE = Object.freeze({
  name: 'kb_chunks',
  sql: `
    CREATE TABLE IF NOT EXISTS kb_chunks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id     INTEGER NOT NULL REFERENCES kb_documents(id),
      ordinal         INTEGER NOT NULL,
      text            TEXT NOT NULL,
      token_count     INTEGER NOT NULL,
      tier            TEXT NOT NULL,
      category_id     TEXT,
      department_id   TEXT,
      -- NULL until a later stage generates embeddings. A NULL here means
      -- "not semantically indexed yet", never "indexed with an empty vector".
      embedding       BLOB,
      embedding_model TEXT,
      embedding_dim   INTEGER,
      created_at      TEXT NOT NULL,
      CHECK (tier IN ('A', 'B')),
      CHECK (ordinal >= 0),
      CHECK (length(text) > 0),
      CHECK (token_count > 0),
      -- A vector without its model and dimension is unusable and dangerous:
      -- comparing it against a different model's vectors is meaningless.
      CHECK (
        (embedding IS NULL AND embedding_model IS NULL AND embedding_dim IS NULL)
        OR
        (embedding IS NOT NULL AND embedding_model IS NOT NULL AND embedding_dim > 0)
      ),
      UNIQUE (document_id, ordinal)
    )`,
})

export const KB_TABLES = Object.freeze([KB_DOCUMENTS_TABLE, KB_CHUNKS_TABLE])

export const KB_INDEXES = Object.freeze([
  {
    name: 'idx_kb_documents_source',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_documents_source
          ON kb_documents (source_file, tier, version DESC)`,
  },
  {
    name: 'idx_kb_documents_sha',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_documents_sha
          ON kb_documents (sha256, tier)`,
  },
  {
    name: 'idx_kb_documents_supersedes',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_documents_supersedes
          ON kb_documents (supersedes_document_id)`,
  },
  {
    name: 'idx_kb_chunks_document',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_chunks_document
          ON kb_chunks (document_id, ordinal)`,
  },
  {
    // Tier FIRST in both filtering indexes: every retrieval is tier-scoped,
    // so the leading column is the one that is always present.
    name: 'idx_kb_chunks_tier_category',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_chunks_tier_category
          ON kb_chunks (tier, category_id)`,
  },
  {
    name: 'idx_kb_chunks_tier_department',
    sql: `CREATE INDEX IF NOT EXISTS idx_kb_chunks_tier_department
          ON kb_chunks (tier, department_id)`,
  },
])

/** The lexical index and the trigger that keeps it in step. */
export const KB_FTS = Object.freeze({
  name: 'kb_chunks_fts',
  sql: `CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts
        USING fts5(text, content='kb_chunks', content_rowid='id',
                   tokenize = 'unicode61')`,
  triggerName: 'kb_chunks_fts_insert',
  triggerSql: `CREATE TRIGGER IF NOT EXISTS kb_chunks_fts_insert
               AFTER INSERT ON kb_chunks BEGIN
                 INSERT INTO kb_chunks_fts (rowid, text) VALUES (new.id, new.text);
               END`,
})

function hasTable(db, name) {
  return Boolean(
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`)
      .get(name),
  )
}

function hasObject(db, type, name) {
  return Boolean(
    db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name = ?`).get(type, name),
  )
}

/**
 * Is FTS5 usable in this runtime?
 *
 * Probed on a PRIVATE in-memory database so the question can be asked without
 * touching - or starting a transaction on - the database being migrated.
 *
 * @param {function} [openProbeDatabase] test seam
 */
export function isFts5Available(openProbeDatabase) {
  const open =
    typeof openProbeDatabase === 'function' ? openProbeDatabase : () => new DatabaseSync(':memory:')
  let probe = null
  try {
    probe = open()
    probe.exec('CREATE VIRTUAL TABLE fts5_probe USING fts5(body)')
    return true
  } catch {
    return false
  } finally {
    try {
      probe?.close()
    } catch {
      /* nothing to close */
    }
  }
}

/**
 * Create the knowledge-base schema on the supplied database. Idempotent.
 *
 * Runs no transaction of its own, so a caller that already holds one - the
 * Phase 2 migration inside db.js - can include it atomically.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[], ftsCreated: boolean, ftsAvailable: boolean}}
 */
export function createKnowledgeBaseSchema(db, options = {}) {
  const applied = { tablesCreated: [], indexesCreated: [], ftsCreated: false, ftsAvailable: false }

  for (const table of KB_TABLES) {
    if (!hasTable(db, table.name)) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const index of KB_INDEXES) {
    if (!hasObject(db, 'index', index.name)) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  // Optional by design - see the header. A runtime without FTS5 still gets a
  // complete, usable set of real tables.
  applied.ftsAvailable = isFts5Available(options.openProbeDatabase)
  if (applied.ftsAvailable) {
    const existed = hasTable(db, KB_FTS.name)
    db.exec(KB_FTS.sql)
    db.exec(KB_FTS.triggerSql)
    applied.ftsCreated = !existed
  }

  return applied
}

/**
 * Create the lexical index if it is missing, and bring it up to date.
 *
 * WHY THIS EXISTS. createKnowledgeBaseSchema deliberately tolerates a runtime
 * without FTS5 - but the migration still records the schema version, so
 * migrateIfNeeded short-circuits on every later start and NOTHING would ever
 * create the index afterwards. A database migrated on a runtime without FTS5
 * would stay permanently unsearchable, with no path back.
 *
 * It is also not enough to create the table later: the AFTER INSERT trigger
 * only sees NEW chunks, so everything ingested in the meantime would be
 * invisible. That is what the rebuild is for.
 *
 * IDEMPOTENT. When the table and trigger are already present nothing is
 * rebuilt, so calling this routinely costs two catalogue lookups.
 *
 * @returns {{available: boolean, created: boolean, triggerCreated: boolean,
 *            rebuilt: boolean, indexed: number|null}}
 */
export function repairKnowledgeBaseIndex(db, options = {}) {
  if (!hasTable(db, KB_CHUNKS_TABLE.name)) {
    throw new Error('[knowledgeBase] kb_chunks does not exist; run the migration first')
  }

  if (!isFts5Available(options.openProbeDatabase)) {
    // Honest about the degraded state rather than reporting a repair that did
    // not happen. Lexical search stays unavailable; ingestion still works.
    return { available: false, created: false, triggerCreated: false, rebuilt: false, indexed: null }
  }

  const hadTable = hasTable(db, KB_FTS.name)
  const hadTrigger = hasObject(db, 'trigger', KB_FTS.triggerName)

  // All three steps together, or none. A SAVEPOINT rather than BEGIN so this
  // nests inside a caller's transaction - the migration command's, say -
  // instead of failing or committing it. Half a repair, such as a table with
  // no trigger, would quietly stop indexing new chunks.
  const SAVEPOINT = 'kb_repair_index'
  db.exec(`SAVEPOINT ${SAVEPOINT}`)

  let rebuilt = false
  try {
    db.exec(KB_FTS.sql)
    db.exec(KB_FTS.triggerSql)

    // Rebuild only when something was actually missing. A trigger that was
    // absent means chunks were inserted unindexed, so a new trigger alone
    // would leave them invisible for ever.
    if (!hadTable || !hadTrigger) {
      db.exec(`INSERT INTO ${KB_FTS.name}(${KB_FTS.name}) VALUES('rebuild')`)
      rebuilt = true
    }
    db.exec(`RELEASE ${SAVEPOINT}`)
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${SAVEPOINT}`)
      db.exec(`RELEASE ${SAVEPOINT}`)
    } catch {
      /* savepoint already resolved */
    }
    throw error
  }

  return {
    available: true,
    created: !hadTable,
    triggerCreated: !hadTrigger,
    rebuilt,
    indexed: db.prepare(`SELECT COUNT(*) AS n FROM ${KB_FTS.name}`).get().n,
  }
}

// ---------------------------------------------------------------------------
// THE TIER CONTRACT FOR RETRIEVAL - binding on Stage 4.4 and everything after.
//
// The readers below are by-identifier helpers: listDocumentChunks answers
// "what are the chunks of THIS document", which a caller has already been
// authorised to see. They are NOT retrieval, and they do not filter by tier.
//
// ANY query that SEARCHES - that selects chunks by similarity, by MATCH, or by
// any filter the CALLER supplies - must constrain `tier` IN SQL, in the same
// statement, before ranking. Not afterwards in JavaScript: filtering a result
// set that has already been loaded means Tier B text was in the process, in a
// buffer, and one `console.log` from a citizen response.
//
// Tier B additionally carries grievance identifiers in `title` and
// `source_file` ("Resolution H-123", "grievance_history:H-123"). A citation
// list that echoes those fields leaks the identifier even if it withholds the
// text, so citizen-facing projections must filter by tier BEFORE building
// citations, exactly as citizen.js projects a grievance before it is sent.
//
// tests/testArchitecture.test.js asserts that no route references these tables
// today, so adding a retrieval surface is a deliberate act that fails a test
// and forces this contract to be read.
// ---------------------------------------------------------------------------

/**
 * Documents that nothing supersedes, newest version per source first.
 *
 * "Current" is DERIVED, never stored, because storing it would mean updating
 * an old row. A document is current when no other row names it as the one it
 * supersedes.
 */
export function listCurrentDocuments(db, tier = null) {
  const sql = `
    SELECT d.*
    FROM kb_documents d
    WHERE d.id NOT IN (
      SELECT supersedes_document_id FROM kb_documents WHERE supersedes_document_id IS NOT NULL
    )
      AND (? IS NULL OR d.tier = ?)
    ORDER BY d.source_file ASC, d.version DESC
  `
  return db.prepare(sql).all(tier, tier)
}

/** Every version of one source, oldest first. History is never pruned. */
export function listDocumentVersions(db, sourceFile, tier) {
  return db
    .prepare(
      `SELECT * FROM kb_documents WHERE source_file = ? AND tier = ? ORDER BY version ASC`,
    )
    .all(sourceFile, tier)
}

/** The chunks of one document, in order. */
export function listDocumentChunks(db, documentId) {
  return db
    .prepare(`SELECT * FROM kb_chunks WHERE document_id = ? ORDER BY ordinal ASC`)
    .all(documentId)
}

/** How many chunks exist, optionally scoped to a tier. */
export function countChunks(db, tier = null) {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM kb_chunks WHERE (? IS NULL OR tier = ?)`)
    .get(tier, tier)
  return row?.n ?? 0
}
