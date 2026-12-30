import { useCallback, useEffect, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'
import './officerVerification.css'

// ---------------------------------------------------------------------------
// THE SECURITY NOTE AN OFFICER SEES ON A CASE (extension 02).
//
// WHY AN OFFICER IS TOLD AT ALL. The injection check at intake deliberately
// changes nothing: the complaint is stored word for word, routed normally and
// answered normally, because text shaped like an instruction is usually a
// person who copied something from somewhere, and occasionally a person poking
// at the system - and neither is a reason for someone to lose their water
// complaint. But the officer who will act on it should know what they are
// reading, so they bring their own judgement to it instead of skimming.
//
// WHAT THIS DELIBERATELY DOES NOT DO.
//
//   IT DOES NOT QUOTE THE MATCHED TEXT. The sentence that triggered the check
//   is in the complaint, where the officer can read it in context. Repeating
//   it in a warning box would put an instruction on a second screen and invite
//   somebody to treat it as one.
//
//   IT DOES NOT ACCUSE ANYBODY. The wording is a statement about TEXT, never
//   about a person. A citizen does not become a suspect because a pattern
//   matched, and an officer who reads this must not be left thinking so.
//
//   IT SHOWS NOTHING WHEN THERE IS NOTHING. A clean case renders no element at
//   all, so a reassuring green badge never appears next to a complaint nobody
//   examined.
//
//   AND IT NEVER APPEARS FOR A CITIZEN. There is no citizen route to this
//   data at all. The server writes these events with type 'security' and
//   actor 'Security Check', and the citizen timeline projection
//   (server/src/citizen.js) admits an event only if its type is 'citizen', or
//   its actor is 'Citizen', or its actor is 'Officer' with an action
//   beginning 'Status changed'. A security event matches none of those three.
//
// A FAILED READ IS SILENT. If the request fails, the drawer shows the case
// without this strip rather than an alarming error about security.
// ---------------------------------------------------------------------------

export default function OfficerSecurityNotice({ grievanceId, announce }) {
  const [review, setReview] = useState(null)

  const load = useCallback(async () => {
    try {
      setReview(await api.getSecurityReview(grievanceId))
    } catch {
      // Deliberately quiet - see the note above.
      setReview(null)
    }
  }, [grievanceId])

  useEffect(() => {
    load()
  }, [load, announce])

  if (!review?.flagged) return null

  const codes = [
    ...new Set(
      (review.events ?? [])
        .flatMap((event) => String(event.note ?? '').match(/[A-Z][A-Z_]{4,}/g) ?? [])
        .filter((code) => code !== 'INJECTION'),
    ),
  ]

  return (
    <aside className="security-notice" role="note" aria-label="Security check on this complaint">
      <p className="security-notice-head">
        <ShieldAlert size={15} aria-hidden="true" />
        <span>This complaint was flagged by an automated security check</span>
      </p>

      {/* The server's own sentence, repeated rather than paraphrased, so the
          wording an auditor reads in the record is the wording on screen. */}
      <p className="security-notice-body">{review.notice}</p>

      {codes.length ? (
        <p className="security-notice-codes">
          What matched: {codes.map((code) => <code key={code}>{code}</code>)}
        </p>
      ) : null}

      <p className="security-notice-foot">
        {review.count === 1 ? 'Checked once' : `Checked ${review.count} times`}
        {review.latest?.at ? `, most recently ${formatDateTime(review.latest.at)}` : ''}. The
        complaint text itself is unchanged and is shown above exactly as it was submitted.
      </p>
    </aside>
  )
}
