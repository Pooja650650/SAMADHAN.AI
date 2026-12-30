// ---------------------------------------------------------------------------
// The reads behind policy/riskModel.js.
//
// WHY THE SPLIT. policy/riskModel.js decides what a number means and must stay
// pure, because tests/testArchitecture.test.js asserts the policy layer never
// reaches db.js. This module owns the SQL and takes a handle as a parameter,
// exactly as data/auditLog.js, data/kbRetrieval.js and data/duplicateSearch.js
// already do. Keeping the SQL in one module is what makes "sensitive rows are
// excluded from the location query" a checkable claim rather than a promise.
//
// THE ONE TABLE THIS READS. grievance_history, and nothing else. It is the
// official Mock Grievance History, loaded by data/loader.js under a schema
// that has already forced submission_date and resolution_date into strict
// YYYY-MM-DD, so the duration arithmetic below cannot be fed a free-text date.
//
// PERCENTILES ARE COMPUTED IN JAVASCRIPT, DELIBERATELY. SQLite has no
// percentile function without an extension, and the alternatives - correlated
// subqueries, or an OFFSET computed from a COUNT - are the kind of SQL that is
// quietly wrong on ties and on even-sized samples. The dataset is a few
// hundred rows per department at most, so the rows are read once and the
// median is taken where it can be read and tested directly.
//
// SENSITIVE ROWS, AND THE ONE PLACE THEY ARE EXCLUDED.
//
//   duration statistics  INCLUDE every resolved row. The output is a median
//                        and a count over a whole department - it names no
//                        case, no category and no place, so there is nothing
//                        in it to re-identify anyone with, and excluding rows
//                        would bias the very number a supervisor relies on.
//   recurrence counts    EXCLUDE sensitive rows. This query is scoped to a
//                        category AND a locality, which is exactly the
//                        combination that could reveal that a sensitive
//                        complaint exists at a small place. data/duplicateSearch.js
//                        refuses sensitive rows for the same reason.
// ---------------------------------------------------------------------------

/** Longest history the aggregate will read in one call. A guard, not a page. */
export const MAX_HISTORY_ROWS = 20_000

/** Cap on how far back recurrence may be asked to look. */
export const MAX_RECURRENCE_WINDOW_DAYS = 3650

const MS_PER_DAY = 86_400_000

/**
 * The location key, lower-cased and trimmed, preferring taluka over locality.
 *
 * The SQL below reproduces this expression exactly. They must agree, or a
 * count would be taken against a key the caller never asked for; the same
 * pairing data/duplicateSearch.js maintains between normaliseLocationKey and
 * its WHERE clause.
 */
export function historyLocationKey(row = {}) {
  const taluka = typeof row.taluka === 'string' ? row.taluka.trim() : ''
  const locality = typeof row.locality === 'string' ? row.locality.trim() : ''
  const chosen = taluka !== '' ? taluka : locality
  return chosen === '' ? null : chosen.toLowerCase()
}

const LOCATION_SQL = `
  LOWER(TRIM(COALESCE(NULLIF(TRIM(broad_location_taluka), ''), NULLIF(TRIM(broad_location_locality), ''))))
`

/** Median of a sorted-in-place copy. Even samples average the two middles. */
function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  return Math.round(value * 10) / 10
}

/**
 * The value below which `fraction` of the sample falls.
 *
 * Nearest-rank, which is the definition that does not invent a value between
 * two observations. On a sample of 10, p90 is the 9th slowest case that really
 * happened - not an interpolation nobody ever waited.
 */
function percentile(values, fraction) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return Math.round(sorted[rank] * 10) / 10
}

/**
 * Resolution durations per department, with the SLA each case was held to.
 *
 * A row counts only when BOTH dates are present and the resolution does not
 * precede the submission. A negative duration is a data error, not a fast
 * department, and silently keeping it would drag a median downwards.
 *
 * @param {object} db a database handle
 * @returns {Array<object>} one entry per department, ready for
 *          policy/riskModel.js assessDepartmentDelay
 */
