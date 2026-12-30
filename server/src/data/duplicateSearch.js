import { DatabaseSync } from 'node:sqlite'

// ---------------------------------------------------------------------------
// Deterministic duplicate CANDIDATE search. Read-only, suggestion only.
//
// This module answers one question: which existing complaints look like they
// might describe the same problem as this one? It never merges, never links,
// never writes and never decides anything. The policy gate decides; this only
// finds.
//
// WHY BM25 RANKS BUT DOES NOT DECIDE
//
// SQLite's bm25() returns NEGATIVE values, and the BEST match is the MOST
// negative one. Measured on this build (SQLite 3.53.1) over a five-row corpus:
//
//     identical text   bm25 = -1.646909
//     related text     bm25 = -0.000006
//     unrelated text   bm25 = -0.000002
//
// So the oriented form used throughout this file is
//
//     relevance = -bm25(...)        higher means more similar, never lower
//
// and the ORDER BY is `relevance DESC`, which is `bm25 ASC`. Getting that
// backwards would rank the least similar complaint first, so the orientation
// is asserted by a test rather than trusted.
//
// But those same measurements are exactly why the configured THRESHOLD is not
// applied to BM25. BM25 weights a term by how rare it is IN THE INDEXED SET,
// and the indexed set here is a small, pre-filtered window. A genuinely
// similar complaint scored 0.000006 against an unrelated one at 0.000002 -
// three orders of magnitude below the identical pair, and both effectively
// zero - purely because every row in the window shared the same vocabulary.
// Add one more similar complaint and every score moves. A fixed cutoff on a
// corpus-dependent, unbounded quantity would fire or not fire depending on how
// many neighbours happened to be in the window, which is not a safety property
// anyone can reason about.
//
// So the two jobs are separated, and each tool does the one it is good at:
//
//     FTS5 + BM25   retrieves and RANKS, index-assisted and bounded
//     Dice overlap  DECIDES, on a corpus-independent 0..1 scale
//
// DUPLICATE_MIN_SCORE is therefore a Dice coefficient: 2|A n B| / (|A| + |B|)
// over the distinct content terms of the two complaints. 1.0 is identical
// wording, 0.0 shares nothing. A candidate must BOTH be returned by the BM25
// ranking AND reach the threshold, so the two are an AND, never an OR.
//
// INDEX LIFECYCLE - BOUNDED, ALWAYS FRESH, NEVER PERSISTED
//
// There is no persistent FTS5 table, because a persistent index would need a
// schema migration and synchronisation triggers, and neither is in scope. The
// index is instead built per search, in a private in-memory database, over the
// pre-filtered window ONLY - at most MAX_SCAN_ROWS rows - and closed again.
//
// That is not "rebuilding the index on every intake": the SQL pre-filter is
// index-assisted on category_id and hard-capped by LIMIT, so the work is
// O(MAX_SCAN_ROWS) and does not grow with the size of the grievances table.
// Measured on this build: ~0.8 ms at a 50-row window, ~1.1 ms at 200.
//
// It also removes a whole class of bug by construction. A per-search index
// built from the rows that are eligible RIGHT NOW cannot be stale, cannot
// drift out of step with a deletion or a status change, and cannot leak state
// between two databases - which matters most in tests, where several temporary
// databases exist in one process.
//
// The in-memory handle is separate from the application database. Nothing here
// creates a table, a temp table or an index in the database being searched.
//
// SAFETY
//
//   * The database handle is INJECTED, so tests never open the live database.
//   * Every caller-supplied value is BOUND. Complaint text never becomes SQL,
//     and never becomes FTS5 query syntax either - see buildMatchQuery.
//   * Sensitive and identity-hidden material is excluded BEFORE ranking, and
//     the caller is additionally required to refuse to search at all for a
//     sensitive category. See duplicatePolicy.js.
//   * Nothing returned carries complaint text, a citizen name, an e-mail, a
//     telephone number or a precise location. A candidate is an id and two
//     numbers.
// ---------------------------------------------------------------------------

