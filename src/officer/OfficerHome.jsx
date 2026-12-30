import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  AlarmClock,
  ArrowRight,
  Building2,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Copy,
  FileText,
  Inbox,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Sunrise,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { api } from '../api/client'
import EmptyState from '../components/EmptyState'
import PriorityBadge from '../components/PriorityBadge'
import SkeletonRows from '../components/SkeletonRows'
import StatCard from '../components/StatCard'
import StatusBadge from '../components/StatusBadge'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'
import { countNew, countOverdue, NEW_WINDOW_HOURS } from './departmentMetrics'
import { useDepartmentName } from './useDepartmentName'

// ---------------------------------------------------------------------------
// The officer's landing page: real department metrics and what is waiting.
//
// EVERY NUMBER HERE COMES FROM AN ENDPOINT AN OFFICER IS AUTHORISED TO CALL,
// AND THE SERVER APPLIES THE DEPARTMENT LIMIT IN SQL. Nothing is calculated
// from a mock dataset, a hard-coded count, or a client-side guess.
//
// Department case totals come from GET /api/my-department/grievances with a
// bounded limit of 1 (or 6 for the recent list): the response `meta.total` is
// the real total of matching rows in the officer's own department, so it stays
// accurate even when a department has more than the page ceiling.
//
// A COUNT THAT FAILED TO LOAD IS NOT ZERO. Each metric tracks its own request
// and shows "Unavailable" with a retry on failure, rather than a confident 0
// that reads as "nothing to do".
//
// THE HEADER SHOWS THE OFFICIAL DEPARTMENT NAME from GET /api/departments,
// resolved by the session's departmentId. A failed or still-loading lookup is
// shown honestly with a retry, never replaced with an invented department.
// ---------------------------------------------------------------------------

const ROLE_LABELS = { officer: 'Officer', admin: 'Administrator', citizen: 'Citizen' }

const SHORTCUTS = [
  {
    to: '/officer/proposals',
    Icon: FileText,
    title: 'Resolution proposals',
    description: 'Approve or reject drafted responses to citizens.',
  },
  {
    to: '/officer/insights',
    Icon: Activity,
    title: 'Delays & risk',
    description: 'Review delays, flagged cases and possible duplicates.',
  },
  {
    to: '/officer/assistant',
    Icon: Sparkles,
    title: 'AI copilot',
    description: 'Ask the department copilot about your casework.',
  },
  {
    to: '/officer/profile',
    Icon: UserRound,
    title: 'My account',
    description: 'Manage your details and sign-in security.',
  },
]

function departmentLabel(name, id) {
  if (name) return name
  if (id) return `Department code ${id}`
  return 'No department assigned'
}

/**
 * One real metric, with its own loading / ready / failed state and retry.
 * `load` must be memoised by the caller so the effect does not re-run on render.
 */
function useMetric(load) {
  const [metric, setMetric] = useState({ state: 'loading', value: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    load()
      .then((value) => {
        if (!cancelled) setMetric({ state: 'ready', value })
      })
      .catch(() => {
        if (!cancelled) setMetric({ state: 'failed', value: null })
      })
    return () => {
      cancelled = true
    }
  }, [load, attempt])

  return {
    ...metric,
    retry: () => {
      setMetric({ state: 'loading', value: null })
      setAttempt((current) => current + 1)
    },
  }
}

function MetricCard({ to, icon: Icon, label, hint, tone, metric, description }) {
  const value =
    metric.state === 'loading'
      ? '—'
      : metric.state === 'failed'
        ? 'Unavailable'
        : metric.value

  const card = (
    <StatCard
      label={label}
      value={value}
      hint={metric.state === 'failed' ? description : hint}
      icon={Icon}
      tone={tone}
    />
  )

  return (
    <div className="officer-metric officer-overview-metric">
      <Link to={to} className="stat-link" aria-label={`${label}: ${value}. ${description}`}>
        {card}
      </Link>
      {metric.state === 'failed' && (
        <button type="button" className="link-button officer-tile-retry" onClick={metric.retry}>
          <RefreshCw size={12} aria-hidden="true" /> Try again
        </button>
      )}
    </div>
  )
}

