import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ClipboardList, RefreshCw, ShieldCheck } from 'lucide-react'
import { api } from '../api/client'
import ConfirmDialog from '../components/ConfirmDialog'
import SkeletonRows from '../components/SkeletonRows'
import { useAuth } from '../context/useAuth'
import OfficerPageHeader from './OfficerPageHeader'

// ---------------------------------------------------------------------------
// The officer's duplicate review for ONE case.
//
// WHAT A DECISION IS, AND IS NOT. Confirming records that this officer judged
// two complaints to describe the same problem. It merges nothing, closes
// nothing, rejects nothing and changes no status, and both reference numbers
// stay exactly as they were. The wording here says so plainly, because an
// interface that implies a merge is as dangerous as one that performs it.
//
// THE CONTROLS ARE ADVISORY. They are shown only when the server reports
// `actionable`, but hiding a button is not authorization: every submission is
// re-checked against the database - role, department of both grievances, and
// whether a decision already stands. See routes/duplicates.js.
// ---------------------------------------------------------------------------

// WHY THIS IS NOT "DEPARTMENT NOT ASSIGNED" ANY MORE.
//
// The server distinguishes two refusals - a side with no department at all
// ("Department not assigned"), and a pair belonging to someone else ("This
// case belongs to another department"). The response collapses both into the
// single boolean `departmentResolved`, so this one line stood in for both, and
// a pair that was plainly assigned to another department was reported to the
// officer as unassigned.
//
// Rather than invent a distinction the payload does not carry, this says the
// thing that is true in BOTH cases: the pair is not this officer's to decide.
const NO_DEPARTMENT = 'Not your department — decision unavailable.'

