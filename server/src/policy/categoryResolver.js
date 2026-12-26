// ---------------------------------------------------------------------------
// Official category resolution.
//
// WHAT THIS IS
//   A candidate-identification step. Given free text and an optional hint, it
//   tries to name one official category_id from the Category Master. It is NOT
//   a policy decision: it returns no decision, no policy flags and no
//   permission. The caller must still fetch getPolicyFlags(categoryId) and run
//   the Step 7 gate, which is the only component allowed to decide anything.
//
// WHY POLICY IS PER-SUBCATEGORY, NOT PER-CATEGORY NAME
//   In the supplied master, two category NAMES contain rows with different
//   safety flags:
//
//     Street Lighting and Electricity -> C009 routine | C010 sensitive
//     Public Health Services          -> C011, C012 routine | C030 sensitive
//
//   So knowing the category name is not enough to know the policy. A resolver
//   that answered with a name, leaving the caller to pick a row, could turn a
//   sensitive case into an auto-resolvable one. This module therefore resolves
//   to a single category_id or to null - never to a name, never to a set.
//
// SAFETY RULES ENFORCED HERE
//   1. Ambiguity never resolves. Two or more candidates -> null.
//   2. A SENSITIVE row can only be reached by an EXACT match: an exact
//      category id, or an exact subcategory string. Name matching and keyword
//      matching can never select a sensitive row. (Approved decision U-2,
//      generalised from name matching to keyword matching because keyword
//      matching is the weaker signal of the two.)
//   3. Unknown, empty, malformed or throwing lookups fail closed to null,
//      which the Step 7 gate treats as rule G4c -> HUMAN_REVIEW.
//   4. A returned id always exists in the supplied lookups. Ids are never
//      constructed, guessed or carried over from a previous dataset.
//
// NOTHING ABOUT THE OFFICIAL CATEGORIES IS HARDCODED
//   No category name, id, subcategory or keyword list appears in this file.
//   Every one of them is derived at call time from deps.lookups, so the module
//   works unchanged against the unseen judging dataset. This also follows the
//   dataset guide, section 5: "do not hard-code a separate category list".
//
// NO OFFICIAL ALGORITHM EXISTS
//   Neither the problem statement nor the dataset guide specifies how to match
//   text to a category, or any threshold. The tiers, the scoring and the
//   cut-offs below are ENGINEERING CHOICES, chosen to be conservative, in the
//   same way that the 85 confidence threshold and the calendar-day reading of
//   sla_days are engineering choices.
//
// Pure: no I/O, no database, no clock, no environment, no randomness.
// ---------------------------------------------------------------------------

import { normaliseConfidence } from './confidence.js'

export const MATCHED_ON = Object.freeze({
  /** categoryHint was an exact, existing category id. */
  EXACT_ID: 'EXACT_ID',
  /** Text exactly equalled one subcategory string. */
  SUBCATEGORY: 'SUBCATEGORY',
  /** Text exactly equalled a category name that has exactly one, non-sensitive row. */
  CATEGORY_NAME: 'CATEGORY_NAME',
  /** Distinctive shared vocabulary, with a clear margin over the runner-up. */
  KEYWORD: 'KEYWORD',
  /** Several candidates were equally plausible. Never resolved. */
  AMBIGUOUS: 'AMBIGUOUS',
  /** Nothing matched well enough, or the only match was refused as unsafe. */
  NONE: 'NONE',
  /** No usable category master was supplied. */
  LOOKUPS_UNAVAILABLE: 'LOOKUPS_UNAVAILABLE',
})

/** Match confidence per tier, on the canonical 0-100 scale of confidence.js. */
export const TIER_CONFIDENCE = Object.freeze({
  EXACT_ID: 100,
  SUBCATEGORY: 95,
  CATEGORY_NAME: 80,
  KEYWORD_MIN: 50,
  KEYWORD_MAX: 75,
})

/** A keyword match must clear this weighted score to be considered at all. */
export const MIN_KEYWORD_SCORE = 1

/**
 * ...and must share at least this many distinct tokens with the row.
 *
 * One token is never enough, however rare it is. Without this, "this is a
 * complaint" matched C028 "Complaint routed to wrong department" on the single
 * word "complaint": rare in the master, so heavily weighted, and with no
 * runner-up it looked like a confident match. Two tokens is the difference
 * between a shared word and a shared subject.
 */
export const MIN_KEYWORD_TOKENS = 2

/** ...and must beat the runner-up by this ratio. 1.5 = "clearly better". */
export const KEYWORD_MARGIN_RATIO = 1.5

/** Tokens shorter than this are ignored as noise. */
const MIN_TOKEN_LENGTH = 3

