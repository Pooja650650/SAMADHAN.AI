import { TIERS, isTier } from './knowledgeBase.js'
import { EmbeddingError, MIN_NORM, cosineSimilarity, decodeVector, norm } from './embeddings.js'

// ---------------------------------------------------------------------------
// KNOWLEDGE-BASE CANDIDATE RETRIEVAL. Read-only, deterministic, OFFLINE.
//
// Two channels, one safety discipline:
//
//   lexicalSearch   FTS5 + BM25 over kb_chunks_fts
//   semanticSearch  cosine similarity over stored Float32 embeddings
//
// NO DATABASE IMPORT. The handle is injected, exactly as duplicateSearch.js and
// historyQuery.js do, so every test runs against a temporary or in-memory
// database and this module can never reach the application one.
//
// NO NETWORK. Nothing here calls a provider. semanticSearch is handed a query
// vector that someone else obtained; it never asks for one. That is what keeps
// Tier B retrieval local even when an external provider is configured - this
// module physically cannot contact it.
//
// ---------------------------------------------------------------------------
// THE FILTER CONTRACT - why all three filters are in SQL, before ranking
//
// Every query below constrains THREE things in the same statement that ranks:
//
//   1. TIER, as a single bound scalar. Never a list, never interpolated. One
//      search sees exactly one tier, so Tier A and Tier B can never share a
//      ranked list, a fused list or a citation set.
//   2. DEPARTMENT, with a predicate DERIVED FROM THE TIER rather than chosen
//      by the caller - see departmentClause below.
//   3. CURRENT VERSION, by anti-join against the document that supersedes it.
//
// Filtering afterwards in JavaScript would mean the rows had already been read
// into this process: another department's historical resolutions in a buffer,
// one console.log from an incident. The same reasoning duplicatePolicy.js
// applies to sensitive complaints, and the reason knowledgeBase.js's tier
// contract requires it.
//
// WHY THE CURRENT-VERSION FILTER IS AN ANTI-JOIN, NOT `NOT IN`
//
// `d.id NOT IN (SELECT supersedes_document_id FROM kb_documents)` returns NO
// ROWS AT ALL the moment one NULL enters the subquery, because NULL makes the
// comparison unknown. listCurrentDocuments guards that with an explicit IS NOT
// NULL; a LEFT JOIN ... IS NULL has no such footgun, and it uses
// idx_kb_documents_supersedes directly.
//
// NEVER `SELECT *`. Every column is named, so a column added later - an
// embedding, a raw identifier, anything - cannot silently start flowing to a
// caller that never asked for it.
//
// BM25 RANKS; IT DOES NOT DECIDE. SQLite's bm25() is NEGATIVE and the best
// match is the MOST negative, so the oriented form here is `-bm25(...)` with
// ORDER BY DESC - the orientation data/duplicateSearch.js measured on this
// build and asserts by test. Its magnitude is corpus-dependent and unbounded,
// so no threshold is ever applied to it; see rag.js for where confidence is
// actually decided.
// ---------------------------------------------------------------------------

/** Longest raw query accepted. Beyond this the request is refused, not cut. */
export const MAX_QUERY_CHARS = 2000

/** Most distinct terms used to build a MATCH expression. Bounds the work. */
export const MAX_TERMS = 32

/** Shortest token worth searching for. */
export const MIN_TERM_LENGTH = 2

/** Hard ceiling on candidates ONE channel may return, whatever a caller asks. */
export const MAX_CANDIDATES = 50

/** Default candidates per channel when a caller states no preference. */
export const DEFAULT_CANDIDATES = 50

// ---------------------------------------------------------------------------
// TWO BOUNDS, NOT ONE - the correction at the heart of this module.
//
// SQLite cannot compute a cosine, so the semantic channel has to decide in SQL
// how many rows to read and then score them in JavaScript. Expressing that as
// a SINGLE limit conflated two different questions and got the important one
// wrong: `LIMIT 50` ordered by document and ordinal selects fifty rows by
// INSERTION ORDER, and scoring then only ever sees those fifty. Measured on a
// 20,000-chunk corpus at 768 dimensions, that recovered 0 of the true top 50,
// and the best similarity it could even see was 0.0512 against a true best of
// 0.1204. It failed silently: no error, no degraded flag, just worse answers.
//
// So the two bounds are now separate:
//
//   SCAN_BOUND      how many vectors may be DECODED AND SCORED. The work bound.
//   MAX_CANDIDATES  how many results are RETURNED, applied AFTER ranking.
//
// WHY NOT SIMPLY REMOVE THE LIMIT. node:sqlite is synchronous, so every row
// decoded blocks the event loop for every other request. Measured: 115 ms at a
// 2,000 scan, 413 ms at 10,000, 837 ms at 20,000. An unbounded scan is a
// self-inflicted denial of service that grows with the corpus, so the bound
// stays - it is raised to a useful value and its exhaustion is REPORTED.
//
// Decode and cosine cost ~16 microseconds per row at 768 dimensions, so the
// scan is cheap; the fixed SQL cost dominates. Raising the bound from 50 to
// 2,000 costs roughly 68 ms more than the shipped code already pays.
// ---------------------------------------------------------------------------