/**
 * Longest window of distinct terms used for matching and for scoring.
 *
 * BOUNDED BY FIRST APPEARANCE, and that is a deliberate recall limit. A
 * complaint longer than 32 distinct content terms is compared on its first 32
 * only, so two long complaints that open differently but agree in their tails
 * score lower than their full texts deserve, and may fall below the threshold.
 *
 * The alternative - collecting every term - makes per-search work grow with
 * the length of whatever text a citizen pastes in, which is exactly the
 * unbounded behaviour this module exists to avoid. The error direction is
 * safe: truncation can only cause a MISSED suggestion, never a false one.
 */
export const MAX_TERMS = 32

/**
 * Fewest distinct content terms a complaint must have before it is worth
 * comparing. Below this, Dice is dominated by one or two accidental shared
 * words - "water leak" against "water tank" scores 0.5 on two terms - so short
 * text produces no suggestion at all rather than a confident wrong one.
 */
export const MIN_TERMS = 4

/**
 * Fewest terms two complaints must ACTUALLY SHARE before either can be called
 * a duplicate of the other. Applied in addition to the similarity threshold,
 * never instead of it: a candidate must clear BOTH.
 *
 * WHY A RATIO ALONE IS NOT ENOUGH. Dice is a proportion, so on short text a
 * single differing word still leaves a high score. At the MIN_TERMS floor of
 * four terms, three shared terms give 2*3/(4+4) = 0.75 - comfortably past a
 * 0.6 threshold - even though the one term that differs is the one carrying
 * the entire meaning. These are real, independently demonstrated pairs, all in
 * the same category and the same ward:
 *
 *     "Water leak near school"       vs "Water leak near market"       0.750
 *     "Street light near park"       vs "Street light near temple"     0.750
 *     "Garbage dump behind hospital" vs "Garbage dump behind college"  0.750
 *
 * Each describes a DIFFERENT problem in a DIFFERENT place. A proportion cannot
 * tell them apart, because proportionally they really are 75% alike; only an
 * absolute count can, because three words of agreement is ordinary coincidence
 * between two complaints about water, or lighting, or refuse.
 *
 * FOUR, specifically, because it is exactly MIN_TERMS. The shortest complaint
 * this module will look at has four content terms, so requiring four shared
 * terms means the shortest complaints must agree COMPLETELY or not at all -
 * there is no "three out of four" near-miss, which is precisely the band every
 * demonstrated false positive sits in. Longer complaints are unaffected: any
 * genuine rewording shares far more than four terms.
 *
 * PRECISION OVER RECALL, STATED PLAINLY. This trades recall for precision on
 * short text. Two genuinely duplicate four-term complaints worded even
 * slightly differently will no longer be suggested. That is the intended
 * direction: a missed suggestion costs an officer nothing, while a wrong one
 * spends the trust that makes the feature worth having at all.
 */
export const MIN_SHARED_TERMS = 4

/**
 * Hard ceiling on rows read and indexed per search, whatever the window or the
 * table size. This is the bound that keeps per-intake work constant.
 */
export const MAX_SCAN_ROWS = 200

/** Why a search produced nothing. Every one of these is a safe, silent no-op. */
export const SKIP_REASONS = Object.freeze({
  INVALID_DATABASE: 'INVALID_DATABASE',
  INVALID_INPUT: 'INVALID_INPUT',
  UNRESOLVED_CATEGORY: 'UNRESOLVED_CATEGORY',
  MISSING_LOCATION: 'MISSING_LOCATION',
  INSUFFICIENT_TEXT: 'INSUFFICIENT_TEXT',
  NO_ELIGIBLE_ROWS: 'NO_ELIGIBLE_ROWS',
  /** FTS5 itself is not available in this runtime - a capability problem. */
  FTS5_UNAVAILABLE: 'FTS5_UNAVAILABLE',
  /**
   * FTS5 exists, but populating or querying the private index failed. Kept
   * separate from FTS5_UNAVAILABLE so an operator is not sent to look for a
   * missing SQLite module when the real fault is something else entirely.
   */
  INDEX_FAILED: 'INDEX_FAILED',
  /** The window query against the application database failed. */
  SEARCH_FAILED: 'SEARCH_FAILED',
})