const EMPTY_CANDIDATES = Object.freeze([])

/**
 * @param {string} matchedOn
 * @param {readonly string[]} [candidates]
 * @param {string|null} [departmentId] the department EVERY candidate shares,
 *        when there is exactly one. Null in every other case.
 */
const unresolved = (matchedOn, candidates = EMPTY_CANDIDATES, departmentId = null) =>
  Object.freeze({
    categoryId: null,
    confidence: null,
    matchedOn,
    candidates: freezeIds(candidates),
    departmentId,
  })

/**
 * Identify the official category a complaint most likely belongs to.
 *
 * @param {object} input
 * @param {string} [input.title]
 * @param {string} [input.description]
 * @param {string} [input.categoryHint]  a citizen-chosen label or an id
 * @param {object} deps
 * @param {object} deps.lookups          from lookupStore.getLookups()
 * @returns {Readonly<{categoryId: string|null, confidence: number|null,
 *                     matchedOn: string, candidates: readonly string[]}>}
 */
export function resolveCategory(input, deps, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const lookups = readLookups(deps)
  if (lookups === null) return unresolved(MATCHED_ON.LOOKUPS_UNAVAILABLE)

  const rows = readCategories(lookups)
  if (rows.length === 0) return unresolved(MATCHED_ON.LOOKUPS_UNAVAILABLE)

  // Exact matching is authority: it can commit to a specific row, including a
  // sensitive one. It is therefore only available when the caller can vouch
  // that the text came from a trusted, validated source. The pipeline cannot,
  // so it calls resolveCategoryFromUntrustedText() and only the keyword tier
  // runs.
  //
  // FAIL-SAFE DEFAULT DENY. Only the exact boolean `true` opens the exact
  // tiers. Omitting the option, passing undefined, null, a truthy string, 1,
  // or an unrelated object all fall back to the keyword tier. The earlier
  // `!== false` default did the opposite: a caller who simply forgot the
  // option, or who passed a mistyped key, silently received the authoritative
  // path on text nobody had vouched for. Option D must hold because of what
  // this function does by default, not because every call site remembered.
  const allowExactMatch = options?.allowExactMatch === true

  const hint = readText(context.categoryHint)
  const title = readText(context.title)
  const description = readText(context.description)

  if (!allowExactMatch) {
    return keywordMatch(rows, [hint, title, description].join(' '))
  }

  // --- Tier 1: an exact, existing category id -----------------------------
  // Only the hint is consulted: a complaint body that happens to contain the
  // string 'C018' must not select a sensitive category.
  const byId = exactId(lookups, context.categoryHint)
  if (byId !== null) return resolve(byId, MATCHED_ON.EXACT_ID, TIER_CONFIDENCE.EXACT_ID, [byId])

  // Exact-string tiers consider each field on its own. Concatenating them
  // would stop any of them from ever equalling a short master string.
  const exactFields = [hint, title, description].filter((value) => value !== '')

  // --- Tier 2: an exact subcategory string --------------------------------
  // This tier MAY select a sensitive row: it is an exact match, not a guess.
  const bySubcategory = matchExact(rows, exactFields, (row) => row.subcategory)
  if (bySubcategory.length === 1) {
    return resolve(
      bySubcategory[0],
      MATCHED_ON.SUBCATEGORY,
      TIER_CONFIDENCE.SUBCATEGORY,
      bySubcategory,
    )
  }
  if (bySubcategory.length > 1) return unresolved(MATCHED_ON.AMBIGUOUS, bySubcategory)

  // --- Tier 3: an exact category name -------------------------------------
  const byName = matchExactRows(rows, exactFields, (row) => row.category)
  if (byName.length > 1) {
    // A name covering several rows cannot determine policy. This is what keeps
    // 'Street Lighting and Electricity' and 'Public Health Services' from ever
    // resolving by name.
    return unresolved(MATCHED_ON.AMBIGUOUS, byName.map(idOf))
  }
  if (byName.length === 1) {
    const row = byName[0]
    if (isSensitive(row)) {
      // Approved decision U-2: a sensitive row needs an exact id or an exact
      // subcategory. A bare name is not specific enough to commit to it.
      return unresolved(MATCHED_ON.NONE, [idOf(row)])
    }
    return resolve(idOf(row), MATCHED_ON.CATEGORY_NAME, TIER_CONFIDENCE.CATEGORY_NAME, [idOf(row)])
  }

  // --- Tier 4: conservative keyword overlap -------------------------------
  return keywordMatch(rows, [hint, title, description].join(' '))
}

