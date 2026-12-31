import { Router } from 'express'
import {
  addTimelineEvent,
  countGrievancesMatching,
  getEvidence,
  getGrievance,
  getGrievanceDepartmentId,
  getTask,
  listAdminIds,
  listEvidence,
  listGrievances,
  updateGrievance,
} from '../repository.js'
import { receiveEvidence, sendEvidenceFile, toPublicEvidence } from '../evidence/service.js'
import { HttpError } from '../errors.js'
import { PRIORITY_VALUES, STATUS_LABELS, STATUS_VALUES } from '../constants.js'
import { NOTIFY_PROVENANCE, notifyUsers, notifyWithPolicy } from '../notifyPolicy.js'
import { evidenceRelease } from '../policy/evidenceRelease.js'
import {
  DECISION_ACTIONS,
  INTAKE_DECISIONS,
  INTAKE_DECISION_VALUES,
  MAX_RETURN_REASON,
  MIN_RETURN_REASON,
  OFFICER_ACTOR,
  deriveIntakeDecision,
} from '../policy/intakeDecision.js'
import { currentLevel, ladderDeadline, ladderMoves } from '../policy/ownershipLadder.js'
import { securityReviewFor } from '../policy/securityEvents.js'
import { clean } from '../validation.js'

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
 * THE GATE ITSELF NOW LIVES IN policy/evidenceRelease.js.
 *
 * It was defined here, beside the one endpoint that used it. Field
 * verification (extension 04) added a second surface reading the same
 * photographs as metadata, and a pre-commit review found that surface
 * answering for cases this one refuses. Rather than copy the rule - two gates
 * that agree on the day they are written and drift afterwards - it was moved
 * to policy/, where both routers import the same function.
 *
 * `EVIDENCE_WITHHELD` is re-exported so this module's public surface is
 * unchanged for anything that already reads it from here.
 */
export { EVIDENCE_WITHHELD } from '../policy/evidenceRelease.js'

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

// ---------------------------------------------------------------------------
// GET /api/my-department/grievances/:id/security-review
//
// WHETHER A SECURITY CHECK FIRED ON THIS COMPLAINT (extension 02).
//
// WHY AN OFFICER IS TOLD AT ALL. The injection scan at intake deliberately
// changes nothing about the case: the complaint is stored verbatim, routed
// normally and answered normally, because a report containing an instruction
// is usually a person in a hurry who copied something, and occasionally a
// person testing the system - and neither is a reason to lose their water
// complaint. But the officer who will act on it should know that the text they
// are reading matched patterns used to issue instructions, so they read it
// with their own judgement rather than skimming it.
//
// WHAT THIS ROUTE CARRIES, AND WHAT IT DOES NOT. Reason codes, counts and
// timestamps. NOT the matched sentence, NOT the citizen's words, NOT a
// credential, NOT a user agent or an address. The stored note never contained
// any of those - see policy/securityEvents.js - so there is nothing here to
// strip; this projection is narrow because the record is.
//
// THE CITIZEN NEVER SEES ANY OF IT. Security events are written to the
// timeline with type 'security' and actor 'Security Check'. The citizen
// projection - citizen.js:isPublicTimelineEvent - admits an event only if its
// type is 'citizen', or its actor is 'Citizen', or its actor is 'Officer' and
// its action begins 'Status changed'. A security event matches none of those
// three: its type rules out the first, and its actor rules out the other two.
//
// That is an allowlist, not a blocklist somebody has to remember to extend, so
// an event type nobody has thought about yet is withheld from citizens by
// default. It is NOT, however, a single rule - the exclusion depends on the
// actor as well as the type, and both are relied upon here.
//
// A FLAG IS NOT A FINDING ABOUT A PERSON. The response says so in words,
// because a bare "SECURITY" label on a case is exactly the sort of thing that
// gets read as an accusation by the third person to see it.
myDepartmentRouter.get('/grievances/:id/security-review', (req, res) => {
  const grievanceId = departmentGrievanceId(req, req.params.id)
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  const review = securityReviewFor(grievance.timeline)
  res.json({
    data: {
      grievanceId,
      flagged: review.flagged,
      count: review.count,
      latest: review.latest,
      events: review.events,
      notice: review.flagged
        ? 'Text on this complaint matched patterns used to issue instructions to an AI system. The complaint was kept and processed normally, and no instruction in it was followed. This is not a finding about the person who reported it - please read the complaint and judge it yourself.'
        : null,
    },
  })
})

