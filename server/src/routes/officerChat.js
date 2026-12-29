import { Router } from 'express'
import { HttpError } from '../errors.js'
import {
  getDuplicateSuggestions,
  getGrievance,
  getGrievanceDepartmentId,
  getProposalState,
  listPendingDuplicateSuggestions,
  listProposalQueue,
} from '../repository.js'
import { converseWithLlm, isLlmEnabled } from '../llm.js'
import {
  buildOfficerSystem,
  fallbackFor,
  toModelMessages,
} from '../agents/conversation.js'
import { assessComplaint, isHostileRequest } from '../policy/complaintScreen.js'
import { clean } from '../validation.js'

export const officerChatRouter = Router()

// ---------------------------------------------------------------------------
// The officer copilot.
//
// WHAT IT IS. A conversation about the cases an officer is already authorised
// to see, with a model that can summarise them, explain a measure, suggest
// steps and draft wording.
//
// WHAT IT IS NOT, AND CANNOT BECOME. There is no write path in this file. No
// status is set, no case is closed, no proposal is approved, nothing is
// reassigned. The copilot produces text; the officer still acts through the
// existing screens, where the existing authorisation applies. That is not a
// policy this module enforces - it is the absence of any code that could do
// otherwise, which is a stronger guarantee than a check.
//
// SCOPE IS TAKEN FROM THE SESSION, NEVER FROM THE REQUEST.
//
// The department comes from req.user.departmentId, which auth.js reads from the
// authenticated session's user record. A body field naming a department is
// ignored, because none is read. Both context queries below are then scoped by
// that value in SQL, so the model is never told about a case the officer could
// not already open.
//
// Mounted behind requireAuth + requireRole('officer') in index.js. An admin is
// deliberately NOT given this surface: the context queries are department-
// scoped by design and an admin has no department, so there is nothing
// coherent to scope them to.
// ---------------------------------------------------------------------------

/** The officer's own department, or a refusal. Never read from the body. */
function ownDepartment(req) {
  const value = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  if (!value) {
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }
  return value
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return []
  return history
    .slice(-10)
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
    .map((item) => ({ role: item.role, text: clean(item.text, 2000) }))
    .filter((item) => item.text)
}

/**
 * What the model is told about.
 *
 * Both reads are the same ones the officer's own screens make, with the same
 * scope argument. Nothing is widened for the copilot's benefit; a failure in
 * either is swallowed, because a copilot that cannot see the queue is still
 * useful and an error here must not become an error for the officer.
 */
function gatherContext(departmentId) {
  const cases = []
  let atRiskCount = null

  try {
    for (const row of listProposalQueue(departmentId)) {
      cases.push({
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        category: row.category,
        summary: 'has a drafted resolution awaiting your approval',
      })
    }
  } catch {
    // Context is best-effort.
  }

  try {
    for (const row of listPendingDuplicateSuggestions(departmentId)) {
      cases.push({
        id: row.grievanceId,
        title: `possible duplicate of ${row.candidateId}`,
        summary: `${Math.round((row.similarity ?? 0) * 100)}% similar wording, awaiting your decision`,
      })
    }
  } catch {
    // Context is best-effort.
  }

  return { cases, insights: atRiskCount === null ? null : { atRiskCount } }
}

