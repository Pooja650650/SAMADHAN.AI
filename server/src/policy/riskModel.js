// ---------------------------------------------------------------------------
// Delay and recurrence risk, derived from the official grievance history.
//
// WHAT THIS IS, AND THE WORD IT REFUSES TO USE.
//
// The problem statement asks the system to be "proactive": to identify cases
// likely to breach their deadline or recur, and to raise the alarm before the
// delay happens. This module answers that question - and it answers it with
// ARITHMETIC OVER RECORDED HISTORY, not with a model.
//
// It therefore never reports a probability, a score out of a hundred, or a
// "confidence". Those would read as predictions, and this is not a predictor:
// it is the statement "this department has resolved its last N cases in a
// median of X days against an SLA of Y". That statement is checkable, it does
// not go stale in a way nobody can see, and - the point that matters most for
// this codebase - it cannot be wrong in the way an invented number is wrong.
// policy/confidence.js exists because a fabricated 85 once reached an audit
// log; the same discipline applies here.
//
// EVERY ANSWER CARRIES THE EVIDENCE THAT PRODUCED IT. A caller receives the
// sample size, the median, the SLA and the comparison, not just a level. A
// supervisor who disagrees with the level can see exactly why it was given.
//
// A SMALL SAMPLE IS NOT A WEAK SIGNAL, IT IS NO SIGNAL. Below MIN_SAMPLE the
// answer is INSUFFICIENT_DATA and never a level. Three resolved cases cannot
// tell anyone whether a department is slow, and reporting LOW from three cases
// would be exactly the kind of false reassurance that a fabricated confidence
// used to be. The Mock Grievance History is a demo dataset; this floor is what
// stops a thin slice of it from producing confident-looking nonsense.
//
// PURE. No database, no clock, no environment, no state - `now` is injected.
// tests/testArchitecture.test.js asserts the policy layer never reaches db.js,
// and the SQL that feeds this lives in data/riskStats.js, which takes a handle
// as a parameter exactly as data/auditLog.js and data/kbRetrieval.js do.
// ---------------------------------------------------------------------------

/**
 * Risk levels, ordered least to most serious after the data floor.
 *
 * INSUFFICIENT_DATA is first and is NOT a low level: it is the absence of an
 * answer, kept distinct for the same reason policy/gate.js distinguishes an
 * absent confidence from a low one.
 */
export const RISK_LEVELS = Object.freeze(['INSUFFICIENT_DATA', 'LOW', 'ELEVATED', 'HIGH'])

/** Why a level was given. A closed vocabulary; these reach a trace. */
export const RISK_REASONS = Object.freeze({
  NOT_ENOUGH_HISTORY: 'NOT_ENOUGH_HISTORY',
  DEPARTMENT_WITHIN_SLA: 'DEPARTMENT_WITHIN_SLA',
  DEPARTMENT_MEDIAN_OVER_SLA: 'DEPARTMENT_MEDIAN_OVER_SLA',
  DEPARTMENT_TAIL_OVER_SLA: 'DEPARTMENT_TAIL_OVER_SLA',
  CLOCK_UNREADABLE: 'CLOCK_UNREADABLE',
  ALREADY_OVERDUE: 'ALREADY_OVERDUE',
  NO_RECENT_REPEATS: 'NO_RECENT_REPEATS',
  REPEATED_LOCALLY: 'REPEATED_LOCALLY',
  CHRONIC_LOCALLY: 'CHRONIC_LOCALLY',
})

/**
 * The fewest resolved cases that may produce a level at all.
 *
 * Five, not one, and not twenty. One is obviously meaningless; twenty would
 * silence most departments in a demo dataset of a few hundred rows, which
 * turns an honest floor into a feature that never fires. Five is the smallest
 * number for which a median is not simply one of two adjacent values.
 */
export const MIN_SAMPLE = 5

/** Repeat counts at which a location+category pattern stops looking like noise. */
export const RECURRENCE_ELEVATED = 3
export const RECURRENCE_CHRONIC = 6

/** How far back recurrence is counted, when a caller does not say. */
export const DEFAULT_RECURRENCE_WINDOW_DAYS = 90

const MS_PER_DAY = 86_400_000

