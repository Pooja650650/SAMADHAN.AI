import { Router } from 'express'
import { ROLES, requireOfficerForDepartments } from '../auth.js'
import { HttpError } from '../errors.js'
import {
  PROPOSAL_DECISIONS,
  PROPOSAL_DECISION_VALUES,
  DECISION_ACTIONS,
} from '../policy/proposalState.js'
import {
  addTimelineEvent,
  getGrievance,
  getGrievanceDepartmentId,
  getProposalState,
  listProposalQueue,
} from '../repository.js'
import { clean } from '../validation.js'

// ---------------------------------------------------------------------------
// The automated-resolution PROPOSAL surface.
//
// WHAT A PROPOSAL IS. The Resolution Agent drafted a reply and the policy gate
// allowed that draft to be shown to a person. Nothing has been resolved. This
// router is where a person answers.
//
// MOUNTED FOR admin AND officer, then separated per route:
//
//   GET  /                     admin: every department. officer: own only.
//   GET  /:grievanceId         admin: any case. officer: own department.
//   POST /:grievanceId/decision  OFFICER ONLY, own department.
//
// AN ADMIN CAN READ EVERYTHING AND DECIDE NOTHING. That is decision D-5,
// already applied to the duplicate queue, and it is applied here unchanged:
// approving a resolution is departmental work, and an admin is not in a
// department. A citizen cannot reach this router at all - it is mounted behind
// requireRole('admin','officer').
//
// WHY APPROVAL DOES NOT CLOSE THE CASE HERE.
//
// Approving records that an officer judged the drafted text fit to send. It
// does NOT set status, because closing a grievance is the existing admin
// status-change path in routes/grievances.js, with its own notification and
// its own timeline semantics, and duplicating that here would create a second
// way for a case to reach `resolved` that the rest of the system does not know
// about. An approval is therefore a recorded human judgement, and the status
// change remains one deliberate action by a person.
//
// THE DECISION IS DERIVED, NEVER STORED AS MUTABLE STATE. It is a timeline
// event with type 'human' and actor 'Officer', read back by
// policy/proposalState.js. An append-only trail cannot be quietly rewritten
// later, which a status column could be.
//
// IDENTITY, AND AN HONEST LIMIT. The guard below authorises a NAMED,
// AUTHENTICATED officer and refuses every other caller, so an unauthorised
// decision cannot be recorded. The timeline row itself carries the literal
// 'Officer' rather than the user id, because timeline_events has no identity
// column and adding one is a schema change. WHICH officer approved is
// therefore not recoverable from the timeline - the same limitation
// policy/reviewState.js documents for every other officer action in this
// system. It is recorded in the agent-run feed below as a partial mitigation,
// and a durable fix needs a schema change that is out of scope here.
// ---------------------------------------------------------------------------

export const proposalsRouter = Router()

/** The department that entitles this officer to act. Never from a body. */
function ownDepartment(req) {
  const value = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  return value === '' ? null : value
}

function isAdmin(req) {
  return req.user?.role === ROLES.ADMIN
}

/** Officers see their own department; an admin sees everything. */
function scopeFor(req) {
  if (isAdmin(req)) return null
  const own = ownDepartment(req)
  if (own === null) {
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }
  return own
}

/**
 * The projection an officer receives.
 *
 * The drafted text IS included - it is the thing being reviewed, and this
 * router is officer-only. Citizen identity is not added here beyond what the
 * ordinary grievance record already carries for an authorised reader.
 */
function toQueueEntry(grievance) {
  return {
    id: grievance.id,
    title: grievance.title,
    category: grievance.category,
    department: grievance.department,
    priority: grievance.priority,
    status: grievance.status,
    createdAt: grievance.createdAt,
    proposal: grievance.proposal,
  }
}

/** Proposals awaiting an answer. */
proposalsRouter.get('/', (req, res) => {
  const queue = listProposalQueue(scopeFor(req))
  const data = queue.map(toQueueEntry)
  res.json({ data, meta: { count: data.length, scope: isAdmin(req) ? 'all' : ownDepartment(req) } })
})

/** One case's proposal state, whatever it is. */
proposalsRouter.get('/:grievanceId', (req, res) => {
  const grievanceId = clean(req.params.grievanceId, 48)
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Grievance not found.')

  // An officer may only look into their own department. Checked against the
  // STORED department, never against anything the request supplied.
  if (!isAdmin(req)) {
    const own = scopeFor(req)
    if (getGrievanceDepartmentId(grievanceId) !== own) {
      throw new HttpError(403, 'This case belongs to another department.')
    }
  }

  const proposal = getProposalState(grievanceId)
  if (proposal === null) {
    throw new HttpError(404, 'No automated-resolution proposal exists for this case.')
  }
  res.json({ data: { id: grievanceId, proposal } })
})

/**
 * Record an officer's answer. OFFICER ONLY, own department.
 *
 * The guard resolves the department from the DATABASE inside the request, so a
 * body cannot nominate which department it would like to be checked against.
 */
proposalsRouter.post(
  '/:grievanceId/decision',
  requireOfficerForDepartments((req) => {
    const grievanceId = clean(req.params.grievanceId, 48)
    const departmentId = getGrievanceDepartmentId(grievanceId)
    if (departmentId === null) {
      throw new HttpError(404, 'Grievance not found.')
    }
    return [departmentId]
  }),
  (req, res) => {
    const grievanceId = clean(req.params.grievanceId, 48)
    const body = req.body ?? {}

    const decision = clean(body.decision, 16).toUpperCase()
    if (!PROPOSAL_DECISION_VALUES.includes(decision)) {
      throw new HttpError(400, 'Decision must be APPROVED or REJECTED.')
    }

    const state = getProposalState(grievanceId)
    if (state === null || !state.offered) {
      // Either nothing was proposed, or the gate refused and there is no draft
      // to answer. Refusing here keeps the record honest: an officer cannot
      // approve a resolution the policy gate never cleared.
      throw new HttpError(409, 'No proposed resolution is awaiting a decision on this case.')
    }
    if (!state.pending) {
      throw new HttpError(409, 'This proposal has already been decided.')
    }

    const at = new Date().toISOString()
    const verb = decision === PROPOSAL_DECISIONS.APPROVED ? 'judged it fit to send' : 'rejected it'
    const updated = addTimelineEvent(grievanceId, {
      at,
      // The literal the whole system uses for an officer action, because
      // policy/reviewState.js and policy/proposalState.js both key on it.
      actor: 'Officer',
      action: DECISION_ACTIONS[decision],
      // PARTIAL IDENTITY, AND HONEST ABOUT BEING PARTIAL. timeline_events has
      // no identity column, so the authenticated user id is recorded in the
      // note - append-only, and therefore not quietly rewritable - rather than
      // being lost entirely. It is free text, so it is NOT queryable and NOT a
      // substitute for a real `decided_by` column; that needs a schema change
      // which is out of scope here. The department is the one that ENTITLED
      // this person to decide, read from their session, never from the body.
      note: `Officer ${req.user.id} (${ownDepartment(req)}) reviewed the drafted resolution and ${verb}.`,
      type: 'human',
    })
    if (!updated) throw new HttpError(404, 'Grievance not found.')

    res.json({
      data: {
        id: grievanceId,
        decision,
        decidedAt: at,
        proposal: getProposalState(grievanceId),
      },
    })
  },
)
