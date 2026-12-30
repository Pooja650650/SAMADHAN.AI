import { useCallback, useEffect, useState } from 'react'
import { ArrowUpRight, UserRoundCheck } from 'lucide-react'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'
import './officerVerification.css'

// ---------------------------------------------------------------------------
// WHO ANSWERS FOR THIS CASE NOW (extension 07).
//
// WHY THIS EXISTS. The ladder escalates a case up the chain of command and
// sends the department's officers a notification saying "Complaint escalated
// to you". An audit found that message landing with nowhere to go: the
// department case list carries no history, and the full timeline is behind an
// administrator-only route. The officer being asked to act had the least
// information about why they were being asked.
//
// IT SHOWS NOTHING WHEN THERE IS NOTHING. A case that has never escalated
// renders no element at all. Most cases never escalate, and a permanent
// "Normal" badge on every one of them would train people to stop reading the
// strip entirely - so the quiet state is genuinely quiet.
//
// WHAT IT DELIBERATELY DOES NOT SHOW.
//
//   NOT THE CITIZEN'S DISPUTE REASON. That is a citizen-authored event on the
//   timeline and the officer reads it in context on the case itself. The
//   server does not put it in this response and this panel could not show it.
//
//   NOT A NAMED PERSON. The rungs are levels, not accounts - there are no
//   supervisor or senior-officer logins in this system - and printing a
//   colleague's name beside the words "missed the deadline" would turn a
//   process record into a public note about an individual.
//
// THE DEADLINE SHOWN HERE IS THE OWNER'S, NOT THE CITIZEN'S. Escalation never
// touches the complaint's own due date; that one is already on the case
// header and still counts from the day it was filed. This is how long the
// CURRENT owner has, which is a different number and is labelled as one.
//
// A FAILED READ IS SILENT, exactly as OfficerSecurityNotice is: the drawer
// shows the case without this strip rather than an error about escalation.
// ---------------------------------------------------------------------------

/** Plain wording for each rung. The server sends the constant, not this. */
const LEVEL_WORDING = {
  DUTY_OFFICER: 'the duty officer',
  SUPERVISOR: 'a supervisor',
  SENIOR_OFFICER: 'a senior officer',
  HUMAN_INTERVENTION: 'manual review',
}

const TRIGGER_WORDING = {
  DISPUTE: 'the citizen disputed the resolution',
  DEADLINE_MISSED: 'the previous deadline was missed',
}

const levelText = (level) => LEVEL_WORDING[level] ?? 'the next level'

export default function OfficerEscalationPanel({ grievanceId, announce }) {
  const [history, setHistory] = useState(null)

  const load = useCallback(async () => {
    try {
      setHistory(await api.getEscalationHistory(grievanceId))
    } catch {
      // Deliberately quiet - see the note above.
      setHistory(null)
    }
  }, [grievanceId])

  useEffect(() => {
    load()
  }, [load, announce])

  if (!history?.escalated) return null

  const events = history.events ?? []
  const atCeiling = history.currentLevel === 'HUMAN_INTERVENTION'

  return (
    <aside
      className="security-notice"
      role="note"
      aria-label="Escalation history for this complaint"
    >
      <p className="security-notice-head">
        <ArrowUpRight size={15} aria-hidden="true" />
        <span>
          This complaint has been escalated {events.length === 1 ? 'once' : `${events.length} times`}
        </span>
      </p>

      <p className="security-notice-body">
        It now sits with <strong>{levelText(history.currentLevel)}</strong>.
        {history.ownerDueAt ? (
          <>
            {' '}
            The current owner has until <strong>{formatDateTime(history.ownerDueAt)}</strong>. This
            is the owner&rsquo;s deadline, not the complaint&rsquo;s own due date, which is
            unchanged and still counts from the day it was filed.
          </>
        ) : null}
      </p>

      {/* The server's own sentence, repeated rather than paraphrased. */}
      {history.notice ? <p className="security-notice-body">{history.notice}</p> : null}

      <ol className="escalation-trail">
        {events.map((event) => (
          <li key={`${event.at}-${event.to}`} className="escalation-step">
            <span className="escalation-step-move">
              <UserRoundCheck size={13} aria-hidden="true" /> {levelText(event.from)} &rarr;{' '}
              <strong>{levelText(event.to)}</strong>
            </span>
            <span className="escalation-step-why">
              {TRIGGER_WORDING[event.trigger] ?? 'escalated'}
              {event.at ? ` · ${formatDateTime(event.at)}` : ''}
            </span>
          </li>
        ))}
      </ol>

      <p className="security-notice-foot">
        {atCeiling
          ? 'Nothing further happens automatically on this case.'
          : 'If the current deadline passes, this case moves up one more level on its own.'}
      </p>
    </aside>
  )
}
