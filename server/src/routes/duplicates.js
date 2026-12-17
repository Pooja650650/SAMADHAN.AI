import { Router } from 'express'
import { ROLES, requireOfficerForDepartments } from '../auth.js'
import { DuplicateDecisionError, isDecision } from '../data/duplicateDecisions.js'
import { HttpError } from '../errors.js'
import {
  appendDuplicateDecision,
  getCurrentDuplicateDecisions,
  getDuplicateDecisionHistory,
  getDuplicateSuggestionContext,
  getDuplicateSuggestions,
  getGrievance,
  getGrievanceDepartmentId,
  listPendingDuplicateSuggestions,
} from '../repository.js'
import { clean } from '../validation.js'

// ---------------------------------------------------------------------------
// The duplicate DECISION surface.
//
// MOUNTED FOR admin AND officer, then separated per route:
//
//   GET  /grievance/:id        admin: any case. officer: own department only.
//   GET  /:suggestionId/history  admin: read-only. officer: own department.
//   POST /:suggestionId/decision OFFICER ONLY, own department, both sides.
//
// An admin can READ everything and DECIDE nothing (decision D-5). A citizen
// cannot reach this router at all: it is mounted behind
// requireRole('admin','officer') and no citizen route exposes any of it.
//
// A DECISION IS NOT A MERGE. Confirming records that a person judged two
// complaints to describe the same problem. It writes ONE row in
// duplicate_decisions and nothing else: no status change, no closure, no
// timeline event, no notification, no merge, and neither grievance row is
// touched, so both reference numbers survive. Rule P5 continues to refuse
// MERGE_DUPLICATE unconditionally and is not consulted here, because this is
// not that action.
//
// TIMELINE ISOLATION (decision D-3). Nothing here writes to timeline_events.
// An event with actor 'Officer' and type 'human' discharges EVERY outstanding
// human-review demand on a grievance (policy/reviewState.js), so recording a
// duplicate decision that way would silently clear unrelated demands. The
// decision history is therefore kept entirely separate and read through this
// router instead.
//
// RE-DECISION IS DELIBERATELY NOT IMPLEMENTED. A retry carrying the same
// request key is idempotent and returns the existing record. A DIFFERENT
// decision on a suggestion that already has one is refused with 409. Allowing
// a confirmation to be reversed later is a product rule nobody has approved,
// and inventing one here would be the wrong place to decide it. Refusing is
// the reversible choice: history is intact, and a reversal rule can be added
// later without rewriting anything.
// ---------------------------------------------------------------------------

export const duplicatesRouter = Router()

const isAdmin = (req) => req.user?.role === ROLES.ADMIN
const isOfficer = (req) => req.user?.role === ROLES.OFFICER

/** The officer's own department, trimmed, or '' when they have none. */
const ownDepartment = (req) =>
  typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''

function parseSuggestionId(raw) {
  const id = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid suggestion id.')
  return id
}

/**
 * Load a suggestion and prove the caller may look at it.
 *
 * Admin: any suggestion. Officer: only when BOTH grievances resolve to their
 * own department. An officer is told 404, not 403, for a suggestion outside
 * their department - they have no business learning that it exists.
 */
function readableContext(req, suggestionId) {
  const context = getDuplicateSuggestionContext(suggestionId)
  if (!context) throw new HttpError(404, 'Suggestion not found.')
  if (isAdmin(req)) return context

  const own = ownDepartment(req)
  const sameDepartment =
    own !== '' &&
    context.grievanceDepartmentId === own &&
    context.candidateDepartmentId === own
  if (!sameDepartment) throw new HttpError(404, 'Suggestion not found.')
  return context
}

/**
 * Suggestions still awaiting a decision.
 *
 * Officer: their own department only, scoped in SQL rather than filtered
 * afterwards, so another department's reference numbers are never loaded.
 * Admin: every department, read-only as always.
 *
 * Registered BEFORE '/:suggestionId/history' so the literal path is not
 * swallowed by the parameter route.
 */
duplicatesRouter.get('/pending', (req, res) => {
  const scope = isOfficer(req) ? ownDepartment(req) : null
  if (isOfficer(req) && scope === '') {
    // An officer with no department has no queue, and is told so plainly
    // rather than shown an empty list that looks like "nothing to do".
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }

  let data
  try {
    data = listPendingDuplicateSuggestions(scope)
  } catch {
    throw new HttpError(503, 'Duplicate suggestions are currently unavailable.')
  }

  res.json({
    data,
    meta: { count: data.length, departmentId: scope, viewerRole: req.user.role },
  })
})

/**
 * Suggestions touching one grievance, with the decision in force for each.
 *
 * `actionable` is computed SERVER-SIDE and is the only thing the UI should use
 * to show or hide a control - and even then the control is advisory, because
 * the POST route re-checks authorization from the database regardless.
 */
