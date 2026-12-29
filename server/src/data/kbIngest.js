import crypto from 'node:crypto'
import { SOURCE_TYPES, TIERS, isSourceType, isTier } from './knowledgeBase.js'

// ---------------------------------------------------------------------------
// Knowledge-base ingestion. Deterministic, append-only, and OFFLINE.
//
// NO NETWORK. This module imports node:crypto and the schema module, and
// nothing else. It does not call an embedding provider, a model, or anything
// remote - and must not be changed to. Embedding columns are left NULL, which
// means exactly "not semantically indexed yet"; a fabricated vector would be
// worse than none, because retrieval would silently rank against noise.
//
// NO DATABASE IMPORT. The handle is injected, so ingestion can be exercised
// entirely against a temporary database.
//
// TIER B IS THE DANGEROUS ONE, AND IS TREATED THAT WAY
//
// Tier A is approved public text. Tier B is historical grievance resolutions,
// which exist in the same table as citizen complaints and carry the same
// risks. Three rules, enforced here rather than assumed downstream:
//
//   1. ONLY `resolution_text` is ingested. `complaint_text` is CITIZEN-WRITTEN
//      free text and is the single most likely place for a name, a telephone
//      number or a house address to appear. It is never read into the
//      knowledge base at all - not redacted, not truncated, not included.
//   2. `sensitive = 1` or `identity_hiding = 1` excludes the record outright,
//      checked in SQL so a flagged row is never even loaded.
//   3. Anything that still looks like PII after that is SKIPPED BY NAME, never
//      silently cleaned. A redaction that quietly removes nine digits out of
//      ten leaves a worse artefact than no record at all.
//
// Location is carried only as `broad_location_taluka`, which the dataset has
// already coarsened. `grievances.location` and the precise locality are not
// read here.
//
// DETERMINISM
//
// Normalisation and chunking are pure functions of the input text. The same
// bytes produce the same SHA-256, the same chunk boundaries and the same
// ordinals on every run and on every machine, which is what makes "has this
// already been ingested?" answerable by hash alone.
// ---------------------------------------------------------------------------

/** Why one record or document was not ingested. Every one is a named no-op. */
export const INGEST_SKIP_REASONS = Object.freeze({
  EMPTY_TEXT: 'EMPTY_TEXT',
  TOO_SHORT: 'TOO_SHORT',
  SENSITIVE_CATEGORY: 'SENSITIVE_CATEGORY',
  IDENTITY_HIDING: 'IDENTITY_HIDING',
  PII_DETECTED: 'PII_DETECTED',
  MISSING_DEPARTMENT: 'MISSING_DEPARTMENT',
  NOT_RESOLVED: 'NOT_RESOLVED',
})

/** What an ingestion call did to one document. */
export const INGEST_OUTCOMES = Object.freeze({
  /** First time these bytes have been seen for this source and tier. */
  INGESTED: 'INGESTED',
  /** The source changed: a new version was written, the old one kept. */
  SUPERSEDED: 'SUPERSEDED',
  /** Identical bytes already stored. Nothing was written. */
  UNCHANGED: 'UNCHANGED',
})

/** Default chunk size in characters. */
export const DEFAULT_MAX_CHARS = 1200

/** Shortest chunk worth storing. Below this there is nothing to retrieve. */
export const MIN_CHUNK_CHARS = 40

/**
 * Normalise text for hashing and chunking.
 *
 * Line endings folded, tabs and runs of spaces collapsed, trailing whitespace
 * removed, blank-line runs reduced to exactly one. Paragraph structure is
 * PRESERVED because the chunker uses it; everything else that varies between
 * editors and platforms is removed, so the same document saved on Windows and
 * on Linux hashes identically.
 */
