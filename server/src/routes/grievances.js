import { Router } from 'express'
import { runIntake, runReTriage } from '../agents/pipeline.js'
import { draftResolution } from '../agents/resolution.js'
import { PRIORITY_VALUES, STATUS_LABELS, STATUS_VALUES } from '../constants.js'
import { screenComplaint } from '../policy/complaintScreen.js'
import { boundFilter, boundedQuery } from '../validation.js'
import { getLookups } from '../data/lookupStore.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyUsers, notifyWithPolicy } from '../notifyPolicy.js'
import {
  dispatchEmailInBackground,
  emailCitizenStatusChange,
  emailCitizenSubmitted,
  emailOfficersAssigned,
} from '../email/triggers.js'
import { traceUrl } from '../observability/langfuse.js'
import { grievanceCompletable, summariseTasks } from '../policy/taskGraph.js'
import {
  addTimelineEvent,
  getAuditRecords,
  getDuplicateSuggestions,
  getGrievance,
  getGrievanceDepartmentId,
  getGrievanceTaskEvents,
  listAdminIds,
  listGrievances,
  listOfficerIdsByDepartment,
  listTasks,
  listReviewQueue,
  recordAgentRun,
  updateGrievance,
} from '../repository.js'

export const grievancesRouter = Router()

const MAX_TEXT = 4000

function clean(value, max = MAX_TEXT) {
  return String(value ?? '').trim().slice(0, max)
}

function requireFields(body, fields) {
  const missing = fields.filter((field) => !clean(body[field]))
  if (missing.length > 0) {
    throw new HttpError(400, `Missing required fields: ${missing.join(', ')}`)
  }
}

// GET /api/grievances — list with optional filters.
grievancesRouter.get('/', (req, res) => {
  const data = listGrievances({
    status: boundFilter(req.query.status, 40),
    priority: boundFilter(req.query.priority, 20),
    category: boundedQuery(req.query.category, 80),
    q: boundedQuery(req.query.q, 120),
  })
  res.json({ data, total: data.length })
})

// GET /api/grievances/review-queue — the "Needs Attention" queue.
//
// MUST BE REGISTERED BEFORE '/:id'. Express matches in registration order and
// '/review-queue' is a single path segment, so a later registration would be
// swallowed by '/:id' and answered with "Grievance not found". The existing
// '/:id/audit' route is safe only because it has two segments; that reasoning
// does not extend to this one. reviewQueueRoute.test.js pins the order.
//
// Admin-only by the existing mount in index.js (requireAuth + requireAdmin).
// No authorization is re-implemented here.
//
// The entry is the ordinary admin grievance projection plus `review`. It adds
// no new data class: every field is already visible to an admin through
// GET /api/grievances, and the review metadata comes from the same safe audit
// projection the audit endpoint already serves. traceId and traceUrl are
// deliberately NOT included - a queue is for triage, not for debugging.
//
// `review.pending` is derived, never stored. See policy/reviewState.js for why
// "the latest audit row wins" would be unsafe. The grievance's own status is
// read and never written, so a case keeps its real open/in-progress/resolved
// state (decision D3) and its reference number.
grievancesRouter.get('/review-queue', (req, res) => {
  const data = listReviewQueue()
  res.json({ data, meta: { count: data.length } })
})

// GET /api/grievances/:id
grievancesRouter.get('/:id', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')
  res.json({ data: grievance })
})

// POST /api/grievances — runs the full intake pipeline.
grievancesRouter.post('/', async (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['title', 'description', 'citizen', 'location'])

  // IDEMPOTENT SUBMISSION IS A CITIZEN-PATH FEATURE, AND THIS REFUSES IT HERE.
  //
  // The uniqueness that makes a retry key safe comes from the partial index on
  // (user_id, client_submission_id). An admin-created grievance has a NULL
  // user_id, and SQLite treats NULLs as DISTINCT - so two identical keys on
  // this path would both be stored and the citizen's guarantee of "one
  // grievance, one reference number" would quietly not hold.
  //
  // Refusing is honest; accepting and silently not deduplicating would not be.
  if (body.clientSubmissionId !== undefined) {
    throw new HttpError(400, 'clientSubmissionId is only accepted on the citizen submission route.', {
      code: 'CLIENT_SUBMISSION_ID_NOT_ALLOWED',
    })
  }

  const payload = {
    title: clean(body.title, 160),
    description: clean(body.description),
    citizen: clean(body.citizen, 120),
    email: clean(body.email, 160) || null,
    phone: clean(body.phone, 40) || null,
    category: clean(body.category, 60) || 'Infrastructure',
    location: clean(body.location, 200),
    priority: PRIORITY_VALUES.includes(body.priority) ? body.priority : 'medium',
    channel: clean(body.channel, 40) || 'Web',
  }

  // Staff may file a short note. A request for secrets is still refused.
  const screened = await screenComplaint(payload, { staffEntry: true })
  if (screened.decision === 'reject') {
    throw new HttpError(400, screened.message, { code: screened.code })
  }

  const grievance = await runIntake(payload)

  notifyUsers(
    listAdminIds(),
    {
      grievanceId: grievance.id,
      title: 'New complaint submitted',
      message: `${grievance.id} (${grievance.category}) was registered and routed to ${grievance.department}.`,
      type: 'submitted',
      createdAt: grievance.createdAt,
    },
    { actor: 'AI_SYSTEM', excludeUserId: req.user?.id ?? null, categoryId: grievance.categoryId ?? null },
  )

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
      { actor: 'AI_SYSTEM', categoryId: grievance.categoryId ?? null },
    )
    dispatchEmailInBackground(emailOfficersAssigned(grievance, { departmentId: deptId }))
  }

  dispatchEmailInBackground(emailCitizenSubmitted(grievance))

  res.status(201).json({ data: grievance })
})