export function departmentDurationStats(db) {
  const rows = db
    .prepare(
      `SELECT department_id AS departmentId,
              (julianday(resolution_date) - julianday(submission_date)) AS durationDays,
              sla_days AS slaDays
         FROM grievance_history
        WHERE submission_date IS NOT NULL
          AND resolution_date IS NOT NULL
          AND department_id IS NOT NULL
          AND TRIM(department_id) <> ''
          AND julianday(resolution_date) >= julianday(submission_date)
        LIMIT ?`,
    )
    .all(MAX_HISTORY_ROWS)

  const byDepartment = new Map()
  for (const row of rows) {
    const duration = typeof row.durationDays === 'number' ? row.durationDays : null
    if (duration === null || !Number.isFinite(duration)) continue
    const bucket = byDepartment.get(row.departmentId) ?? { durations: [], slas: [], breached: 0 }
    bucket.durations.push(duration)
    // The SLA THIS case was held to, not today's. Comparing a 2019 case
    // against a 2026 window would manufacture breaches that never happened.
    if (Number.isInteger(row.slaDays) && row.slaDays > 0) {
      bucket.slas.push(row.slaDays)
      if (duration > row.slaDays) bucket.breached += 1
    }
    byDepartment.set(row.departmentId, bucket)
  }

  const out = []
  for (const [departmentId, bucket] of byDepartment) {
    out.push({
      departmentId,
      resolvedCount: bucket.durations.length,
      medianDays: median(bucket.durations),
      p90Days: percentile(bucket.durations, 0.9),
      // The SLA most of this sample was actually held to. Reported rather than
      // looked up, so the comparison is like-for-like with the durations.
      slaDays: bucket.slas.length > 0 ? Math.round(median(bucket.slas)) : null,
      breachedCount: bucket.slas.length > 0 ? bucket.breached : null,
      slaKnownCount: bucket.slas.length,
    })
  }

  out.sort((a, b) => String(a.departmentId).localeCompare(String(b.departmentId)))
  return out
}

/**
 * How often this kind of complaint has come from this place recently.
 *
 * SENSITIVE ROWS ARE EXCLUDED - see the header. The count never includes the
 * case being asked about.
 *
 * @param {object} db
 * @param {object} input
 * @param {string} input.categoryId
 * @param {string|null} input.locationKey  from historyLocationKey
 * @param {number} [input.windowDays]
 * @param {string|number} [input.now]
 * @param {string} [input.excludeGrievanceId]
 * @returns {{count: number|null, windowDays: number, since: string|null}}
 */
