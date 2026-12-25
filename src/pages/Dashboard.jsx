import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  Clock,
  FolderOpen,
  Inbox,
  Plus,
  RefreshCw,
  Route as RouteIcon,
  ShieldCheck,
  Siren,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import GrievanceTable from '../components/GrievanceTable'
import EmptyState from '../components/EmptyState'
import { useGrievances } from '../context/useGrievances'
import { STATUS_LABELS } from '../utils/constants'
import { formatNumber, timeAgo } from '../utils/format'
import { api } from '../api/client'

// ---------------------------------------------------------------------------
// The admin landing page.
//
// EVERY NUMBER ON THIS PAGE COMES FROM THE API.
//
// It used to import volumeTrend, categoryBreakdown and activityFeed from a
// mockData module and render them as though they were measurements. A seven-day
// "created vs resolved" curve, a category donut and an agent activity feed were
// all fabricated, on the first screen an administrator sees after signing in.
//
// Three rules now hold here:
//
//   1. A metric is rendered only if an endpoint actually returns it. The
//      seven-day trend is GONE rather than faked - nothing in this system
//      records a daily time series, so no chart can honestly show one.
//   2. Zero is not the same as unavailable. A count of 0 renders as 0; a value
//      the server reports as null renders as "Not measured", never as 0%.
//   3. A failed request says so and offers a retry. It never falls back to
//      something that looks like data.
// ---------------------------------------------------------------------------

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

const PIPELINE_STEPS = [
  { title: '01 Intake', agent: 'Triage Agent', icon: Inbox, color: '#2563eb', background: '#eff4ff' },
  { title: '02 Route', agent: 'Routing Agent', icon: RouteIcon, color: '#7c3aed', background: '#f5f3ff' },
  { title: '03 Resolve', agent: 'Resolution Agent', icon: Sparkles, color: '#16a34a', background: '#ecfdf3' },
  { title: '04 Verify', agent: 'Escalation Agent', icon: ShieldCheck, color: '#dc2626', background: '#fef2f2' },
]

const STATUS_TONE = {
  open: '#2563eb',
  'in-progress': '#d97706',
  resolved: '#16a34a',
  escalated: '#dc2626',
}

// A fixed palette, assigned by position. Categories come from the data, so a
// colour cannot be hard-coded per category without inventing a category list.
const CATEGORY_COLOURS = [
  '#2563eb', '#7c3aed', '#16a34a', '#d97706', '#dc2626',
  '#0891b2', '#db2777', '#65a30d', '#475569', '#9333ea',
]

const tooltipStyle = {
  border: '1px solid #e6eaf2',
  borderRadius: 10,
  boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
  fontSize: 11,
}

const PLACEHOLDER = '--'

