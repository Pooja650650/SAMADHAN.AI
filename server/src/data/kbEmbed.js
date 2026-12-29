import { config } from '../config.js'
import { encodeVector } from './embeddings.js'
import {
  EMBEDDING_REASONS,
  canEmbedTier,
  embed as defaultEmbed,
  isEmbeddingConfigured,
} from './embeddingProvider.js'
import { isTier } from './knowledgeBase.js'

// ---------------------------------------------------------------------------
// EMBEDDING BACKFILL. Bounded, resumable, and the ONLY writer of the three
// embedding columns.
//
// NO DATABASE IMPORT. The handle is injected, exactly as kbRetrieval.js and
// kbIngest.js do, so every test runs against a temporary or in-memory database
// and this module can never reach the application one.
//
// NOT AN INGESTION PATH. kbIngest.js is INSERT-oriented: calling it to add
// embeddings would create duplicate documents and new chunks. This module
// never inserts anything. It reads chunks that already exist and fills in the
// vectors they were created without.
//
// ---------------------------------------------------------------------------
// THE NARROW APPEND-ONLY EXCEPTION
//
// knowledgeBase.js documents kb_documents and kb_chunks as append-only, and
// that remains true of everything that identifies or locates a chunk. This
// module updates EXACTLY THREE COLUMNS:
//
//     embedding, embedding_model, embedding_dim
//
// and no others. It never touches text, tier, ordinal, document_id,
// category_id, department_id, token_count or created_at; it never INSERTs and
// never DELETEs. The schema anticipated this - those columns are documented as
// "NULL until a later stage generates embeddings" - and the CHECK constraint
// makes a half-written triple impossible at the database level.
//
// THE FTS INDEX IS UNAFFECTED, and that was verified rather than assumed:
// kb_chunks_fts is an external-content table over `text`, which this module
// does not write, so no row is re-indexed, no rowid moves, and SQLite's own
// integrity-check passes after a backfill.
//
// ---------------------------------------------------------------------------
// NULL-ONLY. AN EXISTING EMBEDDING IS NEVER OVERWRITTEN.
//
// Every selection carries `embedding IS NULL`, and so does every UPDATE - the
// predicate is repeated in the write, not merely in the read, so a row that
// was embedded by someone else between the two is left alone and counted as
// skipped rather than silently overwritten. There is no re-model option in
// this phase: changing models is a different operation with different risks,
// and doing it by accident would destroy the only copy of a vector.
//
// ---------------------------------------------------------------------------
// WHY A WORKER POOL AND NOT Promise.all
//
// embeddingProvider declines rather than queues: once `maxConcurrent` calls
// are in flight, the next returns SATURATED. Measured, ten parallel calls
// against a ceiling of four produced four vectors and six SATURATED - so a
// naive `Promise.all(batch.map(embed))` would appear to run a whole batch
// while silently dropping most of it. The pool below never has more than
// `maxConcurrent` calls outstanding, and SATURATED is treated as "come back
// shortly", never as failure and never as done.
//
// NO TRANSACTION IS EVER HELD ACROSS AN await. Each batch is embedded first,
// with no transaction open at all, and only then written in one short
// synchronous transaction. Holding SQLite's write lock across provider
// latency would block every other writer in the process for the duration.
// ---------------------------------------------------------------------------

/** Rows selected per batch when a caller states no preference. */
export const DEFAULT_BATCH_SIZE = 100

/** Hard ceiling on a batch, enforced here rather than only in the CLI. */
export const MAX_BATCH_SIZE = 200

/** Attempts per row, including the first. Small and fixed: never retry forever. */
export const MAX_ATTEMPTS = 3

/** First backoff step. Doubles per attempt, capped at MAX_BACKOFF_MS. */
export const BASE_BACKOFF_MS = 100

/** Longest a worker will wait before trying a row again. */
export const MAX_BACKOFF_MS = 2000

/** How a row ended. Every selected row lands in exactly one of these. */
export const ROW_STATUS = Object.freeze({
  /** A vector was produced AND written. */
  SUCCESS: 'SUCCESS',
  /** Transient failure, attempts exhausted. The row stays NULL for a later run. */
  RETRYABLE_FAILURE: 'RETRYABLE_FAILURE',
  /** Deterministic failure. Retrying this run would change nothing. */
  TERMINAL_FAILURE: 'TERMINAL_FAILURE',
  /** Someone else embedded it between the select and the write. Left alone. */
  SKIPPED_CONCURRENT: 'SKIPPED_CONCURRENT',
})

