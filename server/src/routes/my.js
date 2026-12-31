import { Router } from 'express'
import { runIntake, runReTriage } from '../agents/pipeline.js'
import { escalateOwnership } from '../agents/ownershipEscalation.js'
import { ESCALATION_TRIGGERS } from '../policy/ownershipLadder.js'
import {
  receiveEvidence,
  sendEvidenceFile,
  toPublicEvidence,
  withdrawEvidence,
} from '../evidence/service.js'
import {
  toCitizenGrievance,
  toCitizenSummary,
} from '../citizen.js'
import { toCitizenRouting } from '../issueView.js'
import { PRIORITY_VALUES } from '../constants.js'
import { getLookups } from '../data/lookupStore.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyUsers, notifyWithPolicy } from '../notifyPolicy.js'
import { questionsFor, recordAnswers } from '../policy/answerIntake.js'
import {
  GATE_OUTCOMES,
  assessComplaintSubmission,
} from '../policy/complaintGate.js'
import { serialiseAnswers } from '../policy/answerValidation.js'
import { emitUnreadCount } from '../realtime.js'
import {
  addTimelineEvent,
  deleteGrievance,
  findGrievanceByClientSubmissionId,
  getEvidence,
  getGrievance,
  getGrievanceCategoryId,
  getGrievanceDepartmentId,
  getGrievanceRouting,
  listAdminIds,
  listEvidence,
  listGrievances,
  listIssues,
  listTasks,
  listNotifications,
  listOfficerIdsByDepartment,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotificationCount,
  updateGrievance,
} from '../repository.js'
import { clean, requireFields } from '../validation.js'

export const myRouter = Router()

/**
 * Refuse anything that is not a civic complaint. Returns nothing; throws.
 *
 * ONE HELPER, THREE CALL SITES - create, edit and the admin route's twin in
 * routes/grievances.js. The previous gate lived inline in a single handler,
 * which is exactly why PATCH and the admin route were never covered by it: a
 * rule written once in the middle of one function does not travel.
 *
 * TWO REFUSALS, BOTH 422, BOTH CREATING NOTHING.
 *
 *   INVALID_COMPLAINT_*     - this is positively something else.
 *   COMPLAINT_NEEDS_DETAIL  - it might be a complaint; we cannot tell yet.
 *
 * They are separated because the citizen reading them needs different things:
 * one is told this is the wrong place, the other is asked a question and
 * invited to try again with the words they already have.
 */
function refuseUnlessComplaint({ description, location, title }) {
  const verdict = assessComplaintSubmission({ description, location, title })
  if (verdict.outcome === GATE_OUTCOMES.ACCEPT) return verdict

  const clarifying = verdict.outcome === GATE_OUTCOMES.CLARIFICATION_REQUIRED
  throw new HttpError(422, verdict.message, {
    code: clarifying ? 'COMPLAINT_NEEDS_DETAIL' : `INVALID_COMPLAINT_${verdict.reason}`,
    field: verdict.field,
    // WHICH of the "say a bit more" cases this is, so the browser can ask the
    // right question instead of a generic one. It names no rule, no score and
    // no vocabulary - it is the same thing the English sentence beside it
    // already says, in a form a dictionary can look up.
    ...(clarifying ? { reason: verdict.reason } : {}),
  })
}

function ownedGrievance(req) {
  const grievance = getGrievance(req.params.id)
  // Returning 404 (not 403) avoids revealing that another citizen's ticket exists.
  if (!grievance || grievance.userId !== req.user.id) {
    throw new HttpError(404, 'Complaint not found.')
  }
  return grievance
}

// GET /api/my/summary — counts for the citizen dashboard.
myRouter.get('/summary', (req, res) => {
  const grievances = listGrievances({ userId: req.user.id })
  const count = (status) => grievances.filter((item) => item.status === status).length

  res.json({
    data: {
      total: grievances.length,
      pending: count('open'),
      inProgress: count('in-progress'),
      resolved: count('resolved'),
      // Derived rather than status-based, so an escalation the citizen was
      // notified about is also visible on their dashboard.
      escalated: grievances.filter((item) => item.escalated).length,
      unreadNotifications: unreadNotificationCount(req.user.id),
      recent: grievances.slice(0, 5).map(toCitizenSummary),
    },
  })
})

