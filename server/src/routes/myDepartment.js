import { Router } from 'express'
import {
  countGrievancesMatching,
  getEvidence,
  getGrievanceCategoryId,
  getGrievanceDepartmentId,
  listEvidence,
  listGrievances,
} from '../repository.js'
import { getLookups } from '../data/lookupStore.js'
import { sendEvidenceFile, toPublicEvidence } from '../evidence/service.js'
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
  // Incident location is shared ONLY for assessed, non-sensitive, non-identity-
  // hiding cases so field officers can find the actual spot without exposing
  // locations on protected or unassessed complaints.
  const canShareLocation = evidenceRelease(grievance.id) === null && Boolean(grievance.location)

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
    ...(canShareLocation ? { location: grievance.location } : {}),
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

// ---------------------------------------------------------------------------
// EVIDENCE AN OFFICER MAY SEE.
//
// THE SAME DEPARTMENT RULE AS THE CASE LIST, APPLIED PER REQUEST. The list
// above filters in SQL on the session's department; a single case cannot be
// filtered, so the complaint's department is READ FROM THE DATABASE by primary
// key and compared with the session's. Nothing is taken from the path, the
// query or the body except the identifier being asked about.
//
// 403, NOT 404, on a department mismatch. The officer is a staff member and
// the complaint's existence is not a secret from them; pretending otherwise
// would make a real authorization failure indistinguishable from a typo. That
// is the same choice auth.js documents for requireOfficerForDepartments.
//
// A COMPLAINT WITH NO DEPARTMENT IS REFUSED. NULL means it was never routed,
// so it belongs to no department's queue - the same fail-closed rule the case
// list applies by excluding NULL in SQL.
//
// WITHDRAWN PHOTOS ARE NOT SHOWN. listEvidence excludes them: a citizen who
// withdrew one has said they do not want it looked at.
//
// AN OFFICER CANNOT UPLOAD OR WITHDRAW. There is no POST and no DELETE here,
// and that is deliberate - evidence is the citizen's own account of their
// complaint, and a staff member adding to it, or removing from it, would make
// the record something other than what the citizen said.
// ---------------------------------------------------------------------------

/**
 * ONE REFUSAL FOR EVERY REASON AN OFFICER MAY NOT SEE A PHOTO.
 *
 * Identical status and identical text whether the identifier does not exist,
 * belongs to another department, or names a case whose category restricts its
 * evidence. Three different answers would let an officer sort identifiers into
 * "nothing here", "someone else's" and "restricted" simply by asking, which is
 * the enumeration this one message exists to deny.
 */
const refuseEvidence = () =>
  new HttpError(403, 'That photo is not available to your department.')

/** The complaint id, if it belongs to this officer's department. */
function departmentGrievanceId(req, grievanceId) {
  const own = ownDepartment(req)
  const scope = getGrievanceDepartmentId(grievanceId)
  if (scope === null || scope !== own) {
    throw new HttpError(403, 'That case is not in your department.')
  }
  return grievanceId
}

// ---------------------------------------------------------------------------
// SENSITIVE AND IDENTITY-HIDDEN CASES: EVIDENCE IS WITHHELD, FAIL CLOSED.
//
// A photograph discloses far more than the title an officer is given today - a
// face, a house number, a document - and for a category the official master
// marks `sensitive` or `identity_hiding`, that disclosure can undo the very
// protection the marking exists to provide. No policy has been approved for
// granting access to it, so none is granted.
//
// EVERY UNCERTAINTY IS A REFUSAL, not a default of "not sensitive":
//
//   - the complaint has no category id, so it was never assessed;
//   - the official lookups are not loaded, so nothing can be checked;
//   - getPolicyFlags has no row for that id, or throws.
//
// Each of those means "I do not know whether this is sensitive", and the only
// safe reading of that is "do not show it". This mirrors the shape
// notifyPolicy.js uses for the same lookup.
//
// THE CITIZEN IS UNAFFECTED. This governs /api/my-department only; the owner
// of the complaint reaches their own photographs through /api/my exactly as
// before. The restriction protects them, so it must never lock them out.
// ---------------------------------------------------------------------------

/**
 * WHY EVIDENCE WAS WITHHELD. Three different facts, told apart.
 *
 * All three withhold exactly as much as before - this changes no decision,
 * only the explanation. The single message they used to share said "this
 * category is restricted", which is TRUE for the first and FALSE for the other
 * two: a case that was never assessed is not in a protected category, and a
 * server whose official data has not loaded is not making a policy judgement
 * at all. An operator chasing a missing photograph was being sent to look at
 * the wrong thing.
 *
 * The codes are stable; the sentences are for people.
 */