/** Why a whole run refused to start, or stopped. */
export const BACKFILL_REASONS = Object.freeze({
  INVALID_DATABASE: 'INVALID_DATABASE',
  INVALID_TIER: 'INVALID_TIER',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  TIER_B_REMOTE_REFUSED: 'TIER_B_REMOTE_REFUSED',
  /** Nothing left with a NULL embedding in this tier. */
  COMPLETE: 'COMPLETE',
  /** The caller's batch ceiling was reached; rows remain. */
  MAX_BATCHES_REACHED: 'MAX_BATCHES_REACHED',
})

/**
 * Provider failures worth trying again.
 *
 * SATURATED is the common one and is not an error at all - it means the
 * process is already at its outbound ceiling. TIMEOUT and NETWORK are genuine
 * transients. HTTP_ERROR is decided by status, below, because a 503 is
 * temporary and a 404 ("model not pulled") never will be.
 */
const RETRYABLE_REASONS = new Set([
  EMBEDDING_REASONS.SATURATED,
  EMBEDDING_REASONS.TIMEOUT,
  EMBEDDING_REASONS.NETWORK,
])

/** HTTP statuses worth asking again. Everything else is a standing fault. */
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/**
 * Is this failure worth another attempt?
 *
 * Everything not named here is TERMINAL for this run: DIMENSION_MISMATCH,
 * ZERO_NORM, NON_FINITE, INVALID_RESPONSE and INVALID_INPUT all describe a
 * deterministic disagreement between this corpus and this provider, and
 * retrying them is a loop that cannot end. A chunk longer than the provider's
 * input limit is the clearest case: it will be exactly as long next time.
 */
export function isRetryableReason(reason, httpStatus) {
  if (RETRYABLE_REASONS.has(reason)) return true
  if (reason === EMBEDDING_REASONS.HTTP_ERROR) {
    return Number.isInteger(httpStatus) && RETRYABLE_STATUSES.has(httpStatus)
  }
  return false
}

/** Capped exponential backoff with jitter. Never negative, never unbounded. */
export function backoffFor(attempt, random = Math.random) {
  const exponential = BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1)
  const capped = Math.min(MAX_BACKOFF_MS, exponential)
  const jitter = Number(random())
  const scale = Number.isFinite(jitter) ? Math.min(1, Math.max(0, jitter)) : 1
  // Half the delay is fixed, half is jittered: a SATURATED burst spreads out
  // instead of every worker returning at the same instant.
  return Math.round(capped / 2 + (capped / 2) * scale)
}

