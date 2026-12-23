import { useEffect, useState } from 'react'
import { CheckCircle2, FileText, ShieldCheck, XCircle } from 'lucide-react'
import { api } from '../api/client'
import PriorityBadge from '../components/PriorityBadge'
import { useAuth } from '../context/useAuth'
import OfficerNav from './OfficerNav'

// ---------------------------------------------------------------------------
// Drafted resolutions waiting for an officer to answer.
//
// WHY THIS SCREEN EXISTS. The Resolution Agent drafts a reply during intake
// and the policy gate decides whether that draft may be shown to a person.
// Everything up to that point is visible in the Langfuse trace - but the
// answer is an HTTP call, so the one place a human decision can actually be
// SEEN is here.
//
// WHAT APPROVING DOES, SAID ON THE SCREEN. Approving resolves the case and
// sends the citizen this exact text. That is a real consequence and the
// wording below states it before the button rather than after, because an
// officer should not have to infer what a control does.
//
// THE SERVER DECIDES, NOT THIS PAGE. An admin can load this queue and will be
// refused a decision with a 403; the buttons are rendered from the user's role
// as a convenience, and the refusal is re-authorised from the database on
// every request. Rendering is not permission.
// ---------------------------------------------------------------------------

export default function OfficerProposals() {
  const { user } = useAuth()
  const [rows, setRows] = useState([])
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [done, setDone] = useState(null)

  const canDecide = user?.role === 'officer'

  // One fetch, used by the first render and by the reload after a decision.
  // The component already starts in the loading state, so this never sets it
  // again on mount - which is also what keeps the effect below from starting
  // a second render for nothing.
  const load = () =>
    api
      .getProposalQueue()
      .then((response) => {
        setRows(Array.isArray(response?.data) ? response.data : [])
        setState('ready')
      })
      .catch((caught) => {
        setError(caught?.message ?? 'Unable to load drafted resolutions.')
        setState('failed')
      })

  useEffect(() => {
    let cancelled = false
    api
      .getProposalQueue()
      .then((response) => {
        if (cancelled) return
        setRows(Array.isArray(response?.data) ? response.data : [])
        setState('ready')
      })
      .catch((caught) => {
        if (cancelled) return
        setError(caught?.message ?? 'Unable to load drafted resolutions.')
        setState('failed')
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function decide(grievanceId, decision) {
    setBusyId(grievanceId)
    setError('')
    try {
      await api.decideProposal(grievanceId, decision)
      setDone({ id: grievanceId, decision })
      // AWAITED, so the buttons stay disabled until the queue agrees with the
      // decision. Releasing them earlier left a decided row on screen with
      // live controls, and a second click on it answers a proposal that is no
      // longer pending - the server refuses with 409, so nothing is corrupted,
      // but the officer is shown an error for doing something reasonable.
      //
      // Reloading rather than removing the row locally: the queue is derived
      // server-side from the audit trail and the timeline, and guessing at the
      // new state here could show something the database does not agree with.
      await load()
    } catch (caught) {
      setError(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="page-stack">
      <OfficerNav />
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Drafted resolutions awaiting your approval</h2>
            <p className="card-subtitle">
              An agent wrote each draft and the policy gate cleared it. Nothing has been sent.
              <strong> Approving resolves the case and sends the citizen this text.</strong>{' '}
              Rejecting leaves the case open.
            </p>
          </div>
          <span className="pill">
            <ShieldCheck size={14} /> {user?.departmentId ?? 'No department'}
          </span>
        </div>

        <div className="card-body">
          {done && (
            <div className="inline-success" role="status" aria-live="polite">
              {done.id} — {done.decision === 'APPROVED' ? 'approved and resolved.' : 'rejected; the case stays open.'}
            </div>
          )}
          {/*
            Rendered ONCE. The failed branch below used to repeat the same
            message, so a load failure showed it twice. This is the single
            place an error appears, and it is announced rather than only shown.
          */}
          {error && (
            <div className="form-error" role="status" aria-live="polite">
              {error}
            </div>
          )}

          {!canDecide && state === 'ready' && (
            <p className="muted-text">
              You can read every department here. Deciding is departmental work, so only an
              officer of the owning department may approve or reject.
            </p>
          )}

          {state === 'loading' ? (
            <p className="muted-text" role="status" aria-live="polite">
              Loading…
            </p>
          ) : state === 'failed' ? (
            // The message itself is rendered once, above. Repeating it here
            // showed a failed load twice over.
            <p className="muted-text">Drafted resolutions could not be loaded.</p>
          ) : rows.length === 0 ? (
            <p className="muted-text">No drafted resolution is waiting for a decision.</p>
          ) : (
            <div className="proposal-list">
              {rows.map((row) => (
                <article key={row.id} className="proposal-card">
                  <header className="proposal-head">
                    <div>
                      <strong>{row.id}</strong> · {row.title}
                      <div className="muted-text">
                        {row.department} · {row.category}
                      </div>
                    </div>
                    <PriorityBadge priority={row.priority} />
                  </header>

                  {/*
                    THE EVIDENCE, NOT JUST THE DRAFT. An officer approving text
                    they did not write deserves to see what cleared it and how
                    sure the model claimed to be - and the confidence is the
                    MODEL's claim about its own draft, which is why it is
                    labelled that way rather than as a system score.
                  */}
                  <dl className="proposal-meta">
                    <div>
                      <dt>Policy gate</dt>
                      <dd>
                        {row.proposal?.gateDecision} · rule {row.proposal?.ruleId}
                      </dd>
                    </div>
                    <div>
                      <dt>Model&rsquo;s own confidence</dt>
                      <dd>
                        {typeof row.proposal?.confidence === 'number'
                          ? `${Math.round(row.proposal.confidence * 100)}%`
                          : 'not stated'}
                      </dd>
                    </div>
                    <div>
                      <dt>Drafted by</dt>
                      <dd>{row.proposal?.model ?? 'unknown model'}</dd>
                    </div>
                  </dl>

                  <div className="proposal-draft">
                    <span className="proposal-draft-label">
                      <FileText size={13} /> Proposed reply to the citizen
                    </span>
                    <p>{row.proposal?.proposedText}</p>
                  </div>

                  {canDecide && (
                    <div className="proposal-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busyId === row.id}
                        onClick={() => decide(row.id, 'APPROVED')}
                      >
                        <CheckCircle2 size={14} /> Approve &amp; resolve
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyId === row.id}
                        onClick={() => decide(row.id, 'REJECTED')}
                      >
                        <XCircle size={14} /> Reject
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
