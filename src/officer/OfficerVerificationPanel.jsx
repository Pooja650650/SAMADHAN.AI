import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Copy,
  HelpCircle,
  Loader2,
  RefreshCw,
  ScanSearch,
  UserCheck,
} from 'lucide-react'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'
import {
  OFFICER_UPLOAD_ROLES,
  OUTCOMES,
  groupReasons,
  isReviewed,
  metadataSummary,
  needsReview,
  nextStepText,
  outcomePresentation,
  pairSummary,
  refusalText,
  reuseWarning,
  roleLabel,
  shouldReload,
} from './verificationLogic.js'
import './officerVerification.css'

// ---------------------------------------------------------------------------
// FIELD VERIFICATION, INSIDE THE CASE DRAWER (extension 04).
//
// WHAT THIS SCREEN IS. A place for an officer to put the completed-work
// photograph beside the reported-problem photograph, see what the two sets of
// metadata do and do not agree about, and record that they looked.
//
// WHAT IT IS NOT, AND THE DISTINCTION IS THE WHOLE DESIGN. It is not a fraud
// detector and it does not grade anybody. Nothing in this system has examined
// the content of a photograph - there is no image model here - so every
// statement on this panel is about hashes, timestamps, coordinates and file
// sizes. A comparison that finds nothing wrong is reported as "the evidence
// does not contradict itself", never as "verified", and the human review
// control is offered for THAT outcome too.
//
// READING COSTS NOTHING. Opening the drawer calls GET, which computes a
// preview and writes no history. A finding is only recorded when an officer
// presses the button, so the case history is a record of decisions somebody
// took rather than of panels somebody opened.
//
// AND THE PANEL NEVER SHOWS AN IMAGE ADDRESS. Thumbnails come through
// OfficerEvidencePanel, which fetches bytes with the session token; this panel
// deals in metadata and carries no storage key, because the server sends none.
// ---------------------------------------------------------------------------

const TONE_ICON = {
  neutral: CheckCircle2,
  warning: AlertTriangle,
  muted: HelpCircle,
}