/**
 * Function words carry no evidence that two complaints describe one problem,
 * and every complaint in a category shares them. Removing them is what keeps
 * an unrelated pair well below the threshold instead of hovering near it.
 * Deliberately small and English-only: it is a noise filter, not linguistics.
 */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'for', 'from',
  'has', 'have', 'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'our',
  'that', 'the', 'their', 'there', 'they', 'this', 'to', 'was', 'were', 'will',
  'with', 'we', 'you', 'your', 'not', 'no', 'all', 'any', 'can', 'please',
  'sir', 'madam', 'kindly',
])

/** Statuses a complaint must NOT have to be worth suggesting as a duplicate. */
const CLOSED_STATUSES = Object.freeze(['resolved'])

/**
 * A run of letters, the marks that belong to them, and digits - in ANY script.
 *
 * WHY THIS IS NOT [a-z0-9]+ ANY MORE.
 *
 * It was, and the consequence was severe and silent: Devanagari matched none
 * of it, so a Marathi or Hindi complaint produced ZERO terms, fell under
 * MIN_TERMS, and was skipped as INSUFFICIENT_TEXT. Duplicate detection did not
 * work badly for the languages most of this district writes in - it did not
 * run at all. Measured on the two sentences from the brief: 0 terms against 6.
 *
 * \p{Mark} IS THE PART THAT MATTERS AND THE PART EASIEST TO LEAVE OUT.
 * Devanagari writes its vowels as combining marks on the consonant, so
 * 'पाणी' is प + ा + ण + ी. Without \p{Mark} the marks are treated as
 * separators and the word shatters into meaningless consonant fragments -
 * which would have looked like it worked while matching nothing.
 *
 * STILL SAFE FOR FTS5. Letters, marks and digits contain no quote, no
 * asterisk, no colon, no parenthesis, no caret and no hyphen, so every FTS5
 * operator character is still stripped by tokenising. Verified by test.
 */
const TOKEN_PATTERN = /[\p{Letter}\p{Mark}\p{Number}]+/gu

/**
 * Distinct content terms of a complaint, in first-appearance order, capped.
 *
 * Lower-cased and reduced to runs of letters, marks and digits, so
 * punctuation, quotes and every FTS5 operator character are gone before
 * anything is built from them. Single characters are dropped with the stop
 * words.
 *
 * NORMALISED TO NFC FIRST, because the same word can be typed two ways. A
 * phone keyboard may send the precomposed 'क़' (U+0958) where another sends
 * 'क' + the nukta (U+0915 U+093C); unnormalised they are different strings and
 * two identical complaints would share nothing. NFC settles both on one form
 * before a single term is read.
 *
 * LOWER-CASING IS JAVASCRIPT'S, WHICH IS UNICODE-AWARE - and that is correct
 * HERE, unlike in asciiLowerCase() below. These terms are compared against
 * other terms produced by this same function, never against a value SQLite
 * folded with its ASCII-only LOWER(). The two functions answer different
 * questions and must not be merged.
 */
export function contentTerms(...parts) {
  const text = parts
    .filter((part) => typeof part === 'string')
    .join(' ')
    .normalize('NFC')
    .toLowerCase()
  const seen = new Set()
  for (const token of text.match(TOKEN_PATTERN) ?? []) {
    if (token.length < 2 || STOP_WORDS.has(token)) continue
    seen.add(token)
    if (seen.size >= MAX_TERMS) break
  }
  return [...seen]
}

/**
 * Dice coefficient over two term sets: 2|A n B| / (|A| + |B|), on 0..1.
 *
 * Corpus-independent by construction - it reads only the two complaints - so
 * the configured threshold means the same thing on the first intake of the day
 * and the ten-thousandth. Symmetric, and exactly 1 only for identical sets.
 */
export function diceSimilarity(termsA, termsB) {
  const counted = countShared(termsA, termsB)
  if (counted === null) return 0
  const { shared, sizeA, sizeB } = counted
  if (sizeA === 0 || sizeB === 0) return 0
  return (2 * shared) / (sizeA + sizeB)
}

