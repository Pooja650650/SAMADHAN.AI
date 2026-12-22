// ---------------------------------------------------------------------------
// EMBEDDING BACKFILL COMMAND - explicit invocation only.
//
//   npm run kb:embed -- --tier=A
//   npm run kb:embed -- --tier=B --batch-size=50
//
// WHY A COMMAND AND NOT A STARTUP STEP. Generating embeddings writes, and it
// contacts a provider. Nothing that does either should happen because a module
// was imported or a server started - the same reasoning that keeps
// src/kbIngestCli.js out of the application's import graph. src/boot.js does
// not reach this file, and no application module imports it.
//
// ARGUMENTS ARE VALIDATED BEFORE ANY DATABASE MODULE IS IMPORTED. That
// ordering is deliberate: config.js resolves the database path at evaluation
// time, so a bad argument must be rejected while nothing has been resolved,
// opened or created.
//
// TARGETING, AND WHY THE DEFAULT IS THE SAFE ONE
//
// The target is whatever DATABASE_PATH resolves to. Like src/kbIngestCli.js
// and unlike src/migrate.js, this command does NOT set SAMADHAN_ALLOW_APP_DB
// by default, so pointing it at the protected application database is refused
// by the Phase 1 guard before anything is opened. --force is required to
// target it deliberately, and even then the schema must already be current:
// this command carries no migration capability and never migrates.
//
// NULL-ONLY. An existing embedding is never overwritten and there is no
// re-model option. Changing models is a different operation with different
// risks; doing it by accident would destroy the only copy of a vector.
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)

/** Exactly the flags this command accepts. Anything else is refused. */
const BOOLEAN_FLAGS = new Set(['force'])
const VALUE_FLAGS = new Set(['tier', 'batch-size'])

/**
 * Parse argv into flags, refusing anything unrecognised.
 *
 * An unknown flag is an ERROR, not something to ignore. A typo such as
 * `--teir=B` that was silently dropped would run against the default tier and
 * look like it had done what was asked.
 */
function parseArguments(argv) {
  const values = new Map()
  const booleans = new Set()

  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      return { error: `unexpected argument "${arg}"; every option starts with --` }
    }
    const body = arg.slice(2)
    const equals = body.indexOf('=')

    if (equals === -1) {
      if (!BOOLEAN_FLAGS.has(body)) {
        return { error: `unknown option "--${body}"` }
      }
      booleans.add(body)
      continue
    }

    const name = body.slice(0, equals)
    if (!VALUE_FLAGS.has(name)) {
      return { error: `unknown option "--${name}"` }
    }
    if (values.has(name)) {
      return { error: `--${name} was given more than once` }
    }
    values.set(name, body.slice(equals + 1))
  }

  return { values, booleans }
}

function usage() {
  console.error(
    'Usage:\n' +
      '  npm run kb:embed -- --tier=A [--batch-size=100]\n' +
      '  npm run kb:embed -- --tier=B [--batch-size=100]\n' +
      '\n' +
      'Options:\n' +
      '  --tier=A|B      REQUIRED. Exactly one tier per invocation.\n' +
      '  --batch-size=N  Rows per batch, 1..200. Default 100.\n' +
      '  --force         Target the protected application database deliberately.\n' +
      '\n' +
      'Only rows with no embedding are processed. An existing embedding is\n' +
      'never overwritten, and there is no re-model option in this command.\n' +
      'The database must already be at the current schema version: this\n' +
      'command never migrates.',
  )
}

// ---------------------------------------------------------------------------
// VALIDATION, ENTIRELY BEFORE ANY IMPORT THAT COULD REACH A DATABASE.
// ---------------------------------------------------------------------------

const parsed = parseArguments(args)
if (parsed.error) {
  console.error(`[kb:embed] FAILED: ${parsed.error}`)
  usage()
  process.exit(1)
}

const forced = parsed.booleans.has('force')

const rawTier = parsed.values.get('tier')
if (rawTier === undefined) {
  console.error('[kb:embed] FAILED: --tier is required and must be exactly A or B.')
  usage()
  process.exit(1)
}
if (rawTier !== 'A' && rawTier !== 'B') {
  console.error(`[kb:embed] FAILED: --tier must be exactly A or B; received "${rawTier}".`)
  usage()
  process.exit(1)
}
const tier = rawTier