/**
 * Hard ceiling on rows decoded and scored by ONE semantic search.
 *
 * ENFORCED HERE, not in config.js. Configuration is advice; this is the limit.
 * A deployment may lower the scan bound but can never raise it past this,
 * because the cost of doing so is paid by every concurrent request.
 */
export const MAX_SCAN_BOUND = 10_000

/** Rows scanned when a caller states no preference. */
export const DEFAULT_SCAN_BOUND = 2000

/**
 * Why a channel returned nothing. Every one is a safe, named no-op - never an
 * exception travelling back into a request, and never silence that could be
 * mistaken for "there were no matches".
 */
export const RETRIEVAL_REASONS = Object.freeze({
  INVALID_DATABASE: 'INVALID_DATABASE',
  INVALID_TIER: 'INVALID_TIER',
  INVALID_QUERY: 'INVALID_QUERY',
  QUERY_TOO_LONG: 'QUERY_TOO_LONG',
  EMPTY_QUERY: 'EMPTY_QUERY',
  /** Tier B without a department cannot be scoped, so it is not searched. */
  DEPARTMENT_REQUIRED: 'DEPARTMENT_REQUIRED',
  /** kb_chunks_fts does not exist in this database. */
  INDEX_MISSING: 'INDEX_MISSING',
  /** The index exists but the query against it failed. */
  SEARCH_FAILED: 'SEARCH_FAILED',
  INVALID_QUERY_VECTOR: 'INVALID_QUERY_VECTOR',
  INVALID_MODEL: 'INVALID_MODEL',
})

/**
 * Function words carry no retrieval signal and appear in every document, so an
 * OR query built from them matches everything and ranks nothing. Deliberately
 * small and English-only: a noise filter, not linguistics.
 *
 * Defined here rather than imported from duplicateSearch.js on purpose. That
 * module belongs to duplicate detection; coupling retrieval to it would make
 * one feature's tuning silently change the other's results.
 */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'for', 'from',
  'has', 'have', 'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'our',
  'that', 'the', 'their', 'there', 'they', 'this', 'to', 'was', 'were', 'will',
  'with', 'we', 'you', 'your', 'not', 'no', 'all', 'any', 'can', 'please',
])

const TOKEN_PATTERN = /[a-z0-9]+/g

/**
 * Distinct searchable terms of a query, in first-appearance order, capped.
 *
 * Lower-cased and reduced to alphanumeric runs, so every FTS5 operator
 * character - quote, asterisk, colon, parenthesis, caret, minus - is gone
 * before anything is built from the result.
 */
export function queryTerms(raw) {
  const text = typeof raw === 'string' ? raw.toLowerCase() : ''
  const seen = new Set()
  for (const token of text.match(TOKEN_PATTERN) ?? []) {
    if (token.length < MIN_TERM_LENGTH || STOP_WORDS.has(token)) continue
    seen.add(token)
    if (seen.size >= MAX_TERMS) break
  }
  return [...seen]
}

/**
 * An FTS5 MATCH expression that cannot be anything but a list of literal terms.
 *
 * Each term is already [a-z0-9]+ from queryTerms and is additionally wrapped in
 * double quotes, so FTS5 reads it as a string rather than as syntax. A query of
 * `pothole" OR x MATCH "y`, `NEAR(a b`, `*` or `col:*` therefore cannot alter
 * the statement: the operators do not survive tokenising, and what does survive
 * is quoted.
 */
export function buildMatchQuery(terms) {
  return terms.map((term) => `"${term}"`).join(' OR ')
}