function readBatchSize(value) {
  const requested = Number.isInteger(value) && value > 0 ? value : DEFAULT_BATCH_SIZE
  return Math.min(MAX_BATCH_SIZE, requested)
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// SQL. Every statement is tier-scoped, which is both a privacy requirement and
// what the architecture tripwire enforces: an unconstrained
// `... FROM kb_chunks WHERE embedding IS NULL` would fail it, and rightly so.
// ---------------------------------------------------------------------------

/**
 * The next batch of unembedded chunks, after a cursor.
 *
 * THE CURSOR MATTERS. A failed row stays NULL by design, so selecting purely
 * on `embedding IS NULL` would hand the same failing rows back on the next
 * iteration for ever. Advancing past them bounds the run; they remain NULL and
 * a LATER invocation, starting from zero again, will retry them once whatever
 * caused the failure has been fixed.
 */
const SELECT_PENDING = `
  SELECT c.id AS chunk_id, c.text AS text
  FROM kb_chunks c
  WHERE c.tier = ?
    AND c.embedding IS NULL
    AND c.id > ?
  ORDER BY c.id ASC
  LIMIT ?
`

/** Rows still awaiting an embedding in one tier. */
const COUNT_PENDING = `
  SELECT COUNT(*) AS n FROM kb_chunks WHERE tier = ? AND embedding IS NULL
`

/** What is already embedded in one tier, grouped by the model that did it. */
const COUNT_BY_MODEL = `
  SELECT embedding_model AS model, embedding_dim AS dimension, COUNT(*) AS n
  FROM kb_chunks
  WHERE tier = ? AND embedding IS NOT NULL
  GROUP BY embedding_model, embedding_dim
  ORDER BY embedding_model ASC
`

/**
 * Write one complete triple.
 *
 * `embedding IS NULL` is repeated HERE, not just in the select. Between the
 * two, another process may have embedded this row; without the predicate this
 * UPDATE would overwrite it. With it, the write simply affects no rows and the
 * caller counts a skip.
 */
const UPDATE_EMBEDDING = `
  UPDATE kb_chunks
  SET embedding = ?, embedding_model = ?, embedding_dim = ?
  WHERE id = ? AND embedding IS NULL
`

/**
 * What this tier looks like right now: how much is done, by which model, and
 * how much is left.
 *
 * COUNTS ONLY. No chunk text, no document title, no vector - nothing here can
 * carry corpus content into a log.
 *
 * @returns {Readonly<{tier: string, pending: number, embedded: number,
 *                     byModel: ReadonlyArray<{model: string, dimension: number, count: number}>}>}
 */
export function countEmbeddingState(database, tier) {
  if (!database || typeof database.prepare !== 'function') {
    throw new Error('[kbEmbed] a database handle is required; none was supplied')
  }
  if (!isTier(tier)) throw new Error(`[kbEmbed] tier must be A or B; received ${String(tier)}`)

  const pending = database.prepare(COUNT_PENDING).get(tier).n
  const byModel = database
    .prepare(COUNT_BY_MODEL)
    .all(tier)
    .map((row) =>
      Object.freeze({ model: row.model, dimension: row.dimension, count: row.n }),
    )

  return Object.freeze({
    tier,
    pending,
    embedded: byModel.reduce((total, row) => total + row.count, 0),
    byModel: Object.freeze(byModel),
  })
}

/**
 * How many embedded rows in this tier were produced by a DIFFERENT model than
 * the one configured now.
 *
 * Exists because the mismatch is otherwise invisible: retrieval matches
 * `embedding_model = ?` in SQL, so a corpus embedded with another model simply
 * returns nothing and reads as "not indexed yet". An operator deserves to be
 * told the difference.
 */
export function countModelMismatch(state, configuredModel) {
  return state.byModel
    .filter((row) => row.model !== configuredModel)
    .reduce((total, row) => total + row.count, 0)
}

/**
 * Run a bounded pool over `items`, never exceeding `size` concurrent handlers.
 *
 * Promise.all is applied to the WORKERS, whose number is bounded, never to the
 * items. That is the difference between respecting the provider's ceiling and
 * flooding past it.
 */
async function runPool(items, size, handler) {
  const results = new Array(items.length)
  let next = 0
  let peak = 0
  let active = 0

  const worker = async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      active += 1
      if (active > peak) peak = active
      try {
        results[index] = await handler(items[index], index)
      } finally {
        active -= 1
      }
    }
  }

  const workerCount = Math.max(1, Math.min(size, items.length))
  await Promise.all(Array.from({ length: workerCount }, worker))
  return { results, peak, workerCount }
}

/**
 * Embed one chunk, retrying only what is worth retrying.
 *
 * Returns the outcome AND the attempt count, so the caller's accounting is
 * exact rather than estimated.
 */
async function embedWithRetry(text, tier, options) {
  const { embedImpl, embedSettings, sleep, random, maxAttempts } = options
  let last = { reason: EMBEDDING_REASONS.NOT_CONFIGURED, httpStatus: undefined }
  let attempts = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts += 1

    let outcome
    try {
      outcome = await embedImpl(text, { tier, settings: embedSettings })
    } catch {
      // embed() is documented never to throw; a seam that does is treated as a
      // transport failure rather than being allowed to abort the batch.
      outcome = { ok: false, reason: EMBEDDING_REASONS.NETWORK }
    }

    if (outcome?.ok) {
      return { ok: true, vector: outcome.vector, model: outcome.model, dimension: outcome.dimension, attempts }
    }

    last = { reason: outcome?.reason ?? EMBEDDING_REASONS.NETWORK, httpStatus: outcome?.httpStatus }

    if (!isRetryableReason(last.reason, last.httpStatus)) {
      return { ok: false, reason: last.reason, terminal: true, attempts }
    }
    // A worker that has just been told SATURATED must not come straight back.
    if (attempt < maxAttempts) await sleep(backoffFor(attempt, random))
  }

  return { ok: false, reason: last.reason, terminal: false, attempts }
}

/**
 * Fill in missing embeddings for ONE tier.
 *
 * @param {object} database   injected handle; never opened here
 * @param {object} input
 * @param {string} input.tier            exactly one of TIERS
 * @param {number} [input.batchSize]     capped at MAX_BATCH_SIZE
 * @param {number} [input.maxBatches]    bound on a single run
 * @param {object} [context]
 * @param {object} [context.embedSettings]  defaults to config.embedding
 * @param {function} [context.embedImpl]    defaults to embeddingProvider.embed
 * @param {function} [context.sleep]        test seam; never waits in tests
 * @param {function} [context.random]       test seam for backoff jitter
 * @param {function} [context.onBatch]      progress callback; counts only
 * @returns {Promise<Readonly<object>>} structured statistics; never throws for
 *          a provider problem
 */
