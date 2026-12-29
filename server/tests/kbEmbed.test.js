import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { SERVER_ROOT } from '../testing/childProcess.js'

// ---------------------------------------------------------------------------
// Phase 4.6 - the embedding backfill module.
//
// Every database here is a PRIVATE in-memory one built by this file, and the
// handle is injected: kbEmbed.js imports no database module, which is what
// makes :memory: sufficient and the application database unreachable.
//
// NO NETWORK AND NO PROVIDER. Every call goes through an injected embed double
// and an injected sleep, so no test waits on a real clock and nothing is sent
// anywhere. globalThis.fetch is additionally a throwing recorder, asserted
// empty at the end.
// ---------------------------------------------------------------------------

import {
  BACKFILL_REASONS,
  BASE_BACKOFF_MS,
  DEFAULT_BATCH_SIZE,
  MAX_ATTEMPTS,
  MAX_BACKOFF_MS,
  MAX_BATCH_SIZE,
  ROW_STATUS,
  backfillEmbeddings,
  backoffFor,
  countEmbeddingState,
  countModelMismatch,
  isRetryableReason,
} from '../src/data/kbEmbed.js'
import { EMBEDDING_REASONS } from '../src/data/embeddingProvider.js'
import { TIERS, createKnowledgeBaseSchema } from '../src/data/knowledgeBase.js'
import { decodeVector, encodeVector } from '../src/data/embeddings.js'
import { semanticSearch, lexicalSearch } from '../src/data/kbRetrieval.js'

const outbound = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  outbound.push(String(url))
  throw new Error('BLOCKED: the backfill must make no outbound request of its own')
}

const after = (await import('node:test')).after
after(() => {
  globalThis.fetch = realFetch
})

const MODEL = 'nomic-embed-text'
const DIM = 4
const NOW = '2026-12-22T10:00:00.000Z'

/** A configured LOCAL provider. Tier B is permitted against this. */
const LOCAL = Object.freeze({
  baseUrl: 'http://127.0.0.1:11434',
  model: MODEL,
  dimension: DIM,
  apiStyle: 'ollama',
  apiKey: '',
  timeoutMs: 1000,
  maxConcurrent: 4,
})

const REMOTE = Object.freeze({ ...LOCAL, baseUrl: 'https://api.example.invalid/v1' })

/** Never waits. Records what the module ASKED to wait for. */
function fakeSleep() {
  const delays = []
  const sleep = async (ms) => {
    delays.push(ms)
  }
  sleep.delays = delays
  return sleep
}

/** An embed double that succeeds with a fixed vector and records its calls. */
function embedOk(values = [1, 0, 0, 0]) {
  const impl = async (text, options) => {
    impl.calls.push({ text, tier: options?.tier })
    impl.inFlight += 1
    impl.peak = Math.max(impl.peak, impl.inFlight)
    // Yield, so genuinely concurrent callers overlap and `peak` is meaningful.
    await Promise.resolve()
    impl.inFlight -= 1
    return { ok: true, vector: Float32Array.from(values), model: MODEL, dimension: DIM }
  }
  impl.calls = []
  impl.inFlight = 0
  impl.peak = 0
  return impl
}

/** Fails `failures` times with `reason`, then succeeds. */
function embedFlaky(reason, failures, { httpStatus } = {}) {
  const impl = async (text, options) => {
    impl.calls.push({ text, tier: options?.tier })
    if (impl.calls.length <= failures) {
      return httpStatus === undefined ? { ok: false, reason } : { ok: false, reason, httpStatus }
    }
    return { ok: true, vector: Float32Array.from([1, 0, 0, 0]), model: MODEL, dimension: DIM }
  }
  impl.calls = []
  return impl
}

/** Always fails with one reason. */
function embedAlways(reason, extra = {}) {
  const impl = async (text, options) => {
    impl.calls.push({ text, tier: options?.tier })
    return { ok: false, reason, ...extra }
  }
  impl.calls = []
  return impl
}

// ---- fixtures -------------------------------------------------------------

let sha = 0

function scratch() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  createKnowledgeBaseSchema(db)
  return db
}

