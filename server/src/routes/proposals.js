import { Router } from 'express'
import { ROLES, requireOfficerForDepartments } from '../auth.js'
import { STATUS_LABELS } from '../constants.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyUsers, notifyWithPolicy } from '../notifyPolicy.js'
import {
  dispatchEmailInBackground,
  emailCitizenRejected,
  emailCitizenResolved,
} from '../email/triggers.js'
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
  listAdminIds,
  listProposalQueue,
  updateGrievance,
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
// WHAT APPROVING DOES, AND WHO IS ACCOUNTABLE FOR IT (M3-T1).
//
// Approving resolves the case. That is a deliberate change from the first
// version of this router, which recorded a judgement and left the status
// alone, and the reason for the change is worth stating plainly: a system that
// drafts a resolution, has it cleared by policy, has it approved by an
// authorised officer, and then still cannot close the case is not finishing
// the job it started.
//
// IT IS NOT AUTOMATIC CLOSURE, AND THE DISTINCTION IS THE WHOLE POINT.
//
// Nothing here runs without a named, authenticated officer of the owning
// department deciding. The agent proposes; policy filters; a person disposes.
// Every control that stood before this change still stands in front of it:
//
//   P1   a sensitive category is BLOCKED at the gate, and the eligibility
//        check in agents/resolutionProposal.js refuses it BEFORE any complaint
//        text reaches a model, so no draft for a sensitive case exists to
//        approve. The problem statement's rule - sensitive cases must never be
//        auto-closed - is satisfied upstream of this file, not by it.
//   P2   a category the official master forbids automating is BLOCKED.
//   G6   a draft with no measured confidence goes to human review, not here.
//   P4   a confidence below the threshold goes to human review, not here.
//
// Only a proposal the gate returned ALLOW for is ever `offered`, and only an
// `offered` proposal can be answered - see the 409 below.
//
// THE CLOSURE IS WRITTEN THE SAME WAY THE ADMIN PATH WRITES IT.
//
// routes/grievances.js has closed cases since long before this: status write,
// Officer timeline event, then notifyWithPolicy for the citizen. This uses the
// identical sequence rather than inventing a second one, so the review queue,
// the escalation clock, the analytics aggregates and the citizen's own view
// all behave exactly as they already do for a manually resolved case.
//
// `assignedAgent` is set to 'Resolution Agent' because that agent produced the
// text being sent. routes/analytics.js counts exactly that to report
// autoResolved, a figure that was structurally zero until now because nothing
// in the codebase ever wrote the value.
//
// REJECTING CHANGES NO STATUS. A rejected draft leaves the case open and in
// the officer's hands, which is the honest outcome: the agent's suggestion was
// not good enough, and the complaint is still unanswered.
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
  requireOfficerForDepartments(
    (req) => {
      const grievanceId = clean(req.params.grievanceId, 48)
      const departmentId = getGrievanceDepartmentId(grievanceId)
      if (departmentId === null) {
        throw new HttpError(404, 'Grievance not found.')
      }
      return [departmentId]
    },
    // What this route decides. The guard is shared with the duplicate route,
    // which would otherwise refuse an admin here by naming a duplicate.
    { subject: 'resolution proposal' },
  ),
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
    const approved = decision === PROPOSAL_DECISIONS.APPROVED
    const verb = approved ? 'judged it fit to send' : 'rejected it'

    // THE STATUS WRITE, AND ONLY ON AN APPROVAL.
    //
    // Before the timeline event, so that a reader who sees the Officer event
    // is looking at a case whose status already agrees with it. The same order
    // routes/grievances.js uses.
    //
    // `assignedAgent` records WHICH agent produced the text that was sent. It
    // is not a claim that the agent decided anything - the officer did, and
    // the timeline event below carries their id.
    if (approved) {
      updateGrievance(grievanceId, {
        status: 'resolved',
        assignedAgent: 'Resolution Agent',
        updatedAt: at,
      })
    }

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

    // A SECOND EVENT ON APPROVAL, AND THE TWO SAY DIFFERENT THINGS.
    //
    // Found by running the flow for real rather than by reading the code: the
    // citizen's case went to `resolved` and they received the notification,
    // but their complaint page showed no resolution text and no officer entry
    // at all. src/citizen.js admits an officer event into the citizen's view
    // only when its action starts with "Status changed", and derives
    // `resolutionDetails` from that same event - so the decision event above,
    // which is officer-facing and carries an internal user id, is correctly
    // invisible to them and correctly not their answer.
    //
    // Writing the status-change event the admin path already writes fixes it
    // with no change to the citizen projection, and makes an approved case
    // indistinguishable from a manually resolved one everywhere downstream.
    //
    // TWO EVENTS BECAUSE THERE ARE TWO FACTS: who decided, and what the
    // citizen was told. The note here is the APPROVED DRAFT, because that is
    // the department's answer; the officer's id stays on the decision event,
    // which the citizen never sees.
    if (approved) {
      addTimelineEvent(grievanceId, {
        at,
        actor: 'Officer',
        action: `Status changed to ${STATUS_LABELS.resolved}`,
        note: state.proposedText ?? 'The drafted resolution was approved.',
        type: 'human',
      })
    }

    // THE CITIZEN IS TOLD, and told the drafted text itself.
    //
    // The draft was withheld from them while it was only a proposal - the
    // citizen projection in src/citizen.js admits no 'ai' event - and this is
    // the moment it stops being a proposal. An officer has approved it, so it
    // is now the department's answer and the citizen receives it.
    //
    // The recipient is the STORED owner of the grievance, resolved
    // server-side, never from a request body, so the provenance is the
    // recipient directory. notifyWithPolicy writes the audit row for this
    // action with actor HUMAN_OFFICER - the same evidence trail an admin
    // status change already produces, and the reason no new audit vocabulary
    // is needed here.
    if (approved && updated.userId) {
      notifyWithPolicy(
        {
          userId: updated.userId,
          grievanceId,
          title: 'Complaint resolved',
          message: `Your complaint ${grievanceId} has been resolved. ${state.proposedText ?? ''}`.trim(),
          type: 'resolved',
          createdAt: at,
        },
        {
          actor: 'HUMAN_OFFICER',
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          categoryId: updated.categoryId ?? null,
          grievanceId,
        },
      )
    }

    if (approved) {
      notifyUsers(
        listAdminIds(),
        {
          grievanceId,
          title: 'Complaint resolved',
          message: `Officer approved a resolution for ${grievanceId}.`,
          type: 'resolved',
          createdAt: at,
        },
        { actor: 'HUMAN_OFFICER', excludeUserId: req.user?.id ?? null, categoryId: updated.categoryId ?? null },
      )
      dispatchEmailInBackground(
        emailCitizenResolved(updated, {
          resolutionNote: state.proposedText ?? 'The drafted resolution was approved.',
          resolvedAt: at,
        }),
      )
    } else {
      const rejectionReason =
        clean(body.reason, 500) ||
        'The proposed resolution was not approved during departmental review. Your complaint remains open for further action.'
      dispatchEmailInBackground(
        emailCitizenRejected(updated, {
          reason: rejectionReason,
          decidedAt: at,
        }),
      )
    }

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