/**
 * Resolve a category from text whose provenance cannot be trusted.
 *
 * WHY THIS EXISTS. Nothing in this system validates the category a citizen
 * submits: routes/grievances.js and routes/my.js both do
 *     category: clean(body.category, 60) || 'Infrastructure'
 * with no allowlist, so any HTTP client can post an exact official id, an
 * exact category name or an exact subcategory string. Letting such text reach
 * the exact-match tiers would hand a caller the ability to pick a specific
 * policy row - including a deliberately benign one for a case that is not
 * benign at all.
 *
 * So free text gets the conservative keyword tier and nothing else: no
 * EXACT_ID, no SUBCATEGORY, no CATEGORY_NAME. Unresolved text fails closed to
 * null, which the policy gate treats as rule G4c, human review.
 *
 * Use resolveCategory(..., { allowExactMatch: true }) only where the input
 * demonstrably came from a validated, server-side-checked source. No such
 * source exists today.
 */
export function resolveCategoryFromUntrustedText(input, deps) {
  return resolveCategory(input, deps, { allowExactMatch: false })
}

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

function exactId(lookups, rawHint) {
  if (typeof rawHint !== 'string') return null
  const trimmed = rawHint.trim()
  if (trimmed === '') return null
  let row
  try {
    row = lookups.getCategory(trimmed)
  } catch {
    return null
  }
  return isPlainObject(row) && typeof row.category_id === 'string' ? row.category_id : null
}

/** Distinct ids whose `field` normalises equal to any of the given values. */
function matchExact(rows, values, field) {
  return [...new Set(matchExactRows(rows, values, field).map(idOf))].sort()
}

function matchExactRows(rows, values, field) {
  if (values.length === 0) return []
  const wanted = new Set(values)
  return rows.filter((row) => {
    const value = normalise(field(row))
    return value !== '' && wanted.has(value)
  })
}

/**
 * Score every row by the distinctive vocabulary it shares with the text.
 *
 * Rarity weighting is computed from the supplied master itself: a token that
 * appears in many rows ('service', 'public') carries little weight, one that
 * appears in a single row carries a lot. Nothing is hardcoded, so the weights
 * adapt to whatever dataset is loaded.
 */
function keywordMatch(rows, text) {
  const tokens = tokenise(text)
  if (tokens.size === 0) return unresolved(MATCHED_ON.NONE)

  const rowTokens = rows.map((row) => tokenise(`${row.category} ${row.subcategory}`))

  // Document frequency across the master, for rarity weighting.
  const documentFrequency = new Map()
  for (const set of rowTokens) {
    for (const token of set) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
    }
  }
  const total = rows.length
  const weightOf = (token) => {
    const df = documentFrequency.get(token) ?? 0
    if (df === 0) return 0
    return Math.log(total / df) + 0.1 // floor keeps a universal token barely positive
  }

  const scored = rows.map((row, index) => {
    let score = 0
    let matched = 0
    for (const token of rowTokens[index]) {
      if (!tokens.has(token)) continue
      score += weightOf(token)
      matched += 1
    }
    return { row, score, matched }
  })
  scored.sort((a, b) => b.score - a.score)

  const best = scored[0]
  const runnerUp = scored[1]?.score ?? 0

  if (best.score < MIN_KEYWORD_SCORE) return unresolved(MATCHED_ON.NONE)
  if (best.matched < MIN_KEYWORD_TOKENS) return unresolved(MATCHED_ON.NONE)

  // A tie, or anything close to one, is not a match.
  //
  // THE CATEGORY STAYS UNRESOLVED - that is honest, the subcategory really is
  // undetermined - but the DEPARTMENT is reported when every candidate agrees
  // on it. Nothing else about this branch changes: no category id, no
  // confidence, the same candidate list, the same matchedOn.
  const tied = scored.filter((entry) => entry.score === best.score)
  if (tied.length > 1) {
    const rows = tied.map((entry) => entry.row)
    return unresolved(MATCHED_ON.AMBIGUOUS, rows.map(idOf), commonDepartmentOf(rows))
  }
  if (runnerUp > 0 && best.score < runnerUp * KEYWORD_MARGIN_RATIO) {
    const rows = [best.row, scored[1].row]
    return unresolved(MATCHED_ON.AMBIGUOUS, rows.map(idOf), commonDepartmentOf(rows))
  }

  // Safety rule 2: the weakest tier may never select a sensitive row.
  if (isSensitive(best.row)) return unresolved(MATCHED_ON.NONE, [idOf(best.row)])

  // Confidence grows with the margin: no runner-up at all scores highest.
  const separation = runnerUp === 0 ? 1 : 1 - runnerUp / best.score
  const span = TIER_CONFIDENCE.KEYWORD_MAX - TIER_CONFIDENCE.KEYWORD_MIN
  const confidence = Math.round(TIER_CONFIDENCE.KEYWORD_MIN + span * clamp01(separation))

  return resolve(idOf(best.row), MATCHED_ON.KEYWORD, confidence, [idOf(best.row)])
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build the result for a successful match.
 *
 * The confidence is validated through Step 9A, which is the single authority
 * for the 0-100 scale. If it ever failed validation the match is abandoned
 * rather than reported with an unusable number.
 */