/** A key that makes a retry idempotent rather than a second decision. */
function newRequestKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export default function OfficerDuplicates() {
  const { id } = useParams()
  const { user } = useAuth()
  const [rows, setRows] = useState([])
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')
  const [pendingId, setPendingId] = useState(null)
  // The decision asked for but not yet confirmed, and the sentence announced
  // to a screen reader once one is recorded.
  const [pending, setPending] = useState(null)
  const [announcement, setAnnouncement] = useState('')

  // Promise form rather than an async effect body: calling an async loader
  // directly from useEffect makes the first setState look synchronous to the
  // linter, and this component has no reason to add a warning the rest of the
  // app does not already carry.
  const load = useCallback(
    () =>
      api
        .listDuplicateDecisionsFor(id)
        .then((response) => {
          // Already unwrapped by the client: `response` IS the array.
          setRows(Array.isArray(response) ? response : [])
          setState('ready')
        })
        .catch((caught) => {
          setError(caught?.message ?? 'Unable to load duplicate suggestions.')
          setState('failed')
        }),
    [id],
  )

  useEffect(() => {
    if (!id) return undefined
    let cancelled = false
    load().then(() => {
      if (cancelled) return
    })
    return () => {
      cancelled = true
    }
  }, [id, load])

  async function decide(suggestionId, decision, otherId) {
    setPendingId(suggestionId)
    setError('')
    setPending(null)
    setAnnouncement('')
    try {
      await api.decideDuplicate(suggestionId, decision, newRequestKey())
      await load()
      // SAID OUT LOUD, NOT ONLY REDRAWN.
      //
      // The outcome of a decision used to be visible only as a changed row. A
      // screen-reader user got no announcement at all - the page simply became
      // different somewhere they were not reading.
      setAnnouncement(
        decision === 'CONFIRMED'
          ? `Recorded: ${id} and ${otherId} describe the same problem. Neither case was changed.`
          : `Recorded: ${id} and ${otherId} are not duplicates. Neither case was changed.`,
      )
    } catch (caught) {
      setError(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setPendingId(null)
    }
  }

  return (
    <div className="page-stack">
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">Possible duplicates for {id}</h1>
      <OfficerPageHeader
        title={`Possible duplicates · ${id}`}
        subtitle="Record a judgement on similar cases. Nothing is merged or closed, and every reference number is kept."
        actions={
          <>
            <span className="pill">
              <ShieldCheck size={14} aria-hidden="true" /> {user?.departmentId ?? 'No department'}
            </span>
            <Link to="/officer/complaints" className="btn btn-secondary">
              <ClipboardList size={14} aria-hidden="true" /> Case list
            </Link>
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
          </>
        }
      />

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Suggested matches</h2>
            <p className="card-subtitle">
              Your decision is recorded as a judgement. Nothing is merged or closed, and both
              reference numbers are kept.
            </p>
          </div>
        </div>

        <div className="card-body">
          {/*
            ONE LIVE REGION FOR THIS SCREEN'S OUTCOMES.

            Rendered unconditionally and left empty when there is nothing to
            say. A live region that is added to the page at the same moment it
            gets its text is frequently not announced at all - the reader has
            to be watching the region before the change happens.
          */}
          <p className="inline-success" role="status" aria-live="polite">
            {announcement}
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}

          {state === 'loading' ? (
            <SkeletonRows rows={2} variant="row" label="Loading possible duplicates…" />
          ) : state === 'failed' ? (
            <div className="empty-state empty-state-error">
              <p>Possible duplicates could not be loaded.</p>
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
              <p>No similar cases were suggested for this complaint.</p>
              <span className="muted-text">
                Suggestions appear when another complaint uses closely matching wording.
              </span>
            </div>
          ) : (
            <div className="side-list">
              {rows.map((row) => {
                const other = row.candidateId === id ? row.grievanceId : row.candidateId
                return (
                  <div key={row.id} className="duplicate-decision-row">
                    <div className="side-item">
                      <strong>{other}</strong>
                      <span>
                        {Math.round(row.similarity * 100)}% similar wording · {row.sharedTerms}{' '}
                        shared terms
                      </span>
                    </div>

                    {row.decision ? (
                      <p className="muted-text">
                        Recorded as <strong>{row.decision.decision}</strong> on{' '}
                        {row.decision.decidedAt}. Neither case was changed.
                      </p>
                    ) : !row.departmentResolved ? (
                      <p className="muted-text">{NO_DEPARTMENT}</p>
                    ) : row.actionable ? (
                      <div className="button-row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={pendingId === row.id}
                          onClick={() => setPending({ row, other, decision: 'CONFIRMED' })}
                        >
                          Same problem
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={pendingId === row.id}
                          onClick={() => setPending({ row, other, decision: 'DISMISSED' })}
                        >
                          Not a duplicate
                        </button>
                      </div>
                    ) : (
                      <p className="muted-text">
                        This case is not in your department, so you cannot decide it.
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          )}

        </div>
      </section>

      {/*
        WHAT THE DIALOG IS CAREFUL TO SAY. A duplicate decision is a judgement
        that is recorded; it merges nothing and closes nothing. An officer who
        believes they are about to merge two citizens' complaints would hesitate
        over the wrong thing, so the dialog states the limit as plainly as the
        consequence.
      */}
      <ConfirmDialog
        open={pending !== null}
        busy={pendingId !== null}
        title={
          pending?.decision === 'CONFIRMED'
            ? `Record ${id} and ${pending?.other} as the same problem?`
            : `Record ${id} and ${pending?.other} as separate problems?`
        }
        consequence={
          pending?.decision === 'CONFIRMED'
            ? 'Your judgement is recorded against your name. Nothing is merged or closed, both reference numbers are kept, and no citizen is contacted. It cannot be undone from this screen.'
            : 'Your judgement is recorded against your name, and the suggestion stops being offered. Neither case is changed. It cannot be undone from this screen.'
        }
        confirmLabel={pending?.decision === 'CONFIRMED' ? 'Record as the same' : 'Record as separate'}
        cancelLabel="Go back"
        onCancel={() => setPending(null)}
        onConfirm={() => pending && decide(pending.row.id, pending.decision, pending.other)}
      />
    </div>
  )
}
