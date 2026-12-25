import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  ArrowUpRight,
  Bot,
  CircleDot,
  ListChecks,
  RefreshCw,
  TriangleAlert,
  Zap,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import EmptyState from '../components/EmptyState'
import { api } from '../api/client'
import { formatNumber, timeAgo } from '../utils/format'

// ---------------------------------------------------------------------------
// The agent roster, as the server reports it.
//
// WHAT THIS PAGE USED TO SAY. Four headline figures were hard-coded: "3,842
// agent actions (24h), +18.2%", "94.6% autonomous success, +3.1%", "38 human
// handoffs, -12.5%" and "5 active agents, 4 running, 1 learning". None of them
// was measured. Nothing in this system computes a 24-hour window, a success
// rate or a week-over-week change, so all four are gone rather than
// recalculated.
//
// What the server does report is a declarative registry and a run count per
// agent taken from the run log. That is what is shown. An agent that has never
// run shows 0 runs, which is a fact; it is not dressed up as "learning".
// ---------------------------------------------------------------------------

const STATUS_TONE = {
  active: 'ok',
  running: 'ok',
  observe: 'warn',
  'observe-only': 'warn',
  disabled: 'muted',
  unknown: 'muted',
}

const PLACEHOLDER = '--'

export default function Agents() {
  const [agents, setAgents] = useState([])
  const [runs, setRuns] = useState([])
  const [state, setState] = useState('loading')
  const [runsState, setRunsState] = useState('loading')
  const [error, setError] = useState('')

  // `announce` is false on mount: the initial state is already 'loading'.
  const loadAgents = useCallback((announce = false) => {
    if (announce) {
      setState('loading')
      setError('')
    }
    return api
      .listAgents()
      .then((data) => {
        setAgents(Array.isArray(data) ? data : [])
        setState('ready')
      })
      .catch((caught) => {
        setAgents([])
        setError(caught?.message ?? 'The agent roster could not be loaded.')
        setState('failed')
      })
  }, [])

  const loadRuns = useCallback((announce = false) => {
    if (announce) setRunsState('loading')
    return api
      .listAgentRuns(15)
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
    loadAgents()
    loadRuns()
  }, [loadAgents, loadRuns])

  const loading = state === 'loading'
  const failed = state === 'failed'
  const totalRuns = agents.reduce((sum, agent) => sum + (agent.runs ?? 0), 0)
  const everRun = agents.filter((agent) => (agent.runs ?? 0) > 0).length
  const figure = (value) => (loading ? PLACEHOLDER : failed ? 'Unavailable' : formatNumber(value))

  return (
    <div className="page-stack">
      <PageHeader
        title="AI agent network"
        subtitle="The roster the server runs, with the run count each one has actually recorded."
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            loadAgents(true)
            loadRuns(true)
          }}
          disabled={loading}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {loading ? 'Refreshing' : 'Refresh'}
        </button>
        <Link to="/grievances" className="btn btn-primary">
          View live queue <ArrowUpRight size={14} aria-hidden="true" />
        </Link>
      </PageHeader>

      {failed && (
        <div className="card alert-card" role="alert">
          <div className="card-body alert-body">
            <TriangleAlert size={16} aria-hidden="true" />
            <div>
              <strong>The agent roster could not be loaded.</strong>
              <p className="muted-text">{error}</p>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => loadAgents(true)}>
              <RefreshCw size={14} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      )}

      <section className="stat-grid" aria-label="Agent figures">
        <StatCard
          label="Agents in the registry"
          value={figure(agents.length)}
          hint="Declared by the server, not counted here"
          icon={Bot}
          tone="violet"
        />
        <StatCard
          label="Recorded runs"
          value={figure(totalRuns)}
          hint="Every run in the log, all time"
          icon={Activity}
          tone="blue"
        />
        <StatCard
          label="Agents that have run"
          value={loading ? PLACEHOLDER : failed ? 'Unavailable' : `${everRun} of ${agents.length}`}
          hint="At least one recorded run"
          icon={ListChecks}
          tone="green"
        />
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Roster</h2>
            <p className="card-subtitle">
              Descriptions come from the server&rsquo;s registry, with internal implementation
              detail removed before it leaves the API.
            </p>
          </div>
        </div>
        <div className="card-body">
          {loading && (
            <p className="muted-text" role="status" aria-live="polite">
              Loading the roster
            </p>
          )}
          {failed && <p className="muted-text">Unavailable.</p>}
          {state === 'ready' && agents.length === 0 && (
            <EmptyState
              icon={Bot}
              title="No agents are registered"
              description="The server returned an empty registry."
            />
          )}
          {state === 'ready' && agents.length > 0 && (
            <div className="agent-grid">
              {agents.map((agent) => (
                <article className="agent-card" key={agent.id || agent.name}>
                  <div className="agent-head">
                    <span className="agent-icon" aria-hidden="true">
                      <Bot size={17} />
                    </span>
                    <div className="agent-title">
                      <strong>{agent.name}</strong>
                      <span className={`risk-pill risk-${STATUS_TONE[agent.status] ?? 'muted'}`}>
                        {agent.status}
                      </span>
                    </div>
                    <span className="agent-runs" title="Runs recorded in the log">
                      {formatNumber(agent.runs ?? 0)}
                      <small>runs</small>
                    </span>
                  </div>

                  {agent.description && <p className="agent-description">{agent.description}</p>}

                  <dl className="agent-facts">
                    {agent.mode && (
                      <div>
                        <dt>Mode</dt>
                        <dd>{agent.mode}</dd>
                      </div>
                    )}
                    {typeof agent.deterministic === 'boolean' && (
                      <div>
                        <dt>Deterministic</dt>
                        <dd>{agent.deterministic ? 'Yes' : 'No'}</dd>
                      </div>
                    )}
                    {typeof agent.externalIo === 'boolean' && (
                      <div>
                        <dt>External I/O</dt>
                        <dd>{agent.externalIo ? 'Yes' : 'No'}</dd>
                      </div>
                    )}
                  </dl>

                  {agent.deterministicWhen && (
                    <p className="agent-note">
                      <CircleDot size={12} aria-hidden="true" /> {agent.deterministicWhen}
                    </p>
                  )}

                  {Array.isArray(agent.triggers) && agent.triggers.length > 0 && (
                    <div className="agent-triggers">
                      {agent.triggers.map((trigger) => (
                        <span className="pill pill-soft" key={trigger}>
                          <Zap size={11} aria-hidden="true" /> {trigger}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Run log</h2>
            <p className="card-subtitle">The most recent entries, newest first</p>
          </div>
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
            <p className="muted-text">
              No agent has run yet. Entries appear here as the pipeline records them.
            </p>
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
      </section>
    </div>
  )
}