/**
 * How many distinct terms two complaints actually share, with both set sizes.
 *
 * Separate from diceSimilarity because the absolute count and the proportion
 * answer different questions, and MIN_SHARED_TERMS needs the count that the
 * proportion throws away.
 *
 * @returns {{shared: number, sizeA: number, sizeB: number}|null} null on
 *          unusable input, so a caller can tell "no overlap" from "no answer"
 */
export function countShared(termsA, termsB) {
  if (!Array.isArray(termsA) || !Array.isArray(termsB)) return null
  const a = new Set(termsA)
  const b = new Set(termsB)
  let shared = 0
  for (const term of b) if (a.has(term)) shared += 1
  return { shared, sizeA: a.size, sizeB: b.size }
}

/**
 * An FTS5 MATCH expression that cannot be anything but a list of terms.
 *
 * Each term is already a run of letters, marks and digits from contentTerms -
 * in any script, but never punctuation - and is additionally wrapped in double
 * quotes so FTS5 reads it as a literal string rather than as syntax. A
 * complaint containing `pothole" OR x MATCH "y`, `NEAR(a b`, `*` or `col:*`
 * therefore cannot alter the query: the operators are stripped by tokenising,
 * and what survives is quoted. Widening the tokeniser to Unicode did not
 * weaken this - no FTS5 operator is a letter, a mark or a digit. Verified by
 * test, in Devanagari as well as Latin.
 */
function buildMatchQuery(terms) {
  return terms.map((term) => `"${term}"`).join(' OR ')
}

/**
 * Lower-case EXACTLY the way SQLite's LOWER() does: A-Z only.
 *
 * WHY NOT String.prototype.toLowerCase. JavaScript's is Unicode-aware and
 * SQLite's built-in LOWER() is not, so the two disagree the moment a locality
 * name carries a diacritic. Measured on this build:
 *
 *     'Ékta Nagar'   JS toLowerCase -> 'ékta nagar'
 *                    SQLite LOWER   -> 'Ékta nagar'
 *
 * The WHERE clause folds the stored side with LOWER(); folding the incoming
 * side with JS semantics meant the two never met, so every non-ASCII locality
 * silently matched nothing. Mirroring SQLite's rule here makes both sides
 * agree again, verified character by character against LOWER() in a test.
 *
 * Deliberately NOT a transliteration and NOT accent removal: 'Ékta' and 'Ekta'
 * remain different places, because deciding they are the same is a policy
 * question about locality names, not a string-handling detail.
 */