export async function backfillEmbeddings(database, input = {}, context = {}) {
  const embedSettings = context.embedSettings ?? config.embedding
  const embedImpl = context.embedImpl ?? defaultEmbed
  const sleep = context.sleep ?? realSleep
  const random = context.random ?? Math.random
  const maxAttempts =
    Number.isInteger(context.maxAttempts) && context.maxAttempts > 0
      ? context.maxAttempts
      : MAX_ATTEMPTS

  const summary = {
    ok: false,
    tier: null,
    reason: null,
    model: null,
    dimension: null,
    batchSize: 0,
    batches: 0,
    selected: 0,
    succeeded: 0,
    retryableFailures: 0,
    terminalFailures: 0,
    skippedConcurrent: 0,
    attempts: 0,
    retries: 0,
    peakConcurrency: 0,
    workers: 0,
    /** Chunk IDS and reasons only. Never text, never a vector. */
    failures: [],
    pendingBefore: 0,
    pendingAfter: 0,
  }

  /**
   * Finish, MEASURING the accounting rather than asserting it.
   *
   * `balanced` carries no default and is not a field of `summary`, because a
   * default is exactly how this went wrong before: the flag was initialised to
   * true and the early return on a failed write left it that way, so a value
   * that was never computed was reported as proof that it had been. It is now
   * derived here, at the single exit point every path goes through, and
   * written LAST so no caller can supply one through `extra`.
   */
  const done = (reason, extra = {}) => {
    const accounted =
      summary.succeeded +
      summary.retryableFailures +
      summary.terminalFailures +
      summary.skippedConcurrent
    return Object.freeze({
      ...summary,
      reason,
      failures: Object.freeze(summary.failures),
      ...extra,
      /** Do the outcome buckets add up to the selection? Measured, never assumed. */
      balanced: accounted === summary.selected,
    })
  }

  if (!database || typeof database.prepare !== 'function') {
    return done(BACKFILL_REASONS.INVALID_DATABASE)
  }
  if (!isTier(input.tier)) return done(BACKFILL_REASONS.INVALID_TIER)
  summary.tier = input.tier

  // FAIL BEFORE PROCESSING, not row by row. A missing model or a remote
  // provider for Tier B is a standing condition: discovering it on every chunk
  // would produce thousands of identical failures instead of one clear refusal.
  if (!isEmbeddingConfigured(embedSettings)) return done(BACKFILL_REASONS.NOT_CONFIGURED)
  if (!canEmbedTier(input.tier, embedSettings)) {
    return done(BACKFILL_REASONS.TIER_B_REMOTE_REFUSED)
  }

  summary.model = embedSettings.model
  summary.dimension = embedSettings.dimension
  summary.batchSize = readBatchSize(input.batchSize)
  summary.pendingBefore = database.prepare(COUNT_PENDING).get(input.tier).n

  const maxBatches =
    Number.isInteger(input.maxBatches) && input.maxBatches > 0 ? input.maxBatches : Infinity

  const select = database.prepare(SELECT_PENDING)
  const update = database.prepare(UPDATE_EMBEDDING)

  // Advances past rows this run has already handled - including failed ones,
  // which stay NULL and are picked up by a LATER invocation.
  let cursor = 0
  let stopped = BACKFILL_REASONS.COMPLETE

  while (summary.batches < maxBatches) {
    const rows = select.all(input.tier, cursor, summary.batchSize)
    if (rows.length === 0) {
      stopped = BACKFILL_REASONS.COMPLETE
      break
    }

    summary.batches += 1
    summary.selected += rows.length
    cursor = rows[rows.length - 1].chunk_id

    // ---- PHASE 1: embed. Asynchronous, bounded, NO TRANSACTION OPEN. -------
    const workerCeiling = Math.max(1, Number(embedSettings.maxConcurrent) || 1)
    const pooled = await runPool(rows, workerCeiling, (row) =>
      embedWithRetry(row.text, input.tier, { embedImpl, embedSettings, sleep, random, maxAttempts }),
    )
    summary.workers = Math.max(summary.workers, pooled.workerCount)
    summary.peakConcurrency = Math.max(summary.peakConcurrency, pooled.peak)

    // Encode before the transaction so no CPU work happens under the lock, and
    // so an unencodable vector is a row-level failure rather than a batch one.
    const writable = []
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      const outcome = pooled.results[i]
      summary.attempts += outcome.attempts
      summary.retries += Math.max(0, outcome.attempts - 1)

      if (!outcome.ok) {
        const status = outcome.terminal
          ? ROW_STATUS.TERMINAL_FAILURE
          : ROW_STATUS.RETRYABLE_FAILURE
        if (outcome.terminal) summary.terminalFailures += 1
        else summary.retryableFailures += 1
        summary.failures.push(
          Object.freeze({
            chunkId: row.chunk_id,
            status,
            reason: outcome.reason,
            attempts: outcome.attempts,
          }),
        )
        continue
      }

      try {
        writable.push({
          chunkId: row.chunk_id,
          blob: encodeVector(outcome.vector),
          model: outcome.model,
          dimension: outcome.dimension,
          // Carried so that a failure recorded for this row LATER - if the
          // batch write does not land - can report what the row actually cost,
          // rather than contradicting the aggregate attempt count.
          attempts: outcome.attempts,
        })
      } catch {
        // The provider validated it, so this should be unreachable; if the
        // encoding ever disagrees, the row fails rather than the batch.
        summary.terminalFailures += 1
        summary.failures.push(
          Object.freeze({
            chunkId: row.chunk_id,
            status: ROW_STATUS.TERMINAL_FAILURE,
            reason: EMBEDDING_REASONS.INVALID_RESPONSE,
            attempts: outcome.attempts,
          }),
        )
      }
    }

    // ---- PHASE 2: write. Synchronous, short, and the only transaction. -----
    if (writable.length > 0) {
      // COUNTED LOCALLY, FOLDED IN ONLY ON COMMIT.
      //
      // The totals must never describe a transaction that did not land. An
      // earlier version incremented the summary inside the transaction and
      // subtracted on failure, which could not undo itself exactly: rows
      // counted as skipped were subtracted from `succeeded`, so a failed
      // COMMIT left the buckets disagreeing with the selection. Keeping the
      // batch's own counters separate makes the rollback exact.
      let batchSucceeded = 0
      let batchSkipped = 0

      database.exec('BEGIN IMMEDIATE')
      try {
        for (const item of writable) {
          const changes = Number(
            update.run(item.blob, item.model, item.dimension, item.chunkId).changes,
          )
          // SUCCESS MEANS WRITTEN, not "the provider answered". A row another
          // process embedded first affects no rows and is counted as skipped.
          if (changes === 1) batchSucceeded += 1
          else batchSkipped += 1
        }
        database.exec('COMMIT')
        summary.succeeded += batchSucceeded
        summary.skippedConcurrent += batchSkipped
      } catch (error) {
        try {
          database.exec('ROLLBACK')
        } catch {
          /* already resolved */
        }
        // The batch did not land, so NOTHING from it is folded in. Those rows
        // are still NULL and a later run will see them again; nothing is ever
        // reported as written that was not.
        summary.retryableFailures += writable.length
        for (const item of writable) {
          summary.failures.push(
            Object.freeze({
              chunkId: item.chunkId,
              status: ROW_STATUS.RETRYABLE_FAILURE,
              reason: 'WRITE_FAILED',
              // The REAL count. The provider did answer for this row - the
              // write is what failed - so reporting 0 here would disagree with
              // summary.attempts and understate what the run cost.
              attempts: item.attempts,
            }),
          )
        }
        summary.pendingAfter = database.prepare(COUNT_PENDING).get(input.tier).n
        return done('WRITE_FAILED', { ok: false, error: error.message })
      }
    }

    context.onBatch?.(
      Object.freeze({
        batch: summary.batches,
        selected: rows.length,
        written: writable.length,
        succeeded: summary.succeeded,
        terminalFailures: summary.terminalFailures,
        retryableFailures: summary.retryableFailures,
      }),
    )

    if (summary.batches >= maxBatches) {
      stopped = BACKFILL_REASONS.MAX_BATCHES_REACHED
      break
    }
  }

  summary.pendingAfter = database.prepare(COUNT_PENDING).get(input.tier).n

  // EVERY SELECTED ROW IS ACCOUNTED FOR. done() measures that on this path and
  // on every other, so a caller is never handed a plausible-looking total.
  return done(stopped, { ok: summary.terminalFailures === 0 && summary.retryableFailures === 0 })
}
