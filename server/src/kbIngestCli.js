// ---------------------------------------------------------------------------
// KNOWLEDGE-BASE INGESTION COMMAND - explicit invocation only.
//
//   npm run kb:ingest -- --source=<file> --title="..." [--tier=A]
//   npm run kb:ingest -- --history
//
// WHY A COMMAND AND NOT A STARTUP STEP. Ingestion writes. Nothing that writes
// should happen because a module was imported or because a server started -
// that is the lesson the database-safety work in this project exists to
// encode. src/boot.js does not reach this file, and this file is never
// imported by the application.
//
// TARGETING, AND WHY THE DEFAULT IS THE SAFE ONE
//
// The target is whatever DATABASE_PATH resolves to. Unlike src/migrate.js,
// this command does NOT set SAMADHAN_ALLOW_APP_DB by default, so pointing it
// at the protected application database is refused by the Phase 1 guard before
// anything is opened. --force is required to target it deliberately, and even
// then the schema must already be current: this command never migrates.
//
// NO EMBEDDINGS ARE GENERATED. No provider is configured and none is called.
// The result is LEXICAL-READY, not semantically indexed, and the output says
// so rather than implying a working vector search.
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)

const flag = (name) => args.includes(`--${name}`)
const value = (name) => {
  const prefix = `--${name}=`
  const found = args.find((arg) => arg.startsWith(prefix))
  return found === undefined ? null : found.slice(prefix.length)
}

const forced = flag('force')
const wantsHistory = flag('history')
const sourcePath = value('source')
const title = value('title')
const tierArg = value('tier')
const categoryId = value('category')
const departmentId = value('department')
const limitArg = value('limit')

// Set ONLY on an explicit --force, so the protected database is refused by the
// Phase 1 guard on every ordinary invocation.
if (forced) process.env.SAMADHAN_ALLOW_APP_DB = '1'

const fs = await import('node:fs')
const path = await import('node:path')
const { PROTECTED_DB_PATH, isProtectedDbPath } = await import('./dbPath.js')
const { config } = await import('./config.js')
const { SCHEMA_VERSION } = await import('./data/migrations.js')
const { TIERS, SOURCE_TYPES, countChunks, isTier, repairKnowledgeBaseIndex } = await import(
  './data/knowledgeBase.js'
)
const { INGEST_OUTCOMES, ingestDocument, ingestHistoricalResolutions } = await import(
  './data/kbIngest.js'
)
const { initializeDatabase, closeDatabase } = await import('./db.js')

function usage() {
  console.error(
    'Usage:\n' +
      '  npm run kb:ingest -- --source=<file> --title="Document title" [--tier=A]\n' +
      '                       [--category=<id>] [--department=<id>]\n' +
      '  npm run kb:ingest -- --history [--limit=<n>]\n' +
      '                       ingest historical resolutions (Tier B)\n' +
      '\n' +
      'Options:\n' +
      '  --force   target the protected application database deliberately\n' +
      '\n' +
      'The database must already be at schema version ' +
      `${SCHEMA_VERSION}. This command never migrates.`,
  )
}

let failed = false