// GET /api/my/grievances — the signed-in citizen's own complaints.
myRouter.get('/grievances', (req, res) => {
  const rows = listGrievances({
    userId: req.user.id,
    status: req.query.status,
    priority: req.query.priority,
    category: req.query.category,
    q: req.query.q,
  })
  const data = rows.map(toCitizenGrievance)
  res.json({ data, total: data.length })
})

// GET /api/my/grievances/:id — full citizen-safe detail.
//
// `routing` IS A SIBLING OF `data`, NOT A FIELD INSIDE IT, and deliberately
// so: several suites pin the citizen grievance projection's key set exactly,
// and a complaint's shape should not change because a later extension had
// something to add. A client that has never heard of multi-issue routing reads
// `data` and is entirely unaffected.
myRouter.get('/grievances/:id', (req, res) => {
  const grievance = ownedGrievance(req)
  res.json({
    data: toCitizenGrievance(grievance),
    routing: citizenRoutingFor(grievance.id),
  })
})

/**
 * GET /api/my/grievances/:id/issues — the parts of one complaint.
 *
 * ONE COMPLAINT, SEVERAL PARTS, ONE REFERENCE NUMBER. A complaint that
 * mentioned a burst pipe and a broken footpath went to two departments; this
 * is where its owner is told so, and told which part is still waiting for a
 * person to place it.
 *
 * OWNERSHIP IS CHECKED BY ownedGrievance, from the authenticated session. A
 * complaint belonging to someone else is 404, exactly as its detail route is,
 * so this route cannot be used to discover that a reference number exists.
 */
myRouter.get('/grievances/:id/issues', (req, res) => {
  const grievance = ownedGrievance(req)
  res.json({ data: citizenRoutingFor(grievance.id) })
})

/** The citizen-safe routing block for one complaint this caller already owns. */
function citizenRoutingFor(grievanceId) {
  const routing = getGrievanceRouting(grievanceId)
  return toCitizenRouting(
    {
      routingMode: routing?.routingMode ?? 'SINGLE',
      issues: listIssues(grievanceId),
      tasks: listTasks(grievanceId),
    },
    getLookups(),
  )
}