// PATCH /api/grievances/:id/status — change status and add a timeline event.
grievancesRouter.patch('/:id/status', (req, res) => {
  const { status, note } = req.body ?? {}
  if (!STATUS_VALUES.includes(status)) {
    throw new HttpError(400, `Status must be one of: ${STATUS_VALUES.join(', ')}`)
  }

  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const at = new Date().toISOString()
  const updateNote = clean(note, 1000) || 'Updated from the case workspace.'

  // THE GRIEVANCE STAYS OPEN UNTIL ITS REQUIRED TASKS ARE COMPLETE.
  //
  // "The grievance must stay open until all required tasks are complete."
  // (extension 03). Closing a case while a department still owes work would
  // tell a citizen their problem was solved on the strength of one team's
  // view of it - which is precisely what linked tasks exist to prevent.
  //
  // CHECKED HERE because this is the only route that can resolve a case.
  // Optional tasks and cancelled ones do not hold it; see grievanceCompletable.
  // A case with no tasks is unaffected, so every complaint that predates this
  // feature behaves exactly as it always did.
  if (status === 'resolved') {
    const { ok, pending } = grievanceCompletable(listTasks(grievance.id))
    if (!ok) {
      throw new HttpError(409, 'This complaint still has required departmental tasks outstanding.', {
        code: 'TASKS_OUTSTANDING',
        pending,
      })
    }
  }

  updateGrievance(grievance.id, { status, updatedAt: at })
  const updated = addTimelineEvent(grievance.id, {
    at,
    actor: 'Officer',
    action: `Status changed to ${STATUS_LABELS[status]}`,
    note: updateNote,
    type: 'human',
  })

  // Citizen notification only when the case belongs to a registered user.
  //
  // The recipient is the stored owner of the grievance record, resolved
  // server-side and never from a request body, so the provenance is the
  // recipient directory. An officer caused this notification by changing the
  // status through the admin-only route, so the actor is HUMAN_OFFICER.
  if (grievance.userId) {
    notifyWithPolicy(
      {
        userId: grievance.userId,
        grievanceId: grievance.id,
        title: `Complaint ${STATUS_LABELS[status].toLowerCase()}`,
        message: `Your complaint ${grievance.id} is now ${STATUS_LABELS[status]}. ${updateNote}`,
        type: status === 'resolved' ? 'resolved' : 'status',
        createdAt: at,
      },
      {
        actor: 'HUMAN_OFFICER',
        provenance: NOTIFY_PROVENANCE.DIRECTORY,
        categoryId: grievance.categoryId ?? null,
        grievanceId: grievance.id,
      },
    )
  }

  const deptId = getGrievanceDepartmentId(grievance.id)
  if (deptId) {
    notifyUsers(
      listOfficerIdsByDepartment(deptId),
      {
        grievanceId: grievance.id,
        title: `Complaint ${STATUS_LABELS[status].toLowerCase()}`,
        message: `${grievance.id} was marked ${STATUS_LABELS[status]}. ${updateNote}`,
        type: status === 'resolved' ? 'resolved' : 'status',
        createdAt: at,
      },
      { actor: 'HUMAN_OFFICER', excludeUserId: req.user?.id ?? null, categoryId: grievance.categoryId ?? null },
    )
  }

  if (status === 'resolved') {
    notifyUsers(
      listAdminIds(),
      {
        grievanceId: grievance.id,
        title: 'Complaint resolved',
        message: `${grievance.id} has been resolved. ${updateNote}`,
        type: 'resolved',
        createdAt: at,
      },
      { actor: 'HUMAN_OFFICER', excludeUserId: req.user?.id ?? null, categoryId: grievance.categoryId ?? null },
    )
  }

  dispatchEmailInBackground(
    emailCitizenStatusChange(updated ?? grievance, {
      status,
      note: updateNote,
      at,
    }),
  )

  res.json({ data: updated })
})