function addChunk(db, over = {}) {
  const row = {
    text: 'household waste is collected daily in every ward',
    tier: TIERS.PUBLIC,
    departmentId: null,
    categoryId: null,
    vector: null,
    model: null,
    dimension: null,
    title: null,
    sourceFile: null,
    ...over,
  }
  sha += 1
  const documentId = Number(
    db
      .prepare(
        `INSERT INTO kb_documents
           (title, source_file, source_type, sha256, tier, version, supersedes_document_id,
            category_id, department_id, language, chunk_count, ingested_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, 'en', 1, ?)`,
      )
      .run(
        row.title ?? `Doc ${sha}`,
        row.sourceFile ?? `doc-${sha}.txt`,
        row.tier === TIERS.OFFICER ? 'grievance_history' : 'text',
        String(sha).padStart(64, '0'),
        row.tier,
        row.categoryId,
        row.departmentId,
        NOW,
      ).lastInsertRowid,
  )
  const chunkId = Number(
    db
      .prepare(
        `INSERT INTO kb_chunks
           (document_id, ordinal, text, token_count, tier, category_id, department_id,
            embedding, embedding_model, embedding_dim, created_at)
         VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        documentId,
        row.text,
        Math.max(1, row.text.split(/\s+/).length),
        row.tier,
        row.categoryId,
        row.departmentId,
        row.vector ? encodeVector(row.vector) : null,
        row.vector ? (row.model ?? MODEL) : null,
        row.vector ? (row.dimension ?? DIM) : null,
        NOW,
      ).lastInsertRowid,
  )
  return { documentId, chunkId }
}

const run = (db, input = {}, context = {}) =>
  backfillEmbeddings(
    db,
    { tier: TIERS.PUBLIC, ...input },
    { embedSettings: LOCAL, embedImpl: embedOk(), sleep: fakeSleep(), random: () => 0, ...context },
  )

/**
 * The accounting equation, computed INDEPENDENTLY of the module.
 *
 * Deliberately a local reimplementation rather than a value read off the
 * result: a test that trusts the field it is checking proves nothing.
 */
const accountedFor = (result) =>
  result.succeeded + result.retryableFailures + result.terminalFailures + result.skippedConcurrent

/**
 * A handle whose COMMIT always fails, wrapping a real database.
 *
 * The provider still succeeds, so this isolates the one case where the summary
 * could describe a transaction that never landed.
 */
function brokenCommit(db) {
  const realExec = db.exec.bind(db)
  const realPrepare = db.prepare.bind(db)
  return {
    prepare: (sql) => realPrepare(sql),
    exec: (sql) => {
      if (sql === 'COMMIT') throw new Error('disk full')
      return realExec(sql)
    },
  }
}

const rowOf = (db, chunkId) =>
  db
    .prepare(
      'SELECT embedding, embedding_model, embedding_dim, text, tier, ordinal, document_id, department_id FROM kb_chunks WHERE id = ?',
    )
    .get(chunkId)

// ===========================================================================
// Generation and validation
// ===========================================================================

describe('4.6.1 generation: a valid response stores the complete triple', () => {
  it('writes embedding, model and dimension together', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db)

    const r = await run(db, {}, { embedImpl: embedOk([0.5, -0.25, 0, 1]) })

    assert.equal(r.succeeded, 1)
    assert.equal(r.selected, 1)
    assert.equal(r.terminalFailures, 0)
    assert.equal(r.retryableFailures, 0)
    assert.equal(r.balanced, true)

    const row = rowOf(db, chunkId)
    assert.ok(row.embedding, 'the vector must be stored')
    assert.equal(row.embedding_model, MODEL, 'the model recorded must be the configured one')
    assert.equal(row.embedding_dim, DIM)
    assert.deepEqual([...decodeVector(row.embedding, DIM)], [0.5, -0.25, 0, 1])
    db.close()
  })

  it('leaves every other column of the row untouched', async () => {
    const db = scratch()
    const { chunkId, documentId } = addChunk(db, {
      text: 'drainage clearance guidance for the ward office',
      departmentId: 'D001',
      categoryId: 'C001',
    })
    const before = rowOf(db, chunkId)

    await run(db)

    const after_ = rowOf(db, chunkId)
    assert.equal(after_.text, before.text, 'text must never be rewritten')
    assert.equal(after_.tier, before.tier)
    assert.equal(after_.ordinal, before.ordinal)
    assert.equal(after_.document_id, documentId)
    assert.equal(after_.department_id, 'D001')
    db.close()
  })

  it('reports a provider that is not configured, before reading anything', async () => {
    const db = scratch()
    addChunk(db)
    const impl = embedOk()

    const r = await backfillEmbeddings(
      db,
      { tier: TIERS.PUBLIC },
      { embedSettings: { ...LOCAL, model: '' }, embedImpl: impl, sleep: fakeSleep() },
    )
    assert.equal(r.reason, BACKFILL_REASONS.NOT_CONFIGURED)
    assert.equal(r.selected, 0)
    assert.equal(impl.calls.length, 0, 'nothing may be embedded without a configured model')
    db.close()
  })

  it('refuses an unusable handle or tier without touching anything', async () => {
    assert.equal(
      (await backfillEmbeddings(null, { tier: TIERS.PUBLIC })).reason,
      BACKFILL_REASONS.INVALID_DATABASE,
    )
    const db = scratch()
    for (const tier of ['C', '', null, undefined, ['A'], 1]) {
      const r = await backfillEmbeddings(db, { tier }, { embedSettings: LOCAL })
      assert.equal(r.reason, BACKFILL_REASONS.INVALID_TIER, JSON.stringify(tier))
    }
    db.close()
  })
})

describe('4.6.1 validation: a bad vector never reaches the database', () => {
  const cases = [
    ['wrong dimension', EMBEDDING_REASONS.DIMENSION_MISMATCH],
    ['NaN', EMBEDDING_REASONS.NON_FINITE],
    ['Infinity', EMBEDDING_REASONS.NON_FINITE],
    ['zero-norm', EMBEDDING_REASONS.ZERO_NORM],
    ['malformed response', EMBEDDING_REASONS.INVALID_RESPONSE],
    ['oversized input', EMBEDDING_REASONS.INVALID_INPUT],
  ]

  for (const [label, reason] of cases) {
    it(`${label} leaves the row NULL and is TERMINAL`, async () => {
      const db = scratch()
      const { chunkId } = addChunk(db)
      const impl = embedAlways(reason)

      const r = await run(db, {}, { embedImpl: impl })

      assert.equal(r.succeeded, 0)
      assert.equal(r.terminalFailures, 1, `${label} must not be retried`)
      assert.equal(r.retryableFailures, 0)
      assert.equal(impl.calls.length, 1, 'a deterministic failure is attempted exactly once')
      assert.equal(r.failures[0].reason, reason)
      assert.equal(r.failures[0].status, ROW_STATUS.TERMINAL_FAILURE)

      const row = rowOf(db, chunkId)
      assert.equal(row.embedding, null, 'a failed row stays NULL')
      assert.equal(row.embedding_model, null)
      assert.equal(row.embedding_dim, null)
      db.close()
    })
  }

  it('no partial triple can ever be written', async () => {
    const db = scratch()
    addChunk(db)
    await run(db, {}, { embedImpl: embedAlways(EMBEDDING_REASONS.ZERO_NORM) })

    // The schema CHECK makes a partial triple unrepresentable; prove the
    // module never even attempts one by inspecting every row.
    const rows = db.prepare('SELECT embedding, embedding_model, embedding_dim FROM kb_chunks').all()
    for (const row of rows) {
      const present = [row.embedding, row.embedding_model, row.embedding_dim].filter(
        (v) => v !== null,
      ).length
      assert.ok(present === 0 || present === 3, 'all three columns or none')
    }
    db.close()
  })
})

// ===========================================================================
// NULL-only: existing embeddings are never touched
// ===========================================================================

describe('4.6.1 NULL-only: an existing embedding is never overwritten', () => {
  it('does not select a row that already has one', async () => {
    const db = scratch()
    const done = addChunk(db, { vector: [9, 9, 9, 9], model: 'old-model', dimension: DIM })
    const pending = addChunk(db)
    const impl = embedOk([1, 0, 0, 0])

    const r = await run(db, {}, { embedImpl: impl })

    assert.equal(r.selected, 1, 'only the unembedded row is eligible')
    assert.equal(r.succeeded, 1)
    assert.equal(impl.calls.length, 1)

    const untouched = rowOf(db, done.chunkId)
    assert.equal(untouched.embedding_model, 'old-model', 'the other model survives untouched')
    assert.deepEqual([...decodeVector(untouched.embedding, DIM)], [9, 9, 9, 9])
    assert.ok(rowOf(db, pending.chunkId).embedding)
    db.close()
  })

  it('a row embedded concurrently is SKIPPED, not overwritten', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db)

    // The double embeds the row itself, mid-flight, exactly as a second
    // process would - so the UPDATE's `embedding IS NULL` guard is what
    // decides the outcome.
    const racing = async () => {
      db.prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      ).run(encodeVector([7, 7, 7, 7]), 'other-writer', DIM, chunkId)
      return { ok: true, vector: Float32Array.from([1, 0, 0, 0]), model: MODEL, dimension: DIM }
    }

    const r = await run(db, {}, { embedImpl: racing })

    assert.equal(r.succeeded, 0, 'a write that affected no row is not a success')
    assert.equal(r.skippedConcurrent, 1)
    assert.equal(r.balanced, true)

    const row = rowOf(db, chunkId)
    assert.equal(row.embedding_model, 'other-writer', 'the other writer’s vector survives')
    assert.deepEqual([...decodeVector(row.embedding, DIM)], [7, 7, 7, 7])
    db.close()
  })
})

// ===========================================================================
// Tier isolation
// ===========================================================================

describe('4.6.1 tier isolation', () => {
  function bothTiers() {
    const db = scratch()
    const a = addChunk(db, { text: 'public waste collection guidance' })
    const b = addChunk(db, {
      text: 'the ward team cleared the blockage and restored service',
      tier: TIERS.OFFICER,
      departmentId: 'D001',
      title: 'Resolution H-4100',
      sourceFile: 'grievance_history:H-4100',
    })
    return { db, a, b }
  }

  it('a Tier A run never selects or updates Tier B', async () => {
    const { db, a, b } = bothTiers()
    const impl = embedOk()

    const r = await run(db, { tier: TIERS.PUBLIC }, { embedImpl: impl })

    assert.equal(r.selected, 1)
    assert.equal(impl.calls.length, 1)
    assert.deepEqual(impl.calls.map((c) => c.tier), [TIERS.PUBLIC])
    assert.ok(rowOf(db, a.chunkId).embedding, 'the Tier A row was embedded')
    assert.equal(rowOf(db, b.chunkId).embedding, null, 'the Tier B row is untouched')
    // No Tier B text was ever handed to the provider.
    assert.ok(!impl.calls.some((c) => c.text.includes('ward team')))
    db.close()
  })

  it('a Tier B run never selects or updates Tier A', async () => {
    const { db, a, b } = bothTiers()
    const impl = embedOk()

    const r = await run(db, { tier: TIERS.OFFICER }, { embedImpl: impl })

    assert.equal(r.selected, 1)
    assert.deepEqual(impl.calls.map((c) => c.tier), [TIERS.OFFICER])
    assert.ok(rowOf(db, b.chunkId).embedding)
    assert.equal(rowOf(db, a.chunkId).embedding, null)
    db.close()
  })

  it('Tier B with a REMOTE provider refuses before any provider call', async () => {
    const { db, b } = bothTiers()
    const impl = embedOk()

    const r = await backfillEmbeddings(
      db,
      { tier: TIERS.OFFICER },
      { embedSettings: REMOTE, embedImpl: impl, sleep: fakeSleep() },
    )

    assert.equal(r.reason, BACKFILL_REASONS.TIER_B_REMOTE_REFUSED)
    assert.equal(r.selected, 0, 'not one Tier B row may even be read')
    assert.equal(impl.calls.length, 0, 'not one byte of Tier B text may be sent')
    assert.equal(rowOf(db, b.chunkId).embedding, null)
    db.close()
  })

  it('Tier A is still served by a remote provider', async () => {
    const { db } = bothTiers()
    const impl = embedOk()
    const r = await backfillEmbeddings(
      db,
      { tier: TIERS.PUBLIC },
      { embedSettings: REMOTE, embedImpl: impl, sleep: fakeSleep() },
    )
    assert.equal(r.succeeded, 1, 'the Tier B rule must not block Tier A')
    db.close()
  })

  it('Tier B embeds only the stored resolution text, and department survives', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db, {
      text: 'the ward team cleared the blockage and restored normal service',
      tier: TIERS.OFFICER,
      departmentId: 'D002',
    })
    const impl = embedOk()

    await run(db, { tier: TIERS.OFFICER }, { embedImpl: impl })

    assert.equal(impl.calls[0].text, 'the ward team cleared the blockage and restored normal service')
    assert.equal(rowOf(db, chunkId).department_id, 'D002', 'department metadata is unchanged')
    db.close()
  })

  it('the backfill never reads a source table - only kb_chunks', async () => {
    // grievance_history carries complaint_text. If the module touched it at
    // all this would throw, because the table does not exist here.
    const db = scratch()
    addChunk(db, { tier: TIERS.OFFICER, departmentId: 'D001' })
    const r = await run(db, { tier: TIERS.OFFICER })
    assert.equal(r.succeeded, 1, 'it ran without any source table present')
    db.close()
  })
})

// ===========================================================================
// Concurrency and retry
// ===========================================================================

describe('4.6.2 concurrency: the provider ceiling is never exceeded', () => {
  it('never runs more workers than maxConcurrent', async () => {
    const db = scratch()
    for (let i = 0; i < 20; i += 1) addChunk(db, { text: `chunk number ${i}` })

    const impl = embedOk()
    const r = await run(db, { batchSize: 20 }, { embedImpl: impl, embedSettings: { ...LOCAL, maxConcurrent: 3 } })

    assert.equal(r.succeeded, 20)
    assert.ok(r.peakConcurrency <= 3, `peak was ${r.peakConcurrency}, ceiling is 3`)
    assert.ok(impl.peak <= 3, `the provider saw ${impl.peak} concurrent calls`)
    assert.equal(r.workers, 3)
    db.close()
  })

  it('a ceiling of one serialises completely', async () => {
    const db = scratch()
    for (let i = 0; i < 5; i += 1) addChunk(db, { text: `chunk ${i}` })
    const impl = embedOk()
    const r = await run(db, { batchSize: 5 }, { embedImpl: impl, embedSettings: { ...LOCAL, maxConcurrent: 1 } })
    assert.equal(r.peakConcurrency, 1)
    assert.equal(impl.peak, 1)
    assert.equal(r.succeeded, 5)
    db.close()
  })
})

describe('4.6.2 retry: bounded, classified and exact', () => {
  it('SATURATED is retried and then succeeds', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db)
    const impl = embedFlaky(EMBEDDING_REASONS.SATURATED, 2)
    const sleep = fakeSleep()

    const r = await run(db, {}, { embedImpl: impl, sleep })

    assert.equal(r.succeeded, 1)
    assert.equal(impl.calls.length, 3, 'two failures then a success')
    assert.equal(r.attempts, 3)
    assert.equal(r.retries, 2, 'the retry count must be exact')
    assert.equal(sleep.delays.length, 2, 'a backoff was taken before each retry')
    assert.ok(rowOf(db, chunkId).embedding)
    db.close()
  })

  it('a SATURATED worker backs off instead of returning immediately', async () => {
    const db = scratch()
    addChunk(db)
    const sleep = fakeSleep()
    await run(db, {}, { embedImpl: embedFlaky(EMBEDDING_REASONS.SATURATED, 2), sleep })

    for (const delay of sleep.delays) {
      assert.ok(delay > 0, 'a retry must wait')
      assert.ok(delay <= MAX_BACKOFF_MS, 'and never beyond the cap')
    }
    assert.ok(sleep.delays[1] > sleep.delays[0], 'backoff must grow')
    db.close()
  })

  it('TIMEOUT is retried only within the bound, then gives up', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db)
    const impl = embedAlways(EMBEDDING_REASONS.TIMEOUT)

    const r = await run(db, {}, { embedImpl: impl })

    assert.equal(impl.calls.length, MAX_ATTEMPTS, 'exactly the attempt ceiling, never more')
    assert.equal(r.retryableFailures, 1)
    assert.equal(r.terminalFailures, 0)
    assert.equal(r.succeeded, 0)
    assert.equal(r.failures[0].status, ROW_STATUS.RETRYABLE_FAILURE)
    assert.equal(r.failures[0].attempts, MAX_ATTEMPTS)
    assert.equal(rowOf(db, chunkId).embedding, null, 'the row stays NULL for a later run')
    db.close()
  })

  it('classifies HTTP status: 503 retries, 404 does not', async () => {
    const db = scratch()
    addChunk(db)
    const transient = embedAlways(EMBEDDING_REASONS.HTTP_ERROR, { httpStatus: 503 })
    const r1 = await run(db, {}, { embedImpl: transient })
    assert.equal(transient.calls.length, MAX_ATTEMPTS)
    assert.equal(r1.retryableFailures, 1)
    db.close()

    const db2 = scratch()
    addChunk(db2)
    // A model that was never pulled answers 404 and always will.
    const permanent = embedAlways(EMBEDDING_REASONS.HTTP_ERROR, { httpStatus: 404 })
    const r2 = await run(db2, {}, { embedImpl: permanent })
    assert.equal(permanent.calls.length, 1, 'a standing fault is attempted once')
    assert.equal(r2.terminalFailures, 1)
    db2.close()
  })

  it('isRetryableReason draws the line where the module says it does', () => {
    assert.equal(isRetryableReason(EMBEDDING_REASONS.SATURATED), true)
    assert.equal(isRetryableReason(EMBEDDING_REASONS.TIMEOUT), true)
    assert.equal(isRetryableReason(EMBEDDING_REASONS.NETWORK), true)
    assert.equal(isRetryableReason(EMBEDDING_REASONS.HTTP_ERROR, 503), true)
    assert.equal(isRetryableReason(EMBEDDING_REASONS.HTTP_ERROR, 404), false)
    assert.equal(isRetryableReason(EMBEDDING_REASONS.HTTP_ERROR, undefined), false)
    for (const terminal of [
      EMBEDDING_REASONS.DIMENSION_MISMATCH,
      EMBEDDING_REASONS.ZERO_NORM,
      EMBEDDING_REASONS.NON_FINITE,
      EMBEDDING_REASONS.INVALID_INPUT,
      EMBEDDING_REASONS.INVALID_RESPONSE,
      EMBEDDING_REASONS.NOT_CONFIGURED,
      EMBEDDING_REASONS.TIER_B_REMOTE_REFUSED,
    ]) {
      assert.equal(isRetryableReason(terminal), false, terminal)
    }
  })

  it('backoff is exponential, capped, and never negative', () => {
    assert.equal(backoffFor(1, () => 1), BASE_BACKOFF_MS)
    assert.equal(backoffFor(2, () => 1), BASE_BACKOFF_MS * 2)
    assert.equal(backoffFor(99, () => 1), MAX_BACKOFF_MS)
    assert.equal(backoffFor(1, () => 0), BASE_BACKOFF_MS / 2)
    // A hostile jitter source cannot produce a negative or unbounded delay.
    for (const bad of [() => -5, () => Number.NaN, () => 10]) {
      const delay = backoffFor(3, bad)
      assert.ok(delay >= 0 && delay <= MAX_BACKOFF_MS, `delay was ${delay}`)
    }
  })

  it('a provider double that THROWS is treated as transient, not fatal', async () => {
    const db = scratch()
    addChunk(db)
    let calls = 0
    const throwing = async () => {
      calls += 1
      throw new Error('socket exploded')
    }
    const r = await run(db, {}, { embedImpl: throwing })
    assert.equal(calls, MAX_ATTEMPTS)
    assert.equal(r.retryableFailures, 1)
    assert.equal(r.terminalFailures, 0)
    db.close()
  })
})

describe('4.6.2 accounting: no row is ever lost', () => {
  it('every selected row appears in exactly one outcome bucket', async () => {
    const db = scratch()
    // Three rows, three different fates, decided by text.
    addChunk(db, { text: 'good one' })
    addChunk(db, { text: 'terminal one' })
    addChunk(db, { text: 'transient one' })

    const impl = async (text) => {
      if (text === 'good one') {
        return { ok: true, vector: Float32Array.from([1, 0, 0, 0]), model: MODEL, dimension: DIM }
      }
      if (text === 'terminal one') return { ok: false, reason: EMBEDDING_REASONS.ZERO_NORM }
      return { ok: false, reason: EMBEDDING_REASONS.TIMEOUT }
    }

    const r = await run(db, { batchSize: 10 }, { embedImpl: impl })

    assert.equal(r.selected, 3)
    assert.equal(r.succeeded, 1)
    assert.equal(r.terminalFailures, 1)
    assert.equal(r.retryableFailures, 1)
    assert.equal(r.skippedConcurrent, 0)
    assert.equal(r.balanced, true, 'the buckets must sum to the selection')
    assert.equal(r.failures.length, 2)
    db.close()
  })

  it('a failed COMMIT reports nothing as written, and the balance is MEASURED', async () => {
    // The write path is made to fail AFTER the provider succeeded, which is
    // the one case where the summary could describe a transaction that never
    // landed. Nothing from the batch may be counted as succeeded or skipped.
    //
    // THIS TEST REPLACES A VACUOUS ONE. The previous version asserted
    // `balanced === true` on a path where the flag was initialised to true and
    // returned before ever being computed - so it would have passed even if
    // the counters had not balanced at all. The equation is now checked
    // independently, here, and the flag is checked AGAINST it.
    const db = scratch()
    const ids = []
    for (let i = 0; i < 3; i += 1) ids.push(addChunk(db, { text: `chunk ${i}` }).chunkId)

    const r = await run(brokenCommit(db), { batchSize: 3 })

    assert.equal(r.succeeded, 0, 'a batch that did not commit wrote nothing')
    assert.equal(r.skippedConcurrent, 0)
    assert.equal(r.retryableFailures, 3, 'the whole batch is retryable')

    // The equation, computed HERE rather than read from the result.
    assert.equal(accountedFor(r), r.selected, 'the buckets must sum to the selection')
    assert.equal(r.balanced, accountedFor(r) === r.selected, 'the flag must match the equation')
    assert.equal(r.balanced, true)

    for (const id of ids) {
      assert.equal(rowOf(db, id).embedding, null, 'every row stays NULL for a later run')
    }
    db.close()
  })

  it('F-2: a WRITE_FAILED row reports the attempts it actually cost', async () => {
    // The provider answered for these rows; it was the WRITE that failed. A
    // per-row record of 0 attempts would contradict the aggregate and
    // understate the run, which is what this previously did.
    const db = scratch()
    for (let i = 0; i < 3; i += 1) addChunk(db, { text: `chunk ${i}` })

    // Two transient provider failures per row, then success - so every row
    // genuinely costs three attempts before the write is even tried.
    const flaky = () => {
      let seen = 0
      return async () => {
        seen += 1
        if (seen % 3 !== 0) return { ok: false, reason: EMBEDDING_REASONS.SATURATED }
        return { ok: true, vector: Float32Array.from([1, 0, 0, 0]), model: MODEL, dimension: DIM }
      }
    }

    const r = await run(brokenCommit(db), { batchSize: 3 }, { embedImpl: flaky() })

    assert.equal(r.retryableFailures, 3)
    const perRow = r.failures.map((f) => f.attempts)
    for (const attempts of perRow) {
      assert.ok(attempts > 0, 'a row the provider answered for did not cost zero attempts')
    }
    assert.equal(
      perRow.reduce((total, n) => total + n, 0),
      r.attempts,
      'per-row attempts must sum to the aggregate the summary reports',
    )
    db.close()
  })

  it('the accounting assertion is NOT vacuous: it detects an imbalance', async () => {
    // A guard on the guard. The equation above is only worth asserting if it
    // can fail, so perturb each counter in turn and confirm the same check
    // reports an imbalance every time.
    const db = scratch()
    for (let i = 0; i < 3; i += 1) addChunk(db, { text: `chunk ${i}` })
    const real = await run(db, { batchSize: 3 })

    assert.equal(accountedFor(real), real.selected, 'arrange: the real result balances')

    for (const field of [
      'succeeded',
      'retryableFailures',
      'terminalFailures',
      'skippedConcurrent',
    ]) {
      const tampered = { ...real, [field]: real[field] + 1 }
      assert.notEqual(
        accountedFor(tampered),
        tampered.selected,
        `an inflated ${field} must break the equation`,
      )
    }
    const shortSelection = { ...real, selected: real.selected + 1 }
    assert.notEqual(accountedFor(shortSelection), shortSelection.selected)
    db.close()
  })

  it('F-1: every return path measures the balance, including refusals', async () => {
    // The flag must be derived at the single exit point, so a path added later
    // cannot inherit a default the way the write-failure path once did.
    const db = scratch()
    addChunk(db)

    const refusals = [
      await backfillEmbeddings(null, { tier: TIERS.PUBLIC }),
      await backfillEmbeddings(db, { tier: 'C' }, { embedSettings: LOCAL }),
      await backfillEmbeddings(
        db,
        { tier: TIERS.PUBLIC },
        { embedSettings: { ...LOCAL, model: '' }, sleep: fakeSleep() },
      ),
      await backfillEmbeddings(
        db,
        { tier: TIERS.OFFICER },
        { embedSettings: REMOTE, sleep: fakeSleep() },
      ),
    ]

    for (const result of refusals) {
      assert.equal(
        result.balanced,
        accountedFor(result) === result.selected,
        `${result.reason}: the flag must match the equation`,
      )
    }

    // And the source must carry no default that a future path could inherit.
    const source = fs.readFileSync(
      path.join(SERVER_ROOT, 'src', 'data', 'kbEmbed.js'),
      'utf8',
    )
    assert.ok(
      !/balanced:\s*true\s*,/.test(source),
      'a literal `balanced: true` is exactly the defect F-1 identified',
    )
    assert.match(
      source,
      /balanced:\s*accounted === summary\.selected/,
      'the flag must be derived from the counters',
    )
    db.close()
  })

  it('failure records carry IDs and reasons only - never text', async () => {
    const db = scratch()
    const secret = 'a sentence that must never appear in a failure report'
    addChunk(db, { text: secret })

    const r = await run(db, {}, { embedImpl: embedAlways(EMBEDDING_REASONS.ZERO_NORM) })

    assert.equal(r.failures.length, 1)
    assert.deepEqual(Object.keys(r.failures[0]).sort(), ['attempts', 'chunkId', 'reason', 'status'])
    assert.ok(!JSON.stringify(r).includes(secret), 'chunk text must not reach the summary')
    db.close()
  })
})

// ===========================================================================
// Batching, idempotency and resume
// ===========================================================================

describe('4.6.1 batching is bounded', () => {
  it('honours a batch size and caps it at the documented maximum', async () => {
    const db = scratch()
    for (let i = 0; i < 12; i += 1) addChunk(db, { text: `chunk ${i}` })

    const batched = []
    const r = await run(db, { batchSize: 5 }, { onBatch: (b) => batched.push(b.selected) })

    assert.deepEqual(batched, [5, 5, 2], 'three bounded batches, not one unbounded pass')
    assert.equal(r.batches, 3)
    assert.equal(r.succeeded, 12)
    db.close()
  })

  it('an unusable batch size falls back to the default', async () => {
    const db = scratch()
    addChunk(db)
    for (const bad of [0, -1, 1.5, '10', null, Number.NaN]) {
      const r = await backfillEmbeddings(
        db,
        { tier: TIERS.PUBLIC, batchSize: bad },
        { embedSettings: LOCAL, embedImpl: embedOk(), sleep: fakeSleep() },
      )
      assert.equal(r.batchSize, DEFAULT_BATCH_SIZE, String(bad))
    }
    db.close()
  })

  it('a batch size above the maximum is clamped', async () => {
    const db = scratch()
    addChunk(db)
    const r = await run(db, { batchSize: 100_000 })
    assert.equal(r.batchSize, MAX_BATCH_SIZE)
    db.close()
  })

  it('maxBatches stops the run and says so', async () => {
    const db = scratch()
    for (let i = 0; i < 10; i += 1) addChunk(db, { text: `chunk ${i}` })

    const r = await run(db, { batchSize: 2, maxBatches: 2 })
    assert.equal(r.reason, BACKFILL_REASONS.MAX_BATCHES_REACHED)
    assert.equal(r.succeeded, 4)
    assert.equal(r.pendingAfter, 6, 'the rest remain for a later run')
    db.close()
  })
})

describe('4.6.4 idempotency and resume', () => {
  it('a second complete run performs ZERO writes', async () => {
    const db = scratch()
    for (let i = 0; i < 6; i += 1) addChunk(db, { text: `chunk ${i}` })

    const first = await run(db)
    assert.equal(first.succeeded, 6)
    assert.equal(first.pendingAfter, 0)

    const impl = embedOk()
    const second = await run(db, {}, { embedImpl: impl })

    assert.equal(second.selected, 0, 'nothing is eligible any more')
    assert.equal(second.succeeded, 0)
    assert.equal(impl.calls.length, 0, 'the provider must not be contacted at all')
    assert.equal(second.reason, BACKFILL_REASONS.COMPLETE)
    db.close()
  })

  it('a failed row is retried by a LATER invocation once the fault is fixed', async () => {
    const db = scratch()
    const { chunkId } = addChunk(db)

    const broken = await run(db, {}, { embedImpl: embedAlways(EMBEDDING_REASONS.TIMEOUT) })
    assert.equal(broken.retryableFailures, 1)
    assert.equal(rowOf(db, chunkId).embedding, null)
    assert.equal(broken.pendingAfter, 1)

    // The provider recovers; a fresh invocation starts its cursor at zero.
    const fixed = await run(db, {}, { embedImpl: embedOk() })
    assert.equal(fixed.selected, 1, 'the pending row is eligible again')
    assert.equal(fixed.succeeded, 1)
    assert.ok(rowOf(db, chunkId).embedding)
    db.close()
  })

  it('a failing run terminates instead of re-selecting the same rows for ever', async () => {
    const db = scratch()
    for (let i = 0; i < 7; i += 1) addChunk(db, { text: `chunk ${i}` })

    const impl = embedAlways(EMBEDDING_REASONS.ZERO_NORM)
    const r = await run(db, { batchSize: 2 }, { embedImpl: impl })

    assert.equal(r.reason, BACKFILL_REASONS.COMPLETE, 'the cursor must advance past failures')
    assert.equal(r.selected, 7, 'each row is considered exactly once per run')
    assert.equal(r.terminalFailures, 7)
    assert.equal(impl.calls.length, 7, 'and attempted exactly once each')
    db.close()
  })

  it('an earlier committed batch survives a later batch failing', async () => {
    const db = scratch()
    const ids = []
    for (let i = 0; i < 4; i += 1) ids.push(addChunk(db, { text: `chunk ${i}` }).chunkId)

    let seen = 0
    const impl = async () => {
      seen += 1
      // The first batch of two succeeds; everything after fails.
      if (seen <= 2) {
        return { ok: true, vector: Float32Array.from([1, 0, 0, 0]), model: MODEL, dimension: DIM }
      }
      return { ok: false, reason: EMBEDDING_REASONS.ZERO_NORM }
    }

    const r = await run(db, { batchSize: 2 }, { embedImpl: impl })

    assert.equal(r.succeeded, 2)
    assert.equal(r.terminalFailures, 2)
    assert.ok(rowOf(db, ids[0]).embedding, 'the committed batch stands')
    assert.ok(rowOf(db, ids[1]).embedding)
    assert.equal(rowOf(db, ids[2]).embedding, null)
    assert.equal(rowOf(db, ids[3]).embedding, null)
    db.close()
  })

  it('no transaction is left open after a run', async () => {
    const db = scratch()
    for (let i = 0; i < 4; i += 1) addChunk(db, { text: `chunk ${i}` })
    await run(db, { batchSize: 2 })

    // If a transaction were still open this would throw "cannot start a
    // transaction within a transaction".
    db.exec('BEGIN IMMEDIATE')
    db.exec('COMMIT')
    db.close()
  })
})

// ===========================================================================
// Model visibility
// ===========================================================================

describe('4.6.4 model visibility', () => {
  it('counts pending and embedded rows by model and tier', async () => {
    const db = scratch()
    addChunk(db, { vector: [1, 0, 0, 0], model: 'model-one' })
    addChunk(db, { vector: [1, 0, 0, 0], model: 'model-one' })
    addChunk(db, { vector: [1, 0, 0, 0], model: 'model-two' })
    addChunk(db)
    addChunk(db, { tier: TIERS.OFFICER, departmentId: 'D001' })

    const a = countEmbeddingState(db, TIERS.PUBLIC)
    assert.equal(a.pending, 1)
    assert.equal(a.embedded, 3)
    assert.deepEqual(
      a.byModel.map((m) => [m.model, m.count]),
      [['model-one', 2], ['model-two', 1]],
    )

    const b = countEmbeddingState(db, TIERS.OFFICER)
    assert.equal(b.pending, 1)
    assert.equal(b.embedded, 0)
    db.close()
  })

  it('reports how many rows a model change would strand', () => {
    const db = scratch()
    addChunk(db, { vector: [1, 0, 0, 0], model: 'old-model' })
    addChunk(db, { vector: [1, 0, 0, 0], model: 'old-model' })
    addChunk(db, { vector: [1, 0, 0, 0], model: MODEL })

    const state = countEmbeddingState(db, TIERS.PUBLIC)
    assert.equal(countModelMismatch(state, MODEL), 2)
    assert.equal(countModelMismatch(state, 'old-model'), 1)
    db.close()
  })

  it('carries counts only - no text, no vectors', () => {
    const db = scratch()
    const secret = 'confidential chunk text'
    addChunk(db, { text: secret, vector: [1, 0, 0, 0] })
    const serialised = JSON.stringify(countEmbeddingState(db, TIERS.PUBLIC))
    assert.ok(!serialised.includes(secret))
    assert.ok(!serialised.includes('embedding'))
    db.close()
  })
})

// ===========================================================================
// Retrieval compatibility
// ===========================================================================

describe('4.6.5 retrieval compatibility after a backfill', () => {
  it('semantic search finds nothing before and everything after', async () => {
    const db = scratch()
    for (let i = 0; i < 4; i += 1) addChunk(db, { text: `drainage maintenance note ${i}` })

    const before = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.equal(before.candidates.length, 0)
    assert.equal(before.scanned, 0)

    await run(db)

    const after_ = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.equal(after_.candidates.length, 4)
    assert.equal(after_.candidates[0].similarity, 1)
    db.close()
  })

  it('lexical search and the FTS index are unaffected', async () => {
    const db = scratch()
    addChunk(db, { text: 'pothole repair on the main road near the market' })
    addChunk(db, { text: 'streetlight outage in the north ward' })

    const before = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'pothole repair' })
    const ftsBefore = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get().n

    await run(db)

    const after_ = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'pothole repair' })
    assert.deepEqual(
      after_.candidates.map((c) => c.chunkId),
      before.candidates.map((c) => c.chunkId),
      'lexical results must be identical',
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get().n, ftsBefore)

    // SQLite's own verdict on the external-content index.
    db.exec(`INSERT INTO kb_chunks_fts(kb_chunks_fts) VALUES('integrity-check')`)
    db.close()
  })

  it('creates no document and inserts no chunk', async () => {
    const db = scratch()
    for (let i = 0; i < 3; i += 1) addChunk(db, { text: `chunk ${i}` })
    const before = {
      documents: db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n,
      chunks: db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n,
    }

    await run(db)

    assert.deepEqual(
      {
        documents: db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n,
        chunks: db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n,
      },
      before,
      'the backfill must never behave like an ingestion',
    )
    db.close()
  })
})

describe('4.6: the backfill module is entirely offline', () => {
  it('made no outbound request of its own', () => {
    assert.deepEqual(outbound, [], `the backfill contacted: ${outbound.join(', ')}`)
  })
})
