import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlarmClock,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  FileText,
  ListChecks,
  Loader2,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react'
import ConfirmDialog from '../components/ConfirmDialog'
import PanelBoundary from '../components/PanelBoundary'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'
import { isOverdue } from './departmentMetrics'
import OfficerEscalationPanel from './OfficerEscalationPanel'
import OfficerEvidencePanel from './OfficerEvidencePanel'
import OfficerSecurityNotice from './OfficerSecurityNotice'
import OfficerTaskPanel from './OfficerTaskPanel'
import OfficerVerificationPanel from './OfficerVerificationPanel'
import './officerTasks.css'

// ---------------------------------------------------------------------------
// ONE CASE, OPENED FROM THE DEPARTMENT QUEUE.
//
// WHAT IT SHOWS, AND WHY IT SHOWS NO MORE. The case facts come from the row
// the queue already holds. The complaint's DESCRIPTION, the citizen's name,
// e-mail, telephone and address are deliberately absent from that projection
// (see the allowlist in routes/myDepartment.js), so they are absent here too.
// Nothing here asks a second endpoint for them, because no endpoint an officer
// may call returns them.
//
// THE PANELS AND THE ENDPOINTS BEHIND THEM:
//   accept / return      GET  /api/my-department/grievances/:id/intake-decision
//                        POST /api/my-department/grievances/:id/intake-decision
//   photographs          GET  /api/my-department/grievances/:id/evidence
//   possible duplicates  GET  /api/duplicates/grievance/:id
//                        POST /api/duplicates/:suggestionId/decision
//   drafted resolution   GET  /api/proposals/:id
//                        POST /api/proposals/:id/decision
//
// EVERY CONSEQUENTIAL ACTION GOES THROUGH A CONFIRMATION THAT NAMES WHAT WILL
// HAPPEN. Approving a draft resolves the case and sends the citizen the text
// shown; it cannot be taken back from this screen. Nothing is ever decided by
// opening, loading or refreshing a panel.
//
// AI SUGGESTS, AN OFFICER DECIDES. The drafted text is labelled as generated
// and as a proposal throughout; it becomes the department's answer only when a
// person presses Approve.
// ---------------------------------------------------------------------------

/** A due date, read against the clock, with no claim when there is none. */
function dueState(row) {
  if (!row?.dueAt) return { label: 'No deadline recorded', tone: 'none' }
  if (row.status === 'resolved') return { label: formatDateTime(row.dueAt), tone: 'done' }
  return {
    label: formatDateTime(row.dueAt),
    tone: isOverdue(row) ? 'late' : 'due',
  }
}

/** A key that makes a retry idempotent rather than a second decision. */
function newRequestKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

// --- is this complaint for this department? --------------------------------
//
// THE FIRST QUESTION ON THE CASE, SO IT IS THE FIRST PANEL. Everything below
// it - the photographs, the duplicates, the drafted reply, the tasks - assumes
// the department is going to work on this complaint. This panel is where that
// assumption is actually answered.
//
// RETURNING IS NOT REJECTING THE COMPLAINT, AND THE PANEL SAYS SO RATHER THAN
// LEAVING AN OFFICER TO GUESS. The case stays open, keeps its reference number
// and keeps its deadline; an administrator is asked to re-route it. Only an
// administrator can close a complaint, and nothing on this screen can.
//
// THE REASON IS TYPED BEFORE THE CONFIRMATION, NOT INSIDE IT. It is read by an
// administrator and by the citizen, so it is written in the panel where there
// is room for it, and the confirmation then shows it back with a plain
// statement of who will receive it.

const MIN_RETURN_REASON = 15