// ---------------------------------------------------------------------------
// GET /api/my-department/grievances/:id/escalations - WHO ANSWERS FOR THIS NOW.
//
// WHY THIS ROUTE HAD TO EXIST. Extension 07 escalates a case up the chain of
// command and NOTIFIES the department's officers that it is now theirs. An
// audit found the other half missing: the officer received "Complaint
// escalated to you" and had nowhere to see what that meant. The department
// case projection carries no timeline - toDepartmentCase above returns ten
// scalar fields and deliberately no history - and the full timeline lives
// behind /api/grievances, which is administrator-only. So the one person
// being asked to act had the least information about why.
//
// SCOPED EXACTLY LIKE EVERY OTHER CASE ROUTE HERE. departmentGrievanceId
// re-establishes ownership from the database on every request and answers 403
// for a case in another department, so knowing an id is never enough. No new
// mount, no new role: this sits inside the existing officer-only router.
//
// WHAT IT CARRIES, AND WHAT IT DOES NOT. The rungs, the triggers, the
// timestamps and the deadlines - parsed from the ladder's own notes, which by
// construction contain no citizen text. NOT the dispute reason the citizen
// wrote, which is a separate citizen-authored event on the timeline and is
// not this endpoint's to hand out. Returning the raw timeline instead would
// have shipped every internal note on the case to settle a question about
// ownership.
//
// THE CITIZEN IS UNAFFECTED. Ladder events carry actor AI_SYSTEM and type
// 'system', which citizen.js:isPublicTimelineEvent admits under none of its
// three rules, so the chain of command stays out of /api/my exactly as
// before. This route widens nothing for them.
// ---------------------------------------------------------------------------
myDepartmentRouter.get('/grievances/:id/escalations', (req, res) => {
  const grievanceId = departmentGrievanceId(req, req.params.id)
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  const moves = ladderMoves(grievance.timeline)

  res.json({
    data: {
      grievanceId,
      // Where the case sits now. Derived from the same moves, so the list and
      // the summary can never disagree.
      currentLevel: currentLevel(grievance.timeline),
      // The deadline the CURRENT owner is working to, which is NOT the
      // citizen's due_at - that one is untouched by escalation and is already
      // on the case list.
      ownerDueAt: ladderDeadline(grievance.timeline),
      escalated: moves.length > 0,
      events: moves.map((move) => ({
        at: move.at,
        from: move.from,
        to: move.to,
        trigger: move.trigger,
        dueAt: move.dueAt,
      })),
      notice:
        currentLevel(grievance.timeline) === 'HUMAN_INTERVENTION'
          ? 'This case has passed every automatic level and is waiting on a person. No further escalation will happen on its own.'
          : null,
    },
  })
})

// ---------------------------------------------------------------------------
// THE DEPARTMENT'S ANSWER TO THE ROUTING: accept the case, or hand it back.
//
// WHY THIS HAD TO EXIST. A complaint landed in this department's queue because
// the Routing Agent put it there, and the department had no way to answer
// that. An officer could decide a drafted resolution and a duplicate
// suggestion; they could not take the case up, and they could not say "this
// is not ours" when the routing was wrong. A misrouted case therefore sat at
// Open, visible to the one department that could not act on it, while its SLA
// clock ran against the citizen.
//
// WHAT EACH ANSWER DOES, IN FULL:
//
//   ACCEPTED  status Open -> In progress, and the citizen is told that their
//             complaint has been taken up. Nothing is resolved and nothing is
//             promised beyond "work has started", which is the only thing an
//             acceptance actually establishes.
//
//   REJECTED  NOTHING IS CLOSED, DELETED OR MARKED INVALID. The case keeps its
//             status, its reference number and its deadline; what changes is
//             that the administrators are told the department will not act on
//             it and why, and the citizen is told their complaint is being
//             re-checked and is still open. A department cannot dispose of a
//             citizen's complaint - see policy/rules.js, which states that
//             rejecting a complaint is not an outcome this system produces -
//             so the strongest thing an officer can do here is hand it back to
//             somebody who can re-route it.
//
// A RETURN MUST SAY WHY, AND THE REASON IS NOT OPTIONAL. An administrator
// receiving "not ours" with no explanation has to re-triage from scratch, and
// the citizen receiving it has been told nothing at all. The minimum length is
// enforced on the server, so a browser cannot wave it through.
//
// SCOPED EXACTLY LIKE EVERY OTHER CASE ROUTE HERE. departmentGrievanceId
// re-establishes ownership from the database on every request, so knowing an
// identifier is never enough, and the department recorded in the note is the
// one from the SESSION - never from the body.
//
// THE DECISION IS A TIMELINE EVENT, NOT A COLUMN. policy/intakeDecision.js
// derives the current answer from the append-only trail, for the reason
// policy/proposalState.js gives: a stored flag can be quietly rewritten and a
// recorded event cannot.
//
// WHICH OFFICER DECIDED IS RECORDED IN THE NOTE, AND THAT IS A PARTIAL
// IDENTITY. timeline_events has no identity column; routes/proposals.js
// documents the same limitation for the same reason. The note is free text and
// therefore not queryable, and a durable fix needs a schema change that is out
// of scope here.
// ---------------------------------------------------------------------------

