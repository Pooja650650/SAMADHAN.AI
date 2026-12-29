import { api } from '../api/client'

// ---------------------------------------------------------------------------
// THE FIVE NUMBERS ON THE OFFICER'S OVERVIEW, AND HOW EACH IS REALLY OBTAINED.
//
// EVERY ONE COMES FROM GET /api/my-department/grievances, which takes the
// department from the session and applies it in SQL. Nothing here chooses a
// scope, and nothing here invents a count.
//
// TWO DIFFERENT KINDS OF NUMBER, AND THE DIFFERENCE MATTERS:
//
//   COUNTED BY THE SERVER - open, in progress, resolved, escalated, and the
//   department total. Each is `meta.total` for a status the server itself
//   filtered on, so it is exact however many cases exist.
//
//   COUNTED FROM ROWS - "new in the last 24 hours" and "overdue". Neither is a
//   status, so neither can be asked for: they are properties of createdAt and
//   dueAt that only the rows carry. They are therefore computed from a BOUNDED
//   page of rows, and when that bound is reached the number is reported as
//   "N+" rather than as a confident total. An undercount presented as a fact
//   is the failure worth avoiding here - an officer who reads "3 overdue" when
//   there are forty has been actively misled.
//
// WHY OVERDUE SCANS THREE STATUSES AND MERGES THEM. A case is unresolved if it
// is open, in progress or escalated, and `escalated` is a DERIVED filter on
// the server - an escalated case still reads 'open' in its status column, so
// it appears in two of the three answers. The rows are merged by id before
// anything is counted, or every escalated case would be counted twice.
// ---------------------------------------------------------------------------

/** How many rows one scan may read. The server's own ceiling is 200. */
export const SCAN_LIMIT = 200

/** How recent a case must be to count as new. */
export const NEW_WINDOW_HOURS = 24

/** The statuses that mean a case still needs work. */
export const UNRESOLVED_STATUSES = Object.freeze(['open', 'in-progress', 'escalated'])

/**
 * True only when a due date has genuinely passed and the case is NOT resolved.
 *
 * A resolved case is never overdue however old its deadline, and a case with
 * no due date is not overdue either - an absent deadline is not a missed one.
 */
export function isOverdue(row, now = Date.now()) {
  if (!row || !row.dueAt || row.status === 'resolved') return false
  const due = new Date(row.dueAt).getTime()
  return Number.isFinite(due) && due < now
}

/** True when the case was raised inside the window. */
export function isNew(row, now = Date.now(), windowHours = NEW_WINDOW_HOURS) {
  if (!row || !row.createdAt) return false
  const created = new Date(row.createdAt).getTime()
  return Number.isFinite(created) && now - created < windowHours * 60 * 60 * 1000
}

/**
 * A count the caller may present as a fact, or as a floor.
 *
 * Returns the number itself when the whole set was seen, and a string such as
 * '200+' when the scan hit its bound and the true figure can only be larger.
 * MetricCard renders whatever it is given, so no caller has to remember.
 */
function reportable(count, truncated) {
  return truncated ? `${count}+` : count
}

/** `meta.total` for one server-side status filter. Exact, and one cheap row. */
export function countByStatus(status) {
  return api
    .listMyDepartmentGrievances({ status, limit: 1 })
    .then((envelope) => envelope?.meta?.total ?? 0)
}

/** The department's whole caseload, counted by the server. */
export function countAll() {
  return api.listMyDepartmentGrievances({ limit: 1 }).then((envelope) => envelope?.meta?.total ?? 0)
}

/**
 * Cases raised in the last 24 hours.
 *
 * The list is ordered newest first, so one page holds every recent case unless
 * more than SCAN_LIMIT were raised inside the window - which is the only case
 * that reports a floor instead of a total.
 */
export function countNew(now = Date.now()) {
  return api.listMyDepartmentGrievances({ limit: SCAN_LIMIT }).then((envelope) => {
    const rows = Array.isArray(envelope?.data) ? envelope.data : []
    const fresh = rows.filter((row) => isNew(row, now))
    // Only a page that is BOTH full and entirely inside the window could be
    // hiding more; a page whose oldest row predates the window has seen them all.
    const truncated = envelope?.meta?.hasMore === true && fresh.length === rows.length
    return reportable(fresh.length, truncated)
  })
}

/**
 * Unresolved cases whose due date has passed.
 *
 * Overdue cases are the OLDEST in a department, and the list is newest first,
 * so scanning a page of all cases would systematically miss exactly the ones
 * being looked for. Each unresolved status is therefore asked for separately,
 * and the answers are merged by id.
 */
export function countOverdue(now = Date.now()) {
  return Promise.all(
    UNRESOLVED_STATUSES.map((status) =>
      api.listMyDepartmentGrievances({ status, limit: SCAN_LIMIT }),
    ),
  ).then((envelopes) => {
    const seen = new Map()
    let truncated = false

    for (const envelope of envelopes) {
      if (envelope?.meta?.hasMore === true) truncated = true
      const rows = Array.isArray(envelope?.data) ? envelope.data : []
      // An escalated case is returned by its own status AND by the derived
      // escalated filter. Keying by id is what stops it counting twice.
      for (const row of rows) seen.set(row.id, row)
    }

    let overdue = 0
    for (const row of seen.values()) {
      if (isOverdue(row, now)) overdue += 1
    }
    return reportable(overdue, truncated)
  })
}
