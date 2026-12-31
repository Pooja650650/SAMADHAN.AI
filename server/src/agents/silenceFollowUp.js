// ---------------------------------------------------------------------------
// ASKING AGAIN, AND KNOWING WHEN TO STOP (extension 05, the acting half)
//
// policy/citizenSilence.js DECIDES. This file ACTS: it reads the case, asks
// that module, sends one reminder or raises one human-review flag, and writes
// the single timeline event that records it. The same split agents/
// ownershipEscalation.js uses, for the same two reasons - the decision stays
// testable without a database, and every write lives in one place.
//
// WHAT THIS FILE CANNOT DO, BY CONSTRUCTION.
//
//   IT NEVER WRITES A STATUS. Not open, not resolved, not closed, not
//   withdrawn. The only grievance column it touches is updated_at. Silence is
//   not agreement that a problem is fixed, so a citizen who never replies has
//   a complaint that stays exactly as open as it was.
//
//   IT NEVER CHANGES PRIORITY. An unanswered urgent case is still urgent. A
//   system that quietly downgraded the cases nobody replied to would be
//   solving its own queue, not the citizen's problem.
//
//   IT NEVER DELETES OR EDITS AN ANSWER. The answer history is append-only in
//   data/answerStore.js and nothing here writes to it at all.
//
// IDEMPOTENCE IS DERIVED, NOT REMEMBERED. Each reminder names its own number
// in the note, and the decision counts those notes. A sweep that runs every
// sixty seconds therefore sends the first reminder once, the second once, and
// then stops - with no counter column, no sent flag, and nothing that could
// disagree with the history a human reads.
//
// THE WRITES ARE TRANSACTIONAL, for the reason the escalation ladder is: a
// timeline event that lands while the notification fails would make the case
// look chased when nobody was told, and the next sweep would believe it.
// ---------------------------------------------------------------------------

import {
  addTimelineEvent,
  beginTransaction,
  commitTransaction,
  getGrievance,
  getGrievanceDepartmentId,
  listAdminIds,
  listAnswerEvents,
  listOfficerIdsByDepartment,
  recordAgentRun,
  rollbackTransaction,
  updateGrievance,
} from '../repository.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import {
  HUMAN_REVIEW_ACTION,
  REMINDER_ACTION,
  SILENCE_ACTIONS,
  SILENCE_ACTOR,
  assessCitizenSilence,
  cycleStartOf,
  humanReviewNote,
  reminderNote,
} from '../policy/citizenSilence.js'

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The writes this module performs, behind one replaceable object.
 *
 * The same seam agents/ownershipEscalation.js uses and for the same reason:
 * the transaction's promise - that a failed write leaves the case untouched -
 * is only worth having if a test can make a write fail. Production passes
 * nothing and gets the real functions.
 */
function writerFor(deps) {
  const supplied = isPlainObject(deps) && isPlainObject(deps.writer) ? deps.writer : {}
  return {
    begin: supplied.begin ?? (() => beginTransaction()),
    commit: supplied.commit ?? (() => commitTransaction()),
    rollback: supplied.rollback ?? (() => rollbackTransaction()),
    addTimelineEvent: supplied.addTimelineEvent ?? addTimelineEvent,
    updateGrievance: supplied.updateGrievance ?? updateGrievance,
    recordAgentRun: supplied.recordAgentRun ?? recordAgentRun,
  }
}

/**
 * Who should look at a case whose citizen has gone quiet.
 *
 * The department's own officers, and administrators when the case has no
 * department or that department has nobody. Never the citizen: this flag
 * exists because asking them again has stopped working.
 */
export function reviewersFor(grievance) {
  try {
    // THE DEPARTMENT IS READ WITH ITS OWN NARROW QUERY, not off the row.
    //
    // repository.js:mapRow deliberately does not project department_id -
    // tests/repository.test.js pins that absence, because the official place
    // a complaint came from should not ride along in every projection. So
    // `grievance.departmentId` is undefined here however the row was loaded,
    // and reading it would silently send every flag to the administrators.
    // getGrievanceDepartmentId is the same accessor the escalation ladder
    // uses for the same reason.
    const departmentId = getGrievanceDepartmentId(grievance?.id)
    const officers = departmentId ? listOfficerIdsByDepartment(departmentId) : []
    return officers.length > 0
      ? { ids: officers, role: 'DEPARTMENT_OFFICERS' }
      : { ids: listAdminIds(), role: 'ADMINISTRATORS' }
  } catch (error) {
    console.warn(`[silence] reviewers unavailable: ${error.message}`)
    return { ids: [], role: null }
  }
}

/**
 * Chase one case, or hand it to a person, or do nothing.
 *
 * @param {object} input
 * @param {string} input.grievanceId
 * @param {object} [input.grievance]   the already-loaded row, when the caller has one
 * @param {object} [deps]
 * @param {object} [options]
 * @param {string|number} [options.now]
 */
/**
 * The current question cycle for one case, read from its answer history.
 *
 * The queue deliberately returns identifiers only, so the events are read
 * here - this is the one caller that needs the verdicts, and reading them for
 * every case in the escalation loop would be the expensive mistake the queue
 * exists to avoid.
 */
function cycleFor(grievanceId) {
  try {
    const events = listAnswerEvents(grievanceId).map((event) => {
      let missing = []
      let satisfied = event.satisfied === true
      try {
        const verdict = JSON.parse(event.verdictJson ?? '{}')
        if (Array.isArray(verdict.missing)) missing = verdict.missing
      } catch {
        // An unreadable verdict is treated as "the same as nothing else",
        // which starts its own cycle rather than silently joining another.
        missing = ['\u0000unreadable']
      }
      return { at: event.at, satisfied, missing }
    })
    const latest = events[events.length - 1]
    return {
      cycleStartedAt: cycleStartOf(events),
      satisfied: latest ? latest.satisfied === true : true,
    }
  } catch (error) {
    console.warn(`[silence] answer history unavailable for ${grievanceId}: ${error.message}`)
    return { cycleStartedAt: null, satisfied: true }
  }
}