// POST /api/my/grievances — submits through the existing agent intake pipeline.
myRouter.post('/grievances', async (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['title', 'description', 'location'])

  // --- idempotent submission (HackFusion extension 05) --------------------
  //
  // "If the connection drops, keep the submission pending and retry when the
  // device reconnects. A retry must produce only ONE grievance and ONE
  // reference number."
  //
  // OPTIONAL, AND ABSENCE CHANGES NOTHING. A client that sends no key gets
  // exactly the behaviour it always had - a new complaint every time - which
  // is what keeps every existing caller and test unaffected.
  const clientSubmissionId = clean(body.clientSubmissionId, 64)

  // --- answers to the policy's dynamic questions (extension 01) -----------
  //
  // REFUSED HERE ONLY FOR SHAPE AND SIZE, never for content. A malformed or
  // oversized payload is a client defect and is reported plainly; an answer
  // that simply does not fit the active rules is NOT refused, because the
  // brief is explicit that a bad answer is a reason to ask again rather than
  // to lose a citizen's report. Those answers are stored and reported back as
  // questions still owed.
  const answers = body.answers
  if (answers !== undefined) {
    if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) {
      throw new HttpError(400, 'answers must be an object of question id to answer.', {
        code: 'ANSWERS_NOT_AN_OBJECT',
      })
    }
    const sized = serialiseAnswers(answers)
    if (!sized.ok) {
      throw new HttpError(413, sized.message, {
        code: 'ANSWERS_TOO_LARGE',
        bytes: sized.bytes,
        limit: sized.limit,
      })
    }
  }

  // --- is this actually a complaint? ---------------------------------------
  //
  // ENFORCED HERE, BEFORE ANYTHING IS CREATED, and that placement is the
  // point. A grievance takes a reference number, routes to a department,
  // starts an SLA clock and notifies someone. "hi" and "asdfasdf" must do
  // none of that, and a check that ran after creation would leave exactly the
  // orphaned record it was meant to prevent.
  //
  // THE SERVER DECIDES, NOT THE BROWSER. The form checks nothing of this kind;
  // a caller with curl reaches this line and no other.
  //
  // AND IT RUNS BEFORE THE REPLAY LOOKUP, WHICH IS A DELIBERATE REORDERING.
  // The replay used to answer first, so a junk complaint stored before this
  // gate existed would replay as a cheerful 200 with a reference number
  // forever. Validating first means a submission that cannot be registered
  // today cannot be re-confirmed today either, whatever is already on file.
  //
  // THIS IS NOT THE INJECTION SCANNER. A complaint containing "ignore" is a
  // complaint; policy/injectionScan.js warns an officer and never refuses.
  refuseUnlessComplaint({ description: body.description, location: body.location, title: body.title })

  if (clientSubmissionId) {
    // THE REPLAY. Returning the original means the citizen sees the reference
    // number they already have, and the pipeline does not run a second time.
    const existing = findGrievanceByClientSubmissionId(req.user.id, clientSubmissionId)
    if (existing) {
      return res.status(200).json({ data: toCitizenGrievance(existing), replayed: true })
    }
  }

  // --- the category the citizen actually chose -----------------------------
  //
  // THE SERVER CHECKS IT, WHICH IS WHAT MAKES IT TRUSTWORTHY.
  //
  // `category` below is still free text and is still treated as untrusted:
  // the resolver gives it the conservative keyword tier and nothing more.
  // `categoryId` differs in PROVENANCE, not in privilege - the citizen picked
  // it from the list this server rendered from the official master, and the
  // lookup here confirms it is a real, single row before anything downstream
  // is allowed to rely on it. categoryResolver.js asked for exactly such a
  // source and recorded that none existed yet; this is it.
  //
  // WHY IT MATTERS. A broad label such as 'Water Supply' matches THREE rows in
  // the V4 master (C003, C004, C005) with three different required-field sets.
  // The resolver refuses that as AMBIGUOUS - correctly - so the complaint was
  // stored with category_id NULL, the policy had no required fields to ask
  // about, and the dynamic questions never appeared. An exact id is
  // answerable; a broad name is not.
  //
  // OPTIONAL: a client that sends no categoryId gets the behaviour it always
  // had. AN UNKNOWN ID IS REFUSED rather than ignored, because silently
  // dropping it would leave the citizen believing they had chosen something.
  const requestedCategoryId = clean(body.categoryId, 40)
  let verifiedCategoryId = null
  if (requestedCategoryId) {
    const lookups = getLookups()
    if (!lookups || lookups.ready !== true) {
      throw new HttpError(503, 'The official category list is not loaded on this server.', {
        code: 'CATEGORY_MASTER_UNAVAILABLE',
      })
    }
    let row = null
    try {
      row = lookups.getCategory(requestedCategoryId)
    } catch {
      row = null
    }
    if (!row || typeof row.category_id !== 'string') {
      throw new HttpError(400, 'That category is not in the official category list.', {
        code: 'UNKNOWN_CATEGORY_ID',
      })
    }
    verifiedCategoryId = row.category_id
  }

  const payload = {
    title: clean(body.title, 160),
    description: clean(body.description),
    citizen: req.user.name,
    // Checked above against the official master. Never copied from the body.
    verifiedCategoryId,
    email: clean(body.email, 160) || req.user.email,
    phone: clean(body.phone, 40) || req.user.phone,
    category: clean(body.category, 60) || 'Infrastructure',
    location: clean(body.location, 200),
    priority: PRIORITY_VALUES.includes(body.priority) ? body.priority : 'medium',
    channel: clean(body.channel, 40) || 'Citizen Portal',
    clientSubmissionId: clientSubmissionId || null,
    answers: answers ?? null,
  }

  let grievance
  try {
    grievance = await runIntake(payload, { userId: req.user.id })
  } catch (error) {
    // THE RACE, AND WHY THE READ ABOVE IS NOT ENOUGH. Two retries can arrive
    // close enough together that both find nothing. One wins; the other is
    // refused by the partial unique index. That refusal is not a failure - it
    // is proof the first one succeeded - so the original is returned.
    const raced =
      clientSubmissionId &&
      findGrievanceByClientSubmissionId(req.user.id, clientSubmissionId)
    if (raced) {
      return res.status(200).json({ data: toCitizenGrievance(raced), replayed: true })
    }
    throw error
  }

  // The recipient is the authenticated caller, so the provenance is the
  // session. The actor is the pipeline: the citizen asked for a grievance, not
  // for a notification, and the system issues the acknowledgement itself.
  notifyWithPolicy(
    {
      userId: req.user.id,
      grievanceId: grievance.id,
      title: 'Complaint registered',
      message: `Your complaint ${grievance.id} has been registered and routed to ${grievance.department}.`,
      type: 'submitted',
      createdAt: grievance.createdAt,
    },
    {
      actor: 'AI_SYSTEM',
      provenance: NOTIFY_PROVENANCE.SESSION,
      categoryId: grievance.categoryId ?? null,
      grievanceId: grievance.id,
    },
  )

  // Notify administrators of the new submission in real time.
  notifyUsers(
    listAdminIds(),
    {
      grievanceId: grievance.id,
      title: 'New complaint submitted',
      message: `${grievance.id} (${grievance.category}) was submitted and routed to ${grievance.department}.`,
      type: 'submitted',
      createdAt: grievance.createdAt,
    },
    { actor: 'AI_SYSTEM', excludeUserId: req.user.id, categoryId: grievance.categoryId ?? null },
  )

  // Notify officers assigned to the routed department.
  const deptId = getGrievanceDepartmentId(grievance.id)
  if (deptId) {
    notifyUsers(
      listOfficerIdsByDepartment(deptId),
      {
        grievanceId: grievance.id,
        title: 'New complaint assigned',
        message: `${grievance.id} (${grievance.category}) has been assigned to your department.`,
        type: 'assigned',
        createdAt: grievance.createdAt,
      },
      { actor: 'AI_SYSTEM', excludeUserId: req.user.id, categoryId: grievance.categoryId ?? null },
    )
  }

  // WHAT WE STILL NEED FROM YOU, ANSWERED IN THE SAME BREATH AS "received".
  //
  // A SIBLING OF `data`, NOT A FIELD INSIDE IT. The citizen grievance
  // projection's key set is pinned by several suites and is deliberately free
  // of policy internals; questions are a separate concern with a separate
  // shape, and keeping them beside the grievance rather than inside it means
  // the projection stays exactly what those tests describe.
  //
  // Only the questions still OWED appear - "ask only for missing details".
  res.status(201).json({
    data: toCitizenGrievance(grievance),
    questions: pendingFor(grievance.id),
  })
})