function showDate(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime())
    ? '—'
    : parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export default function OfficerHome() {
  const { user } = useAuth()
  const [departmentRetry, setDepartmentRetry] = useState(0)
  const { name: departmentName, state: departmentState } = useDepartmentName(
    user?.departmentId,
    departmentRetry,
  )

  // Recent cases share the "total department cases" request, so the total and
  // the preview can never disagree about what is in the department.
  const [recent, setRecent] = useState({ state: 'loading', rows: [], total: null })
  const [attempt, setAttempt] = useState(0)

  const loadRecent = useCallback(() => {
    return api
      .listMyDepartmentGrievances({ limit: 6 })
      .then((envelope) => {
        const rows = Array.isArray(envelope?.data) ? envelope.data : []
        setRecent({
          state: 'ready',
          rows,
          total: typeof envelope?.meta?.total === 'number' ? envelope.meta.total : rows.length,
        })
        return typeof envelope?.meta?.total === 'number' ? envelope.meta.total : rows.length
      })
      .catch((caught) => {
        setRecent({ state: 'failed', rows: [], total: null })
        throw caught
      })
  }, [])

  useEffect(() => {
    let cancelled = false
    loadRecent()
      .then(() => {
        if (cancelled) return
      })
      .catch(() => {
        // Metric state already records the failure; nothing else to do here.
      })
    return () => {
      cancelled = true
    }
  }, [loadRecent, attempt])

  // `recent` already carries the real total, so reusing it avoids a second
  // identical request on mount.
  const total = {
    state: recent.state,
    value: recent.total,
    retry: () => {
      setRecent((current) => ({ ...current, state: 'loading' }))
      setAttempt((current) => current + 1)
    },
  }
  const open = useCallback(
    () => api.listMyDepartmentGrievances({ status: 'open', limit: 1 }).then((e) => e?.meta?.total),
    [],
  )
  const inProgress = useCallback(
    () =>
      api.listMyDepartmentGrievances({ status: 'in-progress', limit: 1 }).then((e) => e?.meta?.total),
    [],
  )
  const escalated = useCallback(
    () =>
      api.listMyDepartmentGrievances({ status: 'escalated', limit: 1 }).then((e) => e?.meta?.total),
    [],
  )
  const resolved = useCallback(
    () =>
      api.listMyDepartmentGrievances({ status: 'resolved', limit: 1 }).then((e) => e?.meta?.total),
    [],
  )
  // NEITHER OF THESE IS A STATUS, so neither can be asked of the server.
  // Both are computed from a bounded page of real rows and report a floor -
  // "12+" - rather than a confident total when that bound is reached. See
  // departmentMetrics.js for why overdue has to scan three statuses.
  const freshlyRaised = useCallback(() => countNew(), [])
  const overdue = useCallback(() => countOverdue(), [])
  const duplicates = useCallback(
    () => api.getPendingDuplicates().then((response) => (Array.isArray(response) ? response.length : 0)),
    [],
  )
  const proposals = useCallback(
    () => api.getProposalQueue().then((response) => (Array.isArray(response) ? response.length : 0)),
    [],
  )
  const atRisk = useCallback(
    () => api.getAtRiskCases().then((response) => (Array.isArray(response) ? response.length : 0)),
    [],
  )

  const openMetric = useMetric(open)
  const inProgressMetric = useMetric(inProgress)
  const escalatedMetric = useMetric(escalated)
  const resolvedMetric = useMetric(resolved)
  const newMetric = useMetric(freshlyRaised)
  const overdueMetric = useMetric(overdue)
  const duplicatesMetric = useMetric(duplicates)
  const proposalsMetric = useMetric(proposals)
  const atRiskMetric = useMetric(atRisk)

  // The duplicate preview needs the rows, not just their count. It is loaded
  // from the same endpoint as the metric and gets its own state for the list.
  const [duplicateRows, setDuplicateRows] = useState({ state: 'loading', rows: [], error: '' })
  const loadDuplicateRows = useCallback(
    () =>
      api
        .getPendingDuplicates()
        .then((response) => {
          setDuplicateRows({
            state: 'ready',
            rows: Array.isArray(response) ? response : [],
            error: '',
          })
        })
        .catch((caught) => {
          setDuplicateRows({
            state: 'failed',
            rows: [],
            error: caught?.message ?? 'Unable to load your review queue.',
          })
        }),
    [],
  )

  // Retry marks the loading state from the click, never inside the effect, so
  // no state is set synchronously while the effect is running.
  const retryDuplicateRows = () => {
    setDuplicateRows((current) => ({ ...current, state: 'loading' }))
    loadDuplicateRows()
  }

  useEffect(() => {
    loadDuplicateRows()
  }, [loadDuplicateRows])

  const refreshAll = () => {
    setAttempt((current) => current + 1)
    openMetric.retry()
    inProgressMetric.retry()
    escalatedMetric.retry()
    resolvedMetric.retry()
    newMetric.retry()
    overdueMetric.retry()
    duplicatesMetric.retry()
    proposalsMetric.retry()
    atRiskMetric.retry()
    retryDuplicateRows()
  }

  const officialDepartment = departmentLabel(departmentName, user?.departmentId)
  const roleLabel = ROLE_LABELS[user?.role] ?? user?.role ?? 'Officer'

  return (
    <div className="page-stack officer-overview">
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">Officer overview</h1>

      {/* Identity & official department banner — the same premium finish as My Account. */}
      <section className="officer-overview-hero" aria-label="Officer overview">
        <div className="officer-overview-hero-main">
          <span className="officer-overview-avatar" aria-hidden="true">
            {getInitials(user?.name)}
          </span>
          <div className="officer-overview-identity">
            <span className="officer-overview-eyebrow">Officer workspace</span>
            <h2 className="officer-overview-greeting">
              {user?.name ? `Welcome, ${user.name}` : 'Officer overview'}
            </h2>
            <p className="officer-overview-subtitle">
              Real measures from your department&rsquo;s cases and the queues waiting for your
              attention.
            </p>
            <div className="officer-overview-badges">
              <span className="officer-overview-role-badge">
                <ShieldCheck size={13} aria-hidden="true" /> {roleLabel}
              </span>
              {user?.departmentId && (
                <span className="officer-overview-dept-badge">
                  <Building2 size={13} aria-hidden="true" /> {officialDepartment}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="officer-overview-hero-side">
          <div className="officer-overview-dept-panel">
            <span className="officer-overview-eyebrow">Official department</span>
            {departmentState === 'loading' ? (
              <span
                className="skeleton-line skeleton-line-md"
                role="status"
                aria-live="polite"
                aria-label="Loading department name"
              />
            ) : (
              <strong className="officer-overview-dept-name">{officialDepartment}</strong>
            )}
            <span className="officer-overview-dept-meta">
              {user?.departmentId
                ? departmentName
                  ? `Department code · ${user.departmentId}`
                  : 'Official name could not be loaded'
                : 'Ask an administrator to assign a department'}
            </span>
            {departmentState === 'failed' && user?.departmentId && (
              <button
                type="button"
                className="officer-overview-dept-retry"
                onClick={() => setDepartmentRetry((current) => current + 1)}
              >
                <RefreshCw size={12} aria-hidden="true" /> Retry department name
              </button>
            )}
          </div>
          <div className="officer-overview-hero-actions">
            <Link to="/officer/complaints" className="btn btn-overview-primary">
              View case list <ArrowRight size={14} aria-hidden="true" />
            </Link>
            <button
              type="button"
              className="btn btn-overview-ghost"
              onClick={refreshAll}
            >
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          </div>
        </div>
      </section>

      {!user?.departmentId && (
        <div className="form-error officer-overview-alert" role="alert">
          <TriangleAlert size={14} aria-hidden="true" /> Your account is not assigned to a
          department, so there is nothing you can act on. An administrator can correct this.
        </div>
      )}

      <section className="card officer-overview-card" aria-label="Your department at a glance">
        <div className="card-header">
          <div>
            <span className="officer-overview-section-eyebrow">Case flow</span>
            <h2 className="card-title">
              <ClipboardList size={16} aria-hidden="true" /> Your department at a glance
            </h2>
            <p className="card-subtitle">
              Counts are limited to your own department by the server, not by this page. Each tile
              shows what it counts and links to the screen where it can be acted on.
            </p>
          </div>
        </div>
        <div className="card-body">
          <div className="stat-grid officer-stat-grid officer-overview-grid">
            <MetricCard
              to="/officer/complaints"
              icon={ClipboardList}
              label="Department cases"
              hint="All cases routed to your department"
              description="Your department's case total could not be loaded."
              tone="blue"
              metric={total}
            />
            <MetricCard
              to="/officer/complaints?status=open"
              icon={Inbox}
              label="Pending acceptance"
              hint="Awaiting action"
              description="Open case count could not be loaded."
              tone="blue"
              metric={openMetric}
            />
            <MetricCard
              to="/officer/complaints?status=in-progress"
              icon={Activity}
              label="In progress"
              hint="Being worked on"
              description="In-progress count could not be loaded."
              tone="amber"
              metric={inProgressMetric}
            />
            <MetricCard
              to="/officer/complaints?status=escalated"
              icon={TriangleAlert}
              label="Escalated"
              hint="Marked for urgent attention"
              description="Escalated count could not be loaded."
              tone="red"
              metric={escalatedMetric}
            />
            {/*
              NEW AND OVERDUE ARE DERIVED, NOT ASKED FOR. Neither is a status
              the server can filter on, so both are counted from rows and may
              report a floor such as "12+" when the scan hits its bound.
            */}
            <MetricCard
              to="/officer/complaints"
              icon={Sunrise}
              label={`New (${NEW_WINDOW_HOURS}h)`}
              hint="Raised in the last day"
              description="Recent case count could not be loaded."
              tone="violet"
              metric={newMetric}
            />
            <MetricCard
              to="/officer/complaints?status=resolved"
              icon={CheckCircle2}
              label="Resolved"
              // NOT "closed": duplicateDecisionsUi.test.js forbids that word in
              // officer copy, because a duplicate decision must never read as
              // though a case had been shut. "Answered" is also the truer word
              // - an approved resolution sends the citizen a reply.
              hint="An answer has been sent to the citizen"
              description="Resolved count could not be loaded."
              tone="green"
              metric={resolvedMetric}
            />
            <MetricCard
              to="/officer/complaints"
              icon={AlarmClock}
              label="Overdue"
              hint="Past the due date and still unresolved"
              description="Overdue count could not be loaded."
              tone="red"
              metric={overdueMetric}
            />
          </div>
        </div>
      </section>

      <section className="card officer-overview-card" aria-label="Waiting for your review">
        <div className="card-header">
          <div>
            <span className="officer-overview-section-eyebrow">Review queues</span>
            <h2 className="card-title">
              <Copy size={16} aria-hidden="true" /> Waiting for your review
            </h2>
            <p className="card-subtitle">
              The judgement and approval queues that belong to your department.
            </p>
          </div>
        </div>
        <div className="card-body">
          <div className="stat-grid officer-stat-grid officer-overview-grid officer-overview-grid-three">
            <MetricCard
              to="/officer/insights"
              icon={Copy}
              label="Possible duplicates"
              hint="Pairs nobody has judged yet"
              description="Duplicate review queue could not be loaded."
              tone="violet"
              metric={duplicatesMetric}
            />
            <MetricCard
              to="/officer/proposals"
              icon={FileText}
              label="Drafted resolutions"
              hint="Awaiting your approval or rejection"
              description="Drafted resolutions could not be loaded."
              tone="green"
              metric={proposalsMetric}
            />
            <MetricCard
              to="/officer/insights"
              icon={Activity}
              label="Open cases flagged"
              hint="Heading for a missed deadline"
              description="At-risk cases could not be loaded."
              tone="amber"
              metric={atRiskMetric}
            />
          </div>
          <p className="officer-hint muted-text">
            Approving a drafted resolution sends the approved text to the citizen. Rejecting leaves
            the case open and sends nothing.
          </p>
        </div>
      </section>

      <section className="card officer-overview-card">
        <div className="card-header">
          <div>
            <span className="officer-overview-section-eyebrow">Latest activity</span>
            <h2 className="card-title">
              <Inbox size={16} aria-hidden="true" /> Recent cases in your department
            </h2>
            <p className="card-subtitle">
              The newest cases routed here, from the same real data as the department case list.
            </p>
          </div>
          <div className="officer-overview-header-actions">
            {recent.state === 'ready' && typeof recent.total === 'number' && recent.rows.length > 0 && (
              <span className="officer-overview-count">
                Showing {recent.rows.length} of {recent.total}
              </span>
            )}
            <Link to="/officer/complaints" className="btn btn-secondary">
              View all cases <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
        </div>
        <div className="card-body">
          {recent.state === 'loading' ? (
            <SkeletonRows rows={4} label="Loading recent department cases…" />
          ) : recent.state === 'failed' ? (
            <div className="empty-state empty-state-error" role="alert">
              <p>Your department&rsquo;s recent cases could not be loaded.</p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setAttempt((current) => current + 1)}
              >
                <RefreshCw size={14} aria-hidden="true" /> Try again
              </button>
            </div>
          ) : recent.rows.length === 0 ? (
            <EmptyState
              title="No complaint has been routed to your department yet"
              description="A case appears here once intake resolves it to this department."
            />
          ) : (
            <div className="table-scroll">
              <table className="data-table officer-case-table">
                <caption className="sr-only">Most recent cases in your department</caption>
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col">Title</th>
                    <th scope="col">Category</th>
                    <th scope="col">Priority</th>
                    <th scope="col">Status</th>
                    <th scope="col">Raised</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.rows.map((row) => (
                    <tr key={row.id}>
                      <td data-label="Reference">
                        <strong>{row.id}</strong>
                      </td>
                      <td data-label="Title">{row.title}</td>
                      <td data-label="Category">{row.category}</td>
                      <td data-label="Priority">
                        <PriorityBadge priority={row.priority} />
                      </td>
                      <td data-label="Status">
                        <StatusBadge status={row.status} />
                        {row.escalated && <span className="pill pill-danger">Escalated</span>}
                      </td>
                      <td data-label="Raised">{showDate(row.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <div className="officer-overview-lower">
        <section className="card officer-overview-card">
          <div className="card-header">
            <div>
              <span className="officer-overview-section-eyebrow">Judgement queue</span>
              <h2 className="card-title">
                <Copy size={16} aria-hidden="true" /> Possible duplicates awaiting your review
              </h2>
              <p className="card-subtitle">
                Deciding records a judgement — nothing is merged or closed, and every reference number
                is kept.
              </p>
            </div>
            <Link to="/officer/insights" className="btn btn-secondary">
              Delays &amp; risk <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          <div className="card-body">
            {duplicateRows.state === 'loading' ? (
              <SkeletonRows rows={3} variant="row" label="Loading possible duplicates…" />
            ) : duplicateRows.state === 'failed' ? (
              <div className="empty-state empty-state-error" role="alert">
                <p>{duplicateRows.error}</p>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={retryDuplicateRows}
                >
                  <RefreshCw size={14} aria-hidden="true" /> Try again
                </button>
              </div>
            ) : duplicateRows.rows.length === 0 ? (
              <EmptyState title="Nothing is waiting for your review" />
            ) : (
              <div className="side-list">
                {duplicateRows.rows.map((row) => (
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

        <section className="card officer-overview-card">
          <div className="card-header">
            <div>
              <span className="officer-overview-section-eyebrow">Navigate</span>
              <h2 className="card-title">
                <ShieldCheck size={16} aria-hidden="true" /> Workspace shortcuts
              </h2>
              <p className="card-subtitle">Every officer surface available to this account.</p>
            </div>
          </div>
          <div className="card-body">
            <div className="officer-overview-shortcuts">
              {SHORTCUTS.map(({ to, Icon, title, description }) => (
                <Link key={to} to={to} className="officer-overview-shortcut">
                  <span className="officer-overview-shortcut-icon" aria-hidden="true">
                    <Icon size={16} />
                  </span>
                  <span className="officer-overview-shortcut-text">
                    <strong>{title}</strong>
                    <span>{description}</span>
                  </span>
                  <ChevronRight size={15} className="officer-overview-shortcut-arrow" aria-hidden="true" />
                </Link>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