export function normalizeText(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** SHA-256 of the NORMALISED text, lower-case hex. */
export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/**
 * Split text into deterministic chunks.
 *
 * Paragraph-aware: paragraphs are accumulated until the next one would exceed
 * `maxChars`. A single paragraph longer than the limit is split at word
 * boundaries, and only mid-word if one "word" is itself longer than the limit.
 *
 * THERE IS NO OVERLAP OPTION, deliberately. Overlapping windows help recall,
 * but they make every boundary depend on the previous chunk's length and
 * there is no retrieval stage yet against which to tune the trade-off. An
 * earlier version of this comment claimed an `overlapChars` option existed;
 * it never did, and the claim is removed rather than an untuned
 * implementation invented to match it. Adding overlap is Stage 4.4 work.
 *
 * NO MINIMUM CHUNK LENGTH IS GUARANTEED. A short paragraph between two long
 * ones is emitted as a short chunk - `[150, 10, 150]` characters at a 160
 * limit, for example. Discarding it would lose source text to satisfy a
 * documented tidiness that nothing needs, so the behaviour stays and the
 * documentation is corrected instead. MIN_CHUNK_CHARS is a threshold applied
 * by the Tier B caller to whole records; it is not a property of chunking.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.maxChars] upper bound per chunk; ignored unless it
 *        is an integer of at least MIN_CHUNK_CHARS
 * @returns {string[]} chunks in order. No chunk exceeds maxChars. Concatenated
 *          in order they contain every word of the normalised input.
 */
export function chunkText(text, options = {}) {
  const normalized = normalizeText(text)
  if (normalized === '') return []

  const maxChars =
    Number.isInteger(options.maxChars) && options.maxChars >= MIN_CHUNK_CHARS
      ? options.maxChars
      : DEFAULT_MAX_CHARS

  if (normalized.length <= maxChars) return [normalized]

  const pieces = []
  for (const paragraph of normalized.split(/\n{2,}/)) {
    const trimmed = paragraph.trim()
    if (trimmed === '') continue
    if (trimmed.length <= maxChars) {
      pieces.push(trimmed)
      continue
    }
    // Too long on its own: split at word boundaries, deterministically.
    let current = ''
    for (const word of trimmed.split(' ')) {
      if (word.length > maxChars) {
        if (current !== '') {
          pieces.push(current)
          current = ''
        }
        for (let at = 0; at < word.length; at += maxChars) {
          pieces.push(word.slice(at, at + maxChars))
        }
        continue
      }
      const candidate = current === '' ? word : `${current} ${word}`
      if (candidate.length > maxChars) {
        pieces.push(current)
        current = word
      } else {
        current = candidate
      }
    }
    if (current !== '') pieces.push(current)
  }

  // Pack adjacent pieces back up to the limit so chunks are not needlessly
  // small, which keeps the count stable for a given input.
  const chunks = []
  let buffer = ''
  for (const piece of pieces) {
    const candidate = buffer === '' ? piece : `${buffer}\n\n${piece}`
    if (candidate.length > maxChars) {
      if (buffer !== '') chunks.push(buffer)
      buffer = piece
    } else {
      buffer = candidate
    }
  }
  if (buffer !== '') chunks.push(buffer)

  return chunks
}

/** A crude token estimate. Used only for a stored statistic, never for policy. */
export function estimateTokens(text) {
  const words = String(text).trim().split(/\s+/).filter(Boolean).length
  return Math.max(1, words)
}

/**
 * Patterns that mean "this text may identify a person".
 *
 * Deliberately BROAD and deliberately not clever. A false positive costs one
 * skipped historical record; a false negative puts a citizen's telephone
 * number into a knowledge base. Names are NOT pattern-detectable, which is
 * precisely why complaint_text is excluded wholesale rather than scanned.
 */
const PII_PATTERNS = Object.freeze([
  { name: 'EMAIL', pattern: /[\w.+-]+@[\w-]+\.[\w.-]+/ },
  { name: 'PHONE_INTERNATIONAL', pattern: /\+\d[\d\s-]{7,}/ },
  { name: 'DIGIT_RUN', pattern: /\d{8,}/ },
  { name: 'PHONE_GROUPED', pattern: /\b\d{3,5}[\s-]\d{3,5}[\s-]\d{3,5}\b/ },
  { name: 'AADHAAR_LIKE', pattern: /\b\d{4}\s?\d{4}\s?\d{4}\b/ },
  { name: 'URL', pattern: /https?:\/\/\S+/i },
])

/**
 * A bounded separator between digit groups: a space, bracket, dot, comma,
 * slash or hyphen, at most two characters in a row.
 *
 * Two covers the layouts that were deliberately left out of the first fix and
 * can still be typed by hand: `98765  43210` (two spaces), `(98765) 43210`
 * (a closing bracket and a space), `98765/43210` and `98765,43210`. The bound
 * matters: an open-ended `[\s().,\/-]*` happily swallows GPS coordinates and
 * budget heads, which is why candidate runs are now matched by SHAPE below
 * instead of by "enough digits after removing punctuation".
 */
const SEP = String.raw`[\s().,\/-]{0,2}`

/**
 * The mobile part itself: ten digits beginning 6-9, either contiguous or in
 * one of the groupings people actually type. Separators are allowed only at
 * group boundaries. That last restriction is what keeps `19.0760 72.8777`
 * (one digit, then four, then two, then four) and `4215-01-102-0001` out:
 * neither is a mobile grouping, even though removing all punctuation would
 * leave enough digits to fool a looser detector.
 */
const MOBILE_PART = String.raw`(?:[6-9]\d{9}|[6-9]\d{4}${SEP}\d{5}|[6-9]\d{2}${SEP}\d{3}${SEP}\d{4}|[6-9]\d{3}${SEP}\d{3}${SEP}\d{3})`

/**
 * Optional trunk/country prefix. `0` and `91` may be attached or separated by
 * up to two characters; `+91 (98765) 43210` therefore matches while `19...`
 * cannot, because the two prefix digits have to be exactly 91.
 */
const PREFIX = String.raw`(?:(?:\+?91)|0)${SEP}`

const INDIAN_MOBILE = new RegExp(`(?<!\\d)(?:${PREFIX})?${MOBILE_PART}(?!\\d)`, 'g')

/**
 * Does this text contain something shaped like an Indian mobile number?
 *
 * WHY A FUNCTION AND NOT ANOTHER REGEX. The property that matters is "ten
 * digits, starting 6-9, however they happen to be punctuated". The first fix
 * removed punctuation and counted digits; that found real numbers but also
 * found GPS coordinates and reference numbers whose punctuation happened to
 * sit between digits. This version keeps the punctuation: it accepts only the
 * group shapes a phone is typed in, while still allowing up to two separator
 * characters at each boundary.
 *
 * The lookarounds refuse a match that is embedded in a longer digit run, so
 * a twelve-digit account number starting 98765 43210 is not mistaken for a
 * phone merely because its first ten digits look like one.
 */
export function containsIndianMobile(text) {
  return new RegExp(INDIAN_MOBILE.source, INDIAN_MOBILE.flags).test(String(text ?? ''))
}

/**
 * Which PII patterns match this text.
 * @returns {string[]} names of matching patterns; empty means none matched
 */
export function detectPii(text) {
  const value = String(text ?? '')
  const found = PII_PATTERNS.filter(({ pattern }) => pattern.test(value)).map(({ name }) => name)
  if (containsIndianMobile(value) && !found.includes('INDIAN_MOBILE')) found.push('INDIAN_MOBILE')
  return found
}

function requireHandle(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('[kbIngest] a database handle is required; none was supplied')
  }
}