/**
 * The questions one of this citizen's complaints still owes, if any.
 *
 * Never throws: a case whose question list cannot be built is reported as
 * owing nothing rather than failing the request it is attached to.
 */
function pendingFor(grievanceId) {
  try {
    return questionsFor(grievanceId, getGrievanceCategoryId(grievanceId)).pending
  } catch {
    return []
  }
}

// GET /api/my/grievances/:id/questions — what this complaint still needs.
//
// SEPARATE FROM THE GRIEVANCE READ, on purpose. It is recomputed against
// whatever policy is active at the moment of the call, so a citizen who comes
// back after an update is told what the NEW rules ask for - which is the
// "live" half of a live schema change. It writes nothing: refreshing a page
// must not append to a complaint's permanent answer history.
myRouter.get('/grievances/:id/questions', (req, res) => {
  const grievance = ownedGrievance(req)
  const state = questionsFor(grievance.id, getGrievanceCategoryId(grievance.id))
  res.json({
    data: {
      grievanceId: grievance.id,
      policyVersion: state.policyVersion,
      pending: state.pending,
      answered: state.answered,
      satisfied: state.satisfied,
    },
  })
})

// POST /api/my/grievances/:id/answers — supply the missing details.
//
// MERGES, NEVER REPLACES. Answers given earlier stay; this supplies the ones
// it supplies. When a field is answered again the previous value is not lost
// either - the append-only history row written in the same transaction keeps
// it, so "preserve the original answers" holds even through a correction.
//
// AN ANSWER THAT STILL DOES NOT FIT IS ACCEPTED AND STORED, and comes back in
// `questions` as something to try again. Refusing it would throw away what a
// citizen took the trouble to tell us.
myRouter.post('/grievances/:id/answers', (req, res) => {
  const grievance = ownedGrievance(req)
  const answers = req.body?.answers

  if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) {
    throw new HttpError(400, 'answers must be an object of question id to answer.', {
      code: 'ANSWERS_NOT_AN_OBJECT',
    })
  }

  const result = recordAnswers(grievance.id, getGrievanceCategoryId(grievance.id), answers, {
    source: 'FOLLOW_UP',
    at: new Date().toISOString(),
  })

  if (!result.ok) {
    throw new HttpError(result.reason === 'TOO_LARGE' ? 413 : 400, result.message, {
      code: `ANSWERS_${result.reason}`,
      ...(result.bytes ? { bytes: result.bytes, limit: result.limit } : {}),
    })
  }

  res.json({
    data: {
      grievanceId: grievance.id,
      policyVersion: result.policyVersion,
      pending: result.pending,
      satisfied: result.validation.satisfied,
    },
  })
})