export function asciiLowerCase(value) {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

/**
 * A location key that the SQL side can reproduce exactly.
 * Trimmed, then folded with the same ASCII-only rule SQLite applies.
 */
function normaliseLocationKey(value) {
  if (typeof value !== 'string') return null
  const text = asciiLowerCase(value.trim())
  return text === '' ? null : text
}

/**
 * An identifier key: TRIMMED ONLY, never case-folded.
 *
 * Category ids are opaque and case-sensitive everywhere else in the system -
 * `lookups.getPolicyFlags('c001')` returns null just as `category_id = 'c001'`
 * matches no row. Lower-casing here would bind 'c001' against a stored 'C001'
 * and silently match NOTHING, which is why this is a separate function from
 * the location key rather than a shared one.
 *
 * Trimming is safe and worth doing: ' C001 ' names the same category, and the
 * same trimmed value is used BOTH to validate and to bind, so the check and
 * the query can never disagree about what was asked for.
 */
function normaliseIdentifier(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

function readPositiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function result(reason, candidates = [], scanned = 0) {
  return Object.freeze({ reason, candidates: Object.freeze(candidates), scanned })
}

/**
 * The window of complaints worth comparing against.
 *
 * Narrow on purpose, and narrow BEFORE any ranking happens. Four of these
 * clauses are safety rather than performance:
 *
 *   id <> ?            a complaint is never its own duplicate
 *   created_at <= ?    only complaints that already existed; combined with the
 *                      id guard this makes self-matching structurally
 *                      impossible, not merely filtered out
 *   sensitive, identity_hiding
 *                      a row explicitly flagged is never read. These columns
 *                      are normally NULL on live grievances - the Category
 *                      Master is the source of truth and repository.js refuses
 *                      to copy the flags onto the row - so COALESCE keeps the
 *                      clause a no-op for NULL while still excluding anything
 *                      a future write path does flag. The real control is the
 *                      category-level refusal in duplicatePolicy.js, which
 *                      runs before this function is ever called.
 *   category_id = ?    legacy rows carry NULL here and are excluded outright,
 *                      which is correct: an unassessed complaint has no
 *                      category to agree with.
 *
 * Location uses the official broad taluka when a row has one and the recorded
 * location otherwise, compared case-insensitively. Rows with neither cannot
 * match, because the COALESCE yields NULL and NULL = ? is never true.
 */
const SELECT_WINDOW = `
  SELECT id, title, description
  FROM grievances
  WHERE id <> ?
    AND category_id = ?
    AND LOWER(TRIM(COALESCE(NULLIF(TRIM(broad_location_taluka), ''), NULLIF(TRIM(location), '')))) = ?
    AND created_at >= ?
    AND created_at <= ?
    AND status NOT IN (${CLOSED_STATUSES.map(() => '?').join(', ')})
    AND COALESCE(sensitive, 0) = 0
    AND COALESCE(identity_hiding, 0) = 0
  ORDER BY created_at DESC, id DESC
  LIMIT ?
`

/**
 * Find possible duplicates of one complaint. Pure with respect to both
 * databases: it reads the injected handle and writes only to a private
 * in-memory one that it closes before returning.
 *
 * @param {object} database      an open handle; NEVER opened by this module
 * @param {object} grievance     { id, categoryId, title, description,
 *                                 location, broadLocationTaluka, createdAt }
 * @param {object} [options]
 * @param {number} [options.windowDays]      how far back to look
 * @param {number} [options.maxCandidates]   cap on returned candidates
 * @param {number} [options.minScore]        Dice threshold, 0..1
 * @param {function} [options.openIndexDatabase] seam for the FTS5-unavailable
 *        path; defaults to a private in-memory SQLite database
 * @returns {Readonly<{reason: string|null, candidates: ReadonlyArray<object>, scanned: number}>}
 *          Each candidate is { id, relevance, similarity, sharedTerms } and
 *          nothing else - four values, none of which is complaint text, a
 *          citizen's details or a precise location.
 *          `reason` is null only when the search actually ran to completion.
 */
export function findDuplicateCandidates(database, grievance, options = {}) {
  if (!database || typeof database.prepare !== 'function') {
    return result(SKIP_REASONS.INVALID_DATABASE)
  }
  if (typeof grievance !== 'object' || grievance === null || Array.isArray(grievance)) {
    return result(SKIP_REASONS.INVALID_INPUT)
  }

  const id = typeof grievance.id === 'string' && grievance.id !== '' ? grievance.id : null
  const createdAt =
    typeof grievance.createdAt === 'string' && grievance.createdAt !== ''
      ? grievance.createdAt
      : null
  if (id === null || createdAt === null) return result(SKIP_REASONS.INVALID_INPUT)

  // Trimmed once, and this exact value is what reaches SQL below. Validating
  // one form and binding another is how a filter quietly stops filtering.
  const categoryId = normaliseIdentifier(grievance.categoryId)
  if (categoryId === null) return result(SKIP_REASONS.UNRESOLVED_CATEGORY)

  const locationKey =
    normaliseLocationKey(grievance.broadLocationTaluka) ??
    normaliseLocationKey(grievance.location)
  if (locationKey === null) return result(SKIP_REASONS.MISSING_LOCATION)

  const terms = contentTerms(grievance.title, grievance.description)
  if (terms.length < MIN_TERMS) return result(SKIP_REASONS.INSUFFICIENT_TEXT)

  const windowDays = readPositiveInt(options.windowDays, 7)
  const maxCandidates = readPositiveInt(options.maxCandidates, 5)
  const minScore =
    typeof options.minScore === 'number' && Number.isFinite(options.minScore)
      ? options.minScore
      : 0.6

  const createdMs = Date.parse(createdAt)
  if (!Number.isFinite(createdMs)) return result(SKIP_REASONS.INVALID_INPUT)
  const since = new Date(createdMs - windowDays * 86_400_000).toISOString()

  let rows
  try {
    rows = database
      .prepare(SELECT_WINDOW)
      .all(id, categoryId, locationKey, since, createdAt, ...CLOSED_STATUSES, MAX_SCAN_ROWS)
  } catch {
    // A missing column or table is a deployment problem, not a citizen's
    // problem. No suggestion, no exception out of an intake.
    return result(SKIP_REASONS.SEARCH_FAILED)
  }

  if (rows.length === 0) return result(SKIP_REASONS.NO_ELIGIBLE_ROWS, [], 0)

  const openIndexDatabase =
    typeof options.openIndexDatabase === 'function'
      ? options.openIndexDatabase
      : () => new DatabaseSync(':memory:')

  let index = null
  try {
    // STAGE 1 - capability. Only the virtual-table creation is covered here,
    // so a failure really does mean FTS5 is unavailable in this runtime, and
    // nothing else can be mistaken for that.
    try {
      index = openIndexDatabase()
      index.exec("CREATE VIRTUAL TABLE dup USING fts5(body, tokenize = 'unicode61')")
    } catch {
      return result(SKIP_REASONS.FTS5_UNAVAILABLE, [], rows.length)
    }

    // STAGE 2 - populating and querying the index. A failure here is an
    // operational fault, reported as INDEX_FAILED rather than being dressed up
    // as a missing SQLite module.
    const insert = index.prepare('INSERT INTO dup(rowid, body) VALUES (?, ?)')
    const termsByRow = new Map()
    index.exec('BEGIN')
    for (let position = 0; position < rows.length; position += 1) {
      const rowTerms = contentTerms(rows[position].title, rows[position].description)
      termsByRow.set(position + 1, rowTerms)
      insert.run(position + 1, rowTerms.join(' '))
    }
    index.exec('COMMIT')

    // -bm25 so that HIGHER is MORE similar; see the orientation note above.
    // The id tiebreaker gives a total order, so two complaints with identical
    // wording always come back in the same sequence.
    const ranked = index
      .prepare(
        'SELECT rowid AS position, -bm25(dup) AS relevance FROM dup WHERE dup MATCH ? ' +
          'ORDER BY relevance DESC, position ASC LIMIT ?',
      )
      .all(buildMatchQuery(terms), maxCandidates)

    const candidates = []
    for (const row of ranked) {
      const rowTerms = termsByRow.get(row.position) ?? []
      const counted = countShared(terms, rowTerms)
      if (counted === null) continue

      // BOTH tests, never either. The proportion says the two complaints are
      // mostly the same words; the count says there are enough words for that
      // to mean anything. Short complaints fail the second even when they sail
      // past the first - see MIN_SHARED_TERMS.
      if (counted.shared < MIN_SHARED_TERMS) continue

      const similarity = diceSimilarity(terms, rowTerms)
      if (similarity < minScore) continue

      candidates.push(
        Object.freeze({
          id: rows[row.position - 1].id,
          relevance: row.relevance,
          similarity,
          sharedTerms: counted.shared,
        }),
      )
    }

    // Already ordered by the SQL; re-sorted explicitly so the contract does not
    // depend on SQLite preserving it, with id as the final tiebreaker.
    candidates.sort(
      (left, right) =>
        right.relevance - left.relevance ||
        right.similarity - left.similarity ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    )

    return result(null, candidates, rows.length)
  } catch {
    // Populating or querying the private index failed. Observation is
    // optional; a complaint is not - so this is reported, not thrown. No
    // complaint text, candidate id or score is logged here or anywhere else in
    // this module.
    return result(SKIP_REASONS.INDEX_FAILED, [], rows.length)
  } finally {
    try {
      index?.close()
    } catch {
      // Already closed or never opened. Nothing depends on this succeeding.
    }
  }
}

/**
 * Is FTS5 usable in this runtime? Reported at boot so an operator learns that
 * duplicate observation is inert, rather than wondering why it never fires.
 * Opens and closes a private in-memory database; touches nothing else.
 */
export function isFts5Available(openIndexDatabase) {
  const open =
    typeof openIndexDatabase === 'function' ? openIndexDatabase : () => new DatabaseSync(':memory:')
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
      // Nothing to do; the probe is disposable.
    }
  }
}
