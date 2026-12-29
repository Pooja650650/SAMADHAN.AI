import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  Clock,
  Gauge,
  HelpCircle,
  Inbox,
  RefreshCw,
  Siren,
  TrendingUp,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import { useGrievances } from '../context/useGrievances'
import { PRIORITY_LABELS, STATUS_LABELS } from '../utils/constants'
import { formatNumber } from '../utils/format'
import { api } from '../api/client'

// ---------------------------------------------------------------------------
// Analytics over what the system actually holds.
//
// WHAT WAS REMOVED, AND WHY IT IS NOT COMING BACK.
//
// This page used to render a resolution-rate trend line, department
// performance bars and a priority split from a mockData module. None of it
// was measured. A month-over-month "resolution trend" is the clearest case:
// nothing in this system records a daily or weekly time series, so there is no
// honest way to draw one, and a drawn one would be read as evidence.
//
// What replaced it is narrower and true: counts the server computed, a
// department ranking the risk model produced from the official history, and a
// category split counted from the cases in the database.
//
// THE DISTINCTION THIS PAGE INSISTS ON. "No history is loaded" and "no
// department has a problem" produce the same empty ranking and mean opposite
// things. meta.historyLoaded separates them, and the empty state says which
// one applies.
// ---------------------------------------------------------------------------

const LEVEL_LABEL = {
  HIGH: 'High',
  ELEVATED: 'Elevated',
  LOW: 'Low',
  INSUFFICIENT_DATA: 'Not enough history',
}

const PRIORITY_TONE = {
  critical: '#dc2626',
  high: '#d97706',
  medium: '#2563eb',
  low: '#16a34a',
}

const STATUS_TONE = {
  open: '#2563eb',
  'in-progress': '#d97706',
  resolved: '#16a34a',
  escalated: '#dc2626',
}

const CATEGORY_COLOURS = ['#2563eb', '#7c3aed', '#16a34a', '#d97706', '#dc2626', '#0891b2', '#db2777']

const PLACEHOLDER = '--'

function LevelPill({ level }) {
  const tone =
    level === 'HIGH' ? 'danger' : level === 'ELEVATED' ? 'warn' : level === 'LOW' ? 'ok' : 'muted'
  return <span className={`risk-pill risk-${tone}`}>{LEVEL_LABEL[level] ?? level}</span>
}

/** A horizontal count breakdown. Shares are of the total shown, never invented. */
function Breakdown({ rows, emptyText }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0)
  if (total === 0) return <p className="muted-text">{emptyText}</p>
  return (
    <ul className="meter-list">
      {rows.map((row) => {
        const share = Math.round((row.count / total) * 100)
        return (
          <li key={row.key} className="meter-row">
            <span className="meter-label">{row.label}</span>
            <span className="meter-track" aria-hidden="true">
              <span className="meter-fill" style={{ width: `${share}%`, background: row.colour }} />
            </span>
            <span className="meter-value">
              {formatNumber(row.count)}
              <small>{share}%</small>
            </span>
          </li>
        )
      })}
    </ul>
  )
}