// PATCH /api/my/grievances/:id — edit the citizen's own still-open complaint.
myRouter.patch('/grievances/:id', async (req, res) => {
  const grievance = ownedGrievance(req)
  if (grievance.status !== 'open') {
    throw new HttpError(400, 'Only open complaints can be edited.')
  }

  const body = req.body ?? {}
  const titleInput = clean(body.title, 160)

  // THE MERGED COMPLAINT IS WHAT GETS VALIDATED, NOT THE FIELD THAT ARRIVED.
  //
  // A PATCH may carry one field or both. Checking only what was sent would
  // mean a citizen could send `{location: 'Ward 7'}` and have the gate look
  // at a description it never saw - or, worse, have an omitted field read as
  // empty and a perfectly good complaint refused for being blank.
  //
  // So the stored values fill the gaps first and the RESULT is judged. What
  // the complaint will actually say after this edit is the only thing worth
  // judging.
  const description =
    body.description === undefined ? grievance.description : clean(body.description, 4000)
  const location = body.location === undefined ? grievance.location : clean(body.location, 200)

  if (!description || !location) {
    throw new HttpError(400, 'Description and location are required.')
  }

  // THE SAME GATE AS CREATION, AND THAT IS THE POINT OF IT BEING HERE.
  //
  // Until now this route checked that the description was ten characters
  // long and nothing else, so a citizen could register a real complaint and
  // then rewrite it to "hahahahahahahaha" - which is the same junk the
  // creation gate exists to keep out, arriving by a different door. An edit
  // that would not have been accepted as a submission is not accepted as an
  // edit either.
  refuseUnlessComplaint({ description, location, title: titleInput })

  const title =
    titleInput || (description.length > 100 ? `${description.slice(0, 97).trimEnd()}...` : description)
  const now = new Date().toISOString()

  updateGrievance(grievance.id, {
    title,
    description,
    location,
    updatedAt: now,
  })

  addTimelineEvent(grievance.id, {
    at: now,
    actor: 'Citizen',
    action: 'Complaint updated by citizen',
    note: 'The citizen edited the complaint details.',
    type: 'citizen',
  })

  const previousDeptId = getGrievanceDepartmentId(grievance.id)

  // Re-run policy assessment on the edited complaint so category/department
  // and evidence release checks reflect the updated wording.
  const updated = (await runReTriage(grievance.id)) ?? getGrievance(grievance.id)

  const nextDeptId = getGrievanceDepartmentId(grievance.id)
  if (nextDeptId && nextDeptId !== previousDeptId) {
    notifyUsers(
      listOfficerIdsByDepartment(nextDeptId),
      {
        grievanceId: grievance.id,
        title: 'Complaint assigned',
        message: `${grievance.id} (${updated?.category ?? grievance.category}) has been assigned to your department after an update.`,
        type: 'assigned',
        createdAt: now,
      },
      { actor: 'AI_SYSTEM', excludeUserId: req.user.id, categoryId: updated?.categoryId ?? null },
    )
  }

  res.json({ data: toCitizenGrievance(updated) })
})

