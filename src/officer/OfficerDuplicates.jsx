import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, ShieldCheck } from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'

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

const NO_DEPARTMENT = 'Department not assigned — decision unavailable.'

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

  // Promise form rather than an async effect body: calling an async loader
  // directly from useEffect makes the first setState look synchronous to the
  // linter, and this component has no reason to add a warning the rest of the
  // app does not already carry.
  const load = useCallback(
    () =>
      api
        .listDuplicateDecisionsFor(id)
        .then((response) => {
          setRows(Array.isArray(response?.data) ? response.data : [])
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

  async function decide(suggestionId, decision) {
    setPendingId(suggestionId)
    setError('')
    try {
      await api.decideDuplicate(suggestionId, decision, newRequestKey())
      await load()
    } catch (caught) {
      setError(caught?.message ?? 'The decision could not be recorded.')
    } finally {
      setPendingId(null)
    }
  }

  return (
    <div className="page-stack">
      <Link to="/officer" className="back-link">
        <ArrowLeft size={14} /> Back to my department
      </Link>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Possible duplicates · {id}</h2>
            <p className="card-subtitle">
              Your decision is recorded as a judgement. Nothing is merged or closed, and both
              reference numbers are kept.
            </p>
          </div>
          <span className="pill">
            <ShieldCheck size={14} /> {user?.departmentId ?? 'No department'}
          </span>
        </div>

        <div className="card-body">
          {state === 'loading' ? (
            <p className="muted-text">Loading…</p>
          ) : state === 'failed' ? (
            <p className="muted-text">{error}</p>
          ) : rows.length === 0 ? (
            <p className="muted-text">No similar cases were suggested for this complaint.</p>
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
                          onClick={() => decide(row.id, 'CONFIRMED')}
                        >
                          Same problem
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={pendingId === row.id}
                          onClick={() => decide(row.id, 'DISMISSED')}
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

          {error && state === 'ready' ? <p className="muted-text">{error}</p> : null}
        </div>
      </section>
    </div>
  )
}