export function followUpOnSilence({ grievanceId, grievance: supplied }, deps = {}, options = {}) {
  // The caller's own copy when it has one; the sweep and the queue both do.
  const grievance = isPlainObject(supplied) ? supplied : getGrievance(grievanceId)
  if (!grievance) {
    return Object.freeze({ applied: false, action: SILENCE_ACTIONS.NONE, reason: 'NOT_FOUND', notified: Object.freeze([]) })
  }

  const write = writerFor(deps)
  const nowIso = toIso(options.now)
  const cycle = cycleFor(grievance.id)

  const decision = assessCitizenSilence(
    {
      status: grievance.status,
      priority: grievance.priority,
      satisfied: cycle.satisfied,
      cycleStartedAt: cycle.cycleStartedAt,
      // RESOLVED BEFORE ANY DECISION IS TAKEN, not after it is written. An
      // administrator-created complaint has a NULL user_id and nobody to
      // remind; the decision needs to know that before it can claim one was
      // sent.
      citizenReachable: typeof grievance.userId === 'string' && grievance.userId !== '',
      timeline: grievance.timeline,
    },
    { now: nowIso },
  )

  if (decision.action === SILENCE_ACTIONS.NONE) {
    // NOTHING IS WRITTEN on a refusal. A case that was not chased must leave
    // no trace suggesting it was, or the next pass counts a reminder nobody
    // received.
    return Object.freeze({ ...decision, applied: false, notified: Object.freeze([]), recipientRole: null })
  }

  const remind = decision.action === SILENCE_ACTIONS.REMIND
  const event = remind
    ? {
        at: nowIso,
        actor: SILENCE_ACTOR,
        action: REMINDER_ACTION,
        note: reminderNote({ number: decision.reminderNumber, silentDays: decision.silentDays }),
        // 'citizen' so the person being chased can see, on their own case,
        // that they were asked - citizen.js admits this type. A reminder they
        // cannot see on the record is a reminder they cannot verify.
        type: 'citizen',
      }
    : {
        at: nowIso,
        actor: SILENCE_ACTOR,
        action: HUMAN_REVIEW_ACTION,
        note: humanReviewNote({ silentDays: decision.silentDays, urgent: decision.urgent }),
        // 'system': this one is for the department, not the citizen. Telling
        // somebody "you have been escalated for not replying" reads as a
        // reprimand for a person who may have no phone signal.
        type: 'system',
      }

  try {
    write.begin()
    write.addTimelineEvent(grievance.id, event)
    // updated_at ONLY. Not status, not priority, not due_at. See the header.
    write.updateGrievance(grievance.id, { updatedAt: nowIso })
    write.recordAgentRun({
      agent: 'Citizen Follow-up Agent',
      grievanceId: grievance.id,
      action: remind ? 'reminder-sent' : 'flagged-for-human-review',
      detail: `${decision.reason} after ${decision.silentDays} day(s)`,
      createdAt: nowIso,
    })
    write.commit()
  } catch (error) {
    write.rollback()
    console.warn(`[silence] ${grievance.id} not followed up, will retry: ${error.message}`)
    return Object.freeze({
      ...decision,
      action: SILENCE_ACTIONS.NONE,
      applied: false,
      reason: 'WRITE_FAILED',
      notified: Object.freeze([]),
      recipientRole: null,
    })
  }

  const { ids, role } = remind
    ? { ids: grievance.userId ? [grievance.userId] : [], role: 'CITIZEN' }
    : reviewersFor(grievance)

  const notified = []
  for (const userId of ids) {
    try {
      notifyWithPolicy(
        {
          userId,
          grievanceId: grievance.id,
          title: remind ? 'We still need a few details' : 'Complaint needs review: no reply',
          message: buildMessage(grievance.id, decision, remind),
          type: remind ? 'update' : 'escalated',
          createdAt: nowIso,
        },
        {
          actor: SILENCE_ACTOR,
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          categoryId: grievance.categoryId ?? null,
          grievanceId: grievance.id,
        },
      )
      notified.push(userId)
    } catch (error) {
      console.warn(`[silence] notification not delivered: ${error.message}`)
    }
  }

  return Object.freeze({
    ...decision,
    applied: true,
    at: nowIso,
    notified: Object.freeze(notified),
    recipientRole: role,
  })
}

/**
 * The notification body.
 *
 * THE REMINDER IS NOT A WARNING. It does not say the complaint will be closed,
 * because it will not be, and a system that implied otherwise would be using a
 * threat it has no intention of carrying out to extract a reply. It says what
 * is missing and that the complaint is still open.
 */
function buildMessage(grievanceId, decision, remind) {
  if (remind) {
    return (
      `Your complaint ${grievanceId} is still open and we need a few more details to continue. ` +
      'Please open the complaint to answer the remaining questions. ' +
      'Your complaint will not be closed because of a late reply.'
    )
  }
  return (
    `Complaint ${grievanceId} has had no reply from the citizen for ${decision.silentDays} day(s)` +
    `${decision.urgent ? ' and is marked urgent' : ''}. ` +
    'It is still open and needs a person to decide what happens next.'
  )
}

function toIso(value) {
  if (value === undefined || value === null) return new Date().toISOString()
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}