/** The derived state, computed from the stored timeline on every read. */
function intakeStateFor(grievance) {
  return deriveIntakeDecision({ timeline: grievance.timeline, status: grievance.status })
}

// GET /api/my-department/grievances/:id/intake-decision
//
// READ-ONLY. Opening a case asks this question and records nothing, so an
// officer may look as often as they like without leaving a decision behind.
myDepartmentRouter.get('/grievances/:id/intake-decision', (req, res) => {
  const grievanceId = departmentGrievanceId(req, req.params.id)
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  res.json({
    data: {
      grievanceId,
      status: grievance.status,
      ...intakeStateFor(grievance),
    },
  })
})

// POST /api/my-department/grievances/:id/intake-decision
myDepartmentRouter.post('/grievances/:id/intake-decision', (req, res) => {
  const departmentId = ownDepartment(req)
  const grievanceId = departmentGrievanceId(req, req.params.id)
  const grievance = getGrievance(grievanceId)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')

  const decision = clean(req.body?.decision, 16).toUpperCase()
  if (!INTAKE_DECISION_VALUES.includes(decision)) {
    throw new HttpError(400, 'Decision must be ACCEPTED or REJECTED.', {
      code: 'INTAKE_DECISION_INVALID',
      field: 'decision',
    })
  }

  // RE-AUTHORISED AGAINST THE RECORD, NEVER AGAINST THE SCREEN. The browser
  // decides which buttons to draw; this decides whether a decision may be
  // recorded, and it reads the stored timeline to do it.
  const state = intakeStateFor(grievance)
  if (!state.pending) {
    throw new HttpError(
      409,
      state.decided
        ? 'Your department has already answered for this complaint.'
        : 'This complaint is no longer waiting to be taken up.',
      { code: 'INTAKE_ALREADY_DECIDED', decision: state.decision, status: grievance.status },
    )
  }

  const accepted = decision === INTAKE_DECISIONS.ACCEPTED
  const reason = clean(req.body?.reason, MAX_RETURN_REASON)
  if (!accepted && reason.length < MIN_RETURN_REASON) {
    throw new HttpError(
      400,
      `Say why this complaint is being returned, in at least ${MIN_RETURN_REASON} characters. An administrator and the citizen both receive this sentence.`,
      { code: 'RETURN_REASON_REQUIRED', field: 'reason' },
    )
  }

  const at = new Date().toISOString()

  // THE STATUS WRITE, AND ONLY ON AN ACCEPTANCE. Before the timeline event, so
  // that a reader who sees the Officer event is looking at a case whose status
  // already agrees with it - the order routes/grievances.js and
  // routes/proposals.js both use. A return writes no status at all.
  if (accepted) {
    updateGrievance(grievanceId, { status: 'in-progress', updatedAt: at })
  } else {
    updateGrievance(grievanceId, { updatedAt: at })
  }

  const updated = addTimelineEvent(grievanceId, {
    at,
    actor: OFFICER_ACTOR,
    action: DECISION_ACTIONS[decision],
    note: accepted
      ? `Officer ${req.user.id} (${departmentId}) accepted this complaint for their department.`
      : `Officer ${req.user.id} (${departmentId}) returned this complaint to the administrator. Reason: ${reason}`,
    type: 'human',
  })
  if (!updated) throw new HttpError(404, 'Complaint not found.')

  // A SECOND EVENT ON ACCEPTANCE, AND THE TWO SAY DIFFERENT THINGS.
  //
  // src/citizen.js admits an Officer event into the citizen's view only when
  // its action begins "Status changed", so the decision event above - which
  // carries an internal user id and a department code - is correctly invisible
  // to them. The citizen's own record of what happened is this one, written
  // exactly as the admin status path writes it, so an accepted case is
  // indistinguishable from a manually started one everywhere downstream.
  if (accepted) {
    addTimelineEvent(grievanceId, {
      at,
      actor: OFFICER_ACTOR,
      action: `Status changed to ${STATUS_LABELS['in-progress']}`,
      note: 'The department has taken up this complaint and work has started.',
      type: 'human',
    })
  }

  // THE CITIZEN IS TOLD, EITHER WAY.
  //
  // Their complaint being picked up and their complaint going back for
  // re-routing are both things that happened to them, and a system that tells
  // them only about the good one is not keeping them informed.
  //
  // The recipient is the STORED owner of the grievance, resolved server-side
  // and never from a request body, so the provenance is the recipient
  // directory. The acceptance sentence deliberately matches the template the
  // admin status path already writes, so the citizen's browser translates it
  // into their own language with no change to the server.
  if (grievance.userId) {
    notifyWithPolicy(
      {
        userId: grievance.userId,
        grievanceId,
        title: accepted ? 'Complaint in progress' : 'Complaint being re-checked',
        message: accepted
          ? `Your complaint ${grievanceId} is now ${STATUS_LABELS['in-progress']}. The department has taken it up and work has started.`
          : `Your complaint ${grievanceId} is being re-checked by the administrator and remains open. Reason given by the department: ${reason}`,
        type: 'status',
        createdAt: at,
      },
      {
        actor: 'HUMAN_OFFICER',
        provenance: NOTIFY_PROVENANCE.DIRECTORY,
        categoryId: grievance.categoryId ?? null,
        grievanceId,
      },
    )
  }

  // THE ADMINISTRATORS ARE TOLD ONLY ABOUT A RETURN, because only a return
  // leaves work for them. An acceptance needs nobody's attention: it is a
  // department getting on with its own case.
  if (!accepted) {
    notifyUsers(
      listAdminIds(),
      {
        grievanceId,
        title: 'Complaint returned by a department',
        message: `${grievanceId} was returned by ${grievance.department ?? departmentId}. It is still open and needs re-routing. Reason: ${reason}`,
        type: 'status',
        createdAt: at,
      },
      {
        actor: 'HUMAN_OFFICER',
        excludeUserId: req.user?.id ?? null,
        categoryId: grievance.categoryId ?? null,
      },
    )
  }

  res.json({
    data: {
      grievanceId,
      status: updated.status,
      // The state as the SERVER now reads it back off the record, not an echo
      // of what was asked for. A screen that trusted the request would show a
      // decision the database may not hold.
      ...intakeStateFor(updated),
    },
  })
})