/** Strict instant reading. Anything Date.parse rejects becomes null. */
function instant(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * How a department's resolved history compares with the SLA it is held to.
 *
 * @param {object} stats as produced by data/riskStats.js
 * @param {string} stats.departmentId
 * @param {number} stats.resolvedCount   cases with BOTH dates readable
 * @param {number|null} stats.medianDays
 * @param {number|null} stats.p90Days    the slow tail
 * @param {number|null} stats.slaDays    the official window for that department
 * @param {number} [stats.breachedCount] resolved cases that took longer than the SLA
 * @returns {Readonly<object>}
 */
export function assessDepartmentDelay(stats = {}) {
  const departmentId = typeof stats.departmentId === 'string' ? stats.departmentId : null
  const sampleSize = Number.isInteger(stats.resolvedCount) ? stats.resolvedCount : 0
  const medianDays = finiteNumber(stats.medianDays) ? stats.medianDays : null
  const p90Days = finiteNumber(stats.p90Days) ? stats.p90Days : null
  const slaDays = isPositiveInt(stats.slaDays) ? stats.slaDays : null

  const base = {
    departmentId,
    sampleSize,
    medianDays,
    p90Days,
    slaDays,
    // A rate is reported only when it was actually counted. It is a share of
    // the sample, never an estimate of the future.
    breachRate:
      Number.isInteger(stats.breachedCount) && sampleSize > 0
        ? Math.round((stats.breachedCount / sampleSize) * 100) / 100
        : null,
  }

  // THE FLOOR, BEFORE ANYTHING ELSE. Without enough resolved cases, or without
  // an SLA to compare against, there is no comparison to report - and a level
  // would be an opinion dressed as a measurement.
  if (sampleSize < MIN_SAMPLE || medianDays === null || slaDays === null) {
    return Object.freeze({
      ...base,
      level: 'INSUFFICIENT_DATA',
      reason: RISK_REASONS.NOT_ENOUGH_HISTORY,
      minSample: MIN_SAMPLE,
    })
  }

  // The typical case already misses the deadline. Nothing subtler is needed.
  if (medianDays > slaDays) {
    return Object.freeze({
      ...base,
      level: 'HIGH',
      reason: RISK_REASONS.DEPARTMENT_MEDIAN_OVER_SLA,
      minSample: MIN_SAMPLE,
    })
  }

  // The typical case is fine but the slow tail is not. This is the department
  // that usually copes and occasionally does not, which is precisely the one a
  // supervisor wants named before a breach rather than after it.
  if (p90Days !== null && p90Days > slaDays) {
    return Object.freeze({
      ...base,
      level: 'ELEVATED',
      reason: RISK_REASONS.DEPARTMENT_TAIL_OVER_SLA,
      minSample: MIN_SAMPLE,
    })
  }

  return Object.freeze({
    ...base,
    level: 'LOW',
    reason: RISK_REASONS.DEPARTMENT_WITHIN_SLA,
    minSample: MIN_SAMPLE,
  })
}

/**
 * Whether one OPEN case looks likely to miss its deadline.
 *
 * Combines two things that are both facts: how much of this case's own window
 * has already gone, and how the owning department has historically performed.
 * Neither is a forecast; together they are a reason to look now.
 *
 * @param {object} grievance   { createdAt, dueAt }
 * @param {object} department  the result of assessDepartmentDelay
 * @param {object} [options]
 * @param {string|number} [options.now]
 */
export function assessCaseBreachRisk(grievance = {}, department = {}, options = {}) {
  const nowMs = typeof options.now === 'number' ? options.now : instant(options.now) ?? Date.now()
  const dueMs = instant(grievance.dueAt)
  const startMs = instant(grievance.createdAt)

  const departmentLevel = RISK_LEVELS.includes(department.level) ? department.level : 'INSUFFICIENT_DATA'

  const base = {
    departmentId: department.departmentId ?? null,
    departmentLevel,
    departmentMedianDays: department.medianDays ?? null,
    slaDays: department.slaDays ?? null,
    sampleSize: department.sampleSize ?? 0,
    elapsedFraction: null,
    hoursRemaining: null,
  }

  // AMBIGUITY IS NOT RISK. An unreadable clock makes the question unanswerable,
  // and answering it anyway - in either direction - would be an invention.
  if (dueMs === null || startMs === null || dueMs <= startMs) {
    return Object.freeze({
      ...base,
      level: 'INSUFFICIENT_DATA',
      reason: RISK_REASONS.CLOCK_UNREADABLE,
    })
  }

  const elapsedFraction = Math.round(((nowMs - startMs) / (dueMs - startMs)) * 100) / 100
  const hoursRemaining = Math.round(((dueMs - nowMs) / 3_600_000) * 10) / 10
  const withClock = { ...base, elapsedFraction, hoursRemaining }

  // Already past the deadline. This is not a prediction at all - it is a fact,
  // and it is reported as the most serious level because it is the one case
  // where no further evidence could improve the picture.
  if (nowMs >= dueMs) {
    return Object.freeze({
      ...withClock,
      level: 'HIGH',
      reason: RISK_REASONS.ALREADY_OVERDUE,
    })
  }

  // With no usable department history, the case clock alone is all there is,
  // and the escalation clock in policy/escalationClock.js already acts on it.
  // Reporting a level here from nothing would duplicate that with less
  // evidence, so the honest answer is that history adds nothing yet.
  if (departmentLevel === 'INSUFFICIENT_DATA') {
    return Object.freeze({
      ...withClock,
      level: 'INSUFFICIENT_DATA',
      reason: RISK_REASONS.NOT_ENOUGH_HISTORY,
    })
  }

  // THE PROACTIVE CASE, and the reason this module exists. The deadline has
  // not passed, but this department's own median says a case like this one
  // does not finish inside the window. That is knowable now, and the brief
  // asks for it to be raised now.
  if (departmentLevel === 'HIGH') {
    return Object.freeze({
      ...withClock,
      level: 'HIGH',
      reason: RISK_REASONS.DEPARTMENT_MEDIAN_OVER_SLA,
    })
  }

  if (departmentLevel === 'ELEVATED') {
    return Object.freeze({
      ...withClock,
      level: 'ELEVATED',
      reason: RISK_REASONS.DEPARTMENT_TAIL_OVER_SLA,
    })
  }

  return Object.freeze({
    ...withClock,
    level: 'LOW',
    reason: RISK_REASONS.DEPARTMENT_WITHIN_SLA,
  })
}

/**
 * Whether this kind of complaint keeps coming back from this place.
 *
 * A count of resolved historical cases sharing a category and a broad
 * location inside a window. It says nothing about any individual complainant -
 * data/riskStats.js excludes sensitive rows from this query precisely because
 * a count at a location is where re-identification risk would live.
 *
 * @param {object} input
 * @param {number} input.count       repeats found, EXCLUDING the case in hand
 * @param {number} [input.windowDays]
 * @param {string|null} [input.categoryId]
 * @param {string|null} [input.locationKey]
 */
export function assessRecurrence(input = {}) {
  const count = Number.isInteger(input.count) && input.count >= 0 ? input.count : null
  const windowDays = isPositiveInt(input.windowDays)
    ? input.windowDays
    : DEFAULT_RECURRENCE_WINDOW_DAYS

  const base = {
    count,
    windowDays,
    categoryId: typeof input.categoryId === 'string' ? input.categoryId : null,
    locationKey: typeof input.locationKey === 'string' ? input.locationKey : null,
    elevatedAt: RECURRENCE_ELEVATED,
    chronicAt: RECURRENCE_CHRONIC,
  }

  // No count at all means the question could not be asked - an absent
  // location, an absent category, or a query that did not run. It does NOT
  // mean zero repeats, and must not be reported as such.
  if (count === null) {
    return Object.freeze({ ...base, level: 'INSUFFICIENT_DATA', reason: RISK_REASONS.NOT_ENOUGH_HISTORY })
  }
  if (count >= RECURRENCE_CHRONIC) {
    return Object.freeze({ ...base, level: 'HIGH', reason: RISK_REASONS.CHRONIC_LOCALLY })
  }
  if (count >= RECURRENCE_ELEVATED) {
    return Object.freeze({ ...base, level: 'ELEVATED', reason: RISK_REASONS.REPEATED_LOCALLY })
  }
  return Object.freeze({ ...base, level: 'LOW', reason: RISK_REASONS.NO_RECENT_REPEATS })
}

/**
 * Rank departments worst-first, for a supervisor's bottleneck view.
 *
 * Departments without enough history are NOT ranked and NOT silently dropped:
 * they are returned separately, so a supervisor can tell "this department is
 * fine" from "nobody can say yet".
 */
export function rankBottlenecks(assessments = []) {
  const list = Array.isArray(assessments) ? assessments : []
  const ranked = []
  const unknown = []

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.level === 'INSUFFICIENT_DATA') unknown.push(entry)
    else ranked.push(entry)
  }

  const severity = { HIGH: 3, ELEVATED: 2, LOW: 1 }
  ranked.sort((a, b) => {
    const bySeverity = (severity[b.level] ?? 0) - (severity[a.level] ?? 0)
    if (bySeverity !== 0) return bySeverity
    // Then by how far over the SLA the median sits, largest first. A
    // department 4 days over a 3-day SLA is worse than one 1 day over.
    const overA = (a.medianDays ?? 0) - (a.slaDays ?? 0)
    const overB = (b.medianDays ?? 0) - (b.slaDays ?? 0)
    if (overB !== overA) return overB - overA
    return String(a.departmentId ?? '').localeCompare(String(b.departmentId ?? ''))
  })

  return Object.freeze({ ranked: Object.freeze(ranked), unknown: Object.freeze(unknown) })
}

/** Days between two YYYY-MM-DD dates, or null when either is unreadable. */
export function durationDays(from, to) {
  const a = instant(from)
  const b = instant(to)
  if (a === null || b === null || b < a) return null
  return Math.round(((b - a) / MS_PER_DAY) * 10) / 10
}