export const EVIDENCE_WITHHELD = Object.freeze({
  /** The official master marks this category sensitive or identity-hiding. */
  RESTRICTED_CATEGORY: Object.freeze({
    code: 'RESTRICTED_CATEGORY',
    reason:
      'This case is in a protected category, so its evidence is not released to officers.',
  }),
  /** The complaint carries no category id, so nothing is known about it. */
  UNASSESSED: Object.freeze({
    code: 'UNASSESSED',
    reason:
      'This case has not been assessed against the official category master, so its evidence is withheld until it has been.',
  }),
  /** The official master is not loaded in this process, so nothing can be checked. */
  DATA_UNAVAILABLE: Object.freeze({
    code: 'DATA_UNAVAILABLE',
    reason:
      'The official category data is not loaded on this server, so no evidence can be released until it is.',
  }),
})

/**
 * Why this complaint's evidence may not be shown, or null when it may.
 *
 * NULL MEANS RELEASABLE. Every other answer withholds, and each one withholds
 * for a reason the caller can report accurately.
 */
function evidenceRelease(grievanceId) {
  const categoryId = getGrievanceCategoryId(grievanceId)
  // Never assessed against the official master: unknown, therefore withheld.
  if (typeof categoryId !== 'string' || categoryId === '') return EVIDENCE_WITHHELD.UNASSESSED

  const lookups = getLookups()
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') {
    return EVIDENCE_WITHHELD.DATA_UNAVAILABLE
  }

  let flags
  try {
    flags = lookups.getPolicyFlags(categoryId)
  } catch {
    // The lookups are loaded but this id could not be read from them. That is
    // a fact about the DATA, not about the category's markings.
    return EVIDENCE_WITHHELD.DATA_UNAVAILABLE
  }
  // A category id the loaded master does not carry: the case names a category
  // nothing can vouch for, which is the unassessed situation in substance.
  if (!flags || typeof flags !== 'object') return EVIDENCE_WITHHELD.UNASSESSED

  // The two markings this withholds for. Anything other than an explicit
  // `false` is treated as set, so a missing or malformed flag withholds too.
  if (flags.sensitive !== true && flags.identityHiding !== true) return null
  return EVIDENCE_WITHHELD.RESTRICTED_CATEGORY
}

// GET /api/my-department/grievances/:id/evidence
//
// A RESTRICTED CASE ANSWERS 200 WITH AN EMPTY LIST AND SAYS SO. The case list
// already told this officer the complaint exists and is theirs to work on, so
// refusing the whole request would be answering a question they did not ask.
// What they must not receive is the photographs - and an empty array with no
// explanation would read as "nothing was attached", which is a different and
// possibly untrue statement.
myDepartmentRouter.get('/grievances/:id/evidence', (req, res) => {
  const grievanceId = departmentGrievanceId(req, req.params.id)

  const withheld = evidenceRelease(grievanceId)
  if (withheld !== null) {
    res.json({
      data: [],
      meta: {
        count: 0,
        grievanceId,
        restricted: true,
        // `restrictedCode` is additive and stable; `reason` is the sentence a
        // person reads, and the two always describe the same branch.
        restrictedCode: withheld.code,
        reason: withheld.reason,
      },
    })
    return
  }

  const data = listEvidence(grievanceId).map(toPublicEvidence)
  res.json({ data, meta: { count: data.length, grievanceId, restricted: false } })
})

// GET /api/my-department/evidence/:evidenceId/file
myDepartmentRouter.get('/evidence/:evidenceId/file', async (req, res) => {
  // THE OFFICER'S OWN DEPARTMENT IS ESTABLISHED FIRST, from the session, so a
  // caller with no department is refused before any identifier is looked up.
  ownDepartment(req)

  const row = getEvidence(req.params.evidenceId)
  // The row is found first and then checked against ITS OWN complaint, so
  // knowing an identifier is never enough. That is the IDOR guard, and it is
  // the reason the lookup is not scoped by department in SQL.
  //
  // UNKNOWN, FOREIGN AND RESTRICTED ALL ANSWER THE SAME WAY - see
  // refuseEvidence above.
  //
  // THE FILE ROUTE DELIBERATELY DOES NOT EXPLAIN ITSELF. The list route tells
  // an officer why a case they already hold is withheld; this one answers a
  // bare identifier, and three different refusals would let identifiers be
  // sorted into "unknown", "someone else's" and "restricted" just by asking.
  // One sentence, one status, whatever the reason.
  if (!row) throw refuseEvidence()
  if (getGrievanceDepartmentId(row.grievance_id) !== ownDepartment(req)) throw refuseEvidence()
  if (evidenceRelease(row.grievance_id) !== null) throw refuseEvidence()

  await sendEvidenceFile(res, row)
})