function resolve(categoryId, matchedOn, rawConfidence, candidates) {
  const confidence = normaliseConfidence(rawConfidence)
  if (confidence.rejected) return unresolved(MATCHED_ON.NONE, candidates)

  return Object.freeze({
    categoryId,
    confidence: confidence.value,
    matchedOn,
    candidates: freezeIds(candidates),
    // Present on every result so the shape is uniform. A RESOLVED category
    // already names its department through the lookups, and the caller reads
    // it from there; this field exists for the ambiguous case below, where
    // there is no category id to look anything up with.
    departmentId: null,
  })
}

/**
 * The department EVERY one of these rows reports to, or null.
 *
 * WHY THIS EXISTS. A tie between sibling rows of the SAME category - "Water
 * Supply / low pressure", "/ contamination", "/ no supply" - left the complaint
 * with no category and therefore no department, so it reached no officer queue
 * at all. But those three rows are all department D002: the SUBCATEGORY was
 * undetermined, the department never was.
 *
 * Returns null the moment anything is uncertain: a missing row, a missing or
 * non-string department, or two candidates that disagree. Routing on a guess
 * would be worse than not routing.
 *
 * A SENSITIVE CANDIDATE MAY CONTRIBUTE ITS DEPARTMENT, AND THAT IS DELIBERATE.
 * Two groups in the official master mix sensitivities within one department -
 * C009 with C010, and C011/C012 with C030 - so a tie there includes a sensitive
 * row. What is reported is the DEPARTMENT the group agrees on, never the row:
 *
 *   - categoryId stays null, so the sensitive category is never resolved;
 *   - enforceable stays false (agents/assessment.js), so it is never acted on;
 *   - the gate still answers G4c / HUMAN_REVIEW;
 *   - the sensitive policy flags are read through getPolicyFlags(categoryId),
 *     which has no id to read, so no sensitive flag is ever asserted either.
 *
 * Safety rule 2 below is untouched and still governs the only path that can
 * SELECT a row: a sensitive row that wins outright is refused with NONE.
 * Withholding the department here would not protect anything - it would only
 * keep the case out of the queue of the department that must handle it.
 */
function commonDepartmentOf(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null

  let shared = null
  for (const row of rows) {
    const id = isPlainObject(row) ? row.responsible_department_id : null
    if (typeof id !== 'string') return null
    const trimmed = id.trim()
    if (trimmed === '') return null
    if (shared === null) shared = trimmed
    else if (shared !== trimmed) return null
  }
  return shared
}

function readLookups(deps) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups)) return null
  if (typeof lookups.getCategory !== 'function') return null
  if (typeof lookups.getAllCategories !== 'function') return null
  return lookups
}

/** Rows that are usable: a string id, and at least one matchable string. */
function readCategories(lookups) {
  let rows
  try {
    rows = lookups.getAllCategories()
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows.filter(
    (row) => isPlainObject(row) && typeof row.category_id === 'string' && row.category_id !== '',
  )
}

/**
 * A row counts as sensitive unless it says otherwise. lookup.js already
 * defaults a missing flag to true; this repeats the stance so a row that
 * reached us by some other route is still treated carefully.
 */
function isSensitive(row) {
  return row.sensitive !== false
}

const idOf = (row) => row.category_id

function readText(value) {
  return typeof value === 'string' ? normalise(value) : ''
}

/** Lowercase, strip punctuation, collapse whitespace. Never mutates input. */
function normalise(value) {
  if (typeof value !== 'string') return ''
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * Split into comparable tokens. A trailing 's' is dropped so that 'potholes'
 * and 'pothole' meet. That is a generic morphological rule, not knowledge of
 * any particular category.
 */
function tokenise(value) {
  const out = new Set()
  for (const token of normalise(value).split(' ')) {
    if (token.length < MIN_TOKEN_LENGTH) continue
    out.add(token.length > MIN_TOKEN_LENGTH && token.endsWith('s') ? token.slice(0, -1) : token)
  }
  return out
}

function freezeIds(ids) {
  return Object.freeze([...new Set(ids)].sort())
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
