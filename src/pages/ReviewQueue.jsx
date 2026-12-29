import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronRight, EyeOff, ShieldAlert, TriangleAlert } from 'lucide-react'
import EmptyState from '../components/EmptyState'
import PageHeader from '../components/PageHeader'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

// ---------------------------------------------------------------------------
// "Needs Attention" — grievances whose latest human-review demand is still
// outstanding.
//
// The name is deliberate. The server derives this from an append-only audit
// log plus the timeline: a demand is discharged when an Officer acts on the
// case afterwards. That is a PROXY for review, not a formal acknowledgement —
// an unrelated internal note discharges it just as a deliberate review would.
// Calling the page "Unacknowledged" or "Reviewed" would claim more than the
// data supports.
//
// This page is read-only. It offers no acknowledge, resolve or dismiss action,
// so nothing here can change a grievance's status or clear its demand.
// ---------------------------------------------------------------------------

/** A short, honest reason a case is in the queue. */
function reviewReason(review) {
  if (review.ambiguous) return 'History incomplete — kept in view'
  if (review.decision && review.decision !== 'ALLOW') return `Policy gate: ${review.decision}`
  if (review.ruleId) return `Rule ${review.ruleId}`
  return 'Flagged for human review'
}

export default function ReviewQueue() {
  const navigate = useNavigate()
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false

    api
      .getReviewQueue()
      .then((response) => {
        if (cancelled) return
        // The client unwraps { data, meta }, so `response` IS the queue array.
        // Reading response.data gave undefined and this page reported "nothing
        // needs attention" however many demands were outstanding.
        setRows(Array.isArray(response) ? response : [])
        setLoading(false)
      })
      .catch((requestError) => {
        if (cancelled) return
        setError(requestError.message ?? 'The review queue could not be loaded.')
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [])

  const open = (id) => navigate(`/grievances/${id}`)

  return (
    <div className="page-stack">
      <PageHeader
        title="Needs Attention"
        subtitle="Cases whose latest human-review demand has not been acted on by an officer."
      >
        <span className="review-count">
          {loading ? '—' : rows.length} pending
        </span>
      </PageHeader>

      {error && (
        <div className="card">
          <div className="card-body">
            <p className="muted-text">{error}</p>
          </div>
        </div>
      )}

      {!error && loading && (
        <div className="card">
          <div className="card-body">
            <p className="muted-text">Loading the review queue from the API…</p>
          </div>
        </div>
      )}

      {!error && !loading && rows.length === 0 && (
        <EmptyState
          icon={ShieldAlert}
          title="Nothing needs attention"
          description="No case currently has an outstanding human-review demand."
        />
      )}

      {!error && !loading && rows.length > 0 && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Outstanding review demands</h2>
              <p className="card-subtitle">
                A demand clears when an officer updates the status or adds a note afterwards.
              </p>
            </div>
          </div>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Grievance</th>
                  <th>Category</th>
                  <th>Priority</th>
                  <th>Status</th>
                  <th>Needs attention since</th>
                  <th>Reason</th>
                  <th aria-label="Open case" />
                </tr>
              </thead>
              <tbody>
                {rows.map((grievance) => (
                  <tr
                    key={grievance.id}
                    tabIndex={0}
                    onClick={() => open(grievance.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') open(grievance.id)
                    }}
                  >
                    <td>
                      <div className="cell-title" title={grievance.title}>
                        {grievance.title}
                      </div>
                      <div className="cell-sub">{grievance.id}</div>
                    </td>
                    <td className="cell-muted">
                      {grievance.category}
                      {grievance.review.categoryId && (
                        <div className="cell-sub">{grievance.review.categoryId}</div>
                      )}
                    </td>
                    <td>
                      <PriorityBadge priority={grievance.priority} />
                    </td>
                    <td>
                      {/* The ORIGINAL status, never rewritten by the queue. */}
                      <StatusBadge status={grievance.status} />
                      {grievance.escalated === true && grievance.status !== 'escalated' && (
                        <span className="badge badge-escalated" title="Escalated for priority review">
                          <span className="badge-dot" aria-hidden="true" />
                          Escalated
                        </span>
                      )}
                    </td>
                    <td className="cell-muted">
                      {grievance.review.since ? formatDateTime(grievance.review.since) : 'Unknown'}
                    </td>
                    <td className="cell-muted">
                      <div className="review-reason">
                        {grievance.review.ambiguous && (
                          <TriangleAlert size={13} aria-hidden="true" />
                        )}
                        {reviewReason(grievance.review)}
                      </div>
                      {/*
                        A flag, not a mask. identity_hiding is a policy signal
                        the officer needs to see; the admin projection is
                        unchanged and nothing is hidden from them here.
                      */}
                      {grievance.review.anonymiseIdentity && (
                        <div className="cell-sub review-flag">
                          <EyeOff size={12} aria-hidden="true" /> Identity hiding applies
                        </div>
                      )}
                    </td>
                    <td className="chevron-cell">
                      <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  )
}