// DELETE /api/my/grievances/:id — delete a citizen's own still-open complaint.
myRouter.delete('/grievances/:id', (req, res) => {
  const grievance = ownedGrievance(req)
  if (grievance.status !== 'open') {
    throw new HttpError(400, 'Only open complaints can be deleted.')
  }

  const deleted = deleteGrievance(grievance.id)
  if (!deleted) {
    throw new HttpError(404, 'Complaint not found.')
  }

  res.json({ data: { id: grievance.id, deleted: true } })
})

// POST /api/my/grievances/:id/reopen — appeal a resolved complaint.
myRouter.post('/grievances/:id/reopen', (req, res) => {
  const grievance = ownedGrievance(req)
  if (grievance.status !== 'resolved') {
    throw new HttpError(400, 'Only resolved complaints can be reopened.')
  }

  const reason = clean(req.body?.reason, 1000)
  const now = new Date().toISOString()
  updateGrievance(grievance.id, { status: 'open', updatedAt: now })

  const updated = addTimelineEvent(grievance.id, {
    at: now,
    actor: 'Citizen',
    action: 'Case reopened by citizen',
    note: reason || 'The citizen requested a review of the resolution.',
    type: 'human',
  })

  // Same shape: authenticated caller, system-issued acknowledgement.
  notifyWithPolicy(
    {
      userId: req.user.id,
      grievanceId: grievance.id,
      title: 'Complaint reopened',
      message: `Your complaint ${grievance.id} has been reopened for review.`,
      type: 'reopened',
      createdAt: now,
    },
    {
      actor: 'AI_SYSTEM',
      provenance: NOTIFY_PROVENANCE.SESSION,
      categoryId: grievance.categoryId ?? null,
      grievanceId: grievance.id,
    },
  )

  // EXTENSION 07: A DISPUTE MOVES THE CASE UP ONE LEVEL.
  //
  // Ordered after the reopen above for a reason the ladder depends on: it
  // refuses to escalate a case in a terminal status, and this case was
  // 'resolved' until the updateGrievance call three statements ago. Asking
  // earlier would read the stale status and decline every dispute.
  //
  // NEVER FATAL TO THE REOPEN. The citizen's appeal is recorded and their
  // complaint is open again whatever the ladder does; an escalation that
  // could not be applied must not turn a successful reopen into a 500.
  //
  // THE GRIEVANCE IS HANDED OVER, NOT LOOKED UP AGAIN. `updated` is the row
  // addTimelineEvent returned a moment ago, with its timeline attached and
  // the reopen already applied, which is exactly what the ladder needs to
  // read.
  try {
    escalateOwnership(
      { grievanceId: grievance.id, grievance: updated, trigger: ESCALATION_TRIGGERS.DISPUTE },
      { lookups: getLookups() },
      { now },
    )
  } catch (error) {
    console.warn(`[ladder] dispute escalation skipped: ${error.message}`)
  }

  // `updated` is returned deliberately, and NOT re-read after the escalation.
  //
  // An earlier version re-read the grievance here, with a comment claiming the
  // response then carried the ladder event. It never could: the ladder writes
  // an event with actor AI_SYSTEM and type 'system', and the citizen
  // projection admits an event only if its type is 'citizen', or its actor is
  // 'Citizen', or its actor is 'Officer' with a status change - see
  // citizen.js:isPublicTimelineEvent. The extra read could not change a single
  // byte of this response.
  //
  // That filtering is correct and is left alone: who inside the department now
  // answers for a case is not the citizen's business, and telling them would
  // invite them to chase a named officer. What the citizen is owed is that
  // their complaint is open again, which `updated` already says.
  res.json({ data: toCitizenGrievance(updated) })
})