export default function Dashboard() {
  const { grievances, loading: listLoading, error: listError } = useGrievances()

  const [summary, setSummary] = useState(null)
  const [summaryState, setSummaryState] = useState('loading')
  const [summaryError, setSummaryError] = useState('')

  const [runs, setRuns] = useState([])
  const [runsState, setRunsState] = useState('loading')

  // `announce` is false on mount: the component already starts in the loading
  // state, so setting it again synchronously inside the effect would start a
  // second render for nothing. Refresh and retry pass true.
  const loadSummary = useCallback((announce = false) => {
    if (announce) {
      setSummaryState('loading')
      setSummaryError('')
    }
    return api
      .getSummary()
      .then((data) => {
        setSummary(data)
        setSummaryState('ready')
      })
      .catch((caught) => {
        setSummary(null)
        setSummaryError(caught?.message ?? 'The summary could not be loaded.')
        setSummaryState('failed')
      })
  }, [])

  const loadRuns = useCallback((announce = false) => {
    if (announce) setRunsState('loading')
    return api
      .listAgentRuns(8)
      .then((data) => {
        setRuns(Array.isArray(data) ? data : [])
        setRunsState('ready')
      })
      .catch(() => {
        setRuns([])
        setRunsState('failed')
      })
  }, [])

  useEffect(() => {
    loadSummary()
    loadRuns()
  }, [loadSummary, loadRuns])

  const priorityQueue = useMemo(
    () =>
      [...grievances]
        .filter((grievance) => grievance.status !== 'resolved')
        .sort((a, b) => {
          const diff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
          if (diff !== 0) return diff
          return new Date(a.dueAt) - new Date(b.dueAt)
        })
        .slice(0, 5),
    [grievances],
  )

  // Counted from the grievances the API returned - not a percentage pulled
  // from a fixture. An empty list produces an empty chart, not a full one.
  const categoryMix = useMemo(() => {
    const counts = new Map()
    for (const grievance of grievances) {
      const name = grievance.category || 'Uncategorised'
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, value], index) => ({
        name,
        value,
        color: CATEGORY_COLOURS[index % CATEGORY_COLOURS.length],
      }))
  }, [grievances])

  const statusRows = useMemo(() => {
    if (!summary?.byStatus) return []
    const total = Object.values(summary.byStatus).reduce((sum, value) => sum + value, 0)
    return Object.entries(summary.byStatus).map(([status, count]) => ({
      status,
      label: STATUS_LABELS[status] ?? status,
      count,
      share: total > 0 ? Math.round((count / total) * 100) : 0,
      colour: STATUS_TONE[status] ?? '#64748b',
    }))
  }, [summary])

  const summaryFailed = summaryState === 'failed'
  const summaryLoading = summaryState === 'loading'

  /** A figure, or an explicit reason there is none. Never a placeholder zero. */
  const figure = (value) =>
    summaryLoading ? PLACEHOLDER : summaryFailed ? 'Unavailable' : formatNumber(value)

  return (
    <div className="page-stack">
      <PageHeader
        title="Operations dashboard"
        subtitle="Live figures from the grievance database. Nothing on this page is simulated."
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            loadSummary(true)
            loadRuns(true)
          }}
          disabled={summaryLoading}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {summaryLoading ? 'Refreshing' : 'Refresh'}
        </button>
        <Link to="/grievances/new" className="btn btn-primary">
          <Plus size={14} aria-hidden="true" />
          New grievance
        </Link>
      </PageHeader>

      {summaryFailed && (
        <div className="card alert-card" role="alert">
          <div className="card-body alert-body">
            <TriangleAlert size={16} aria-hidden="true" />
            <div>
              <strong>The live summary could not be loaded.</strong>
              <p className="muted-text">{summaryError}</p>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => loadSummary(true)}>
              <RefreshCw size={14} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      )}

      {listError && (
        <div className="card alert-card" role="alert">
          <div className="card-body alert-body">
            <TriangleAlert size={16} aria-hidden="true" />
            <div>
              <strong>The case list could not be loaded.</strong>
              <p className="muted-text">{listError}</p>
            </div>
          </div>
        </div>
      )}

      <section className="stat-grid" aria-label="Key figures">
        <StatCard
          label="Total grievances"
          value={figure(summary?.total)}
          hint="Every case in the database"
          icon={Inbox}
          tone="blue"
        />
        <StatCard
          label="Active cases"
          value={figure(summary?.active)}
          hint="Not yet resolved"
          icon={FolderOpen}
          tone="amber"
        />
        <StatCard
          label="Past their deadline"
          value={figure(summary?.overdue)}
          hint="Active cases already overdue"
          icon={Clock}
          tone="red"
        />
        <StatCard
          label="Escalated"
          value={figure(summary?.escalated)}
          hint="Raised by the SLA monitor"
          icon={Siren}
          tone="violet"
        />
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Resolution measures</h2>
            <p className="card-subtitle">
              Computed by the server over the cases it holds. A value it did not measure is
              labelled as such rather than shown as zero.
            </p>
          </div>
        </div>
        <div className="card-body">
          {summaryLoading ? (
            <p className="muted-text" role="status" aria-live="polite">
              Loading measures
            </p>
          ) : summaryFailed ? (
            <p className="muted-text">Unavailable while the summary cannot be loaded.</p>
          ) : (
            <dl className="measure-grid">
              <div className="measure">
                <dt>Resolved cases</dt>
                <dd>{formatNumber(summary.resolved)}</dd>
                <span>Status is resolved</span>
              </div>
              <div className="measure">
                <dt>Closed by the Resolution Agent</dt>
                <dd>{formatNumber(summary.autoResolved)}</dd>
                <span>Officer-approved drafts</span>
              </div>
              <div className="measure">
                <dt>Average time to resolve</dt>
                <dd>
                  {summary.resolved > 0 ? `${summary.avgResolutionHours} h` : 'No resolved cases'}
                </dd>
                <span>Created to last update</span>
              </div>
              <div className="measure">
                <dt>Average AI confidence</dt>
                <dd>
                  {summary.avgAiConfidence === null
                    ? 'Not measured'
                    : `${formatNumber(summary.avgAiConfidence)}%`}
                </dd>
                <span>Only cases that carry one</span>
              </div>
            </dl>
          )}
        </div>
      </section>

      <section className="card pipeline-card">
        <div className="pipeline-head">
          <div>
            <h2 className="card-title">Agentic resolution pipeline</h2>
            <p className="card-subtitle">
              The route every grievance takes. A case is closed only when an officer approves a
              drafted resolution.
            </p>
          </div>
          <Link to="/agents" className="link">
            Agent roster <ArrowUpRight size={13} aria-hidden="true" />
          </Link>
        </div>
        <div className="pipeline">
          {PIPELINE_STEPS.map((step, index) => (
            <Fragment key={step.title}>
              <div className="pipeline-step">
                <span
                  className="pipeline-icon"
                  style={{ color: step.color, background: step.background }}
                  aria-hidden="true"
                >
                  <step.icon size={16} />
                </span>
                <div>
                  <strong>{step.title}</strong>
                  <span>{step.agent}</span>
                </div>
              </div>
              {index < PIPELINE_STEPS.length - 1 && (
                <ArrowRight className="pipeline-arrow" size={16} aria-hidden="true" />
              )}
            </Fragment>
          ))}
        </div>
      </section>

      <section className="dashboard-grid">
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Where the cases stand</h2>
              <p className="card-subtitle">Counted by status across the whole database</p>
            </div>
          </div>
          <div className="card-body">
            {summaryLoading ? (
              <p className="muted-text" role="status" aria-live="polite">
                Loading
              </p>
            ) : summaryFailed ? (
              <p className="muted-text">Unavailable.</p>
            ) : statusRows.every((row) => row.count === 0) ? (
              <p className="muted-text">No cases have been recorded yet.</p>
            ) : (
              <ul className="meter-list">
                {statusRows.map((row) => (
                  <li key={row.status} className="meter-row">
                    <span className="meter-label">{row.label}</span>
                    <span className="meter-track" aria-hidden="true">
                      <span
                        className="meter-fill"
                        style={{ width: `${row.share}%`, background: row.colour }}
                      />
                    </span>
                    <span className="meter-value">
                      {formatNumber(row.count)}
                      <small>{row.share}%</small>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="card activity-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Agent activity</h2>
              <p className="card-subtitle">The last actions recorded in the run log</p>
            </div>
            <Link to="/agents" className="link">
              View all <ArrowUpRight size={13} aria-hidden="true" />
            </Link>
          </div>
          <div className="activity-list">
            {runsState === 'loading' && (
              <p className="muted-text" role="status" aria-live="polite">
                Loading the run log
              </p>
            )}
            {runsState === 'failed' && (
              <p className="muted-text">
                The run log could not be loaded.{' '}
                <button type="button" className="link-button" onClick={() => loadRuns(true)}>
                  Try again
                </button>
              </p>
            )}
            {runsState === 'ready' && runs.length === 0 && (
              <p className="muted-text">No agent has run yet. Actions appear here as they happen.</p>
            )}
            {runsState === 'ready' &&
              runs.map((run) => (
                <div className="activity-item" key={run.id}>
                  <span className="activity-icon" aria-hidden="true">
                    <Bot size={14} />
                  </span>
                  <div className="activity-text">
                    <strong>{run.agent}</strong> {run.action}{' '}
                    {run.grievanceId ? (
                      <Link to={`/grievances/${run.grievanceId}`} className="activity-target">
                        {run.grievanceId}
                      </Link>
                    ) : (
                      <span className="activity-target">the pipeline</span>
                    )}
                    {run.detail ? `: ${run.detail}` : ''}
                    <span className="activity-time">{timeAgo(run.createdAt)}</span>
                  </div>
                </div>
              ))}
          </div>
        </div>
      </section>

      <section className="dashboard-grid dashboard-grid--lower">
        <div className="card table-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Priority queue</h2>
              <p className="card-subtitle">
                {listLoading
                  ? 'Loading active cases'
                  : `${formatNumber(priorityQueue.length)} shown, highest risk first`}
              </p>
            </div>
            <Link to="/grievances" className="link">
              Open workspace <ArrowUpRight size={13} aria-hidden="true" />
            </Link>
          </div>
          {priorityQueue.length > 0 ? (
            <GrievanceTable rows={priorityQueue} compact />
          ) : (
            <EmptyState
              title={listLoading ? 'Loading' : 'Queue is clear'}
              description={
                listLoading
                  ? 'Fetching the case list from the API.'
                  : 'No active grievances are waiting right now.'
              }
            />
          )}
        </div>

        <div className="card chart-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Category mix</h2>
              <p className="card-subtitle">Counted from the cases currently in the database</p>
            </div>
          </div>
          <div className="card-body">
            {categoryMix.length === 0 ? (
              <p className="muted-text">{listLoading ? 'Loading' : 'No cases to categorise yet.'}</p>
            ) : (
              <>
                <div className="donut-wrap">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={categoryMix}
                        dataKey="value"
                        nameKey="name"
                        innerRadius={62}
                        outerRadius={86}
                        paddingAngle={2}
                        stroke="none"
                      >
                        {categoryMix.map((entry) => (
                          <Cell key={entry.name} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={tooltipStyle}
                        formatter={(value) => `${value} case${value === 1 ? '' : 's'}`}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="donut-center">
                    <strong>{formatNumber(grievances.length)}</strong>
                    <span>in the database</span>
                  </div>
                </div>
                <div className="legend-list">
                  {categoryMix.map((entry) => (
                    <div className="legend-row" key={entry.name}>
                      <span className="legend-dot" style={{ background: entry.color }} />
                      <span className="legend-name">{entry.name}</span>
                      <span className="legend-value">{formatNumber(entry.value)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