/** The headline verdict card. */
function OutcomeCard({ outcome, reasons, heading }) {
  const presentation = outcomePresentation(outcome)
  const Icon = TONE_ICON[presentation.tone] ?? HelpCircle
  const groups = groupReasons(reasons)

  return (
    <div className={`verify-outcome verify-tone-${presentation.tone}`}>
      <p className="verify-outcome-head">
        <Icon size={16} aria-hidden="true" />
        <span className="verify-outcome-label">{heading ?? presentation.label}</span>
        {/* The server's own word, shown as data rather than as a badge, so it
            cannot be mistaken for a grade. */}
        <code className="verify-outcome-code">{outcome}</code>
      </p>
      <p className="verify-outcome-headline">{presentation.headline}</p>
      {/* THE CEILING, ON SCREEN, EVERY TIME - not in a tooltip and not once at
          the top of the page. An officer reading a single finding must see it. */}
      <p className="verify-outcome-caution">{presentation.caution}</p>

      {groups.map((group) => (
        <div key={group.severity} className="verify-reason-group">
          <h5 className="verify-reason-heading">{group.heading}</h5>
          <ul className="verify-reason-list">
            {group.reasons.map((reason) => (
              <li key={reason.code} className="verify-reason">
                <span className="verify-reason-text">{reason.message}</span>
                {/* THE CODE IS SHOWN, DELIBERATELY. An officer querying a
                    finding, and anyone auditing it later, needs the stable
                    identifier and not only the sentence it was rendered as. */}
                <code className="verify-reason-code">{reason.code}</code>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** One photograph's metadata, as a row. No image, no coordinates. */
function EvidenceRow({ item, usedAs }) {
  return (
    <li className="verify-evidence-row">
      <span className={`verify-role verify-role-${item.role ?? 'none'}`}>{roleLabel(item.role)}</span>
      <span className="verify-evidence-facts">
        <span className="verify-evidence-when">
          Uploaded {formatDateTime(item.createdAt)}
          {item.status === 'withdrawn' ? ' · withdrawn' : ''}
        </span>
        <span className="verify-evidence-meta">{metadataSummary(item)}</span>
      </span>
      {usedAs ? <span className="verify-used">used as {usedAs}</span> : null}
    </li>
  )
}

export default function OfficerVerificationPanel({ grievanceId, announce, onChange }) {
  const [state, setState] = useState('loading')
  const [payload, setPayload] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [reviewFor, setReviewFor] = useState(null)
  const [reviewNote, setReviewNote] = useState('')
  const [requestNote, setRequestNote] = useState('')
  const [uploadRole, setUploadRole] = useState('after')
  const fileRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const data = await api.getVerification(grievanceId)
      setPayload(data ?? null)
      setError('')
      setState('ready')
    } catch (requestError) {
      setError(refusalText(requestError))
      setState('error')
    }
  }, [grievanceId])

  // `announce` is a COUNTER the drawer bumps after a decision elsewhere on the
  // case. Naming it as a dependency re-reads the server - the same convention
  // the duplicate, proposal and task panels already use.
  useEffect(() => {
    load()
  }, [load, announce])

  /**
   * Run one action and report whether the SERVER accepted it.
   *
   * WHY THIS RETURNS A BOOLEAN NOW. It used to swallow the error and resolve
   * either way, and the callers cleared their form in a `.then()`. So a 409
   * "another officer already reviewed this", a 403, or a dropped connection
   * closed the form and DELETED THE SENTENCE THE OFFICER HAD JUST TYPED, while
   * showing them an error telling them to deal with it. The early
   * `if (busy) return` did the same on a double submit.
   *
   * A FIELD IS CLEARED ONLY ON A CONFIRMED SUCCESS, and the only thing that
   * establishes a success is this returning true.
   */
  async function act(key, run, message) {
    // Busy is not a failure, but it is not a success either - returning false
    // means an ignored double submit leaves the officer's text where it was.
    if (busy) return false
    setBusy(key)
    setError('')
    try {
      await run()
      setNotice(message)
      await load()
      onChange?.()
      return true
    } catch (requestError) {
      setError(refusalText(requestError))
      setNotice('')
      if (shouldReload(requestError)) await load()
      return false
    } finally {
      setBusy('')
    }
  }

  const runCheck = () =>
    act('check', () => api.runVerification(grievanceId), 'The comparison was recorded.')

  async function submitReview(event) {
    event.preventDefault()
    const note = reviewNote.trim()
    if (!note || !reviewFor) return
    const recorded = await act(
      'review',
      () => api.reviewVerification(reviewFor, { note }),
      'Your review was recorded.',
    )
    // ONLY ON A CONFIRMED SUCCESS. A refusal leaves the form open with the
    // officer's words in it, beside the error explaining what happened, so
    // they can correct it or copy it somewhere rather than retype it.
    if (!recorded) return
    setReviewFor(null)
    setReviewNote('')
  }

  async function submitRequest(event) {
    event.preventDefault()
    const note = requestNote.trim()
    if (!note) return
    const recorded = await act(
      'request',
      () => api.requestMoreEvidence(grievanceId, { note }),
      'The request was recorded on the case.',
    )
    if (!recorded) return
    setRequestNote('')
  }

  async function onFileChosen(event) {
    const file = event.target.files?.[0]
    // The input is cleared immediately so choosing the same file twice still
    // fires a change event.
    event.target.value = ''
    if (!file) return
    await act(
      'upload',
      () =>
        api.uploadDepartmentEvidence({
          grievanceId,
          blob: file,
          mimeType: file.type,
          fileName: file.name,
          role: uploadRole,
          // NO LOCATION AND NO CAPTURE TIME ARE INVENTED HERE. The server
          // records what it is told; this screen is not going to assert that a
          // photograph was taken at a place nobody reported.
        }),
      `The ${uploadRole} photograph was attached.`,
    )
  }

  if (state === 'loading') {
    return (
      <section className="drawer-panel">
        <h3>Field verification</h3>
        <p className="muted-text">
          <Loader2 size={13} className="spin" aria-hidden="true" /> Loading evidence signals&hellip;
        </p>
      </section>
    )
  }

  if (state === 'error') {
    return (
      <section className="drawer-panel">
        <h3>Field verification</h3>
        <p className="verify-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {error}
        </p>
        <button type="button" className="btn btn-secondary" onClick={load}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </section>
    )
  }

  const preview = payload?.preview ?? null
  const evidence = payload?.evidence ?? []
  const history = payload?.history ?? []
  const pair = pairSummary(payload?.pair, evidence)
  const reuse = reuseWarning(payload?.reuse)
  const busyAny = Boolean(busy)

  return (
    <section className="drawer-panel verify-panel">
      <h3>
        <ScanSearch size={15} aria-hidden="true" /> Field verification
      </h3>

      {/* WHAT THIS PANEL CAN AND CANNOT TELL THEM, STATED ONCE, AT THE TOP. */}
      <p className="verify-scope">
        This compares file hashes, capture times, locations and sizes. No photograph has been looked
        at by anything in this system, so nothing here can confirm that work was done.
      </p>

      {error ? (
        <p className="verify-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {error}
        </p>
      ) : null}
      {notice ? (
        <p className="verify-notice" role="status">
          {notice}
        </p>
      ) : null}

      {/* ---- the current reading ------------------------------------------ */}
      {preview ? (
        <OutcomeCard outcome={preview.outcome} reasons={preview.reasons} />
      ) : (
        <p className="muted-text">Nothing has been compared on this case yet.</p>
      )}

      <p className="verify-next">{nextStepText(preview)}</p>

      {reuse ? (
        <div className="verify-reuse" role="status">
          <p className="verify-reuse-head">
            <Copy size={14} aria-hidden="true" /> {reuse.text}
          </p>
          <p className="verify-reuse-caution">{reuse.caution}</p>
        </div>
      ) : null}

      {/* ---- the photographs ---------------------------------------------- */}
      <h4 className="verify-subhead">Photographs on this case</h4>
      {evidence.length === 0 ? (
        <p className="muted-text">No photographs have been attached.</p>
      ) : (
        <ul className="verify-evidence-list">
          {evidence.map((item) => (
            <EvidenceRow
              key={item.id}
              item={item}
              usedAs={
                item.id === pair.before?.id
                  ? 'before'
                  : item.id === pair.after?.id
                    ? 'after'
                    : null
              }
            />
          ))}
        </ul>
      )}

      {/* ---- attaching the after photograph -------------------------------- */}
      <div className="verify-upload">
        <label className="verify-upload-label" htmlFor={`verify-role-${grievanceId}`}>
          Attach a departmental photograph
        </label>
        <div className="verify-upload-row">
          <select
            id={`verify-role-${grievanceId}`}
            className="verify-select"
            value={uploadRole}
            onChange={(event) => setUploadRole(event.target.value)}
            disabled={busyAny}
          >
            {OFFICER_UPLOAD_ROLES.map((role) => (
              <option key={role.value} value={role.value}>
                {role.label}
              </option>
            ))}
          </select>
          <label className={`btn btn-secondary verify-file-label ${busyAny ? 'is-disabled' : ''}`}>
            <Camera size={14} aria-hidden="true" />{' '}
            {busy === 'upload' ? 'Attaching…' : 'Choose a photograph'}
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="verify-file-input"
              onChange={onFileChosen}
              onClick={(event) => {
                event.currentTarget.value = ''
              }}
              disabled={busyAny}
              aria-label="Choose a photograph to attach"
            />
          </label>
        </div>
        <p className="verify-upload-hint">
          The complaint photograph belongs to the citizen; a department may attach the state it found
          and the state it left.
        </p>
      </div>

      {/* ---- recording a finding ------------------------------------------- */}
      <div className="verify-actions">
        <button type="button" className="btn btn-primary" onClick={runCheck} disabled={busyAny}>
          <ScanSearch size={14} aria-hidden="true" />{' '}
          {busy === 'check' ? 'Comparing…' : 'Record a comparison'}
        </button>
      </div>

      {/* ---- asking for more ----------------------------------------------- */}
      <form className="verify-request" onSubmit={submitRequest}>
        <label className="verify-upload-label" htmlFor={`verify-request-${grievanceId}`}>
          Ask for more evidence
        </label>
        <textarea
          id={`verify-request-${grievanceId}`}
          className="verify-textarea"
          rows={2}
          maxLength={1000}
          value={requestNote}
          onChange={(event) => setRequestNote(event.target.value)}
          placeholder="Say what is needed, for example a photograph showing the repaired section."
          disabled={busyAny}
        />
        <button
          type="submit"
          className="btn btn-secondary"
          disabled={busyAny || requestNote.trim() === ''}
        >
          {busy === 'request' ? 'Recording…' : 'Record the request'}
        </button>
      </form>

      {/* ---- the history ---------------------------------------------------- */}
      <h4 className="verify-subhead">Findings recorded on this case</h4>
      {history.length === 0 ? (
        <p className="muted-text">
          No comparison has been recorded yet. Opening this panel does not record one.
        </p>
      ) : (
        <ol className="verify-history">
          {[...history].reverse().map((finding) => {
            const presentation = outcomePresentation(finding.outcome)
            return (
              <li key={finding.id} className="verify-history-item">
                <p className="verify-history-head">
                  <span className={`verify-chip verify-tone-${presentation.tone}`}>
                    {finding.outcome}
                  </span>
                  <span className="verify-history-when">{formatDateTime(finding.createdAt)}</span>
                </p>
                <OutcomeCard
                  outcome={finding.outcome}
                  reasons={finding.findings?.reasons}
                  heading={presentation.label}
                />

                {isReviewed(finding) ? (
                  <p className="verify-reviewed" role="status">
                    <UserCheck size={13} aria-hidden="true" /> Reviewed by a person on{' '}
                    {formatDateTime(finding.reviewedAt)}. The finding above is unchanged - a review
                    records that somebody looked, it does not rewrite what was observed.
                  </p>
                ) : null}

                {needsReview(finding) ? (
                  reviewFor === finding.id ? (
                    <form className="verify-review-form" onSubmit={submitReview}>
                      <label htmlFor={`verify-review-${finding.id}`}>
                        What did you find? This is recorded against the finding.
                      </label>
                      <textarea
                        id={`verify-review-${finding.id}`}
                        className="verify-textarea"
                        rows={2}
                        maxLength={1000}
                        value={reviewNote}
                        onChange={(event) => setReviewNote(event.target.value)}
                        disabled={busyAny}
                      />
                      <div className="verify-review-buttons">
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={busyAny || reviewNote.trim() === ''}
                        >
                          {busy === 'review' ? 'Recording…' : 'Record my review'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => {
                            setReviewFor(null)
                            setReviewNote('')
                          }}
                          disabled={busyAny}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="verify-review-prompt">
                      <p>
                        {/* TRUE FOR MATCHED AS WELL. An AI comparison cannot
                            prove a repair; the officer who signs it off is the
                            one taking responsibility for it. */}
                        A person still has to look at this one
                        {finding.outcome === OUTCOMES.MATCHED
                          ? ' - a consistent comparison is not proof.'
                          : '.'}
                      </p>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          setReviewFor(finding.id)
                          setReviewNote('')
                        }}
                        disabled={busyAny}
                      >
                        <UserCheck size={14} aria-hidden="true" /> Record my review
                      </button>
                    </div>
                  )
                ) : null}
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