// ---------------------------------------------------------------------------
// CITIZEN-ATTACHED EVIDENCE.
//
// Mounted inside the EXISTING /api/my router, which index.js already guards
// with requireAuth + requireRole('citizen'). No new mount, no new role and no
// widened scope: an officer or an admin reaching any path here is refused by
// that mount before these handlers are entered.
//
// OWNERSHIP IS RE-ESTABLISHED ON EVERY REQUEST, from the database, through the
// same ownedGrievance() the rest of this file uses - which answers 404 rather
// than 403 so a citizen cannot learn that another citizen's ticket exists.
// An evidence id is looked up and then checked against its OWN complaint's
// owner, so knowing an id is never enough: that is the IDOR guard.
//
// NOTHING RETURNS A URL TO A FILE. The bytes come back only from the streaming
// route below, which performs the same ownership check again.
// ---------------------------------------------------------------------------

/** One evidence row on a complaint this citizen owns, or 404. Never a leak. */
function ownedEvidence(req) {
  const row = getEvidence(req.params.evidenceId)
  // The complaint behind the row is what carries ownership. Reading it through
  // ownedGrievance keeps that rule in exactly one place.
  if (!row) throw new HttpError(404, 'That photo is not available.')
  const grievance = getGrievance(row.grievance_id)
  if (!grievance || grievance.userId !== req.user.id) {
    throw new HttpError(404, 'That photo is not available.')
  }
  return row
}

/**
 * One evidence row this citizen may WITHDRAW, which is a narrower thing.
 *
 * WHY THIS IS NOT ownedEvidence, AND WHY THE DIFFERENCE ONLY APPEARED NOW.
 *
 * Until departments could attach photographs, every row on a citizen's
 * complaint had been uploaded by that same citizen, so "the complaint is
 * yours" and "the photograph is yours" were the same sentence and one check
 * did both jobs. Extension 04 gave officers an upload route for the "after"
 * photograph - the department's record that the work was done - and the two
 * sentences stopped meaning the same thing.
 *
 * LEFT AS IT WAS, A CITIZEN COULD WITHDRAW THE DEPARTMENT'S PROOF OF REPAIR.
 * The row would be marked withdrawn, field verification excludes withdrawn
 * rows from the comparison, and the finding would fall back to UNCERTAIN with
 * the after photograph "missing". The subject of a verification would have
 * been able to delete the half of it they did not write.
 *
 * SO WITHDRAWAL IS CHECKED AGAINST THE UPLOADER, from the stored row. The
 * citizen keeps every bit of control over their OWN photographs, which is what
 * the withdraw route was built for.
 *
 * A 403 HERE, NOT THE 404 THIS MODULE USES EVERYWHERE ELSE - deliberately.
 * The 404 doctrine exists so a citizen cannot discover that someone else's
 * ticket or photograph exists. It does not apply here: this photograph is on
 * their own complaint and is already listed to them, so pretending it does not
 * exist would be a lie they can see through, about a thing they are entitled
 * to know about. The sentence names NO officer, NO account and NO department -
 * only the fact that the department attached it and the department withdraws
 * it.
 */
function withdrawableEvidence(req) {
  const row = ownedEvidence(req)
  if (row.uploader_id !== req.user.id) {
    throw new HttpError(
      403,
      'This photograph was attached by the department handling your complaint, so only they can withdraw it. Your own photographs are unaffected.',
      { code: 'NOT_YOUR_UPLOAD' },
    )
  }
  return row
}