function IntakePanel({ grievanceId, caseStatus, onDecide, announce }) {
  const [state, setState] = useState('loading')
  const [intake, setIntake] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  // The return form is a disclosure, not a field that is always on screen: a
  // textarea sitting open under a case invites a return nobody intended.
  const [returning, setReturning] = useState(false)
  const [reason, setReason] = useState('')

  const load = useCallback(() => {
    api
      .getIntakeDecision(grievanceId)
      .then((response) => {
        setIntake(response ?? null)
        setError('')
        setState('ready')
        // A decision has been recorded, so a half-typed return no longer
        // belongs to anything. Cleared here rather than on the button, so it
        // also clears when another tab or officer answered first.
        if (!response?.pending) {
          setReturning(false)
          setReason('')
        }
      })
      .catch((caught) => {
        setIntake(null)
        setError(caught?.message ?? 'This complaint could not be checked.')
        setState('failed')
      })
  }, [grievanceId])

  // Same shape as every other panel here: `announce` is bumped by the drawer
  // after a successful decision, so the server is re-read rather than the
  // screen guessing what the record now says.
  useEffect(() => {
    load()
  }, [load, attempt, announce])

  const retry = () => {
    setError('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" /> Checking this complaint&hellip;
      </p>
    )
  }
  if (state === 'failed') {
    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  }

  // ALREADY ANSWERED. What was recorded, and when - never a button that would
  // record it again.
  if (intake?.decided) {
    return (
      <p className="evidence-hint" role="status">
        <CheckCircle2 size={13} aria-hidden="true" />{' '}
        {intake.decision === 'ACCEPTED'
          ? 'Your department accepted this complaint'
          : 'Your department returned this complaint to the administrator'}
        {intake.decidedAt ? ` on ${formatDateTime(intake.decidedAt)}` : ''}.
        {intake.decision === 'REJECTED'
          ? ' The complaint is still open and keeps its reference number; an administrator decides where it goes next.'
          : ''}
      </p>
    )
  }

  // NOT ANSWERED, AND NOT ASKABLE EITHER. The question belongs to a complaint
  // that is waiting to be taken up; one that has moved on is not refused with
  // a disabled button and no explanation.
  if (!intake?.pending) {
    return (
      <p className="evidence-hint" role="status">
        This complaint is {caseStatus === 'resolved' ? 'resolved' : `no longer waiting to be taken up (${caseStatus ?? 'unknown status'})`}
        , so there is nothing to accept or return. Work on it continues in the panels below.
      </p>
    )
  }

  return (
    <>
      <p className="evidence-hint">
        This complaint was routed to your department
        {intake.askedAt ? ` on ${formatDateTime(intake.askedAt)}` : ''}. Accepting starts work on it
        and tells the citizen. Returning it does <strong>not</strong> close or reject the complaint:
        it stays open, keeps its reference number and its deadline, and an administrator decides
        where it goes next.
      </p>

      <div className="officer-case-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onDecide({ decision: 'ACCEPTED' })}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> Accept &amp; start work
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setReturning(true)}
          aria-expanded={returning}
          aria-controls={`intake-return-${grievanceId}`}
        >
          <Undo2 size={14} aria-hidden="true" /> Not for this department
        </button>
      </div>

      {returning && (
        <form
          id={`intake-return-${grievanceId}`}
          className="officer-intake-return"
          onSubmit={(event) => {
            event.preventDefault()
            onDecide({ decision: 'REJECTED', reason: reason.trim() })
          }}
        >
          <label className="officer-intake-label" htmlFor={`intake-reason-${grievanceId}`}>
            Why is this not your department&rsquo;s to act on?
          </label>
          <textarea
            id={`intake-reason-${grievanceId}`}
            className="officer-intake-textarea"
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="For example: this is a drainage blockage on a private plot, which the Sanitation department handles."
          />
          <p className="officer-intake-note">
            An administrator and the citizen both read this sentence. The complaint stays open.
          </p>
          <div className="officer-case-actions">
            <button
              type="submit"
              className="btn btn-danger"
              disabled={reason.trim().length < MIN_RETURN_REASON}
            >
              Return to the administrator
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setReturning(false)
                setReason('')
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </>
  )
}

// --- possible duplicates ---------------------------------------------------

function DuplicatePanel({ grievanceId, onDecide, announce }) {
  const [state, setState] = useState('loading')
  const [rows, setRows] = useState([])
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  const load = useCallback(() => {
    api
      .listDuplicateDecisionsFor(grievanceId)
      .then((response) => {
        setRows(Array.isArray(response) ? response : [])
        setError('')
        setState('ready')
      })
      .catch((caught) => {
        setRows([])
        setError(caught?.message ?? 'Possible duplicates could not be loaded.')
        setState('failed')
      })
  }, [grievanceId])

  // `announce` is a dependency, not a trigger for a second effect: it is
  // bumped by the drawer after a successful decision, and naming it here
  // re-reads the server without any state being set during a render.
  useEffect(() => {
    load()
  }, [load, attempt, announce])

  const retry = () => {
    setError('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" /> Loading possible duplicates&hellip;
      </p>
    )
  }
  if (state === 'failed') {
    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  }
  if (rows.length === 0) {
    return (
      <p className="evidence-hint" role="status">
        Nothing has been suggested as a possible duplicate of this case.
      </p>
    )
  }

  return (
    <div className="side-list">
      {rows.map((row) => {
        const other = row.grievanceId === grievanceId ? row.candidateId : row.grievanceId
        return (
          <div key={row.id} className="duplicate-decision-row">
            <div>
              <strong>{other}</strong>
              <span>
                {Math.round(row.similarity * 100)}% similar wording &middot; {row.sharedTerms}{' '}
                shared terms
              </span>
              {row.decision && (
                <span>
                  Recorded as <strong>{row.decision.decision}</strong> on{' '}
                  {formatDateTime(row.decision.decidedAt)}. Neither case was changed.
                </span>
              )}
            </div>

            {row.actionable && !row.decision && (
              <div className="officer-case-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onDecide({ row, other, decision: 'CONFIRMED' })}
                >
                  Same problem
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => onDecide({ row, other, decision: 'DISMISSED' })}
                >
                  Separate problems
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// --- the drafted resolution ------------------------------------------------

function ProposalPanel({ grievanceId, onDecide, announce }) {
  const [state, setState] = useState('loading')
  const [proposal, setProposal] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  const load = useCallback(() => {
    api
      .getProposal(grievanceId)
      .then((response) => {
        setProposal(response?.proposal ?? null)
        setError('')
        setState('ready')
      })
      .catch((caught) => {
        // 404 IS NOT A FAILURE HERE. It means the policy gate never cleared a
        // draft for this case, which is an ordinary and correct outcome.
        if (caught?.status === 404) {
          setProposal(null)
          setState('none')
          return
        }
        setError(caught?.message ?? 'The drafted resolution could not be loaded.')
        setState('failed')
      })
  }, [grievanceId])

  // Same shape as the duplicate panel: `announce` re-reads after a decision.
  useEffect(() => {
    load()
  }, [load, attempt, announce])

  const retry = () => {
    setError('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" /> Loading the drafted
        resolution&hellip;
      </p>
    )
  }
  if (state === 'failed') {
    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  }
  if (state === 'none' || !proposal?.offered) {
    return (
      <p className="evidence-hint" role="status">
        No resolution has been drafted for this case. The policy gate clears a draft only for
        categories where an automated reply is permitted.
      </p>
    )
  }

  return (
    <>
      <p className="officer-ai-label">
        <Sparkles size={13} aria-hidden="true" /> Generated by the resolution agent. It is a
        suggestion until an officer approves it.
      </p>

      <blockquote className="officer-ai-draft">{proposal.proposedText}</blockquote>

      {proposal.decided ? (
        <p className="evidence-hint" role="status">
          <CheckCircle2 size={13} aria-hidden="true" /> An officer already answered this draft:{' '}
          <strong>{proposal.officerDecision}</strong>
          {proposal.decidedAt ? ` on ${formatDateTime(proposal.decidedAt)}` : ''}.
        </p>
      ) : (
        <div className="officer-case-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onDecide({ decision: 'APPROVED', text: proposal.proposedText })}
          >
            <CheckCircle2 size={14} aria-hidden="true" /> Approve &amp; resolve
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onDecide({ decision: 'REJECTED', text: proposal.proposedText })}
          >
            Reject draft
          </button>
        </div>
      )}
    </>
  )
}

// --- the drawer ------------------------------------------------------------

export default function OfficerCaseDrawer({ caseRow, onClose, onCaseChanged }) {
  const sheetRef = useRef(null)
  const closeRef = useRef(null)
  const returnFocusRef = useRef(null)

  // The decision asked for but NOT yet confirmed. Nothing is sent from here.
  const [pendingProposal, setPendingProposal] = useState(null)
  const [pendingDuplicate, setPendingDuplicate] = useState(null)
  const [pendingIntake, setPendingIntake] = useState(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  // Bumped after a successful decision so the panels re-read the server.
  const [changed, setChanged] = useState(0)

  useEffect(() => {
    if (!caseRow) return undefined

    returnFocusRef.current = document.activeElement
    // The close control, never anything consequential: opening a drawer must
    // not place focus on a control that does something.
    closeRef.current?.focus()

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        // A dialog is open on top of this one; it owns Escape.
        if (pendingProposal || pendingDuplicate || pendingIntake || busy) return
        onClose?.()
        return
      }
      if (event.key !== 'Tab') return

      const focusable = sheetRef.current?.querySelectorAll(
        'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      )
      if (!focusable || focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const returnTo = returnFocusRef.current
      returnTo?.focus?.()
    }
  }, [caseRow, onClose, pendingProposal, pendingDuplicate, pendingIntake, busy])

  if (!caseRow) return null

  const due = dueState(caseRow)
  const overdue = isOverdue(caseRow)

  async function confirmProposal() {
    const decision = pendingProposal?.decision
    setPendingProposal(null)
    setBusy(true)
    setFailure('')
    try {
      await api.decideProposal(caseRow.id, decision)
      setNotice(
        decision === 'APPROVED'
          ? 'Approved. The case is resolved and the citizen has been sent the approved text.'
          : 'Rejected. The case stays open and the citizen was not contacted.',
      )
      setChanged((current) => current + 1)
      // The queue behind the drawer now holds a stale status.
      onCaseChanged?.()
    } catch (caught) {
      setFailure(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setBusy(false)
    }
  }

  async function confirmIntake() {
    const target = pendingIntake
    setPendingIntake(null)
    setBusy(true)
    setFailure('')
    try {
      await api.decideIntake(caseRow.id, target.decision, target.reason ?? '')
      setNotice(
        target.decision === 'ACCEPTED'
          ? 'Accepted. The complaint is now in progress and the citizen has been told work has started.'
          : 'Returned to the administrator. The complaint is still open, keeps its reference number, and the citizen has been told it is being re-checked.',
      )
      setChanged((current) => current + 1)
      // The queue behind the drawer now holds a stale status.
      onCaseChanged?.()
    } catch (caught) {
      setFailure(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDuplicate() {
    const target = pendingDuplicate
    setPendingDuplicate(null)
    setBusy(true)
    setFailure('')
    try {
      await api.decideDuplicate(target.row.id, target.decision, newRequestKey())
      setNotice(
        target.decision === 'CONFIRMED'
          ? `Recorded: this case and ${target.other} describe the same problem. Neither case was changed.`
          : `Recorded: this case and ${target.other} are separate problems. Neither case was changed.`,
      )
      setChanged((current) => current + 1)
    } catch (caught) {
      setFailure(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="drawer-backdrop" onMouseDown={() => !busy && onClose?.()}>
      <aside
        ref={sheetRef}
        className="officer-case-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="officer-case-drawer-title"
        aria-describedby="officer-case-drawer-reference"
        // A click inside the sheet must not reach the backdrop's handler.
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="officer-case-drawer-head">
          <div>
            <span className="officer-case-drawer-eyebrow" id="officer-case-drawer-reference">
              {caseRow.id}
            </span>
            <h2 id="officer-case-drawer-title">{caseRow.title}</h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn"
            onClick={() => onClose?.()}
            disabled={busy}
            aria-label="Close the case view"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="officer-case-drawer-body">
          <div className="officer-case-drawer-badges">
            <StatusBadge status={caseRow.status} />
            <PriorityBadge priority={caseRow.priority} />
            {caseRow.escalated && (
              <span className="pill pill-danger">
                <TriangleAlert size={12} aria-hidden="true" /> Escalated
              </span>
            )}
            {overdue && (
              <span className="pill pill-danger">
                <AlarmClock size={12} aria-hidden="true" /> Overdue
              </span>
            )}
          </div>

          <dl className="officer-case-facts">
            <div>
              <dt>Category</dt>
              <dd>{caseRow.category ?? '—'}</dd>
            </div>
            <div>
              <dt>Department</dt>
              <dd>
                {caseRow.department ?? '—'}
                {caseRow.departmentId ? ` · ${caseRow.departmentId}` : ''}
              </dd>
            </div>
            <div>
              <dt>Raised</dt>
              <dd>{caseRow.createdAt ? formatDateTime(caseRow.createdAt) : '—'}</dd>
            </div>
            <div>
              <dt>
                <CalendarClock size={13} aria-hidden="true" /> Due
              </dt>
              <dd className={due.tone === 'late' ? 'officer-due-late' : undefined}>{due.label}</dd>
            </div>
          </dl>

          {/* Announced, not merely shown: a decision changes this page. */}
          {notice && (
            <div className="inline-success" role="status" aria-live="polite">
              <CheckCircle2 size={14} aria-hidden="true" /> {notice}
            </div>
          )}
          {failure && (
            <div className="form-error" role="status" aria-live="polite">
              <TriangleAlert size={14} aria-hidden="true" /> {failure}
            </div>
          )}

          {/*
            THE SECURITY NOTE (extension 02), ABOVE EVERYTHING ELSE ON THE CASE.

            It sits here because its whole purpose is to change how the officer
            reads what follows. It renders NOTHING AT ALL for a case that was
            not flagged, so there is no reassuring badge on a complaint nobody
            examined - and it never quotes the text that matched, which is in
            the complaint where it belongs and can be read in context.
          */}
          <PanelBoundary label="The security note">
            <OfficerSecurityNotice grievanceId={caseRow.id} announce={changed} />
          </PanelBoundary>

          {/* Extension 07. Renders nothing at all for a case that has never
              escalated, which is almost all of them. */}
          <PanelBoundary label="The escalation history">
            <OfficerEscalationPanel grievanceId={caseRow.id} announce={changed} />
          </PanelBoundary>

          {/*
            THE FIRST QUESTION, AND THEREFORE THE FIRST PANEL. Every panel
            below this one assumes the department is going to act on the
            complaint; this is where that is actually decided. It sits under
            the security and escalation notices because those change how the
            case should be read before it is answered.
          */}
          <section className="officer-case-section" aria-label="Accept or return this complaint">
            <h3>
              <ClipboardCheck size={14} aria-hidden="true" /> Is this complaint for your department?
            </h3>
            <PanelBoundary label="The accept-or-return panel">
              <IntakePanel
                grievanceId={caseRow.id}
                caseStatus={caseRow.status}
                announce={changed}
                onDecide={setPendingIntake}
              />
            </PanelBoundary>
          </section>

          <section className="officer-case-section" aria-label="Photographs">
            <h3>
              <ShieldCheck size={14} aria-hidden="true" /> Photographs from the citizen
            </h3>
            <PanelBoundary label="The photographs">
              <OfficerEvidencePanel grievanceId={caseRow.id} />
            </PanelBoundary>
          </section>

          <section className="officer-case-section" aria-label="Possible duplicates">
            <h3>
              <Copy size={14} aria-hidden="true" /> Possible duplicates
            </h3>
            <p className="evidence-hint">
              Deciding records a judgement. Nothing is merged, nothing is closed, and both
              reference numbers are kept.
            </p>
            <PanelBoundary label="Possible duplicates">
              <DuplicatePanel
                grievanceId={caseRow.id}
                announce={changed}
                onDecide={setPendingDuplicate}
              />
            </PanelBoundary>
          </section>

          <section className="officer-case-section" aria-label="Drafted resolution">
            <h3>
              <FileText size={14} aria-hidden="true" /> Drafted resolution
            </h3>
            <PanelBoundary label="The drafted resolution">
              <ProposalPanel
                grievanceId={caseRow.id}
                announce={changed}
                onDecide={setPendingProposal}
              />
            </PanelBoundary>
          </section>

          {/*
            LINKED DEPARTMENT TASKS (extension 03). Its own panel with its own
            loading, empty and error states, exactly like the three above, so a
            task problem never stops an officer reading the rest of the case.
            It also states why the complaint cannot be closed while required
            work is outstanding.
          */}
          <section className="officer-case-section" aria-label="Linked department tasks">
            <h3>
              <ListChecks size={14} aria-hidden="true" /> Linked tasks
            </h3>
            <PanelBoundary label="The linked tasks">
              <OfficerTaskPanel
                grievanceId={caseRow.id}
                announce={changed}
                onChange={() => {
                  setChanged((current) => current + 1)
                  // Completing a task can make the case closable, so the queue
                  // behind the drawer now holds a stale view of it.
                  onCaseChanged?.()
                }}
              />
            </PanelBoundary>
          </section>

          {/*
            FIELD VERIFICATION (extension 04). Its own panel, its own states,
            beside the other four - and the only one on this drawer that can
            attach a photograph, because the "after" picture is the
            department's claim that work was done rather than the citizen's
            account of a problem.
          */}
          <section className="officer-case-section" aria-label="Field verification">
            <h3>
              <ScanSearch size={14} aria-hidden="true" /> Field verification
            </h3>
            <PanelBoundary label="Field verification">
              <OfficerVerificationPanel
                grievanceId={caseRow.id}
                announce={changed}
                onChange={() => {
                  setChanged((current) => current + 1)
                  // Attaching evidence changes what the queue behind the drawer
                  // would show for this case.
                  onCaseChanged?.()
                }}
              />
            </PanelBoundary>
          </section>

          <p className="officer-case-note">
            <ShieldCheck size={13} aria-hidden="true" /> The complaint text and the citizen&rsquo;s
            contact details are not released to department officers. You can act on this case from
            its photographs, its deadline and the drafted resolution.
          </p>
        </div>
      </aside>

      {/*
        ACCEPTING AND RETURNING ARE BOTH CONFIRMED, AND FOR DIFFERENT REASONS.
        Accepting tells the citizen work has started, which is a promise made
        in the department's name. Returning sends an officer's written reason
        to an administrator AND to the citizen, and the reason is shown back
        inside the dialog so it is read once more before it goes.

        THE DIALOG IS ALSO WHERE THE LIMIT IS STATED: a return closes nothing.
      */}
      <ConfirmDialog
        open={pendingIntake !== null}
        busy={busy}
        title={
          pendingIntake?.decision === 'ACCEPTED'
            ? `Accept ${caseRow.id} and start work?`
            : `Return ${caseRow.id} to the administrator?`
        }
        consequence={
          pendingIntake?.decision === 'ACCEPTED'
            ? 'The complaint moves to In progress and the citizen is told your department has taken it up. It is not resolved by this.'
            : 'The complaint stays open, keeps its reference number and keeps its deadline. Nothing is closed or rejected. An administrator is asked to re-route it, and both they and the citizen are sent the reason below.'
        }
        detail={pendingIntake?.reason ?? null}
        confirmLabel={
          pendingIntake?.decision === 'ACCEPTED' ? 'Accept & start work' : 'Return to administrator'
        }
        tone={pendingIntake?.decision === 'ACCEPTED' ? 'primary' : 'danger'}
        onCancel={() => setPendingIntake(null)}
        onConfirm={confirmIntake}
      />

      {/*
        THE CONSEQUENCE IS NAMED BEFORE ANYTHING HAPPENS, and the text that
        will be sent is shown again inside the dialog. Approving resolves the
        case and sends the citizen that exact text; it cannot be undone here.
      */}
      <ConfirmDialog
        open={pendingProposal !== null}
        busy={busy}
        title={
          pendingProposal?.decision === 'APPROVED'
            ? `Approve the drafted resolution for ${caseRow.id}?`
            : `Reject the draft for ${caseRow.id}?`
        }
        consequence={
          pendingProposal?.decision === 'APPROVED'
            ? 'This resolves the case and sends the citizen the text below. It cannot be undone from this screen.'
            : 'The case stays open and the citizen is not contacted. The decision is recorded against you.'
        }
        detail={pendingProposal?.text ?? null}
        confirmLabel={
          pendingProposal?.decision === 'APPROVED' ? 'Approve & resolve' : 'Reject draft'
        }
        tone={pendingProposal?.decision === 'APPROVED' ? 'primary' : 'danger'}
        onCancel={() => setPendingProposal(null)}
        onConfirm={confirmProposal}
      />

      <ConfirmDialog
        open={pendingDuplicate !== null}
        busy={busy}
        title={
          pendingDuplicate?.decision === 'CONFIRMED'
            ? `Record ${caseRow.id} and ${pendingDuplicate?.other} as the same problem?`
            : `Record ${caseRow.id} and ${pendingDuplicate?.other} as separate problems?`
        }
        consequence="This records your judgement and nothing else. Neither case is merged or closed, both reference numbers are kept, and no citizen is contacted."
        confirmLabel={
          pendingDuplicate?.decision === 'CONFIRMED' ? 'Record as the same' : 'Record as separate'
        }
        tone="primary"
        onCancel={() => setPendingDuplicate(null)}
        onConfirm={confirmDuplicate}
      />
    </div>
  )
}
