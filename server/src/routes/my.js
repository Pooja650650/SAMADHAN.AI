import { Router } from 'express'
import { runIntake, runReTriage } from '../agents/pipeline.js'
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
import { PRIORITY_VALUES } from '../constants.js'
import { screenComplaint } from '../policy/complaintScreen.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyUsers, notifyWithPolicy } from '../notifyPolicy.js'
import { questionsFor, recordAnswers } from '../policy/answerIntake.js'
import { serialiseAnswers } from '../policy/answerValidation.js'
import {
  dispatchEmailInBackground,
  emailCitizenStatusChange,
  emailCitizenSubmitted,
  emailOfficersAssigned,
} from '../email/triggers.js'
import { emitUnreadCount } from '../realtime.js'
import {
  addTimelineEvent,
  deleteGrievance,
  findGrievanceByClientSubmissionId,
  getEvidence,
  getGrievance,
  getGrievanceCategoryId,
  getGrievanceDepartmentId,
  listAdminIds,
  listEvidence,
  listGrievances,
  listNotifications,
  listOfficerIdsByDepartment,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotificationCount,
  updateGrievance,
} from '../repository.js'
import { boundFilter, boundedQuery, clean, requireFields } from '../validation.js'

async function requireAcceptableComplaint(fields) {
  const result = await screenComplaint(fields)
  if (result.decision === 'accept') return
  throw new HttpError(400, result.message, { code: result.code })
}

export const myRouter = Router()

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
    status: boundFilter(req.query.status, 40),
    priority: boundFilter(req.query.priority, 20),
    category: boundedQuery(req.query.category, 80),
    q: boundedQuery(req.query.q, 120),
  })
  const data = rows.map(toCitizenGrievance)
  res.json({ data, total: data.length })
})

// GET /api/my/grievances/:id — full citizen-safe detail.
myRouter.get('/grievances/:id', (req, res) => {
  res.json({ data: toCitizenGrievance(ownedGrievance(req)) })
})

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

  if (clientSubmissionId) {
    // THE REPLAY, ANSWERED BEFORE ANY WORK IS DONE. Returning the original
    // means the citizen sees the reference number they already have, and the
    // pipeline does not run a second time.
    const existing = findGrievanceByClientSubmissionId(req.user.id, clientSubmissionId)
    if (existing) {
      return res.status(200).json({ data: toCitizenGrievance(existing), replayed: true })
    }
  }

  const payload = {
    title: clean(body.title, 160),
    description: clean(body.description),
    citizen: req.user.name,
    email: clean(body.email, 160) || req.user.email,
    phone: clean(body.phone, 40) || req.user.phone,
    category: clean(body.category, 60) || 'Infrastructure',
    location: clean(body.location, 200),
    priority: PRIORITY_VALUES.includes(body.priority) ? body.priority : 'medium',
    channel: clean(body.channel, 40) || 'Citizen Portal',
    clientSubmissionId: clientSubmissionId || null,
    answers: answers ?? null,
  }

  // Category, location and a signed-in session do not make a database request
  // into a grievance. The pipeline runs only after this accepts.
  await requireAcceptableComplaint(payload)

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
    dispatchEmailInBackground(
      emailOfficersAssigned(grievance, {
        departmentId: deptId,
        excludeEmail: req.user.email,
      }),
    )
  }

  dispatchEmailInBackground(emailCitizenSubmitted(grievance))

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
  const description = clean(body.description, 4000)
  const location = clean(body.location, 200)
  const titleInput = clean(body.title, 160)

  if (!description || !location) {
    throw new HttpError(400, 'Description and location are required.')
  }
  if (description.length < 10) {
    throw new HttpError(400, 'Please describe the problem in at least 10 characters.')
  }

  await requireAcceptableComplaint({
    title: titleInput,
    description,
    location,
    category: grievance.category,
  })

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
    dispatchEmailInBackground(
      emailOfficersAssigned(updated ?? grievance, {
        departmentId: nextDeptId,
        reason: 'This complaint was routed to your department after the citizen updated the details.',
        excludeEmail: req.user.email,
      }),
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

  dispatchEmailInBackground(
    emailCitizenStatusChange(updated ?? grievance, {
      status: 'open',
      note: reason || 'The citizen requested a review of the resolution.',
      at: now,
      reopened: true,
    }),
  )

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

/** One evidence row this citizen owns, or 404. Never a 403, never a leak. */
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
myRouter.post('/grievances/:id/evidence', async (req, res) => {
  const grievance = ownedGrievance(req)
  const evidence = await receiveEvidence({
    req,
    grievance,
    uploaderId: req.user.id,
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
myRouter.delete('/evidence/:evidenceId', (req, res) => {
  res.json({ data: withdrawEvidence(ownedEvidence(req)) })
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
