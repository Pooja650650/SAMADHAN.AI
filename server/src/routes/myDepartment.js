import { Router } from 'express'
import { countGrievancesMatching, listGrievances } from '../repository.js'
import { HttpError } from '../errors.js'
import { PRIORITY_VALUES, STATUS_VALUES } from '../constants.js'

// ---------------------------------------------------------------------------
// THE OFFICER'S OWN DEPARTMENT CASE LIST.
//
// WHY A SEPARATE ROUTER RATHER THAN WIDENING /api/grievances.
//   /api/grievances is mounted behind requireAdmin (index.js:143) and carries
//   siblings that CHANGE things: PATCH /:id/status, POST /:id/triage, POST
//   /:id/resolution-draft. Relaxing the role on that mount to admit officers
//   would admit them to all of it. A separate mount cannot do that by
//   accident, and the admin surface is left exactly as it was.
//
//   It also returns the full row - description, citizen, e-mail, telephone,
//   location. That is the right answer for an administrator and the wrong one
//   for a department queue, so this router projects instead of forwarding.
//
// THE SCOPE COMES FROM THE SESSION AND FROM NOWHERE ELSE.
//   req.user.departmentId is written by requireAuth from the authenticated
//   user record (auth.js:46). A departmentId in the query string or the body
//   is not read here, not merged, not logged, and not echoed back. There is no
//   parameter through which a caller could widen their own scope, because the
//   only value that reaches the repository is the one the session supplies.
//
// OFFICER ONLY, DELIBERATELY.
//   An admin is refused. They already have /api/grievances, which answers the
//   same question without a department limit, and giving this route two
//   different meanings for two roles is how a scope check ends up being read
//   as the wrong role's rule later.
//
// NO COMPLAINT TEXT BEYOND THE TITLE LEAVES HERE. The projection below is an
// allowlist, not a redaction: fields are named in, never stripped out, so a
// new column on the grievances table cannot appear here by default.
// ---------------------------------------------------------------------------

export const myDepartmentRouter = Router()

/** Bounds, following the pattern data/historyQuery.js already established. */
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
export const MIN_LIMIT = 1
export const MAX_OFFSET = 100_000
export const MAX_SEARCH_TEXT = 120

/**
 * The department this officer may read, from their session.
 *
 * Throws rather than returning null, because every caller here would have to
 * do the same thing with a null and one of them would eventually forget.
 */
function ownDepartment(req) {
  const own = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  if (own === '') {
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }
  return own
}

function toInt(value, { fallback, min, max }) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** One value from a closed vocabulary, or undefined. Never the raw input. */
function oneOf(value, allowed) {
  const text = typeof value === 'string' ? value.trim() : ''
  return allowed.includes(text) ? text : undefined
}

function searchText(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().slice(0, MAX_SEARCH_TEXT)
  return text === '' ? undefined : text
}

/**
 * THE RESPONSE ALLOWLIST.
 *
 * `title` is citizen-authored text and is the one judgement call here. It is
 * already shown to officers on the at-risk list (routes/insights.js:152) and
 * the proposal queue (routes/proposals.js:131), so withholding it here would
 * be inconsistent rather than protective - an officer cannot act on a case
 * they cannot identify. Everything else the citizen wrote stays behind:
 * description, their name, e-mail, telephone and address are not named below
 * and so cannot be returned.
 */
function toDepartmentCase(grievance, departmentId) {
  return {
    id: grievance.id,
    title: grievance.title,
    category: grievance.category,
    department: grievance.department,
    // THE SCOPE ITSELF, not a field read back off the row.
    //
    // repository.js mapRow deliberately does NOT project department_id - see
    // the assertion in tests/repository.test.js:185, which pins that absence -
    // and this route is not the place to overturn that decision. It does not
    // need to: the SQL filtered on `department_id = ?` with this exact value,
    // so every row here belongs to this department by construction. Echoing
    // the scope is therefore not an assumption, it is the query's own
    // guarantee, and it cannot disagree with the row.
    departmentId,
    priority: grievance.priority,
    status: grievance.status,
    createdAt: grievance.createdAt,
    dueAt: grievance.dueAt,
    escalated: grievance.escalated === true,
  }
}

/**
 * GET /api/my-department/grievances
 *
 * Every case belonging to the signed-in officer's department, whether or not
 * it is a duplicate, at risk, or carrying a resolution proposal.
 */
myDepartmentRouter.get('/grievances', (req, res) => {
  const departmentId = ownDepartment(req)

  const limit = toInt(req.query.limit, { fallback: DEFAULT_LIMIT, min: MIN_LIMIT, max: MAX_LIMIT })
  const offset = toInt(req.query.offset, { fallback: 0, min: 0, max: MAX_OFFSET })

  const filters = {
    // FROM THE SESSION. Not from req.query.departmentId, which is ignored.
    departmentId,
    status: oneOf(req.query.status, STATUS_VALUES),
    priority: oneOf(req.query.priority, PRIORITY_VALUES),
    q: searchText(req.query.q),
  }

  const rows = listGrievances({ ...filters, limit, offset })
  const total = countGrievancesMatching(filters)
  const data = rows.map((row) => toDepartmentCase(row, departmentId))

  res.json({
    data,
    meta: {
      count: data.length,
      total,
      limit,
      offset,
      hasMore: offset + data.length < total,
      // The scope the server actually applied, so the page can show it rather
      // than assuming it. Always this officer's own department.
      departmentId,
    },
  })
})