const INSERT_DOCUMENT = `
  INSERT INTO kb_documents
    (title, source_file, source_type, sha256, tier, version,
     supersedes_document_id, category_id, department_id, language,
     chunk_count, ingested_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

const INSERT_CHUNK = `
  INSERT INTO kb_chunks
    (document_id, ordinal, text, token_count, tier, category_id, department_id, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`

/**
 * Store one document and its chunks.
 *
 * IDEMPOTENT BY HASH: identical normalised bytes for the same source and tier
 * write nothing and report UNCHANGED. Different bytes write a NEW version that
 * names the one it supersedes; the previous version's rows are never touched.
 *
 * @param {object} db injected handle
 * @param {object} input
 * @param {string} input.title
 * @param {string} input.sourceFile
 * @param {string} input.sourceType one of SOURCE_TYPES
 * @param {string} input.text
 * @param {string} input.tier       TIERS.PUBLIC or TIERS.OFFICER
 * @param {string} [input.categoryId]
 * @param {string} [input.departmentId]
 * @param {string} [input.language]
 * @param {string} [input.ingestedAt] ISO timestamp; defaults to now
 * @param {object} [options] chunking options
 */
export function ingestDocument(db, input, options = {}) {
  requireHandle(db)

  const title = String(input?.title ?? '').trim()
  const sourceFile = String(input?.sourceFile ?? '').trim()
  const sourceType = input?.sourceType
  const tier = input?.tier
  const language = String(input?.language ?? 'en').trim() || 'en'
  const categoryId = input?.categoryId ? String(input.categoryId).trim() : null
  const departmentId = input?.departmentId ? String(input.departmentId).trim() : null
  const ingestedAt = input?.ingestedAt ?? new Date().toISOString()

  if (title === '') throw new Error('[kbIngest] title is required')
  if (sourceFile === '') throw new Error('[kbIngest] sourceFile is required')
  if (!isTier(tier)) throw new Error(`[kbIngest] tier must be A or B; received ${String(tier)}`)
  if (!isSourceType(sourceType)) {
    throw new Error(`[kbIngest] unsupported sourceType ${String(sourceType)}`)
  }

  const normalized = normalizeText(input?.text)
  if (normalized === '') {
    return { outcome: null, skipped: INGEST_SKIP_REASONS.EMPTY_TEXT, documentId: null }
  }

  const sha256 = sha256Hex(normalized)

  const existing = db
    .prepare('SELECT id, version FROM kb_documents WHERE source_file = ? AND tier = ? AND sha256 = ?')
    .get(sourceFile, tier, sha256)
  if (existing) {
    return {
      outcome: INGEST_OUTCOMES.UNCHANGED,
      documentId: existing.id,
      version: existing.version,
      chunksWritten: 0,
      sha256,
    }
  }

  const latest = db
    .prepare(
      'SELECT id, version FROM kb_documents WHERE source_file = ? AND tier = ? ORDER BY version DESC LIMIT 1',
    )
    .get(sourceFile, tier)

  const version = latest ? latest.version + 1 : 1
  const supersedes = latest ? latest.id : null

  const chunks = chunkText(normalized, options)
  if (chunks.length === 0) {
    return { outcome: null, skipped: INGEST_SKIP_REASONS.EMPTY_TEXT, documentId: null }
  }

  // ATOMIC, AND NESTABLE.
  //
  // A SAVEPOINT rather than BEGIN, for two reasons. It starts a transaction
  // when none is open, so a bare call is still atomic; and it NESTS, so a
  // caller that already holds one - a future bulk importer wrapping many
  // documents - is neither broken by a nested BEGIN nor has its transaction
  // committed out from under it by a RELEASE here.
  //
  // Without this, a chunk insert failing midway left a kb_documents row
  // claiming chunk_count = N beside fewer than N chunks - and the SHA-256
  // idempotency check above would then find that partial document and report
  // UNCHANGED for ever, so a retry could never repair it. The corruption was
  // silent and permanent, which is why atomicity here is not optional.
  const SAVEPOINT = 'kb_ingest_document'
  db.exec(`SAVEPOINT ${SAVEPOINT}`)

  let documentId
  try {
    documentId = Number(
      db
        .prepare(INSERT_DOCUMENT)
        .run(
          title,
          sourceFile,
          sourceType,
          sha256,
          tier,
          version,
          supersedes,
          categoryId,
          departmentId,
          language,
          chunks.length,
          ingestedAt,
        ).lastInsertRowid,
    )

    const insertChunk = db.prepare(INSERT_CHUNK)
    for (let ordinal = 0; ordinal < chunks.length; ordinal += 1) {
      insertChunk.run(
        documentId,
        ordinal,
        chunks[ordinal],
        estimateTokens(chunks[ordinal]),
        tier,
        categoryId,
        departmentId,
        ingestedAt,
      )
    }

    // chunk_count is denormalised, so it is the one field that can silently
    // disagree with reality. Checked INSIDE the savepoint, so a mismatch rolls
    // the document back rather than being stored as a lie.
    const persisted = db
      .prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE document_id = ?')
      .get(documentId).n
    if (persisted !== chunks.length) {
      throw new Error(
        `[kbIngest] chunk_count ${chunks.length} does not match ${persisted} persisted chunks`,
      )
    }

    db.exec(`RELEASE ${SAVEPOINT}`)
  } catch (error) {
    // Best-effort unwind: if the rollback itself fails, the ORIGINAL error is
    // what explains the problem and must not be replaced.
    try {
      db.exec(`ROLLBACK TO ${SAVEPOINT}`)
      db.exec(`RELEASE ${SAVEPOINT}`)
    } catch {
      /* savepoint already resolved */
    }
    throw error
  }

  return {
    outcome: supersedes === null ? INGEST_OUTCOMES.INGESTED : INGEST_OUTCOMES.SUPERSEDED,
    documentId,
    version,
    supersedesDocumentId: supersedes,
    chunksWritten: chunks.length,
    sha256,
  }
}

/** Tier A convenience wrapper: an approved public text or CSV source. */
export function ingestPublicText(db, input, options = {}) {
  return ingestDocument(
    db,
    { ...input, tier: TIERS.PUBLIC, sourceType: input?.sourceType ?? SOURCE_TYPES.TEXT },
    options,
  )
}

/**
 * Rows of `grievance_history` eligible to become Tier B knowledge.
 *
 * Flagged rows are excluded IN SQL, so a sensitive or identity-hidden record
 * is never loaded into this process at all. complaint_text is not selected.
 */
const SELECT_HISTORY = `
  SELECT grievance_id, resolution_text, category_id, department_id,
         broad_location_taluka, status
  FROM grievance_history
  WHERE COALESCE(sensitive, 0) = 0
    AND COALESCE(identity_hiding, 0) = 0
    AND resolution_text IS NOT NULL
    AND TRIM(resolution_text) <> ''
  ORDER BY grievance_id ASC
  LIMIT ?
`

/**
 * How many history rows are eligible in total, ignoring the limit.
 *
 * The WHERE clause is kept identical to SELECT_HISTORY on purpose: a count
 * that filtered differently from the fetch would make the truncation report
 * wrong in exactly the situation it exists to describe.
 */
const COUNT_HISTORY = `
  SELECT COUNT(*) AS n
  FROM grievance_history
  WHERE COALESCE(sensitive, 0) = 0
    AND COALESCE(identity_hiding, 0) = 0
    AND resolution_text IS NOT NULL
    AND TRIM(resolution_text) <> ''
`

/**
 * Ingest historical RESOLUTIONS as Tier B knowledge.
 *
 * One document per history record, so a single unsafe record can be skipped
 * without discarding the rest, and so provenance points at one grievance id.
 *
 * Every skip is counted and named. Nothing is redacted in place: a record
 * either passes untouched or is left out.
 *
 * @returns {{documents: number, chunks: number, skipped: Record<string, number>,
 *            unchanged: number, considered: number}}
 */
export function ingestHistoricalResolutions(db, options = {}) {
  requireHandle(db)

  const limit =
    Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5000
  const ingestedAt = options.ingestedAt ?? new Date().toISOString()
  const requireDepartment = options.requireDepartment !== false

  // Counted BEFORE fetching, so truncation can be reported as a fact rather
  // than inferred from "we happened to get exactly `limit` rows".
  const eligibleTotal = db.prepare(COUNT_HISTORY).get().n
  const rows = db.prepare(SELECT_HISTORY).all(limit)

  const summary = {
    considered: rows.length,
    eligibleTotal,
    limit,
    /** True when eligible records exist that this run did not look at. */
    truncated: eligibleTotal > rows.length,
    notConsidered: Math.max(0, eligibleTotal - rows.length),
    documents: 0,
    chunks: 0,
    unchanged: 0,
    skipped: Object.fromEntries(Object.values(INGEST_SKIP_REASONS).map((name) => [name, 0])),
  }

  for (const row of rows) {
    const text = normalizeText(row.resolution_text)

    if (text === '') {
      summary.skipped[INGEST_SKIP_REASONS.EMPTY_TEXT] += 1
      continue
    }
    if (text.length < MIN_CHUNK_CHARS) {
      summary.skipped[INGEST_SKIP_REASONS.TOO_SHORT] += 1
      continue
    }
    // Department is what entitles an officer to read this later. Without one,
    // the record cannot be scoped and so cannot be stored.
    if (requireDepartment && !row.department_id) {
      summary.skipped[INGEST_SKIP_REASONS.MISSING_DEPARTMENT] += 1
      continue
    }
    const pii = detectPii(text)
    if (pii.length > 0) {
      summary.skipped[INGEST_SKIP_REASONS.PII_DETECTED] += 1
      continue
    }

    const result = ingestDocument(
      db,
      {
        title: `Resolution ${row.grievance_id}`,
        sourceFile: `grievance_history:${row.grievance_id}`,
        sourceType: SOURCE_TYPES.GRIEVANCE_HISTORY,
        text,
        tier: TIERS.OFFICER,
        categoryId: row.category_id ?? null,
        departmentId: row.department_id ?? null,
        language: options.language ?? 'en',
        ingestedAt,
      },
      options,
    )

    if (result.outcome === INGEST_OUTCOMES.UNCHANGED) {
      summary.unchanged += 1
    } else if (result.outcome) {
      summary.documents += 1
      summary.chunks += result.chunksWritten
    } else if (result.skipped) {
      summary.skipped[result.skipped] += 1
    }
  }

  return summary
}
