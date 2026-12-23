import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import OfficerNav from './OfficerNav'

// ---------------------------------------------------------------------------
// The officer's landing page: duplicate suggestions in their own department
// that nobody has decided yet.
//
// SCOPE, STATED HONESTLY. This is not a case list. An officer has no
// department-scoped view of grievances, because no such access model has been
// approved - so this page lists the only thing an officer is authorised to act
// on, and the server scopes it in SQL rather than trusting this page.
//
// Nothing here decides anything; every row is a link to the review screen.
// ---------------------------------------------------------------------------

export default function OfficerHome() {
  const { user } = useAuth()
  const [rows, setRows] = useState([])
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    api
      .getPendingDuplicates()
      .then((response) => {
        if (cancelled) return
        setRows(Array.isArray(response?.data) ? response.data : [])
        setState('ready')
      })
      .catch((caught) => {
        if (cancelled) return
        setError(caught?.message ?? 'Unable to load your review queue.')
        setState('failed')
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="page-stack">
      <OfficerNav />
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Possible duplicates awaiting your review</h2>
            <p className="card-subtitle">
              Only cases in your department. Deciding records a judgement — nothing is merged or
              closed, and every reference number is kept.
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
            <p className="muted-text">Nothing is waiting for your review.</p>
          ) : (
            <div className="side-list">
              {rows.map((row) => (
                <div key={row.id} className="side-item">
                  <Link to={`/officer/grievances/${encodeURIComponent(row.grievanceId)}`}>
                    {row.grievanceId} · {row.candidateId}
                  </Link>
                  <span>
                    {Math.round(row.similarity * 100)}% similar wording · {row.sharedTerms} shared
                    terms
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