// POST /api/grievances/:id/notes — internal note.
grievancesRouter.post('/:id/notes', (req, res) => {
  const note = clean(req.body?.note, 2000)
  if (!note) throw new HttpError(400, 'Note text is required')

  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const at = new Date().toISOString()
  updateGrievance(grievance.id, { updatedAt: at })
  const updated = addTimelineEvent(grievance.id, {
    at,
    actor: 'Officer',
    action: 'Internal note added',
    note,
    type: 'human',
  })

  res.status(201).json({ data: updated })
})

// GET /api/grievances/:id/audit - the AI audit trail for one case.
//
// ADMIN ONLY. This router is mounted behind requireAuth + requireAdmin in
// index.js, and no equivalent route exists under /api/my, so a citizen cannot
// reach it.
//
// The response is the existing safe projection from data/auditLog.js. It
// carries no complainant name, e-mail, phone, address or complaint text -
// structurally, because policy/audit.js builds every record from an 18-key
// allowlist that excludes them, and `reasoning` is an internally generated
// template rather than caller text.
//
// Route order is not a hazard: Express matches '/:id' against a single path
// segment, so '/:id/audit' is never shadowed by it. The existing '/:id/status'
// route, registered after '/:id', relies on the same property.
// `traceUrl` is derived HERE, at the HTTP edge, and deliberately NOT inside
// mapAuditRow(). The persistence layer imports only policy/audit.js today, and
// keeping observability out of it preserves that one-way dependency. Deriving
// at read time also means the stored audit row never changes: the append-only
// table, its schema and the write path are untouched, and rotating
// LANGFUSE_BASE_URL or LANGFUSE_PROJECT_ID is reflected immediately instead of
// being frozen into history.
//
// The field is a LOCATION, not proof of delivery. Export is fire-and-forget
// (pipeline.js) with no flush on shutdown, so a URL can legitimately 404 if
// the asynchronous export never reached Langfuse. It is null whenever tracing
// is disabled, the record predates tracing, or the stored id is not a valid
// 32-hex trace id - traceUrl() never invents one.
//
// Records from mapAuditRow are frozen, so this spreads into new objects rather
// than mutating them. Every existing key and type is preserved.
grievancesRouter.get('/:id/audit', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const data = getAuditRecords(grievance.id).map((record) => ({
    ...record,
    traceUrl: traceUrl(record.traceId),
  }))
  res.json({ data })
})

// GET /api/grievances/:id/duplicates — possible duplicates, for an officer to READ.
//
// ADMIN ONLY, by mount. This router sits behind requireAuth + requireAdmin in
// index.js, and no equivalent route exists under /api/my, so a citizen cannot
// reach it. That is the whole of the authorization story: there is no
// per-route check to get wrong, and no citizen projection carries any of this.
//
// READ-ONLY AND INFORMATIONAL. There is no confirm, dismiss, link or merge
// here, and none exists anywhere yet. A row in this response means "the
// detector thought these two complaints might describe the same problem", not
// that anything has been decided. Rule P5 still refuses MERGE_DUPLICATE
// unconditionally, for every actor.
//
// THE PROJECTION IS NARROWER THAN THE STORED ROW. `relevance` is a BM25-derived
// internal ranking artefact: it is unbounded, corpus-dependent and meaningless
// to a reader, so it is deliberately dropped here rather than displayed as if
// it were a score anyone could act on. What remains is two reference numbers,
// a 0-1 similarity, a count of shared words, the official category and a
// timestamp. There is nothing else in the table - no complaint text, no name,
// no e-mail, no telephone number and no location are stored in the first
// place, so none can leak through this route.
grievancesRouter.get('/:id/duplicates', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  let rows
  try {
    rows = getDuplicateSuggestions(grievance.id)
  } catch {
    // A missing table or an unreadable database is an operator problem. The
    // caller is told plainly that the panel is unavailable; the underlying
    // message is NOT forwarded, so SQL text and schema details stay server-side.
    throw new HttpError(503, 'Duplicate suggestions are currently unavailable.')
  }

  const data = rows.map((row) => ({
    id: row.id,
    grievanceId: row.grievanceId,
    candidateId: row.candidateId,
    similarity: row.similarity,
    sharedTerms: row.sharedTerms,
    categoryId: row.categoryId,
    createdAt: row.createdAt,
  }))

  res.json({ data, meta: { count: data.length } })
})