/**
 * The department predicate, DERIVED FROM THE TIER and never from the caller.
 *
 *   Tier B  STRICT equality. A chunk with a NULL department is unscopable and
 *           must never be returned: NULL = ? is never true, so it cannot be.
 *   Tier A  Public documents (NULL department) PLUS the caller's own. Forcing
 *           strict equality here would hide every general public document,
 *           which is most of Tier A; allowing no predicate at all would make
 *           the filter optional, which is what this function exists to prevent.
 *
 * Deriving it here is the point. If the caller chose the predicate, a Tier B
 * search could ask for the loose one.
 */
function departmentClause(tier) {
  return tier === TIERS.OFFICER
    ? 'AND c.department_id = ?'
    : 'AND (c.department_id IS NULL OR c.department_id = ?)'
}

function result(reason, candidates = [], extra = {}) {
  return Object.freeze({
    reason,
    candidates: Object.freeze(candidates),
    scanned: 0,
    // Every return carries it, so a caller never has to tell "not truncated"
    // from "this result shape has no opinion".
    truncated: false,
    ...extra,
  })
}

/** Counts for a semantic search that never reached the scoring loop. */
const NO_SKIPS = Object.freeze({ malformed: 0, tierMismatch: 0, belowThreshold: 0 })

/** A semantic result, with the skip counters always present. */
function semanticResult(reason, candidates = [], extra = {}) {
  return result(reason, candidates, { skipped: NO_SKIPS, ...extra })
}

function readLimit(value) {
  const requested = Number.isInteger(value) && value > 0 ? value : DEFAULT_CANDIDATES
  return Math.min(MAX_CANDIDATES, requested)
}

/**
 * How many rows this search may decode and score.
 *
 * Strict: anything that is not a positive integer falls back to the default
 * rather than being coerced, and the result is clamped to MAX_SCAN_BOUND. A
 * caller - or a configuration file - can therefore ask for less work but never
 * for more than this module is willing to do.
 */
function readScanBound(value) {
  const requested = Number.isInteger(value) && value > 0 ? value : DEFAULT_SCAN_BOUND
  return Math.min(MAX_SCAN_BOUND, requested)
}

/**
 * Validate everything both channels share.
 * @returns {{reason: string}|{tier: string, departmentId: string|null, limit: number}}
 */
function readScope({ database, tier, departmentId, limit }) {
  if (!database || typeof database.prepare !== 'function') {
    return { reason: RETRIEVAL_REASONS.INVALID_DATABASE }
  }
  // isTier rejects a non-string, so an array of tiers can never widen a search.
  if (!isTier(tier)) return { reason: RETRIEVAL_REASONS.INVALID_TIER }

  const department =
    typeof departmentId === 'string' && departmentId.trim() !== '' ? departmentId.trim() : null

  // Tier B is officer-only knowledge and department is what entitles an
  // officer to read it. Without one there is nothing to scope by, so the
  // search is refused rather than run unscoped.
  if (tier === TIERS.OFFICER && department === null) {
    return { reason: RETRIEVAL_REASONS.DEPARTMENT_REQUIRED }
  }

  return { tier, departmentId: department, limit: readLimit(limit) }
}