// ---------------------------------------------------------------------------
// ONE CASE THE OFFICER HAS OPENED.
//
// WHY A SEPARATE FUNCTION WITH ITS OWN CHECK. The queue context above is
// scoped in SQL, so it cannot return a case outside the department. A case id
// arriving in the request body has no such property: it is a string a client
// chose, and the only thing standing between it and another department's
// complaint is the check below.
//
// THE CHECK IS THE SAME ONE THE PROPOSALS ROUTE MAKES, deliberately - stored
// department against the session's department, with nothing from the request
// on either side of the comparison. routes/proposals.js does exactly this
// before letting an officer read a proposal, and a copilot that answered
// questions about a case the officer cannot open would be a way around it.
//
// NO ADMIN BRANCH. proposals.js exempts an admin because an admin legitimately
// oversees every department; here there is no department to scope a
// conversation to, the router is officer-only, and adding an exemption would
// be adding a path that does not need to exist.
//
// GET /api/grievances/:id is admin-only and stays that way. This reads through
// the repository with its own check rather than borrowing that route.
// ---------------------------------------------------------------------------
function gatherFocus(grievanceId, departmentId) {
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Case not found.')

  // Stored department, read fresh. Not grievance.department, which is a
  // display name, and not anything the caller sent.
  if (getGrievanceDepartmentId(grievanceId) !== departmentId) {
    throw new HttpError(403, 'This case belongs to another department.')
  }

  const focus = {
    id: grievance.id,
    title: grievance.title,
    status: grievance.status,
    priority: grievance.priority,
    category: grievance.category,
    // Trimmed hard. The officer has the full text on screen; what the model
    // needs is enough to answer a question about it, and every character here
    // is prompt-evaluation time the officer waits through.
    description: clean(grievance.description, 600),
  }

  const created = Date.parse(grievance.createdAt ?? '')
  if (Number.isFinite(created)) {
    focus.ageDays = Math.max(0, Math.floor((Date.now() - created) / 86_400_000))
  }

  // Both best-effort: a copilot that cannot see a duplicate flag is still
  // useful, and a read failure here must not become an error for the officer.
  try {
    const [closest] = getDuplicateSuggestions(grievanceId, 1)
    if (closest?.candidateId) focus.duplicateOf = closest.candidateId
  } catch {
    // Context is best-effort.
  }

  try {
    const proposal = getProposalState(grievanceId)
    if (proposal) {
      const state =
        typeof proposal.status === 'string'
          ? proposal.status
          : typeof proposal.state === 'string'
            ? proposal.state
            : null
      const reason = typeof proposal.reason === 'string' ? proposal.reason : null
      if (state || reason) focus.proposalState = [state, reason].filter(Boolean).join(' - ')
      // Policy refuses automated resolution for sensitive categories and
      // records that refusal here, so this is read rather than recomputed.
      if (reason === 'SENSITIVE_CATEGORY') focus.sensitive = true
    }
  } catch {
    // Context is best-effort.
  }

  return focus
}

// GET /api/officer-chat/status
officerChatRouter.get('/status', (req, res) => {
  res.json({
    data: {
      available: isLlmEnabled(),
      departmentId: typeof req.user?.departmentId === 'string' ? req.user.departmentId : null,
    },
  })
})

// POST /api/officer-chat/message
officerChatRouter.post('/message', async (req, res) => {
  const body = req.body ?? {}
  const message = clean(body.message, 2000)
  if (!message) throw new HttpError(400, 'Please type a message.')

  // Refused before any case is loaded, so the request never reaches the model
  // and never rides along with a complaint the officer is allowed to see.
  if (isHostileRequest(message)) {
    const screened = assessComplaint({ description: message })
    return res.json({
      data: {
        reply: screened.message,
        available: isLlmEnabled(),
        departmentId: typeof req.user?.departmentId === 'string' ? req.user.departmentId : null,
        caseId: null,
        source: 'complaint-screen',
      },
    })
  }

  const departmentId = ownDepartment(req)
  const history = normalizeHistory(body.history)

  // THE CASE ID IS AUTHORISED BEFORE THE MODEL IS EVEN CONSIDERED.
  //
  // Not after, and not as part of building the prompt. An unauthorised id must
  // produce a 403 and no model call at all, so there is no path on which
  // another department's complaint text has been assembled into a prompt by
  // the time the refusal happens.
  const grievanceId = clean(body.grievanceId, 48)
  const focus = grievanceId ? gatherFocus(grievanceId.toUpperCase(), departmentId) : null

  if (!isLlmEnabled()) {
    return res.json({
      data: {
        reply: fallbackFor('officer'),
        available: false,
        departmentId,
        caseId: focus?.id ?? null,
        source: 'assistant-unavailable',
      },
    })
  }

  const { cases, insights } = gatherContext(departmentId)

  const turn = await converseWithLlm(
    {
      system: buildOfficerSystem({ departmentId, cases, insights, focus }),
      messages: toModelMessages(history, message),
    },
    // An officer gets more room than a citizen: three short steps is a longer
    // answer than one question. Still well under the module ceiling, because
    // generation on this hardware runs at about six tokens a second and the
    // whole call has twenty seconds.
    { maxTokens: 100 },
  )

  // Disabled, saturated, timed out or unusable all arrive here as null. The
  // officer is told their queues still work, never shown a provider error.
  if (!turn) {
    return res.json({
      data: {
        reply: fallbackFor('officer'),
        available: true,
        departmentId,
        caseId: focus?.id ?? null,
        source: 'assistant-unavailable',
      },
    })
  }

  res.json({
    data: {
      // Prose, deliberately. An officer reads this; there is no envelope to
      // validate because there is no structured action to take.
      reply: turn.text,
      // SAID, NOT HIDDEN. The model stopped at its output ceiling, so this
      // answer is cut short. An officer who cannot tell a finished answer from
      // a clipped one may act on half an explanation.
      truncated: turn.truncated === true,
      available: true,
      departmentId,
      // Which case this answer was grounded in, echoed so the officer can see
      // that the copilot was reading the one they opened.
      caseId: focus?.id ?? null,
      source: 'in-process-model',
    },
  })
})
