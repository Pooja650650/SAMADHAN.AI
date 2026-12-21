import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Gate 4.4.1 / 4.4.3 - lexical and semantic candidate retrieval.
//
// Every database here is a PRIVATE in-memory one built by this file, and the
// handle is injected, exactly as the existing injected-handle suites do. No
// application database is opened, named or reachable: kbRetrieval.js imports
// no database module at all, which is what makes :memory: sufficient.
//
// NO NETWORK. kbRetrieval never calls a provider; query vectors are supplied
// by the test. globalThis.fetch is replaced with a recorder that THROWS and is
// asserted empty at the end.
// ---------------------------------------------------------------------------

import {
  DEFAULT_SCAN_BOUND,
  MAX_CANDIDATES,
  MAX_QUERY_CHARS,
  MAX_SCAN_BOUND,
  RETRIEVAL_REASONS,
  buildMatchQuery,
  hasLexicalIndex,
  lexicalSearch,
  queryTerms,
  semanticSearch,
} from '../src/data/kbRetrieval.js'
import { TIERS, createKnowledgeBaseSchema } from '../src/data/knowledgeBase.js'
import { MIN_NORM, encodeVector } from '../src/data/embeddings.js'

const outbound = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  outbound.push(String(url))
  throw new Error('BLOCKED: retrieval must make no outbound request')
}

const after = (await import('node:test')).after
after(() => {
  globalThis.fetch = realFetch
})

const NOW = '2026-12-21T10:00:00.000Z'
const MODEL = 'test-embed'
const DIM = 4