// POST /api/my/grievances/:id/evidence - attach one photo.
//
// THE BODY IS THE IMAGE ITSELF, as a raw stream, with Content-Type naming the
// format. There is no multipart parser and no base64 envelope: the first would
// be a new dependency, and the second would inflate every upload by a third
// and push it through the 1 MB JSON limit. express.json ignores an image
// Content-Type, so the stream arrives here untouched.
//
// Metadata travels in the query string and is validated BEFORE any byte is
// read. All of it is optional; a complaint with no photo and no location is
// still a complete complaint.
//
// WHICH ROLES A CITIZEN MAY DECLARE, AND WHY "after" IS NOT ONE OF THEM.
//
// A citizen is reporting a problem, so their photographs are the complaint
// itself or the state of things beforehand. The "after" picture is the claim
// that a repair was carried out, and that claim belongs to whoever carried it
// out - a department, accountable for it. Letting a citizen attach one would
// let the subject of a verification supply both sides of the comparison.
//
// A CITIZEN STILL CANNOT BE REFUSED FOR LEAVING IT OUT. `role` is optional and
// absent means NULL, exactly as every photograph uploaded before today.
const CITIZEN_ROLES = Object.freeze(['complaint', 'before'])

myRouter.post('/grievances/:id/evidence', async (req, res) => {
  const grievance = ownedGrievance(req)
  const evidence = await receiveEvidence({
    req,
    grievance,
    uploaderId: req.user.id,
    allowedRoles: CITIZEN_ROLES,
    actor: 'Citizen',
    // No verifyTaskId: a citizen cannot attach a photograph to a repair task.
    // Supplying one is refused rather than silently dropped.
  })
  res.status(201).json({ data: evidence })
})

// GET /api/my/grievances/:id/evidence - what this citizen attached.
myRouter.get('/grievances/:id/evidence', (req, res) => {
  const grievance = ownedGrievance(req)
  const data = listEvidence(grievance.id).map(toPublicEvidence)
  res.json({ data, meta: { count: data.length } })
})

// GET /api/my/evidence/:evidenceId/file - the bytes, streamed.
myRouter.get('/evidence/:evidenceId/file', async (req, res) => {
  await sendEvidenceFile(res, ownedEvidence(req))
})

// DELETE /api/my/evidence/:evidenceId - withdraw.
//
// A STATUS CHANGE, NOT A DELETION. The row survives so the fact that something
// was attached stays legible, the complaint is untouched, and the file is left
// on disk: erasing bytes is a retention decision nobody has taken yet, and an
// irreversible one taken by accident here could not be undone.
//
// AND ONLY THE CITIZEN'S OWN PHOTOGRAPHS. A departmental "after" photograph
// sits on this complaint and is shown to the citizen, but withdrawing it is
// not theirs to do - see withdrawableEvidence above.
myRouter.delete('/evidence/:evidenceId', (req, res) => {
  res.json({ data: withdrawEvidence(withdrawableEvidence(req)) })
})

// GET /api/my/notifications
myRouter.get('/notifications', (req, res) => {
  res.json({
    data: {
      items: listNotifications(req.user.id, 100),
      unread: unreadNotificationCount(req.user.id),
    },
  })
})

// PATCH /api/my/notifications/:id/read
myRouter.patch('/notifications/:id/read', (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid notification id.')

  const changed = markNotificationRead(req.user.id, id, new Date().toISOString())
  if (!changed) {
    // Already-read notifications are not an error; only unknown ids are.
    const exists = listNotifications(req.user.id, 100).some((item) => item.id === id)
    if (!exists) throw new HttpError(404, 'Notification not found.')
  }

  const unread = unreadNotificationCount(req.user.id)
  emitUnreadCount(req.user.id, unread)
  res.json({ data: { unread } })
})

// POST /api/my/notifications/read-all
myRouter.post('/notifications/read-all', (req, res) => {
  const changed = markAllNotificationsRead(req.user.id, new Date().toISOString())
  emitUnreadCount(req.user.id, 0)
  res.json({ data: { changed, unread: 0 } })
})