// ---------------------------------------------------------------------------
// POST /api/my-department/grievances/:id/evidence - AN OFFICER'S OWN PHOTOGRAPH.
//
// WHY THIS ROUTE HAD TO EXIST. Field verification (extension 04) compares a
// "before" picture with an "after" one. Until now only a citizen could attach
// anything, and a citizen cannot supply the proof that a repair was carried
// out - that is the department's claim, and the department must be the one on
// record for it. Without this route the comparison had no second half.
//
// WHICH ROLES, AND WHY NOT "complaint". The complaint is the citizen's own
// account of their problem. An officer adding to it would blur whose statement
// it is, and the case already has a timeline for departmental observations.
// So: 'before' (the state found on arrival) and 'after' (the state on
// completion), and nothing else.
//
// THE SAME WITHHOLDING RULE AS READING, FAIL CLOSED. For a case whose category
// is marked sensitive or identity-hiding, an officer may not see the attached
// photographs. Letting them add one to a comparison they are not allowed to
// read would be an evidence workflow operating half blind, so the upload is
// refused for exactly the cases the read is refused for.
//
// THE PER-COMPLAINT CEILING STILL APPLIES. receiveEvidence enforces it inside
// the INSERT, so an officer cannot push a case past the limit a citizen is
// held to.
const OFFICER_ROLES = Object.freeze(['before', 'after'])

myDepartmentRouter.post('/grievances/:id/evidence', async (req, res) => {
  const grievanceId = departmentGrievanceId(req, req.params.id)

  const withheld = evidenceRelease(grievanceId)
  if (withheld !== null) {
    throw new HttpError(403, withheld.reason, { code: withheld.code })
  }

  const evidence = await receiveEvidence({
    req,
    grievance: { id: grievanceId },
    uploaderId: req.user.id,
    allowedRoles: OFFICER_ROLES,
    actor: 'Officer',
    // THE TASK IS CHECKED AGAINST THE DATABASE, NEVER AGAINST THE REQUEST.
    // A task id is only accepted if the task really exists AND really belongs
    // to this complaint. The complaint has already been confirmed to be this
    // officer's department, so a task of this complaint is theirs by the same
    // fact - there is no path by which a foreign task id survives both checks.
    verifyTaskId: (taskId) => {
      const task = getTask(taskId)
      if (!task || task.grievanceId !== grievanceId) {
        throw new HttpError(404, 'That task is not on this complaint.')
      }
    },
  })

  res.status(201).json({ data: evidence })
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
