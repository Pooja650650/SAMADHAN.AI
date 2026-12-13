// ---------------------------------------------------------------------------
// Read-only queries over the synthetic grievance history corpus.
//
// SQL SAFETY. Every caller-supplied value is bound as a parameter. The only
// parts of the statement ever concatenated are LIMIT/OFFSET placeholders and an
// ORDER BY clause chosen from the fixed SORTS map below - a request can never
// contribute SQL text.
//
// DETERMINISTIC ORDER. submission_date is a date, not a timestamp, so hundreds
// of rows share a value. Sorting by it alone leaves equal-dated rows in an
// arbitrary order that may differ between queries, which would let a paginated
// walk repeat or skip rows. grievance_id is the primary key, so adding it as a
// tiebreaker gives a total order and makes pagination stable.
//
// The database handle is INJECTED so tests can use a temporary database.
// ---------------------------------------------------------------------------

const TABLE = 'grievance_history'

/** Whitelisted sort orders. The request selects a key, never the SQL. */
const SORTS = {
  newest: 'submission_date DESC, grievance_id ASC',
  oldest: 'submission_date ASC, grievance_id ASC',
}

export const DEFAULT_SORT = 'newest'
export const DEFAULT_LIMIT = 50
export const MIN_LIMIT = 1
export const MAX_LIMIT = 200
export const MIN_OFFSET = 0
export const MAX_OFFSET = 100_000
export const MAX_QUERY_TEXT = 200

function toInt(value, { fallback, min, max }) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function toText(value, max = 120) {
  if (value === null || value === undefined) return null
  const text = String(value).trim().slice(0, max)
  return text === '' ? null : text
}

function toTriState(value) {
  if (value === null || value === undefined || value === '') return null
  const text = String(value).trim().toLowerCase()
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0') return false
  return null
}

/**
 * Clamps and normalises request filters. Out-of-range values are clamped rather
 * than rejected, so an oversized limit returns a capped page instead of a 400.
 */
export function normaliseHistoryFilters(raw = {}) {
  const sortKey = toText(raw.sort, 16)?.toLowerCase()
  return {
    limit: toInt(raw.limit, { fallback: DEFAULT_LIMIT, min: MIN_LIMIT, max: MAX_LIMIT }),
    offset: toInt(raw.offset, { fallback: MIN_OFFSET, min: MIN_OFFSET, max: MAX_OFFSET }),
    sort: Object.hasOwn(SORTS, sortKey ?? '') ? sortKey : DEFAULT_SORT,
    categoryId: toText(raw.categoryId, 32),
    departmentId: toText(raw.departmentId, 32),
    taluka: toText(raw.taluka, 80),
    status: toText(raw.status, 40),
    sensitive: toTriState(raw.sensitive),
    q: toText(raw.q, MAX_QUERY_TEXT),
  }
}

/** Builds the shared WHERE clause and its bound parameters. */
function buildWhere(filters) {
  const clauses = []
  const params = []

  if (filters.categoryId) {
    clauses.push('category_id = ?')
    params.push(filters.categoryId)
  }
  if (filters.departmentId) {
    clauses.push('department_id = ?')
    params.push(filters.departmentId)
  }
  if (filters.taluka) {
    clauses.push('broad_location_taluka = ?')
    params.push(filters.taluka)
  }
  if (filters.status) {
    clauses.push('status = ?')
    params.push(filters.status)
  }
  if (filters.sensitive !== null) {
    clauses.push('sensitive = ?')
    params.push(filters.sensitive ? 1 : 0)
  }
  if (filters.q) {
    clauses.push('LOWER(complaint_text) LIKE ?')
    params.push(`%${filters.q.toLowerCase()}%`)
  }

  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params }
}

/**
 * Runs a filtered, sorted, paginated query.
 * `total` counts every row matching the filter, not just the current page.
 *
 * @returns {{ rows: object[], total: number, limit: number, offset: number, sort: string }}
 */
export function queryHistory(db, raw = {}) {
  const filters = normaliseHistoryFilters(raw)
  const { where, params } = buildWhere(filters)

  const total = db.prepare(`SELECT COUNT(*) AS count FROM ${TABLE}${where}`).get(...params).count

  const rows = db
    .prepare(`SELECT * FROM ${TABLE}${where} ORDER BY ${SORTS[filters.sort]} LIMIT ? OFFSET ?`)
    .all(...params, filters.limit, filters.offset)

  return { rows, total, limit: filters.limit, offset: filters.offset, sort: filters.sort }
}

/** Row count of the whole corpus, used for readiness reporting. */
export function historyCount(db) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${TABLE}`).get().count
}
