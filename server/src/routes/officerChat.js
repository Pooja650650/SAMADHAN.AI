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
import {
  KNOWLEDGE_TIERS,
  retrieveKnowledge,
  screenRetrievedEvidence,
  toEvidenceBlock,
} from '../data/rag.js'
import { clean } from '../validation.js'
import { UNTRUSTED_SOURCES, scanAll } from '../policy/injectionScan.js'

export const officerChatRouter = Router()

/**
 * The sentence the officer is shown when retrieved case text was flagged.
 *
 * Fixed wording, never the matched phrase: quoting it would put an injected
 * instruction on a second screen and tempt somebody to read it as one.
 */
const SECURITY_NOTICE =
  'Text on this case matched patterns used to issue instructions. It was passed to the assistant as data only and no instruction in it was followed. The complaint itself may be entirely genuine.'

/**
 * Screen the retrieved complaint text that is about to enter a prompt.
 *
 * Returns the raw scan, which the prompt builder reads for its reason codes.
 * `screenContext` below turns the same scan into what the officer is told.
 */
function screenRetrieved({ cases = [], focus = null }) {
  return scanAll([
    ...cases.map((item) => ({
      text: [item.title, item.summary].filter(Boolean).join(' \n '),
      source: UNTRUSTED_SOURCES.RETRIEVED_RECORD,
      ref: item.id,
    })),
    ...(focus
      ? [
          {
            text: [focus.title, focus.description].filter(Boolean).join(' \n '),
            source: UNTRUSTED_SOURCES.RETRIEVED_RECORD,
            ref: focus.id,
          },
        ]
      : []),
  ])
}

/**
 * THE OFFICER IS TOLD, IN CODES, NEVER IN THE TEXT ITSELF.
 *
 * The codes say what kind of pattern matched and `refs` say which case to look
 * at - everything a person needs to go and read it in the one place it
 * belongs, the complaint record itself.
 *
 * ONE SHAPE ON EVERY BRANCH. `{ flagged: false }` is returned rather than
 * nothing, so a screen never has to tell "not flagged" apart from "this
 * response predates the field".
 */