/** A disposable in-memory database carrying the real knowledge-base schema. */
function scratch({ withFts = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  createKnowledgeBaseSchema(
    db,
    withFts
      ? {}
      : {
          openProbeDatabase: () => {
            throw new Error('no fts5 in this runtime')
          },
        },
  )
  return db
}

let shaSeq = 0
const nextSha = () => String(shaSeq++).padStart(64, 'a')

function addDocument(db, over = {}) {
  const row = {
    title: 'Doc',
    sourceFile: `doc-${shaSeq}.txt`,
    sourceType: 'text',
    tier: TIERS.PUBLIC,
    version: 1,
    supersedes: null,
    categoryId: null,
    departmentId: null,
    ...over,
  }
  return Number(
    db
      .prepare(
        `INSERT INTO kb_documents
           (title, source_file, source_type, sha256, tier, version, supersedes_document_id,
            category_id, department_id, language, chunk_count, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'en', 0, ?)`,
      )
      .run(
        row.title, row.sourceFile, row.sourceType, nextSha(), row.tier, row.version,
        row.supersedes, row.categoryId, row.departmentId, NOW,
      ).lastInsertRowid,
  )
}

function addChunk(db, documentId, over = {}) {
  const row = {
    ordinal: 0,
    text: 'some retrievable content',
    tier: TIERS.PUBLIC,
    categoryId: null,
    departmentId: null,
    embedding: null,
    embeddingModel: null,
    embeddingDim: null,
    ...over,
  }
  return Number(
    db
      .prepare(
        `INSERT INTO kb_chunks
           (document_id, ordinal, text, token_count, tier, category_id, department_id,
            embedding, embedding_model, embedding_dim, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        documentId, row.ordinal, row.text, Math.max(1, row.text.split(/\s+/).length), row.tier,
        row.categoryId, row.departmentId, row.embedding, row.embeddingModel, row.embeddingDim, NOW,
      ).lastInsertRowid,
  )
}

/** One document with one chunk, the common case. */
function addDocWithChunk(db, { text, tier = TIERS.PUBLIC, departmentId = null, ...rest } = {}) {
  const documentId = addDocument(db, { tier, departmentId, ...rest })
  const chunkId = addChunk(db, documentId, { text, tier, departmentId })
  return { documentId, chunkId }
}

const vector = (values) => encodeVector(values)

// ===========================================================================
// Query handling and injection
// ===========================================================================

describe('4.4.1 queryTerms / buildMatchQuery: a query can never become syntax', () => {
  it('reduces text to lower-case alphanumeric terms', () => {
    assert.deepEqual(queryTerms('Pothole on Main Road'), ['pothole', 'main', 'road'])
  })

  it('drops stop words and single characters', () => {
    assert.deepEqual(queryTerms('the a of x water'), ['water'])
  })

  it('de-duplicates, preserving first appearance', () => {
    assert.deepEqual(queryTerms('water water supply water'), ['water', 'supply'])
  })

  it('caps the number of terms', () => {
    const many = Array.from({ length: 200 }, (_, i) => `term${i}`).join(' ')
    assert.equal(queryTerms(many).length, 32)
  })

  it('strips every FTS5 operator character', () => {
    for (const hostile of [
      'pothole" OR x MATCH "y',
      'NEAR(water supply)',
      'water*',
      'col:*',
      'water AND NOT supply',
      '"""""',
      '^water',
      'water - supply',
    ]) {
      for (const term of queryTerms(hostile)) {
        assert.match(term, /^[a-z0-9]+$/, `${term} escaped tokenisation`)
      }
    }
  })

  it('quotes every term, so the MATCH expression is only literals', () => {
    assert.equal(buildMatchQuery(['water', 'supply']), '"water" OR "supply"')
    // Nothing unquoted can appear between the terms.
    assert.match(buildMatchQuery(queryTerms('pothole" OR x MATCH "y')), /^("[a-z0-9]+"( OR )?)+$/)
  })

  it('handles a non-string without throwing', () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      assert.deepEqual(queryTerms(bad), [])
    }
  })
})

describe('4.4.1 lexicalSearch: input bounds', () => {
  it('refuses a query longer than the documented maximum', () => {
    const db = scratch()
    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'a'.repeat(MAX_QUERY_CHARS + 1) })
    assert.equal(r.reason, RETRIEVAL_REASONS.QUERY_TOO_LONG)
    assert.deepEqual(r.candidates, [])
    db.close()
  })

  it('accepts a query at exactly the maximum', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'drainage maintenance in the north ward' })
    const padded = `drainage${' x'.repeat(10)}`.padEnd(MAX_QUERY_CHARS, ' ')
    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: padded })
    assert.equal(r.reason, null)
    db.close()
  })

  it('reports an empty query distinctly from no matches', () => {
    const db = scratch()
    assert.equal(
      lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'the and of' }).reason,
      RETRIEVAL_REASONS.EMPTY_QUERY,
    )
    assert.equal(
      lexicalSearch(db, { tier: TIERS.PUBLIC, query: '' }).reason,
      RETRIEVAL_REASONS.EMPTY_QUERY,
    )
    db.close()
  })

  it('refuses a non-string query', () => {
    const db = scratch()
    assert.equal(
      lexicalSearch(db, { tier: TIERS.PUBLIC, query: { toString: () => 'x' } }).reason,
      RETRIEVAL_REASONS.INVALID_QUERY,
    )
    db.close()
  })

  it('refuses an unusable database handle', () => {
    assert.equal(
      lexicalSearch(null, { tier: TIERS.PUBLIC, query: 'water' }).reason,
      RETRIEVAL_REASONS.INVALID_DATABASE,
    )
  })

  it('a hostile query runs normally and returns a well-formed result', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'water supply restored in the east ward' })
    for (const hostile of [
      'water" OR 1=1 --',
      'water MATCH "x"',
      'NEAR(water supply, 2)',
      'water*',
      'kb_chunks:*',
      "'; DROP TABLE kb_chunks; --",
    ]) {
      const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: hostile })
      assert.ok(r.reason === null || r.reason === RETRIEVAL_REASONS.EMPTY_QUERY, hostile)
    }
    // The table is still there and still populated.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n, 1)
    db.close()
  })
})

// ===========================================================================
// BM25 ranking
// ===========================================================================

describe('4.4.1 lexicalSearch: BM25 ranking is oriented correctly', () => {
  it('ranks the closest text FIRST, not last', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'unrelated note about library opening hours' })
    const wanted = addDocWithChunk(db, {
      text: 'pothole repair on the main road near the market junction',
    })
    addDocWithChunk(db, { text: 'streetlight outage reported in the north ward' })

    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'pothole repair main road' })
    assert.equal(r.reason, null)
    assert.ok(r.candidates.length >= 1)
    assert.equal(r.candidates[0].chunkId, wanted.chunkId, 'the best match must rank first')
    // Oriented so that HIGHER is MORE relevant.
    for (let i = 1; i < r.candidates.length; i += 1) {
      assert.ok(
        r.candidates[i - 1].relevance >= r.candidates[i].relevance,
        'relevance must be non-increasing',
      )
    }
    db.close()
  })

  it('returns identical results on repeated runs (deterministic tie-break)', () => {
    const db = scratch()
    // Three chunks with IDENTICAL text: only the tiebreak can order them.
    for (let i = 0; i < 3; i += 1) addDocWithChunk(db, { text: 'water supply interruption notice' })

    const first = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'water supply' })
    assert.equal(first.candidates.length, 3)
    for (let run = 0; run < 10; run += 1) {
      const again = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'water supply' })
      assert.deepEqual(
        again.candidates.map((c) => c.chunkId),
        first.candidates.map((c) => c.chunkId),
        'the order must not vary between runs',
      )
    }
    db.close()
  })

  it('honours a limit and caps it at the documented maximum', () => {
    const db = scratch()
    for (let i = 0; i < 60; i += 1) addDocWithChunk(db, { text: `sanitation report number ${i}` })

    assert.equal(lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'sanitation', limit: 3 }).candidates.length, 3)
    const capped = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'sanitation', limit: 10_000 })
    assert.equal(capped.candidates.length, MAX_CANDIDATES)
    db.close()
  })

  it('never returns a raw row: only named, frozen fields', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'garbage collection schedule for ward nine' })
    const [candidate] = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'garbage collection' }).candidates

    assert.deepEqual(
      Object.keys(candidate).sort(),
      [
        'categoryId', 'chunkId', 'departmentId', 'documentId', 'ordinal', 'relevance',
        'sourceFile', 'sourceType', 'text', 'tier', 'title', 'version',
      ],
    )
    assert.ok(Object.isFrozen(candidate))
    assert.equal(candidate.embedding, undefined, 'an embedding must never reach a candidate')
    db.close()
  })
})

// ===========================================================================
// Tier isolation - the critical property
// ===========================================================================

describe('4.4.1 lexicalSearch: one search sees exactly one tier', () => {
  it('a Tier A search returns NO Tier B chunk, even when Tier B matches better', () => {
    const db = scratch()
    // The Tier B chunk is a far better lexical match on purpose.
    addDocWithChunk(db, {
      text: 'pothole pothole pothole repair repair main road junction resolved',
      tier: TIERS.OFFICER,
      departmentId: 'D001',
      title: 'Resolution H-901',
      sourceFile: 'grievance_history:H-901',
      sourceType: 'grievance_history',
    })
    const publicChunk = addDocWithChunk(db, { text: 'pothole repair policy for city roads' })

    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'pothole repair' })
    assert.equal(r.reason, null)
    assert.equal(r.candidates.length, 1)
    assert.equal(r.candidates[0].chunkId, publicChunk.chunkId)
    for (const candidate of r.candidates) assert.equal(candidate.tier, TIERS.PUBLIC)

    const serialised = JSON.stringify(r)
    assert.ok(!serialised.includes('H-901'), 'no Tier B identifier may appear in a Tier A result')
    assert.ok(!serialised.includes('grievance_history'))
    db.close()
  })

  it('a Tier B search returns NO Tier A chunk', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'drainage clearance public guidance note' })
    const officer = addDocWithChunk(db, {
      text: 'drainage clearance completed by the ward team',
      tier: TIERS.OFFICER,
      departmentId: 'D001',
    })

    const r = lexicalSearch(db, {
      tier: TIERS.OFFICER,
      departmentId: 'D001',
      query: 'drainage clearance',
    })
    assert.equal(r.candidates.length, 1)
    assert.equal(r.candidates[0].chunkId, officer.chunkId)
    assert.equal(r.candidates[0].tier, TIERS.OFFICER)
    db.close()
  })

  it('refuses a tier that is not exactly one of the two', () => {
    const db = scratch()
    for (const bad of ['C', '', null, undefined, 42, ['A', 'B'], ['A']]) {
      assert.equal(
        lexicalSearch(db, { tier: bad, query: 'water' }).reason,
        RETRIEVAL_REASONS.INVALID_TIER,
        `tier ${JSON.stringify(bad)} must be refused`,
      )
    }
    db.close()
  })
})

// ===========================================================================
// Department scoping
// ===========================================================================

describe('4.4.1 lexicalSearch: department scoping is derived from the tier', () => {
  it('Tier B is STRICT: another department is never returned', () => {
    const db = scratch()
    const mine = addDocWithChunk(db, {
      text: 'blocked drain cleared near the market',
      tier: TIERS.OFFICER,
      departmentId: 'D001',
    })
    addDocWithChunk(db, {
      text: 'blocked drain cleared near the market',
      tier: TIERS.OFFICER,
      departmentId: 'D002',
    })

    const r = lexicalSearch(db, { tier: TIERS.OFFICER, departmentId: 'D001', query: 'blocked drain' })
    assert.equal(r.candidates.length, 1)
    assert.equal(r.candidates[0].chunkId, mine.chunkId)
    assert.equal(r.candidates[0].departmentId, 'D001')
    db.close()
  })

  it('Tier B with a NULL department on the chunk is never returned', () => {
    const db = scratch()
    addDocWithChunk(db, {
      text: 'unscopable officer note about drainage',
      tier: TIERS.OFFICER,
      departmentId: null,
    })
    const r = lexicalSearch(db, { tier: TIERS.OFFICER, departmentId: 'D001', query: 'drainage' })
    assert.equal(r.candidates.length, 0, 'a chunk that cannot be scoped must not be retrievable')
    db.close()
  })

  it('Tier B without a department is REFUSED, never run unscoped', () => {
    const db = scratch()
    addDocWithChunk(db, {
      text: 'officer resolution about drainage',
      tier: TIERS.OFFICER,
      departmentId: 'D001',
    })
    for (const bad of [null, undefined, '', '   ']) {
      const r = lexicalSearch(db, { tier: TIERS.OFFICER, departmentId: bad, query: 'drainage' })
      assert.equal(r.reason, RETRIEVAL_REASONS.DEPARTMENT_REQUIRED)
      assert.deepEqual(r.candidates, [])
    }
    db.close()
  })

  it('Tier A returns public documents AND the caller’s own department', () => {
    const db = scratch()
    const pub = addDocWithChunk(db, { text: 'citywide waste collection policy', departmentId: null })
    const own = addDocWithChunk(db, { text: 'citywide waste collection annexe', departmentId: 'D001' })
    addDocWithChunk(db, { text: 'citywide waste collection annexe', departmentId: 'D002' })

    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, departmentId: 'D001', query: 'waste collection' })
    const ids = r.candidates.map((c) => c.chunkId).sort((a, b) => a - b)
    assert.deepEqual(ids, [pub.chunkId, own.chunkId].sort((a, b) => a - b))
    db.close()
  })
})

// ===========================================================================
// Current-version filtering
// ===========================================================================

describe('4.4.1 lexicalSearch: superseded documents are never retrievable', () => {
  it('excludes a document that a newer version supersedes', () => {
    const db = scratch()
    const oldDoc = addDocument(db, { sourceFile: 'policy.txt', version: 1 })
    addChunk(db, oldDoc, { text: 'version one of the waste collection policy' })

    const newDoc = addDocument(db, { sourceFile: 'policy.txt', version: 2, supersedes: oldDoc })
    const newChunk = addChunk(db, newDoc, { text: 'version two of the waste collection policy' })

    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'waste collection policy' })
    assert.equal(r.candidates.length, 1, 'only the current version is retrievable')
    assert.equal(r.candidates[0].chunkId, newChunk)
    assert.equal(r.candidates[0].version, 2)
    db.close()
  })

  it('a three-version chain leaves only the newest', () => {
    const db = scratch()
    const v1 = addDocument(db, { sourceFile: 'rules.txt', version: 1 })
    addChunk(db, v1, { text: 'sanitation rules revision one' })
    const v2 = addDocument(db, { sourceFile: 'rules.txt', version: 2, supersedes: v1 })
    addChunk(db, v2, { text: 'sanitation rules revision two' })
    const v3 = addDocument(db, { sourceFile: 'rules.txt', version: 3, supersedes: v2 })
    const current = addChunk(db, v3, { text: 'sanitation rules revision three' })

    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'sanitation rules revision' })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [current])
    db.close()
  })
})

// ===========================================================================
// FTS5 availability
// ===========================================================================

describe('4.4.1 lexicalSearch: a missing lexical index is reported, never faked', () => {
  it('reports INDEX_MISSING distinctly from "no matches"', () => {
    const db = scratch({ withFts: false })
    addDocWithChunk(db, { text: 'drainage guidance that cannot be searched lexically' })

    assert.equal(hasLexicalIndex(db), false)
    const r = lexicalSearch(db, { tier: TIERS.PUBLIC, query: 'drainage' })
    assert.equal(r.reason, RETRIEVAL_REASONS.INDEX_MISSING)
    assert.deepEqual(r.candidates, [], 'nothing is invented when the index is absent')
    db.close()
  })

  it('reports the index as present when it exists', () => {
    const db = scratch()
    assert.equal(hasLexicalIndex(db), true)
    db.close()
  })

  it('hasLexicalIndex tolerates an unusable handle', () => {
    assert.equal(hasLexicalIndex(null), false)
    assert.equal(hasLexicalIndex({}), false)
  })
})

// ===========================================================================
// Semantic channel
// ===========================================================================

describe('4.4.3 semanticSearch: cosine ranking over stored vectors', () => {
  /** A corpus whose vectors have known cosine ordering against [1,0,0,0]. */
  function seedVectors(db) {
    const exact = addDocWithChunk(db, { text: 'exact match chunk' })
    const near = addDocWithChunk(db, { text: 'near match chunk' })
    const far = addDocWithChunk(db, { text: 'far match chunk' })
    const set = (chunkId, values) =>
      db
        .prepare(
          'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
        )
        .run(vector(values), MODEL, DIM, chunkId)
    set(exact.chunkId, [1, 0, 0, 0])
    set(near.chunkId, [0.9, 0.4, 0, 0])
    set(far.chunkId, [0, 1, 0, 0])
    return { exact, near, far }
  }

  it('orders by cosine similarity, most similar first', () => {
    const db = scratch()
    const { exact, near, far } = seedVectors(db)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC,
      queryVector: [1, 0, 0, 0],
      model: MODEL,
      dimension: DIM,
    })
    assert.equal(r.reason, null)
    assert.deepEqual(
      r.candidates.map((c) => c.chunkId),
      [exact.chunkId, near.chunkId, far.chunkId],
    )
    assert.equal(r.candidates[0].similarity, 1, 'an identical vector scores exactly 1')
    db.close()
  })

  it('applies a minimum-similarity floor and counts what it rejected', () => {
    const db = scratch()
    const { exact, near } = seedVectors(db)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC,
      queryVector: [1, 0, 0, 0],
      model: MODEL,
      dimension: DIM,
      minSimilarity: 0.5,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [exact.chunkId, near.chunkId])
    assert.equal(r.skipped.belowThreshold, 1)
    db.close()
  })

  it('is deterministic across repeated runs', () => {
    const db = scratch()
    // Identical vectors: only the tiebreak can order them.
    for (let i = 0; i < 3; i += 1) {
      const { chunkId } = addDocWithChunk(db, { text: `tied chunk ${i}` })
      db.prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      ).run(vector([1, 0, 0, 0]), MODEL, DIM, chunkId)
    }
    const run = () =>
      semanticSearch(db, {
        tier: TIERS.PUBLIC,
        queryVector: [1, 0, 0, 0],
        model: MODEL,
        dimension: DIM,
      }).candidates.map((c) => c.chunkId)

    const first = run()
    assert.equal(first.length, 3)
    for (let i = 0; i < 10; i += 1) assert.deepEqual(run(), first)
    db.close()
  })
})

describe('4.4.3 semanticSearch: unusable vectors are refused or skipped, never scored', () => {
  const embed = (db, chunkId, values, model = MODEL, dim = DIM) =>
    db
      .prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      )
      .run(vector(values), model, dim, chunkId)

  it('excludes NULL embeddings in SQL', () => {
    const db = scratch()
    addDocWithChunk(db, { text: 'not yet embedded' })
    const embedded = addDocWithChunk(db, { text: 'embedded chunk' })
    embed(db, embedded.chunkId, [1, 0, 0, 0])

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [embedded.chunkId])
    assert.equal(r.scanned, 1, 'the unembedded row was never read')
    db.close()
  })

  it('excludes a DIFFERENT model in SQL, not afterwards', () => {
    const db = scratch()
    const mine = addDocWithChunk(db, { text: 'right model' })
    const other = addDocWithChunk(db, { text: 'wrong model' })
    embed(db, mine.chunkId, [1, 0, 0, 0])
    embed(db, other.chunkId, [1, 0, 0, 0], 'some-other-model')

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [mine.chunkId])
    assert.equal(r.scanned, 1, 'the mismatched-model row was never loaded into the process')
    db.close()
  })

  it('excludes a different dimension in SQL', () => {
    const db = scratch()
    const mine = addDocWithChunk(db, { text: 'right dimension' })
    const other = addDocWithChunk(db, { text: 'wrong dimension' })
    embed(db, mine.chunkId, [1, 0, 0, 0])
    embed(db, other.chunkId, [1, 0, 0, 0, 0, 0], MODEL, 6)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [mine.chunkId])
    assert.equal(r.scanned, 1)
    db.close()
  })

  it('skips and COUNTS a blob whose length disagrees with its own dimension', () => {
    const db = scratch()
    const good = addDocWithChunk(db, { text: 'intact vector' })
    const broken = addDocWithChunk(db, { text: 'corrupted vector' })
    embed(db, good.chunkId, [1, 0, 0, 0])
    // Claims four dimensions, stores six. The row is legal by CHECK, unusable
    // in fact - exactly the corruption decodeVector exists to catch.
    db.prepare(
      'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
    ).run(vector([1, 0, 0, 0, 0, 0]), MODEL, DIM, broken.chunkId)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [good.chunkId])
    assert.equal(r.skipped.malformed, 1, 'corruption must be visible, not silent')
    db.close()
  })

  it('skips a stored vector carrying NaN', () => {
    const db = scratch()
    const good = addDocWithChunk(db, { text: 'intact vector' })
    const poisoned = addDocWithChunk(db, { text: 'poisoned vector' })
    embed(db, good.chunkId, [1, 0, 0, 0])
    const bytes = new Uint8Array(new Float32Array([1, Number.NaN, 0, 0]).buffer)
    db.prepare(
      'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
    ).run(bytes, MODEL, DIM, poisoned.chunkId)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [good.chunkId])
    assert.equal(r.skipped.malformed, 1)
    db.close()
  })

  it('refuses a malformed QUERY vector before reading any row', () => {
    const db = scratch()
    const { chunkId } = addDocWithChunk(db, { text: 'embedded chunk' })
    embed(db, chunkId, [1, 0, 0, 0])

    for (const bad of [
      [1, 0, 0],                       // wrong length
      [1, Number.NaN, 0, 0],           // not finite
      [1, Number.POSITIVE_INFINITY, 0, 0],
      'not a vector',
      null,
      undefined,
      {},
    ]) {
      const r = semanticSearch(db, {
        tier: TIERS.PUBLIC, queryVector: bad, model: MODEL, dimension: DIM,
      })
      assert.equal(
        r.reason,
        RETRIEVAL_REASONS.INVALID_QUERY_VECTOR,
        `query vector ${JSON.stringify(bad)} must be refused`,
      )
      assert.equal(r.scanned, 0, 'nothing may be read for a refused query')
    }
    db.close()
  })

  it('L-1: refuses a zero-norm query BEFORE scanning, and blames the query', () => {
    // THE DEFECT THIS REPLACES. A zero vector is finite and correctly sized,
    // so it used to pass validation; cosine then threw for every row and the
    // search reported `skipped.malformed: N` - accusing the corpus of
    // corruption when the fault was entirely in the question.
    const db = scratch()
    const { chunkId } = addDocWithChunk(db, { text: 'embedded chunk' })
    embed(db, chunkId, [1, 0, 0, 0])

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [0, 0, 0, 0], model: MODEL, dimension: DIM,
    })

    assert.equal(r.reason, RETRIEVAL_REASONS.INVALID_QUERY_VECTOR)
    assert.deepEqual(r.candidates, [])
    assert.equal(r.scanned, 0, 'not one row may be read for a directionless query')
    assert.equal(r.skipped.malformed, 0, 'an intact corpus must never be called malformed')
    db.close()
  })

  it('L-1: refuses a query vector whose norm is below the floor', () => {
    const db = scratch()
    const { chunkId } = addDocWithChunk(db, { text: 'embedded chunk' })
    embed(db, chunkId, [1, 0, 0, 0])

    // Below MIN_NORM, so direction is meaningless even though it is non-zero.
    const tiny = MIN_NORM / 10
    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [tiny, 0, 0, 0], model: MODEL, dimension: DIM,
    })

    assert.equal(r.reason, RETRIEVAL_REASONS.INVALID_QUERY_VECTOR)
    assert.equal(r.scanned, 0)
    assert.equal(r.skipped.malformed, 0)
    db.close()
  })

  it('L-1: a vector with a real direction is still accepted', () => {
    const db = scratch()
    const { chunkId } = addDocWithChunk(db, { text: 'embedded chunk' })
    embed(db, chunkId, [1, 0, 0, 0])

    // Small, but comfortably above the floor.
    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1e-6, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.equal(r.reason, null)
    assert.equal(r.candidates.length, 1)
    assert.equal(r.candidates[0].similarity, 1)
    db.close()
  })

  it('refuses a missing model or a nonsensical dimension', () => {
    const db = scratch()
    assert.equal(
      semanticSearch(db, { tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: '', dimension: DIM }).reason,
      RETRIEVAL_REASONS.INVALID_MODEL,
    )
    for (const bad of [0, -1, 1.5, '4', null]) {
      assert.equal(
        semanticSearch(db, {
          tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: bad,
        }).reason,
        RETRIEVAL_REASONS.INVALID_QUERY_VECTOR,
      )
    }
    db.close()
  })
})

describe('4.4.3 semanticSearch: the same tier, department and version rules apply', () => {
  const embed = (db, chunkId, values) =>
    db
      .prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      )
      .run(vector(values), MODEL, DIM, chunkId)

  it('a Tier A search never scores a Tier B vector', () => {
    const db = scratch()
    const officer = addDocWithChunk(db, {
      text: 'officer resolution', tier: TIERS.OFFICER, departmentId: 'D001',
      title: 'Resolution H-902', sourceFile: 'grievance_history:H-902',
      sourceType: 'grievance_history',
    })
    const pub = addDocWithChunk(db, { text: 'public guidance' })
    embed(db, officer.chunkId, [1, 0, 0, 0])
    embed(db, pub.chunkId, [0.2, 0.9, 0, 0])

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [pub.chunkId])
    assert.equal(r.scanned, 1, 'the Tier B vector was never read')
    assert.ok(!JSON.stringify(r).includes('H-902'))
    db.close()
  })

  it('Tier B is department-scoped and refuses to run unscoped', () => {
    const db = scratch()
    const mine = addDocWithChunk(db, { text: 'ours', tier: TIERS.OFFICER, departmentId: 'D001' })
    const theirs = addDocWithChunk(db, { text: 'theirs', tier: TIERS.OFFICER, departmentId: 'D002' })
    embed(db, mine.chunkId, [1, 0, 0, 0])
    embed(db, theirs.chunkId, [1, 0, 0, 0])

    const scoped = semanticSearch(db, {
      tier: TIERS.OFFICER, departmentId: 'D001', queryVector: [1, 0, 0, 0],
      model: MODEL, dimension: DIM,
    })
    assert.deepEqual(scoped.candidates.map((c) => c.chunkId), [mine.chunkId])

    const unscoped = semanticSearch(db, {
      tier: TIERS.OFFICER, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.equal(unscoped.reason, RETRIEVAL_REASONS.DEPARTMENT_REQUIRED)
    db.close()
  })

  it('excludes superseded documents', () => {
    const db = scratch()
    const oldDoc = addDocument(db, { sourceFile: 'policy.txt', version: 1 })
    const oldChunk = addChunk(db, oldDoc, { text: 'old policy' })
    const newDoc = addDocument(db, { sourceFile: 'policy.txt', version: 2, supersedes: oldDoc })
    const newChunk = addChunk(db, newDoc, { text: 'new policy' })
    embed(db, oldChunk, [1, 0, 0, 0])
    embed(db, newChunk, [1, 0, 0, 0])

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [newChunk])
    db.close()
  })

  it('caps candidates at the documented maximum, choosing the BEST ones', () => {
    // DISTINCT VECTORS, deliberately. This test used to seed 60 IDENTICAL
    // vectors, which made it pass whichever 50 rows came back - and that is
    // precisely why it failed to catch M-1. With distinct similarities the
    // only way to return 50 rows correctly is to rank before slicing.
    const db = scratch()
    const expected = []
    for (let i = 0; i < 60; i += 1) {
      const { chunkId } = addDocWithChunk(db, { text: `chunk ${i}` })
      // Similarity to [1,0,0,0] rises with i, so the BEST 50 are i = 10..59 -
      // the ones inserted LAST, which insertion-order selection would miss.
      const y = (60 - i) / 60
      embed(db, chunkId, [1, y, 0, 0])
      expected.push({ chunkId, y })
    }

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, limit: 10_000,
    })

    assert.equal(r.candidates.length, MAX_CANDIDATES)
    // Every scored row was examined, even though only 50 are returned.
    assert.equal(r.scanned, 60)
    assert.equal(r.truncated, false)

    // The returned set is exactly the 50 most similar, not the first 50.
    const best50 = expected
      .slice()
      .sort((a, b) => a.y - b.y)
      .slice(0, MAX_CANDIDATES)
      .map((row) => row.chunkId)
      .sort((a, b) => a - b)
    assert.deepEqual(
      r.candidates.map((c) => c.chunkId).sort((a, b) => a - b),
      best50,
    )
    // And they come back in descending similarity order.
    for (let i = 1; i < r.candidates.length; i += 1) {
      assert.ok(r.candidates[i - 1].similarity >= r.candidates[i].similarity)
    }
    db.close()
  })
})

// ===========================================================================
// M-1: ranking happens BEFORE the candidate limit
// ===========================================================================

describe('4.5.1 M-1: the best vector wins wherever it sits in insertion order', () => {
  const embed = (db, chunkId, values) =>
    db
      .prepare(
        'UPDATE kb_chunks SET embedding = ?, embedding_model = ?, embedding_dim = ? WHERE id = ?',
      )
      .run(vector(values), MODEL, DIM, chunkId)

  /** N chunks where only the LAST inserted one matches the query exactly. */
  function corpusWithBestLast(count) {
    const db = scratch()
    let best = null
    for (let i = 0; i < count; i += 1) {
      const { chunkId } = addDocWithChunk(db, { text: `chunk ${i}` })
      const isLast = i === count - 1
      embed(db, chunkId, isLast ? [1, 0, 0, 0] : [0, 1, 0, 0])
      if (isLast) best = chunkId
    }
    return { db, best }
  }

  it('returns a perfect match that sits LAST in document order', () => {
    // THE REGRESSION. With a single SQL LIMIT of 50 this corpus returned the
    // first 50 chunks by id - every one of them orthogonal to the query - and
    // the perfect match at the end was never read at all.
    const { db, best } = corpusWithBestLast(60)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })

    assert.equal(r.reason, null)
    assert.equal(r.candidates[0].chunkId, best, 'the perfect match must rank first')
    assert.equal(r.candidates[0].similarity, 1)
    assert.equal(r.scanned, 60, 'every eligible row was scored')
    assert.equal(r.truncated, false)
    db.close()
  })

  it('ranks by cosine, not by insertion order', () => {
    const db = scratch()
    // Deliberately inserted worst-first, so the two orders disagree entirely.
    const ids = []
    for (const y of [0.9, 0.6, 0.3, 0.05]) {
      const { chunkId } = addDocWithChunk(db, { text: `chunk ${y}` })
      embed(db, chunkId, [1, y, 0, 0])
      ids.push(chunkId)
    }

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM,
    })

    // Reverse of insertion order: the least-divergent vector wins.
    assert.deepEqual(r.candidates.map((c) => c.chunkId), [...ids].reverse())
    db.close()
  })

  it('scanned never exceeds the configured scan bound, and the sentinel is not scored', () => {
    const { db } = corpusWithBestLast(60)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound: 10,
    })

    assert.equal(r.scanned, 10, 'exactly the bound - never the bound plus the sentinel row')
    assert.equal(r.truncated, true)
    db.close()
  })

  it('reports truncated=false when the corpus fits inside the bound', () => {
    const { db } = corpusWithBestLast(10)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound: 10,
    })
    assert.equal(r.scanned, 10)
    assert.equal(r.truncated, false, 'exactly at the bound is complete, not truncated')
    db.close()
  })

  it('reports truncated=true at one row over the bound', () => {
    const { db } = corpusWithBestLast(11)

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound: 10,
    })
    assert.equal(r.scanned, 10)
    assert.equal(r.truncated, true, 'the sentinel row must prove there was more')
    db.close()
  })

  it('a truncated scan still ranks correctly WITHIN what it scanned', () => {
    const db = scratch()
    // The best vector is inside the scanned window; a decoy better one is not.
    for (let i = 0; i < 20; i += 1) {
      const { chunkId } = addDocWithChunk(db, { text: `chunk ${i}` })
      embed(db, chunkId, i === 3 ? [1, 0.1, 0, 0] : [0, 1, 0, 0])
    }

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound: 5,
    })
    assert.equal(r.truncated, true)
    assert.equal(r.scanned, 5)
    assert.ok(r.candidates[0].similarity > 0.9, 'the best of the scanned rows still ranks first')
    db.close()
  })

  it('is deterministic across repeated runs, truncated or not', () => {
    const { db } = corpusWithBestLast(40)
    const run = (scanBound) =>
      semanticSearch(db, {
        tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound,
      }).candidates.map((c) => c.chunkId)

    for (const scanBound of [10, 40, 1000]) {
      const first = run(scanBound)
      for (let i = 0; i < 8; i += 1) {
        assert.deepEqual(run(scanBound), first, `order varied at scanBound ${scanBound}`)
      }
    }
    db.close()
  })

  it('the documented default and ceiling are what the module actually uses', () => {
    assert.equal(DEFAULT_SCAN_BOUND, 2000)
    assert.equal(MAX_SCAN_BOUND, 10_000)
  })

  it('an unusable scan bound falls back to the default rather than being coerced', () => {
    const { db } = corpusWithBestLast(12)
    for (const bad of [0, -1, 1.5, '10', null, undefined, Number.NaN]) {
      const r = semanticSearch(db, {
        tier: TIERS.PUBLIC, queryVector: [1, 0, 0, 0], model: MODEL, dimension: DIM, scanBound: bad,
      })
      // The default (2000) is far above this corpus, so nothing truncates.
      assert.equal(r.truncated, false, `scanBound ${String(bad)} must fall back to the default`)
      assert.equal(r.scanned, 12)
    }
    db.close()
  })
})

describe('4.5.1 M-1: the hard ceiling is enforced inside kbRetrieval, not config', () => {
  it('a caller cannot raise the scan bound above MAX_SCAN_BOUND', () => {
    // One document with MAX_SCAN_BOUND + 1 chunks, so the ceiling is the only
    // thing that can stop the scan. Four dimensions keeps this cheap.
    const db = scratch()
    const documentId = addDocument(db)
    const insert = db.prepare(
      `INSERT INTO kb_chunks
         (document_id, ordinal, text, token_count, tier, category_id, department_id,
          embedding, embedding_model, embedding_dim, created_at)
       VALUES (?, ?, 'bulk chunk', 2, 'A', NULL, NULL, ?, ?, ?, ?)`,
    )
    const blob = vector([0, 1, 0, 0])
    db.exec('BEGIN')
    for (let ordinal = 0; ordinal <= MAX_SCAN_BOUND; ordinal += 1) {
      insert.run(documentId, ordinal, blob, MODEL, DIM, NOW)
    }
    db.exec('COMMIT')

    const r = semanticSearch(db, {
      tier: TIERS.PUBLIC,
      queryVector: [1, 0, 0, 0],
      model: MODEL,
      dimension: DIM,
      // Far beyond the ceiling. Configuration may ask; this module decides.
      scanBound: 999_999,
    })

    assert.equal(r.scanned, MAX_SCAN_BOUND, 'the ceiling must clamp the request')
    assert.equal(r.truncated, true, 'and the clamp must be reported as truncation')
    db.close()
  })
})

describe('4.4.1 / 4.4.3: retrieval is entirely offline', () => {
  it('made no outbound request of any kind', () => {
    assert.deepEqual(outbound, [], `retrieval contacted: ${outbound.join(', ')}`)
  })
})
