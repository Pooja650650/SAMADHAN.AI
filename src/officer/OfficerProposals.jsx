import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, FileText, RefreshCw, Search, ShieldCheck, XCircle } from 'lucide-react'
import { api } from '../api/client'
import ConfirmDialog from '../components/ConfirmDialog'
import PriorityBadge from '../components/PriorityBadge'
import SkeletonRows from '../components/SkeletonRows'
import { useAuth } from '../context/useAuth'
import OfficerPageHeader from './OfficerPageHeader'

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
  const [query, setQuery] = useState('')
  const [priority, setPriority] = useState('all')
  // The decision an officer has asked for but not yet confirmed. Null until
  // they click; nothing is sent while it is set.
  const [pending, setPending] = useState(null)

  const canDecide = user?.role === 'officer'

  // FILTERED IN THE BROWSER, OVER DATA ALREADY FETCHED.
  //
  // The queue is a department's pending drafts - tens, not thousands - and it
  // arrives in one response. Adding a server-side search would mean a new
  // endpoint and a new set of authorisation questions for no benefit the
  // officer can perceive.
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (priority !== 'all' && row.priority !== priority) return false
      if (!needle) return true
      return [row.id, row.title, row.category, row.department]
        .filter((value) => typeof value === 'string')
        .some((value) => value.toLowerCase().includes(needle))
    })
  }, [rows, query, priority])

  // One fetch, used by the first render and by the reload after a decision.
  // The component already starts in the loading state, so this never sets it
  // again on mount - which is also what keeps the effect below from starting
  // a second render for nothing.
  const load = () =>
    api
      .getProposalQueue()
      .then((response) => {
        // The client unwraps the envelope, so `response` IS the queue array.
        // Reading response.data gave undefined and this screen showed "nothing
        // waiting" however many drafts were queued.
        setRows(Array.isArray(response) ? response : [])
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
        setRows(Array.isArray(response) ? response : [])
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
    setPending(null)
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
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">Resolution proposals</h1>
      <OfficerPageHeader
        title="Resolution proposals"
        subtitle="Review drafted replies cleared by the policy gate before anything is sent."
        actions={
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              setState('loading')
              setError('')
              load()
            }}
          >
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        }
      />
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

          {/*
            SEARCH AND FILTER, OVER REAL DATA ONLY. Both read the queue this
            screen already holds. Nothing here implies a capability the server
            does not have - there is no date range, no assignee and no status
            filter, because this queue has exactly one status.
          */}
          {state === 'ready' && rows.length > 0 && (
            <div className="toolbar">
              <div className="toolbar-search">
                <Search size={14} aria-hidden="true" />
                <label className="sr-only" htmlFor="proposal-search">
                  Search drafted resolutions
                </label>
                <input
                  id="proposal-search"
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search by case, title, category…"
                />
              </div>
              <label className="sr-only" htmlFor="proposal-priority">
                Filter by priority
              </label>
              <select
                id="proposal-priority"
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              >
                <option value="all">All priorities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
              <span className="toolbar-count" role="status" aria-live="polite">
                {visible.length} of {rows.length} shown
              </span>
            </div>
          )}

          {state === 'loading' ? (
            <SkeletonRows rows={3} label="Loading drafted resolutions…" />
          ) : state === 'failed' ? (
            // RETRY, NOT A DEAD END. The message itself is rendered once,
            // above; what was missing here was any way to try again without
            // reloading the whole application.
            <div className="empty-state empty-state-error">
              <p>Drafted resolutions could not be loaded.</p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setState('loading')
                  setError('')
                  load()
                }}
              >
                <RefreshCw size={14} aria-hidden="true" /> Try again
              </button>
            </div>
          ) : rows.length === 0 ? (
            <div className="empty-state">
              <CheckCircle2 size={22} aria-hidden="true" />
              <p>No drafted resolution is waiting for a decision.</p>
              <span className="muted-text">
                Drafts appear here when an agent writes one and the policy gate clears it.
              </span>
            </div>
          ) : visible.length === 0 ? (
            <div className="empty-state">
              <p>No drafted resolution matches this search.</p>
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  setQuery('')
                  setPriority('all')
                }}
              >
                Clear the filters
              </button>
            </div>
          ) : (
            <div className="proposal-list">
              {visible.map((row) => (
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
                      {/*
                        BOTH ANSWERS ARE CONFIRMED, NOT JUST THE APPROVAL.
                        Rejecting is also recorded against this officer and
                        also cannot be taken back; only its consequence
                        differs, and the dialog says which.
                      */}
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busyId === row.id}
                        onClick={() => setPending({ row, decision: 'APPROVED' })}
                      >
                        <CheckCircle2 size={14} /> Approve &amp; resolve
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busyId === row.id}
                        onClick={() => setPending({ row, decision: 'REJECTED' })}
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

      {/*
        THE CONSEQUENCE IS NAMED, AND THE CITIZEN'S TEXT IS SHOWN AGAIN.

        An officer approving a draft is sending a member of the public a letter
        they did not write. Repeating it inside the dialog means the last thing
        they read before confirming is the thing that will be sent, rather than
        a row they scrolled past.
      */}
      <ConfirmDialog
        open={pending !== null}
        busy={busyId !== null}
        title={
          pending?.decision === 'APPROVED'
            ? `Approve and resolve ${pending?.row.id}?`
            : `Reject the draft for ${pending?.row.id}?`
        }
        consequence={
          pending?.decision === 'APPROVED'
            ? 'This resolves the case and sends the citizen the text below. It cannot be undone from this screen.'
            : 'This records your rejection against the draft. The case stays open and the citizen is not contacted. It cannot be undone from this screen.'
        }
        detail={
          pending?.decision === 'APPROVED' ? (
            <>
              <span className="dialog-detail-label">Text that will be sent</span>
              <p>{pending?.row.proposal?.proposedText}</p>
            </>
          ) : null
        }
        confirmLabel={pending?.decision === 'APPROVED' ? 'Approve & resolve' : 'Reject draft'}
        cancelLabel="Go back"
        tone={pending?.decision === 'APPROVED' ? 'primary' : 'danger'}
        onCancel={() => setPending(null)}
        onConfirm={() => pending && decide(pending.row.id, pending.decision)}
      />
    </div>
  )
}