/** Is the lexical index present in THIS database? */
export function hasLexicalIndex(database) {
  if (!database || typeof database.prepare !== 'function') return false
  try {
    return Boolean(
      database
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = 'kb_chunks_fts'`)
        .get(),
    )
  } catch {
    return false
  }
}

/**
 * Shape one row into a candidate. Named fields only - the row is never spread,
 * so a column this function does not know about cannot reach a caller.
 */
function toCandidate(row, score, scoreKey) {
  return Object.freeze({
    chunkId: row.chunk_id,
    documentId: row.document_id,
    ordinal: row.ordinal,
    text: row.text,
    tier: row.tier,
    categoryId: row.category_id ?? null,
    departmentId: row.department_id ?? null,
    title: row.title,
    sourceFile: row.source_file,
    sourceType: row.source_type,
    version: row.version,
    [scoreKey]: score,
  })
}

// ---------------------------------------------------------------------------
// LEXICAL CHANNEL
// ---------------------------------------------------------------------------

/**
 * BM25-ranked chunks matching a query, scoped to one tier.
 *
 * The join is what makes this safe: kb_chunks_fts indexes `text` and NOTHING
 * else - no tier, no department, no version - so every filter comes from
 * kb_chunks and kb_documents in the same statement that ranks. FTS5 ranks;
 * kb_chunks authorises.
 *
 * @param {object} database   injected handle; never opened here
 * @param {object} options
 * @param {string} options.tier          exactly one of TIERS
 * @param {string|null} [options.departmentId]  required for Tier B
 * @param {string} options.query         raw user text; never becomes SQL
 * @param {number} [options.limit]       capped at MAX_CANDIDATES
 * @returns {Readonly<{reason: string|null, candidates: ReadonlyArray<object>, scanned: number}>}
 */
export function lexicalSearch(database, options = {}) {
  const scope = readScope({ database, ...options })
  if (scope.reason) return result(scope.reason)

  if (typeof options.query !== 'string') return result(RETRIEVAL_REASONS.INVALID_QUERY)
  if (options.query.length > MAX_QUERY_CHARS) return result(RETRIEVAL_REASONS.QUERY_TOO_LONG)

  // AVAILABILITY BEFORE APPLICABILITY, and the order matters.
  //
  // These two answer different questions: "can this channel run at all?" and
  // "does this input give it anything to do?" - which rag.js reports as
  // UNAVAILABLE and NOT_APPLICABLE respectively. Asked the other way round, a
  // query of nothing but stop words against a database with NO LEXICAL INDEX
  // reported EMPTY_QUERY and the missing index was never mentioned, so a real
  // infrastructure outage could hide behind an ordinary typo.
  if (!hasLexicalIndex(database)) return result(RETRIEVAL_REASONS.INDEX_MISSING)

  const terms = queryTerms(options.query)
  if (terms.length === 0) return result(RETRIEVAL_REASONS.EMPTY_QUERY)

  // ONE literal, complete and auditable: the MATCH, the tier, the department
  // and the current-version anti-join are all visible together, and the only
  // part assembled from anything else is a fixed clause chosen by tier.
  const sql = `
    SELECT c.id            AS chunk_id,
           c.document_id   AS document_id,
           c.ordinal       AS ordinal,
           c.text          AS text,
           c.tier          AS tier,
           c.category_id   AS category_id,
           c.department_id AS department_id,
           d.title         AS title,
           d.source_file   AS source_file,
           d.source_type   AS source_type,
           d.version       AS version,
           -bm25(kb_chunks_fts) AS relevance
    FROM kb_chunks_fts
    JOIN kb_chunks c    ON c.id = kb_chunks_fts.rowid
    JOIN kb_documents d ON d.id = c.document_id
    LEFT JOIN kb_documents newer ON newer.supersedes_document_id = d.id
    WHERE kb_chunks_fts MATCH ?
      AND newer.id IS NULL
      AND c.tier = ?
      ${departmentClause(scope.tier)}
    ORDER BY relevance DESC, c.document_id ASC, c.ordinal ASC, c.id ASC
    LIMIT ?
  `

  let rows
  try {
    rows = database
      .prepare(sql)
      .all(buildMatchQuery(terms), scope.tier, scope.departmentId, scope.limit)
  } catch {
    // A malformed index, a missing column, a corrupted shadow table. An
    // operational fault is reported by name; it never throws into a request,
    // and it is never dressed up as "no matches".
    return result(RETRIEVAL_REASONS.SEARCH_FAILED)
  }

  const candidates = rows
    // Defence in depth. The SQL already constrains tier; a row that disagrees
    // would mean the schema CHECK and the query had both failed, and the safe
    // response to that is to return nothing rather than guess.
    .filter((row) => row.tier === scope.tier)
    .map((row) => toCandidate(row, row.relevance, 'relevance'))

  return result(null, candidates, { scanned: rows.length })
}

// ---------------------------------------------------------------------------
// SEMANTIC CHANNEL
// ---------------------------------------------------------------------------

/**
 * Cosine-ranked chunks, scoped to one tier.
 *
 * TWO STEPS, AND THE ORDER IS THE SAFETY PROPERTY. SQLite cannot do vector
 * arithmetic, so scoring happens in JavaScript - but narrowing happens in SQL
 * FIRST, so the only vectors ever decoded in this process are ones the caller
 * was already entitled to. The model and dimension are matched IN SQL too:
 * comparing one model's vectors against another's is meaningless, and filtering
 * that out afterwards would mean the wrong-model text had already been read.
 *
 * TWO BOUNDS. `scanBound` is how many rows may be decoded and scored;
 * `limit` is how many are returned, and it is applied ONLY AFTER the scored
 * rows have been sorted by actual similarity. See the note at the top of this
 * module for why collapsing the two was wrong.
 *
 * TRUNCATION IS REPORTED, NEVER INFERRED. When more rows match the filters
 * than the scan bound allows, `truncated` is true - so a caller can say "the
 * best match may not have been seen" instead of quietly presenting a weaker
 * answer as though it were the best available.
 *
 * A row that is individually unusable - a blob of the wrong length, a NaN, a
 * dimension that disagrees - is SKIPPED AND COUNTED, never allowed to fail the
 * whole search. The counts are returned so a corrupted corpus is visible rather
 * than silently producing fewer results.
 *
 * @param {object} database   injected handle; never opened here
 * @param {object} options
 * @param {string} options.tier
 * @param {string|null} [options.departmentId]
 * @param {Float32Array|number[]} options.queryVector
 * @param {string} options.model        must equal the stored embedding_model
 * @param {number} options.dimension    must equal the stored embedding_dim
 * @param {number} [options.limit]      candidates RETURNED, capped at MAX_CANDIDATES
 * @param {number} [options.scanBound]  rows SCORED, capped at MAX_SCAN_BOUND
 * @param {number} [options.minSimilarity]  cosine floor, 0..1
 * @returns {Readonly<{reason: string|null, candidates: ReadonlyArray<object>,
 *                     scanned: number, truncated: boolean, skipped: object}>}
 */
export function semanticSearch(database, options = {}) {
  const scope = readScope({ database, ...options })
  if (scope.reason) return semanticResult(scope.reason)

  const model = typeof options.model === 'string' ? options.model.trim() : ''
  if (model === '') return semanticResult(RETRIEVAL_REASONS.INVALID_MODEL)

  const dimension = options.dimension
  if (!Number.isInteger(dimension) || dimension <= 0) {
    return semanticResult(RETRIEVAL_REASONS.INVALID_QUERY_VECTOR)
  }

  // The query vector is validated BEFORE any row is read, so a malformed one
  // costs nothing and cannot half-run a search.
  let queryVector
  try {
    queryVector = decodeVector(encodeForCompare(options.queryVector, dimension), dimension)
  } catch {
    return semanticResult(RETRIEVAL_REASONS.INVALID_QUERY_VECTOR)
  }

  // A ZERO-NORM QUERY IS A BAD QUESTION, NOT A BAD CORPUS.
  //
  // encodeForCompare checks finiteness and length, both of which a vector of
  // zeros passes. cosineSimilarity then throws for EVERY row, because cosine
  // is undefined without a direction - so the search used to scan the whole
  // scan bound, reject every intact row, and report the result as corpus
  // corruption. An operator reading `skipped.malformed: 2000` would go looking
  // for damaged embeddings that do not exist.
  //
  // Checked here, against the same MIN_NORM floor cosineSimilarity itself
  // uses, so the two can never disagree about what counts as directionless.
  if (norm(queryVector) < MIN_NORM) {
    return semanticResult(RETRIEVAL_REASONS.INVALID_QUERY_VECTOR)
  }

  const scanBound = readScanBound(options.scanBound)

  const minSimilarity =
    typeof options.minSimilarity === 'number' && Number.isFinite(options.minSimilarity)
      ? options.minSimilarity
      : null

  const sql = `
    SELECT c.id              AS chunk_id,
           c.document_id     AS document_id,
           c.ordinal         AS ordinal,
           c.text            AS text,
           c.tier            AS tier,
           c.category_id     AS category_id,
           c.department_id   AS department_id,
           c.embedding       AS embedding,
           c.embedding_dim   AS embedding_dim,
           c.embedding_model AS embedding_model,
           d.title           AS title,
           d.source_file     AS source_file,
           d.source_type     AS source_type,
           d.version         AS version
    FROM kb_chunks c
    JOIN kb_documents d ON d.id = c.document_id
    LEFT JOIN kb_documents newer ON newer.supersedes_document_id = d.id
    WHERE newer.id IS NULL
      AND c.tier = ?
      ${departmentClause(scope.tier)}
      AND c.embedding IS NOT NULL
      AND c.embedding_model = ?
      AND c.embedding_dim = ?
    ORDER BY c.document_id ASC, c.ordinal ASC, c.id ASC
    LIMIT ?
  `
  // The ORDER BY no longer decides which chunks WIN - similarity does that,
  // below, after every scanned vector has been scored. What it still decides
  // is which chunks are SCANNED when the corpus exceeds the scan bound, and
  // that must stay deterministic: a truncated search has to examine the same
  // rows on every run, or two identical queries could disagree.

  let rows
  try {
    // THE SENTINEL. One row MORE than the scan bound is requested, so "there
    // was more than I was willing to read" is a FACT this search observed
    // rather than something inferred from having happened to fill the limit.
    // One extra row is cheaper than a second COUNT(*) over the same filter.
    rows = database
      .prepare(sql)
      .all(scope.tier, scope.departmentId, model, dimension, scanBound + 1)
  } catch {
    return semanticResult(RETRIEVAL_REASONS.SEARCH_FAILED)
  }

  const truncated = rows.length > scanBound
  // The sentinel row is never scored: it exists only to prove truncation.
  const scannable = truncated ? rows.slice(0, scanBound) : rows

  const skipped = { malformed: 0, tierMismatch: 0, belowThreshold: 0 }
  const scored = []

  for (const row of scannable) {
    if (row.tier !== scope.tier) {
      skipped.tierMismatch += 1
      continue
    }
    let similarity
    try {
      // decodeVector REQUIRES the expected dimension and refuses a blob of the
      // wrong byte length by name, so a row whose BLOB disagrees with its own
      // embedding_dim column is caught here rather than scoring as noise.
      const stored = decodeVector(row.embedding, row.embedding_dim)
      similarity = cosineSimilarity(queryVector, stored)
    } catch {
      // EmbeddingError is the expected shape - a wrong byte length, a NaN, a
      // dimension disagreement - but ANY throw here means a row that cannot be
      // scored, and one unusable row must never fail the whole search.
      skipped.malformed += 1
      continue
    }

    if (minSimilarity !== null && similarity < minSimilarity) {
      skipped.belowThreshold += 1
      continue
    }
    scored.push(toCandidate(row, similarity, 'similarity'))
  }

  // RANK FIRST, THEN SELECT - the whole point of the correction.
  //
  // Deterministic total order: actual cosine similarity, then the same
  // document/ordinal/id tiebreak the lexical channel uses, so two equally
  // similar chunks always come back in the same sequence.
  scored.sort(
    (left, right) =>
      right.similarity - left.similarity ||
      left.documentId - right.documentId ||
      left.ordinal - right.ordinal ||
      left.chunkId - right.chunkId,
  )

  // The candidate cap is applied to a list that is ALREADY in similarity
  // order, so these really are the best `limit` chunks of everything scanned -
  // not the first `limit` chunks by insertion order, which is what the
  // previous single-LIMIT design returned.
  return semanticResult(null, scored.slice(0, scope.limit), {
    // What was actually examined, never the sentinel row.
    scanned: scannable.length,
    truncated,
    skipped: Object.freeze(skipped),
  })
}

/**
 * Normalise a caller-supplied query vector into bytes decodeVector will accept.
 *
 * Round-tripping through the storage encoding is deliberate: it applies exactly
 * the same finiteness and length checks stored vectors get, so a query vector
 * carrying a NaN or the wrong dimension is refused by the same code that would
 * refuse a corrupted row, rather than by a second implementation that could
 * drift away from it.
 */
function encodeForCompare(values, dimension) {
  // Float32Array.from ALWAYS produces a fresh, zero-offset buffer, so the
  // Uint8Array built from it below covers exactly this vector. Viewing a
  // caller's array directly would expose the whole of a buffer the vector is
  // only a window into.
  const source =
    values instanceof Float32Array
      ? Float32Array.from(values)
      : Float32Array.from(toFiniteArray(values, dimension))
  if (source.length !== dimension) {
    throw new EmbeddingError(
      `query vector has ${source.length} dimensions; ${dimension} was configured`,
    )
  }
  for (let i = 0; i < source.length; i += 1) {
    if (!Number.isFinite(source[i])) throw new EmbeddingError(`query vector[${i}] is not finite`)
  }
  return new Uint8Array(source.buffer, 0, source.length * 4)
}

function toFiniteArray(values, dimension) {
  if (!Array.isArray(values)) {
    throw new EmbeddingError('query vector must be a Float32Array or an array of numbers')
  }
  if (values.length !== dimension) {
    throw new EmbeddingError(
      `query vector has ${values.length} dimensions; ${dimension} was configured`,
    )
  }
  return values
}