// GET /api/grievances/:id/tasks — the linked departmental tasks, READ-ONLY.
//
// ADMIN ONLY, by the mount in index.js, and deliberately the ONLY task route
// an administrator has. There is no claim, no status change and no transfer
// here, and none exists anywhere for an admin: departmental work belongs to
// the department doing it, and an admin taking ownership would put a name
// against work nobody is going to do.
//
// The response is the same explained board an officer sees - what can start,
// what is waiting and why, what is unassigned or overdue - plus the hand-off
// history for the whole grievance, which is what makes a stalled case legible
// from the admin side without anyone being able to touch it.
grievancesRouter.get('/:id/tasks', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const summary = summariseTasks(listTasks(grievance.id))
  const completable = grievanceCompletable(listTasks(grievance.id))

  res.json({
    data: {
      grievanceId: grievance.id,
      tasks: summary.tasks,
      events: getGrievanceTaskEvents(grievance.id),
      // Named explicitly so the case workspace can explain WHY the resolve
      // button refuses, instead of only showing a 409 when it is pressed.
      canResolve: completable.ok,
      pending: completable.pending,
      cycles: summary.cycles,
    },
    meta: summary.counts,
  })
})

// PATCH /api/grievances/:id/category — admin assigns an official category_id
// for ambiguous or unassessed cases so policy, SLA, routing, and evidence
// release checks can evaluate cleanly against the official Category Master.
grievancesRouter.patch('/:id/category', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const categoryId = clean(req.body?.categoryId, 32)
  if (!categoryId) throw new HttpError(400, 'categoryId is required')

  const lookups = getLookups()
  if (!lookups || lookups.ready !== true) {
    throw new HttpError(
      503,
      'Official category data is not loaded on this server, so a category cannot be assigned.',
    )
  }

  const category = lookups.getCategory(categoryId)
  if (!category) {
    throw new HttpError(400, 'That category does not exist in the official category master.')
  }

  const department = lookups.getDepartment(category.responsible_department_id)
  const departmentId = category.responsible_department_id
  const departmentName =
    department?.department_name ?? category.responsible_department ?? grievance.department
  const previousDeptId = getGrievanceDepartmentId(grievance.id)
  const previousCategoryId = grievance.categoryId ?? null
  const now = new Date().toISOString()

  const slaDays = Number.isFinite(category.sla_days) && category.sla_days > 0
    ? category.sla_days
    : grievance.slaDays
  const slaHours = Number.isFinite(category.sla_days) && category.sla_days > 0
    ? category.sla_days * 24
    : grievance.slaHours
  const dueAt = Number.isFinite(category.sla_days) && category.sla_days > 0
    ? new Date(new Date(grievance.createdAt).getTime() + slaHours * 3_600_000).toISOString()
    : grievance.dueAt

  updateGrievance(grievance.id, {
    category: category.category,
    categoryId: category.category_id,
    subcategory: category.subcategory,
    departmentId,
    department: departmentName,
    slaDays,
    slaHours,
    dueAt,
    policyDecision: 'ALLOW',
    policyReason: 'Assigned manually by administrator',
    updatedAt: now,
  })

  const updated = addTimelineEvent(grievance.id, {
    at: now,
    actor: 'Officer',
    action: 'Official category assigned',
    note: `Administrator assigned ${category.category_id} (${category.category} — ${category.subcategory}) routed to ${departmentName}.`,
    type: 'human',
  })

  if (departmentId && (departmentId !== previousDeptId || !previousCategoryId)) {
    notifyUsers(
      listOfficerIdsByDepartment(departmentId),
      {
        grievanceId: grievance.id,
        title: 'Complaint assessed and assigned',
        message: `${grievance.id} was classified as ${category.category_id} (${category.subcategory}) for your department.`,
        type: 'assigned',
        createdAt: now,
      },
      { actor: 'HUMAN_OFFICER', excludeUserId: req.user?.id ?? null, categoryId: category.category_id },
    )
    dispatchEmailInBackground(
      emailOfficersAssigned(updated ?? grievance, {
        departmentId,
        reason: `An administrator classified this complaint as ${category.category_id} (${category.subcategory}) and assigned it to your department.`,
      }),
    )
  }

  res.json({ data: updated })
})

// POST /api/grievances/:id/triage — ask the agents to re-analyse the case.
grievancesRouter.post('/:id/triage', async (req, res) => {
  const updated = await runReTriage(req.params.id)
  if (!updated) throw new HttpError(404, 'Grievance not found')
  res.json({ data: updated })
})

// POST /api/grievances/:id/resolution-draft — draft a citizen update.
grievancesRouter.post('/:id/resolution-draft', (req, res) => {
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Grievance not found')

  const draft = draftResolution(grievance)
  recordAgentRun({
    agent: 'Resolution Agent',
    grievanceId: grievance.id,
    action: 'drafted',
    detail: 'a citizen update for officer review',
    createdAt: draft.event.at,
  })

  res.json({ data: { grievanceId: grievance.id, draft: draft.text } })
})