try {
  console.log(`[kb:ingest] target database: ${config.dbPath}`)

  if (!wantsHistory && !sourcePath) {
    usage()
    throw new Error('either --source or --history is required')
  }
  if (wantsHistory && sourcePath) {
    throw new Error('--source and --history are mutually exclusive')
  }

  if (isProtectedDbPath(config.dbPath) && !forced) {
    console.error(
      '[kb:ingest] Refusing to ingest into the protected application database.\n' +
        `  application database: ${PROTECTED_DB_PATH}\n` +
        '  - For a disposable database, set DATABASE_PATH to a temporary file.\n' +
        '  - To target the real database deliberately, re-run with --force.\n' +
        'Nothing was opened or modified.',
    )
    throw new Error('protected target refused')
  }

  // NO migration capability: the schema must already be current. A pending
  // migration is refused here exactly as it is at startup.
  const { db } = initializeDatabase()

  // Before writing anything: make sure the lexical index exists and covers
  // what is already stored. A database migrated on a runtime without FTS5
  // would otherwise stay unsearchable for ever, because the schema version is
  // already current and the migration never runs again.
  const index = repairKnowledgeBaseIndex(db)
  if (!index.available) {
    console.warn(
      '[kb:ingest] FTS5 is not available in this runtime. Documents will be stored, ' +
        'but there is no lexical index and no lexical search.',
    )
  } else if (index.created || index.triggerCreated) {
    console.log(
      `[kb:ingest] repaired the lexical index (created=${index.created}, ` +
        `trigger=${index.triggerCreated}); rebuilt over ${index.indexed} existing chunks.`,
    )
  }

  let summary

  if (wantsHistory) {
    // An explicit --limit is validated rather than silently coerced: a typo
    // that quietly became NaN would fall back to the default and the run would
    // claim to have considered more than the operator asked for.
    let limit
    if (limitArg !== null) {
      limit = Number(limitArg)
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`--limit must be a positive integer; received ${limitArg}`)
      }
    }

    console.log('[kb:ingest] tier B - historical resolutions (officer-only, local only)')
    summary = ingestHistoricalResolutions(db, limit === undefined ? {} : { limit })
    console.log(
      `[kb:ingest] considered ${summary.considered} of ${summary.eligibleTotal} eligible records`,
    )
    if (summary.truncated) {
      // Never let a partial run look like a complete one.
      console.warn(
        `[kb:ingest] TRUNCATED: ${summary.notConsidered} eligible records were NOT considered, ` +
          `because the limit is ${summary.limit}. This run did not ingest the full history.`,
      )
    }
    console.log(`[kb:ingest] documents written: ${summary.documents}, chunks: ${summary.chunks}`)
    console.log(`[kb:ingest] already present (unchanged): ${summary.unchanged}`)
    for (const [reason, count] of Object.entries(summary.skipped)) {
      if (count > 0) console.log(`[kb:ingest]   skipped ${reason}: ${count}`)
    }
  } else {
    const tier = tierArg ?? TIERS.PUBLIC
    if (!isTier(tier)) throw new Error(`--tier must be A or B; received ${tier}`)
    if (tier === TIERS.OFFICER) {
      throw new Error(
        'Tier B is produced only from historical records, via --history. A file cannot be ' +
          'declared officer-only knowledge without the provenance that makes it so.',
      )
    }
    if (!title) throw new Error('--title is required for a file source')

    const resolved = path.resolve(sourcePath)
    if (!fs.existsSync(resolved)) throw new Error(`source file not found: ${resolved}`)

    const extension = path.extname(resolved).toLowerCase()
    if (extension === '.pdf') {
      throw new Error(
        'PDF is not supported. Convert it to UTF-8 text externally and ingest the .txt; ' +
          'the original PDF is left untouched.',
      )
    }
    const sourceType = extension === '.csv' ? SOURCE_TYPES.CSV : SOURCE_TYPES.TEXT

    const text = fs.readFileSync(resolved, 'utf8')
    const result = ingestDocument(db, {
      title,
      sourceFile: path.basename(resolved),
      sourceType,
      text,
      tier: TIERS.PUBLIC,
      categoryId,
      departmentId,
    })

    if (result.outcome === INGEST_OUTCOMES.UNCHANGED) {
      console.log(
        `[kb:ingest] unchanged - these exact bytes are already stored as version ${result.version}.`,
      )
    } else if (result.outcome === INGEST_OUTCOMES.SUPERSEDED) {
      console.log(
        `[kb:ingest] superseded - wrote version ${result.version}, replacing document ` +
          `${result.supersedesDocumentId}. The previous version was kept.`,
      )
      console.log(`[kb:ingest] chunks written: ${result.chunksWritten}`)
    } else if (result.outcome === INGEST_OUTCOMES.INGESTED) {
      console.log(`[kb:ingest] ingested as version ${result.version}.`)
      console.log(`[kb:ingest] chunks written: ${result.chunksWritten}`)
    } else {
      console.warn(`[kb:ingest] nothing stored: ${result.skipped}`)
    }
  }

  console.log(
    `[kb:ingest] knowledge base now holds ${countChunks(db)} chunks ` +
      `(tier A: ${countChunks(db, TIERS.PUBLIC)}, tier B: ${countChunks(db, TIERS.OFFICER)}).`,
  )
  console.log(
    '[kb:ingest] LEXICAL-READY ONLY. No embeddings were generated and no embedding ' +
      'provider was contacted, so semantic search is not yet available.',
  )
} catch (error) {
  console.error(`[kb:ingest] FAILED: ${error.message}`)
  failed = true
} finally {
  closeDatabase()
  if (failed) process.exitCode = 1
}