const DEFAULT_BATCH = 100
const MAX_BATCH = 200
let batchSize = DEFAULT_BATCH
const rawBatch = parsed.values.get('batch-size')
if (rawBatch !== undefined) {
  const parsedBatch = Number(rawBatch)
  if (!Number.isInteger(parsedBatch) || parsedBatch < 1 || parsedBatch > MAX_BATCH) {
    console.error(
      `[kb:embed] FAILED: --batch-size must be a whole number from 1 to ${MAX_BATCH}; ` +
        `received "${rawBatch}".`,
    )
    process.exit(1)
  }
  batchSize = parsedBatch
}

// Set ONLY after every argument has been validated, and only on an explicit
// --force, so the protected database is refused by the Phase 1 guard on every
// ordinary invocation. This is the last statement before the first import.
if (forced) process.env.SAMADHAN_ALLOW_APP_DB = '1'

// ---------------------------------------------------------------------------
// From here on, modules that resolve the database path may be imported.
// ---------------------------------------------------------------------------

const { PROTECTED_DB_PATH, isProtectedDbPath } = await import('./dbPath.js')
const { config } = await import('./config.js')
const { SCHEMA_VERSION } = await import('./data/migrations.js')
const { TIERS } = await import('./data/knowledgeBase.js')
const { describeProvider } = await import('./data/embeddingProvider.js')
const { BACKFILL_REASONS, backfillEmbeddings, countEmbeddingState, countModelMismatch } =
  await import('./data/kbEmbed.js')
const { initializeDatabase, closeDatabase } = await import('./db.js')

let failed = false