export function recurrenceCount(db, input = {}) {
  const windowDays =
    Number.isInteger(input.windowDays) && input.windowDays > 0
      ? Math.min(input.windowDays, MAX_RECURRENCE_WINDOW_DAYS)
      : 90

  const categoryId = typeof input.categoryId === 'string' ? input.categoryId.trim() : ''
  const locationKey = typeof input.locationKey === 'string' ? input.locationKey.trim() : ''

  // NOT ZERO. Without both halves the question was never asked, and
  // policy/riskModel.js reports that as INSUFFICIENT_DATA rather than as "no
  // repeats", which is a different and much more reassuring claim.
  if (categoryId === '' || locationKey === '') {
    return { count: null, windowDays, since: null }
  }

  const nowMs = typeof input.now === 'number' ? input.now : Date.parse(input.now ?? '')
  const anchor = Number.isFinite(nowMs) ? nowMs : Date.now()
  const since = new Date(anchor - windowDays * MS_PER_DAY).toISOString().slice(0, 10)

  const exclude = typeof input.excludeGrievanceId === 'string' ? input.excludeGrievanceId : ''

  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM grievance_history
        WHERE sensitive = 0
          AND category_id = ?
          AND ${LOCATION_SQL} = ?
          AND submission_date IS NOT NULL
          AND submission_date >= ?
          AND grievance_id <> ?`,
    )
    .get(categoryId, locationKey.toLowerCase(), since, exclude)

  return { count: Number.isInteger(row?.n) ? row.n : 0, windowDays, since }
}

/**
 * The SAME rows recurrenceCount counts, but as dates rather than a number.
 *
 * WHY A SECOND QUERY RATHER THAN A WIDER FIRST ONE. recurrenceCount answers
 * "how many?" and is read on the hot path - the escalation sweep asks it per
 * case, per minute - so it stays a COUNT(*) that SQLite can satisfy from an
 * index. This one is asked by an officer looking at one locality, where
 * carrying a few dozen rows costs nothing and a count cannot answer the
 * question at all: policy/recurrencePattern.js needs the submission and
 * resolution dates to tell several reports of one incident from the same
 * problem coming back.
 *
 * IDENTICAL SCOPE AND IDENTICAL EXCLUSIONS, deliberately. Same sensitive = 0
 * filter, same LOCATION_SQL expression, same window arithmetic. The two must
 * agree about WHICH rows are in scope or an officer would see a pattern built
 * from a different set of cases than the count beside it.
 *
 * NO COMPLAINT TEXT, NO FEEDBACK, NO RESOLUTION PROSE. Four columns, three of
 * which are dates. The caller is building something an officer reads, and
 * nothing here should be able to carry a citizen's words onto that screen.
 *
 * @param {object} db
 * @param {object} input
 * @param {string} input.categoryId
 * @param {string|null} input.locationKey  from historyLocationKey
 * @param {number} [input.windowDays]
 * @param {string|number} [input.now]
 * @param {string} [input.excludeGrievanceId]
 * @returns {{rows: Array|null, windowDays: number, since: string|null}}
 */
export function recurrenceEpisodeRows(db, input = {}) {
  const windowDays =
    Number.isInteger(input.windowDays) && input.windowDays > 0
      ? Math.min(input.windowDays, MAX_RECURRENCE_WINDOW_DAYS)
      : 90

  const categoryId = typeof input.categoryId === 'string' ? input.categoryId.trim() : ''
  const locationKey = typeof input.locationKey === 'string' ? input.locationKey.trim() : ''

  // NULL, NOT AN EMPTY ARRAY. Without both halves the question was never
  // asked, and recurrencePattern.js reports that as INSUFFICIENT_DATA rather
  // than as "no history here" - the same distinction recurrenceCount makes
  // between a null count and a zero one.
  if (categoryId === '' || locationKey === '') {
    return { rows: null, windowDays, since: null }
  }

  const nowMs = typeof input.now === 'number' ? input.now : Date.parse(input.now ?? '')
  const anchor = Number.isFinite(nowMs) ? nowMs : Date.now()
  const since = new Date(anchor - windowDays * MS_PER_DAY).toISOString().slice(0, 10)

  const exclude = typeof input.excludeGrievanceId === 'string' ? input.excludeGrievanceId : ''

  const rows = db
    .prepare(
      `SELECT grievance_id, submission_date, resolution_date, status
         FROM grievance_history
        WHERE sensitive = 0
          AND category_id = ?
          AND ${LOCATION_SQL} = ?
          AND submission_date IS NOT NULL
          AND submission_date >= ?
          AND grievance_id <> ?
        ORDER BY submission_date ASC
        LIMIT ?`,
    )
    .all(categoryId, locationKey.toLowerCase(), since, exclude, MAX_HISTORY_ROWS)

  return {
    rows: rows.map((row) => ({
      grievanceId: row.grievance_id,
      submissionDate: row.submission_date,
      resolutionDate: row.resolution_date,
      status: row.status,
    })),
    windowDays,
    since,
  }
}

/**
 * The official place names the history actually uses.
 *
 * The vocabulary policy/locationResolver.js matches a citizen's free text
 * against. Read from the dataset rather than hard-coded, so it can never name
 * a place the history does not contain - a name with no rows behind it could
 * only ever resolve to a count of zero and read as "no repeats here".
 */
export function knownTalukas(db, limit = 1000) {
  try {
    return db
      .prepare(
        `SELECT DISTINCT TRIM(broad_location_taluka) AS taluka
           FROM grievance_history
          WHERE broad_location_taluka IS NOT NULL
            AND TRIM(broad_location_taluka) <> ''
          ORDER BY taluka
          LIMIT ?`,
      )
      .all(limit)
      .map((row) => row.taluka)
  } catch {
    return []
  }
}

/** Whether the history table exists and holds anything to reason from. */
export function historyAvailable(db) {
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM grievance_history').get()
    return Number.isInteger(row?.n) && row.n > 0
  } catch {
    return false
  }
}
