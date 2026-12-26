import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  ArrowRight,
  Copy,
  FileText,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import OfficerNav from './OfficerNav'

// ---------------------------------------------------------------------------
// The officer's landing page: what is waiting, and where to go next.
//
// SCOPE, STATED HONESTLY AND UNCHANGED. This is not a case list. An officer
// has no department-scoped view of grievances, because no such access model
// has been approved. Every number below comes from an endpoint an officer is
// already authorised to call, and the server scopes each one to their own
// department in SQL rather than trusting this page.
//
// The three counts are therefore narrow on purpose: duplicates awaiting a
// decision, drafted resolutions awaiting approval, and open cases the risk
// model has flagged. Each card says what it counts, and each is a link to the
// screen that can act on it.
//
// A COUNT THAT FAILED TO LOAD IS NOT ZERO. Each tile tracks its own request,
// so one endpoint being unreachable shows as "unavailable" on that tile alone
// instead of a confident 0 that reads like "nothing to do".
// ---------------------------------------------------------------------------

function CountTile({ to, icon: Icon, label, description, state, count, onRetry }) {
  const body =
    state === 'loading' ? (
      <span className="officer-tile-value" aria-hidden="true">
        —
      </span>
    ) : state === 'failed' ? (
      <span className="officer-tile-value officer-tile-unavailable">Unavailable</span>
    ) : (
      <span className="officer-tile-value">{count}</span>
    )

  return (
    <div className="officer-tile">
      <Link to={to} className="officer-tile-link">
        <span className="officer-tile-icon" aria-hidden="true">
          <Icon size={18} />
        </span>
        <span className="officer-tile-text">
          <strong>{label}</strong>
          <small>{description}</small>
        </span>
        {body}
        <ArrowRight size={15} className="officer-tile-arrow" aria-hidden="true" />
      </Link>
      {state === 'failed' && (
        <button type="button" className="link-button officer-tile-retry" onClick={onRetry}>
          <RefreshCw size={12} aria-hidden="true" /> Try again
        </button>
      )}
    </div>
  )
}

export default function OfficerHome() {
  const { user } = useAuth()

  const [duplicates, setDuplicates] = useState({ state: 'loading', rows: [], error: '' })
  const [proposals, setProposals] = useState({ state: 'loading', count: 0 })
  const [atRisk, setAtRisk] = useState({ state: 'loading', count: 0 })

  const loadDuplicates = useCallback((announce = false) => {
    if (announce) setDuplicates((current) => ({ ...current, state: 'loading' }))
    return api
      .getPendingDuplicates()
      .then((response) => {
        setDuplicates({
          state: 'ready',
          rows: Array.isArray(response) ? response : [],
          error: '',
        })
      })
      .catch((caught) => {
        setDuplicates({
          state: 'failed',
          rows: [],
          error: caught?.message ?? 'Unable to load your review queue.',
        })
      })
  }, [])

  const loadProposals = useCallback((announce = false) => {
    if (announce) setProposals((current) => ({ ...current, state: 'loading' }))
    return api
      .getProposalQueue()
      .then((response) => {
        setProposals({ state: 'ready', count: Array.isArray(response) ? response.length : 0 })
      })
      .catch(() => setProposals({ state: 'failed', count: 0 }))
  }, [])

  const loadAtRisk = useCallback((announce = false) => {
    if (announce) setAtRisk((current) => ({ ...current, state: 'loading' }))
    return api
      .getAtRiskCases()
      .then((response) => {
        setAtRisk({ state: 'ready', count: Array.isArray(response) ? response.length : 0 })
      })
      .catch(() => setAtRisk({ state: 'failed', count: 0 }))
  }, [])

  useEffect(() => {
    loadDuplicates()
    loadProposals()
    loadAtRisk()
  }, [loadDuplicates, loadProposals, loadAtRisk])

  const refreshAll = () => {
    loadDuplicates(true)
    loadProposals(true)
    loadAtRisk(true)
  }

  return (
    <div className="page-stack">
      {/*
        THE PAGE'S OWN NAME, FOR ANYONE NAVIGATING BY HEADING.
        Every officer screen opened at <h2> - the card title - so a screen
        reader jumping between headings was never told which page it had
        landed on. Visually hidden because the card title already says it on
        screen; this is the same text for a different reader.
      */}
      <h1 className="sr-only">Officer overview</h1>
      <OfficerNav />

      <section className="card officer-welcome">
        <div className="card-header">
          <div>
            <h2 className="card-title">What is waiting for you</h2>
            <p className="card-subtitle">
              Everything here is limited to your own department. The server applies that limit —
              this page does not decide it.
            </p>
          </div>
          <div className="officer-welcome-actions">
            <span className="pill">
              <ShieldCheck size={14} aria-hidden="true" />{' '}
              {user?.departmentId ?? 'No department assigned'}
            </span>
            <button type="button" className="btn btn-secondary" onClick={refreshAll}>
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          </div>
        </div>

        <div className="card-body">
          {!user?.departmentId && (
            <div className="form-error" role="alert">
              <TriangleAlert size={14} aria-hidden="true" /> Your account is not assigned to a
              department, so there is nothing you can act on. An administrator can correct this.
            </div>
          )}

          <div className="officer-tiles">
            <CountTile
              to="/officer"
              icon={Copy}
              label="Possible duplicates"
              description="Pairs nobody has judged yet"
              state={duplicates.state}
              count={duplicates.rows.length}
              onRetry={() => loadDuplicates(true)}
            />
            <CountTile
              to="/officer/proposals"
              icon={FileText}
              label="Drafted resolutions"
              description="Awaiting your approval or rejection"
              state={proposals.state}
              count={proposals.count}
              onRetry={() => loadProposals(true)}
            />
            <CountTile
              to="/officer/insights"
              icon={Activity}
              label="Open cases flagged"
              description="Heading for a missed deadline"
              state={atRisk.state}
              count={atRisk.count}
              onRetry={() => loadAtRisk(true)}
            />
          </div>

          <p className="officer-hint muted-text">
            Approving a drafted resolution closes the case and sends the approved text to the
            citizen. Rejecting leaves it open and sends nothing.
          </p>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Possible duplicates awaiting your review</h2>
            <p className="card-subtitle">
              Deciding records a judgement — nothing is merged or closed, and every reference
              number is kept.
            </p>
          </div>
        </div>

        <div className="card-body">
          {duplicates.state === 'loading' ? (
            <p className="muted-text" role="status" aria-live="polite">
              Loading…
            </p>
          ) : duplicates.state === 'failed' ? (
            <div className="form-error" role="alert">
              <TriangleAlert size={14} aria-hidden="true" /> {duplicates.error}{' '}
              <button type="button" className="link-button" onClick={() => loadDuplicates(true)}>
                Try again
              </button>
            </div>
          ) : duplicates.rows.length === 0 ? (
            <p className="muted-text">Nothing is waiting for your review.</p>
          ) : (
            <div className="side-list">
              {duplicates.rows.map((row) => (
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