export default function Analytics() {
  const { grievances, loading: listLoading } = useGrievances()

  const [summary, setSummary] = useState(null)
  const [departments, setDepartments] = useState({ ranked: [], unknown: [] })
  const [meta, setMeta] = useState({})
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')

  // `announce` is false on mount: the component already starts in the loading
  // state, so re-announcing it inside the effect would start a second render
  // for nothing. Refresh and retry pass true.
  const load = useCallback((announce = false) => {
    if (announce) {
      setState('loading')
      setError('')
    }
    return Promise.all([api.getSummary(), api.getDepartmentInsights()])
      .then(([summaryData, insights]) => {
        setSummary(summaryData)
        setDepartments(insights?.data ?? { ranked: [], unknown: [] })
        setMeta(insights?.meta ?? {})
        setState('ready')
      })
      .catch((caught) => {
        setSummary(null)
        setError(caught?.message ?? 'Analytics could not be loaded.')
        setState('failed')
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const statusRows = useMemo(() => {
    if (!summary?.byStatus) return []
    return Object.entries(summary.byStatus).map(([key, count]) => ({
      key,
      label: STATUS_LABELS[key] ?? key,
      count,
      colour: STATUS_TONE[key] ?? '#64748b',
    }))
  }, [summary])

  const priorityRows = useMemo(() => {
    if (!summary?.byPriority) return []
    return Object.entries(summary.byPriority).map(([key, count]) => ({
      key,
      label: PRIORITY_LABELS[key] ?? key,
      count,
      colour: PRIORITY_TONE[key] ?? '#64748b',
    }))
  }, [summary])

  const categoryRows = useMemo(() => {
    const counts = new Map()
    for (const grievance of grievances) {
      const name = grievance.category || 'Uncategorised'
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count], index) => ({
        key: name,
        label: name,
        count,
        colour: CATEGORY_COLOURS[index % CATEGORY_COLOURS.length],
      }))
  }, [grievances])

  const loading = state === 'loading'
  const failed = state === 'failed'
  const figure = (value) => (loading ? PLACEHOLDER : failed ? 'Unavailable' : formatNumber(value))

  return (
    <div className="page-stack">
      <PageHeader
        title="Analytics"
        subtitle="Counts and measures taken from the database. No trend is shown, because none is recorded."
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => load(true)}
          disabled={loading}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {loading ? 'Refreshing' : 'Refresh'}
        </button>
      </PageHeader>

      {failed && (
        <div className="card alert-card" role="alert">
          <div className="card-body alert-body">
            <TriangleAlert size={16} aria-hidden="true" />
            <div>
              <strong>Analytics could not be loaded.</strong>
              <p className="muted-text">{error}</p>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => load(true)}>
              <RefreshCw size={14} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      )}

      <section className="stat-grid" aria-label="Headline figures">
        <StatCard
          label="Total grievances"
          value={figure(summary?.total)}
          hint="Every case on record"
          icon={Inbox}
          tone="blue"
        />
        <StatCard
          label="Resolved"
          value={figure(summary?.resolved)}
          hint={
            loading || failed
              ? 'Share of all cases'
              : summary.total > 0
                ? `${Math.round((summary.resolved / summary.total) * 100)}% of all cases`
                : 'No cases yet'
          }
          icon={TrendingUp}
          tone="green"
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
            <h2 className="card-title">
              <Gauge size={16} aria-hidden="true" /> Resolution measures
            </h2>
            <p className="card-subtitle">
              A value the server did not measure is reported as such. It is never shown as zero.
            </p>
          </div>
        </div>
        <div className="card-body">
          {loading ? (
            <p className="muted-text" role="status" aria-live="polite">
              Loading measures
            </p>
          ) : failed ? (
            <p className="muted-text">Unavailable.</p>
          ) : (
            <dl className="measure-grid">
              <div className="measure">
                <dt>Average time to resolve</dt>
                <dd>
                  {summary.resolved > 0 ? `${summary.avgResolutionHours} h` : 'No resolved cases'}
                </dd>
                <span>Created to last update</span>
              </div>
              <div className="measure">
                <dt>Closed by the Resolution Agent</dt>
                <dd>{formatNumber(summary.autoResolved)}</dd>
                <span>Each one approved by an officer</span>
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
              <div className="measure">
                <dt>Active cases</dt>
                <dd>{formatNumber(summary.active)}</dd>
                <span>Anything not resolved</span>
              </div>
            </dl>
          )}
        </div>
      </section>

      <section className="dashboard-grid">
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">By status</h2>
              <p className="card-subtitle">Counted across the whole database</p>
            </div>
          </div>
          <div className="card-body">
            {loading ? (
              <p className="muted-text">Loading</p>
            ) : failed ? (
              <p className="muted-text">Unavailable.</p>
            ) : (
              <Breakdown rows={statusRows} emptyText="No cases have been recorded yet." />
            )}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">By priority</h2>
              <p className="card-subtitle">As assigned at triage</p>
            </div>
          </div>
          <div className="card-body">
            {loading ? (
              <p className="muted-text">Loading</p>
            ) : failed ? (
              <p className="muted-text">Unavailable.</p>
            ) : (
              <Breakdown rows={priorityRows} emptyText="No cases have been recorded yet." />
            )}
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">By category</h2>
            <p className="card-subtitle">Counted from the cases currently in the database</p>
          </div>
        </div>
        <div className="card-body">
          {listLoading ? (
            <p className="muted-text">Loading the case list</p>
          ) : (
            <Breakdown rows={categoryRows} emptyText="No cases to categorise yet." />
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Activity size={16} aria-hidden="true" /> Where the delays are
            </h2>
            <p className="card-subtitle">
              Median time to resolve against the window each case was held to, measured over the
              official history. This is arithmetic, not a forecast.
            </p>
          </div>
        </div>
        <div className="card-body">
          {loading ? (
            <p className="muted-text" role="status" aria-live="polite">
              Loading department measures
            </p>
          ) : failed ? (
            <p className="muted-text">Unavailable.</p>
          ) : meta.historyLoaded === false ? (
            <p className="muted-text">
              The official grievance history is not loaded, so there is nothing to measure.{' '}
              <strong>This is not the same as every department performing well.</strong>
            </p>
          ) : departments.ranked.length === 0 && departments.unknown.length === 0 ? (
            <p className="muted-text">No department has enough resolved history yet.</p>
          ) : (
            <>
              <div className="insight-list">
                {departments.ranked.map((row) => (
                  <div key={row.departmentId} className="insight-row">
                    <div className="insight-main">
                      <strong>{row.departmentId}</strong>
                      <LevelPill level={row.level} />
                    </div>
                    <div className="muted-text">
                      median <strong>{row.medianDays} days</strong> against a{' '}
                      <strong>{row.slaDays}-day</strong> window, over {row.sampleSize} resolved
                      cases
                      {typeof row.breachRate === 'number' && (
                        <>, {Math.round(row.breachRate * 100)}% missed it</>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {departments.unknown.length > 0 && (
                <div className="insight-unknown">
                  <p className="muted-text">
                    <HelpCircle size={13} aria-hidden="true" /> Not enough history to judge yet
                    (fewer than {meta.minSample ?? 5} resolved cases). These are{' '}
                    <strong>not</strong> reported as performing well:
                  </p>
                  <div className="insight-list">
                    {departments.unknown.map((row) => (
                      <div key={row.departmentId} className="insight-row">
                        <div className="insight-main">
                          <strong>{row.departmentId}</strong>
                          <LevelPill level={row.level} />
                        </div>
                        <div className="muted-text">{row.sampleSize} resolved cases on record</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