duplicatesRouter.get('/grievance/:grievanceId', (req, res) => {
  const grievance = getGrievance(req.params.grievanceId)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  // An officer may only look at cases in their own department. The department
  // is read with a dedicated trusted query, NOT from the grievance projection,
  // which does not carry department_id.
  if (isOfficer(req)) {
    const own = ownDepartment(req)
    if (own === '' || getGrievanceDepartmentId(grievance.id) !== own) {
      throw new HttpError(404, 'Grievance not found')
    }
  }

  let rows
  try {
    rows = getDuplicateSuggestions(grievance.id)
  } catch {
    throw new HttpError(503, 'Duplicate suggestions are currently unavailable.')
  }

  let decisions
  try {
    decisions = getCurrentDuplicateDecisions(rows.map((row) => row.id))
  } catch {
    throw new HttpError(503, 'Duplicate decisions are currently unavailable.')
  }

  const data = rows.map((row) => {
    const context = getDuplicateSuggestionContext(row.id)
    const decided = decisions.get(row.id) ?? null
    return {
      id: row.id,
      grievanceId: row.grievanceId,
      candidateId: row.candidateId,
      similarity: row.similarity,
      sharedTerms: row.sharedTerms,
      categoryId: row.categoryId,
      createdAt: row.createdAt,
      // Both sides resolve to one non-null department.
      departmentResolved: context ? context.actionable : false,
      // Only an officer of that department may act, and only while undecided.
      actionable:
        isOfficer(req) &&
        Boolean(context?.actionable) &&
        context.grievanceDepartmentId === ownDepartment(req) &&
        decided === null,
      decision: decided
        ? {
            decision: decided.decision,
            decidedBy: decided.decidedBy,
            decidedAt: decided.decidedAt,
            decidedDepartmentId: decided.decidedDepartmentId,
          }
        : null,
    }
  })

  res.json({ data, meta: { count: data.length, viewerRole: req.user.role } })
})

/** The full, append-only decision history for one suggestion. */
duplicatesRouter.get('/:suggestionId/history', (req, res) => {
  const suggestionId = parseSuggestionId(req.params.suggestionId)
  readableContext(req, suggestionId)

  let history
  try {
    history = getDuplicateDecisionHistory(suggestionId)
  } catch {
    throw new HttpError(503, 'Duplicate decisions are currently unavailable.')
  }

  // requestKey is an internal idempotency token and is not published.
  const data = history.map((record) => ({
    id: record.id,
    suggestionId: record.suggestionId,
    decision: record.decision,
    decidedBy: record.decidedBy,
    decidedRole: record.decidedRole,
    decidedDepartmentId: record.decidedDepartmentId,
    decidedAt: record.decidedAt,
  }))

  res.json({ data, meta: { count: data.length } })
})

/**
 * Record a human decision. OFFICER ONLY, own department, both sides matching.
 *
 * The guard resolves the departments from the DATABASE inside the request, so
 * a body cannot nominate which department it would like to be checked against.
 */
duplicatesRouter.post(
  '/:suggestionId/decision',
  requireOfficerForDepartments((req) => {
    const suggestionId = parseSuggestionId(req.params.suggestionId)
    const context = getDuplicateSuggestionContext(suggestionId)
    if (!context) throw new HttpError(404, 'Suggestion not found.')
    // Returned as a pair so the guard enforces BOTH "same as each other" and
    // "same as the officer" - the explicit cross-department check that must
    // survive even though same-category matching makes a mixed pair unlikely.
    return context.departmentIds
  }),
  (req, res) => {
    const suggestionId = parseSuggestionId(req.params.suggestionId)
    const body = req.body ?? {}

    const decision = clean(body.decision, 16)
    if (!isDecision(decision)) {
      throw new HttpError(400, 'Decision must be CONFIRMED or DISMISSED.')
    }

    const requestKey = clean(body.requestKey, 64)
    if (requestKey.length < 8) {
      throw new HttpError(400, 'A request key of at least 8 characters is required.')
    }

    let outcome
    try {
      outcome = appendDuplicateDecision({
        suggestionId,
        decision,
        // Identity comes from the authenticated session, never the body.
        decidedBy: req.user.id,
        decidedRole: req.user.role,
        // Snapshot of the department that entitled this person to decide.
        decidedDepartmentId: ownDepartment(req),
        decidedAt: new Date().toISOString(),
        requestKey,
      })
    } catch (error) {
      if (error instanceof DuplicateDecisionError) {
        if (error.code === 'ALREADY_DECIDED') {
          throw new HttpError(409, 'This suggestion already carries a different decision.')
        }
        throw new HttpError(400, 'The decision could not be recorded.')
      }
      // Anything else is an operator problem. The underlying message is not
      // forwarded, so SQL text and schema details stay server-side.
      throw new HttpError(503, 'The decision could not be recorded right now.')
    }

    res.status(outcome.created ? 201 : 200).json({
      data: {
        id: outcome.record.id,
        suggestionId: outcome.record.suggestionId,
        decision: outcome.record.decision,
        decidedBy: outcome.record.decidedBy,
        decidedRole: outcome.record.decidedRole,
        decidedDepartmentId: outcome.record.decidedDepartmentId,
        decidedAt: outcome.record.decidedAt,
      },
      meta: { created: outcome.created },
    })
  },
)