try {
  console.log(`[kb:embed] target database: ${config.dbPath}`)
  console.log(`[kb:embed] tier: ${tier}    batch size: ${batchSize}`)

  if (isProtectedDbPath(config.dbPath) && !forced) {
    console.error(
      '[kb:embed] Refusing to write embeddings into the protected application database.\n' +
        `  application database: ${PROTECTED_DB_PATH}\n` +
        '  - For a disposable database, set DATABASE_PATH to a temporary file.\n' +
        '  - To target the real database deliberately, re-run with --force.\n' +
        'Nothing was opened or modified.',
    )
    throw new Error('protected target refused')
  }

  // ---- provider preflight, BEFORE a single row is read --------------------
  const provider = describeProvider()
  if (!provider.configured) {
    console.error(
      '[kb:embed] FAILED: no embedding provider is configured.\n' +
        '  Set EMBEDDING_MODEL and EMBEDDING_DIM. Neither is guessed, because a\n' +
        '  wrong dimension would score every query against vectors it does not match.',
    )
    throw new Error('embedding provider not configured')
  }
  console.log(`[kb:embed] model: ${provider.model}    dimension: ${provider.dimension}`)
  console.log(`[kb:embed] provider is local (loopback): ${provider.local}`)

  if (tier === TIERS.OFFICER && !provider.tierBSupported) {
    console.error(
      '[kb:embed] FAILED: Tier B is officer-only historical material and is processed\n' +
        '  LOCALLY ONLY. The configured embedding provider is not a loopback address,\n' +
        '  so no Tier B text may be sent to it. Nothing was read and nothing was sent.\n' +
        '  - Point EMBEDDING_BASE_URL at a local provider (for example Ollama on\n' +
        '    http://127.0.0.1:11434) to embed Tier B.',
    )
    throw new Error('tier B refused for a non-local provider')
  }

  // NO migration capability: the schema must already be current, exactly as
  // the ingestion command requires.
  const { db } = initializeDatabase()

  // ---- model visibility, BEFORE processing --------------------------------
  const before = countEmbeddingState(db, tier)
  const mismatch = countModelMismatch(before, provider.model)

  console.log(`[kb:embed] expected schema version: ${SCHEMA_VERSION}`)
  console.log(`[kb:embed] tier ${tier}: ${before.pending} chunk(s) awaiting an embedding`)
  if (before.byModel.length === 0) {
    console.log('[kb:embed] tier ' + tier + ': nothing is embedded yet')
  } else {
    for (const row of before.byModel) {
      const marker = row.model === provider.model ? '' : '  <-- DIFFERENT MODEL'
      console.log(
        `[kb:embed]   already embedded: ${row.count} with ${row.model} (dim ${row.dimension})${marker}`,
      )
    }
  }

  if (mismatch > 0) {
    console.warn(
      `[kb:embed] WARNING: ${mismatch} chunk(s) in tier ${tier} were embedded with a model\n` +
        `  other than the configured "${provider.model}". They are NOT overwritten and NOT\n` +
        '  re-embedded by this command. Retrieval matches on the model name, so those\n' +
        '  rows are invisible to a search using the current model - the corpus is split.\n' +
        '  Re-embedding an existing corpus is a separate, deliberate operation.',
    )
  }

  if (before.pending === 0) {
    console.log(`[kb:embed] nothing to do: every tier ${tier} chunk already has an embedding.`)
  } else {
    const result = await backfillEmbeddings(
      db,
      { tier, batchSize },
      {
        onBatch: (batch) => {
          console.log(
            `[kb:embed]   batch ${batch.batch}: selected ${batch.selected}, ` +
              `written ${batch.written}, succeeded so far ${batch.succeeded}`,
          )
        },
      },
    )

    console.log('[kb:embed] ---------------------------------------------')
    console.log(`[kb:embed] batches processed      : ${result.batches}`)
    console.log(`[kb:embed] chunks selected        : ${result.selected}`)
    console.log(`[kb:embed] embeddings written     : ${result.succeeded}`)
    console.log(`[kb:embed] retryable failures     : ${result.retryableFailures}`)
    console.log(`[kb:embed] terminal failures      : ${result.terminalFailures}`)
    console.log(`[kb:embed] skipped (already done) : ${result.skippedConcurrent}`)
    console.log(`[kb:embed] provider attempts      : ${result.attempts} (${result.retries} retries)`)
    console.log(`[kb:embed] peak concurrency       : ${result.peakConcurrency}`)
    console.log(`[kb:embed] remaining unembedded   : ${result.pendingAfter}`)

    if (!result.balanced) {
      console.error(
        '[kb:embed] ACCOUNTING ERROR: the outcome counts do not add up to the number of\n' +
          '  rows selected. Treat this run as unreliable and report it.',
      )
      failed = true
    }

    if (result.failures.length > 0) {
      // IDS AND REASONS ONLY. No chunk text, no title, no vector.
      const byReason = new Map()
      for (const failure of result.failures) {
        if (!byReason.has(failure.reason)) byReason.set(failure.reason, [])
        byReason.get(failure.reason).push(failure.chunkId)
      }
      console.warn('[kb:embed] failures by reason:')
      for (const [reason, ids] of byReason) {
        const shown = ids.slice(0, 20).join(', ')
        const more = ids.length > 20 ? ` (and ${ids.length - 20} more)` : ''
        console.warn(`[kb:embed]   ${reason}: ${ids.length} chunk(s) -> ${shown}${more}`)
      }
      console.warn(
        '[kb:embed] Those rows still have NO embedding. Fix the underlying problem and\n' +
          '  re-run this command: it processes only rows that are still unembedded.',
      )
    }

    if (result.reason === BACKFILL_REASONS.MAX_BATCHES_REACHED) {
      console.warn('[kb:embed] stopped at the batch ceiling; rows remain. Re-run to continue.')
    }

    if (result.terminalFailures > 0 || result.retryableFailures > 0) failed = true
    if (result.pendingAfter > 0) {
      console.warn(
        `[kb:embed] ${result.pendingAfter} chunk(s) in tier ${tier} remain unembedded.`,
      )
    } else {
      console.log(`[kb:embed] tier ${tier} is fully embedded.`)
    }
  }

  console.log(
    '[kb:embed] No document was created, no chunk was inserted, and no existing\n' +
      '  embedding was overwritten. Only the three embedding columns were written.',
  )
} catch (error) {
  console.error(`[kb:embed] FAILED: ${error.message}`)
  failed = true
} finally {
  closeDatabase()
  if (failed) process.exitCode = 1
}