function screenContext(context, scan = null) {
  const untrusted = scan ?? screenRetrieved(context)
  if (!untrusted.flagged) return { flagged: false }
  return {
    flagged: true,
    signals: untrusted.signals,
    refs: untrusted.findings.map((finding) => finding.ref).filter(Boolean),
    notice: SECURITY_NOTICE,
  }
}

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
        // CONSISTENT WHETHER OR NOT A MODEL ANSWERED.
        //
        // This field used to appear only when the copilot actually replied, so
        // an officer on a server with no model configured - which is the
        // normal state of this deployment - never saw it at all.
        //
        // ONLY WHAT IS SAFELY AVAILABLE HERE. The department queue has not
        // been read on this branch and deliberately is not read just to
        // populate a warning, so this screens the opened case alone. The
        // dedicated /security-review endpoint remains the authoritative
        // per-case answer and is unaffected by whether a model is running.
        security: screenContext({ cases: [], focus }),
        source: 'assistant-unavailable',
      },
    })
  }

  const { cases, insights } = gatherContext(departmentId)

  // ---------------------------------------------------------------------
  // INDIRECT INJECTION SCREENING (extension 02).
  //
  // The officer typed one message. Everything else about to enter the prompt
  // - every queued case title, every summary, the opened case's reported
  // description - was WRITTEN BY MEMBERS OF THE PUBLIC and read back out of
  // the database. If an injection reaches this model, that is the way in.
  //
  // WHAT THIS DOES AND DOES NOT DO. It reports reason codes to the prompt
  // builder so the model is told the block has instruction-shaped text in it,
  // and it reports the same to the officer so the warning is not invisible.
  // IT CHANGES NO CASE, HIDES NO COMPLAINT AND REFUSES NOTHING: a complaint
  // containing the word "ignore" is usually a person who has been ignored.
  //
  // A FLAG IS NEVER A PERMISSION, IN EITHER DIRECTION. Nothing read here
  // widens or narrows what this officer may see - gatherContext and
  // gatherFocus already settled that from the session, before any text was
  // looked at.
  //
  // THE OFFICER'S OWN MESSAGE IS NOT SCREENED HERE, DELIBERATELY. They are an
  // authenticated member of staff typing into their own session; their words
  // are a user turn, which the provider already keeps apart from the system
  // prompt. Screening it would mean telling an officer that THEIR CASE
  // contains suspicious text when what they actually did was type a question.
  const untrusted = screenRetrieved({ cases, focus })

  // ---------------------------------------------------------------------
  // OFFICIAL KNOWLEDGE, RETRIEVED BEFORE THE MODEL IS ASKED.
  //
  // WHY THIS IS HERE AT ALL. An officer asking "how long do we have for a
  // water complaint?" will act on the answer. Without retrieval the model
  // answered from memory, in an official register, with no source - which is
  // the most dangerous shape a wrong answer can take in a government tool.
  //
  // SCOPED BY THE SESSION'S DEPARTMENT, NEVER BY THE REQUEST. `departmentId`
  // came from ownDepartment(req) at the top of this handler, which reads the
  // authenticated session. Tier B retrieval REFUSES to run without one
  // (rag.js reports DEPARTMENT_REQUIRED), so a missing department degrades to
  // no evidence rather than to everyone's evidence.
  //
  // IT NEVER THROWS. retrieveKnowledge reports a retrieval problem in its
  // result, so a missing index or an unreachable embedding provider costs the
  // officer a grounded answer and nothing else - the copilot still replies.
  //
  // THE QUERY IS THE OFFICER'S OWN TYPED MESSAGE. Not the complaint text: the
  // officer's question is what they want answered, and sending a citizen's
  // description to the retriever would search for the problem rather than for
  // the rule.
  let evidence = null
  try {
    evidence = await retrieveKnowledge({
      tier: KNOWLEDGE_TIERS.OFFICER,
      query: message,
      departmentId,
    })
  } catch {
    // A programming fault, not a retrieval miss. The copilot continues
    // ungrounded rather than failing the officer's request.
    evidence = null
  }

  // Screened exactly like the queue is: a knowledge document is text this
  // prompt did not write. Reason codes reach the prompt; the matched phrase
  // never does.
  const evidenceUntrusted = evidence ? screenRetrievedEvidence(evidence) : null
  const evidenceBlock = evidence ? toEvidenceBlock(evidence) : ''

  const turn = await converseWithLlm(
    {
      system: buildOfficerSystem({
        departmentId,
        cases,
        insights,
        focus,
        untrusted,
        evidence: evidenceBlock,
        evidenceUntrusted,
        // Searched-and-found-nothing is a different fact from never having
        // searched, and the prompt says so differently.
        evidenceSearched: Boolean(evidence),
      }),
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
        // The queue and the opened case were both screened before the model
        // was called, so a provider failure costs the officer nothing here.
        security: screenContext({ cases, focus }, untrusted),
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
      // Codes and case references, never the matched sentence - see
      // screenContext. The same shape as both unavailable branches.
      security: screenContext({ cases, focus }, untrusted),
      // WHETHER THIS ANSWER HAD ANYTHING TO STAND ON.
      //
      // `grounded: false` is not a failure and must not read as one - it
      // means the copilot answered from the case and the queue alone. An
      // officer deciding whether to rely on a stated rule needs to be able to
      // tell those two apart, and nothing else on this response says it.
      //
      // THE CITATIONS THE RETRIEVAL ITSELF BUILT, not a list assembled here.
      //
      // retrieveKnowledge projects them through rag.js's officer allowlist -
      // chunk, document, ordinal, title, source file, version - and NEVER the
      // chunk text. Building them here from the results instead would mean a
      // second projection that could drift from the audited one.
      //
      // NOT toCitizenCitations(): that refuses Tier B outright and would
      // always return empty for an officer, which would have looked like
      // "no sources" on every single grounded answer.
      knowledge: evidence?.citations ?? [],
      grounded: Boolean(evidenceBlock),
      source: 'in-process-model',
    },
  })
})
