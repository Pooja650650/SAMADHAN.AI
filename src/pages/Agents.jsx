import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bot,
  LineChart,
  Route as RouteIcon,
  ScanSearch,
  Siren,
  Sparkles,
  Target,
  Users,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import { api } from '../api/client'
import { activityFeed, agents } from '../data/mockData'
import { formatNumber, timeAgo } from '../utils/format'

const AGENT_ICONS = {
  scan: ScanSearch,
  route: RouteIcon,
  sparkles: Sparkles,
  siren: Siren,
  chart: LineChart,
}

const WORKFLOW = ['Intake', 'Triage', 'Route', 'Resolve', 'Verify', 'Human review']

export default function Agents() {
  // Real agent runs recorded by the backend replace the demo feed whenever the
  // log has entries; the static feed remains as an offline fallback.
  const [activity, setActivity] = useState(activityFeed)

  useEffect(() => {
    let cancelled = false

    api
      .listAgentRuns(12)
      .then((runs) => {
        if (cancelled || runs.length === 0) return
        setActivity(
          runs.map((run) => ({
            id: `run-${run.id}`,
            agent: run.agent,
            action: run.action,
            target: run.grievanceId ?? 'the pipeline',
            detail: run.detail ?? '',
            at: run.createdAt,
          })),
        )
      })
      .catch(() => {
        // Keep the demo feed when the API is offline.
      })

    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="page-stack">
      <PageHeader
        title="AI agent network"
        subtitle="Five specialised agents handle the repetitive work. Officers keep final approval."
      >
        <Link to="/grievances" className="btn btn-secondary">
          View live queue <ArrowUpRight size={14} />
        </Link>
      </PageHeader>

      <section className="stat-grid" aria-label="Agent performance indicators">
        <StatCard
          label="Active agents"
          value="5"
          hint="4 running · 1 learning"
          icon={Bot}
          tone="violet"
        />
        <StatCard
          label="Agent actions (24h)"
          value={formatNumber(3842)}
          hint="Across every pipeline stage"
          trend="+18.2%"
          icon={Activity}
          tone="blue"
        />
        <StatCard
          label="Autonomous success"
          value="94.6%"
          hint="Completed without a human handoff"
          trend="+3.1%"
          icon={Target}
          tone="green"
        />
        <StatCard
          label="Human handoffs"
          value="38"
          hint="Escalated for judgement or approval"
          trend="-12.5%"
          direction="down"
          icon={Users}
          tone="amber"
        />
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Agent workflow</h2>
            <p className="card-subtitle">
              A grievance moves left to right, with a human checkpoint at the end.
            </p>
          </div>
          <span className="live-pill">
            <span className="live-dot" aria-hidden="true" />
            Orchestrator online
          </span>
        </div>
        <div className="workflow">
          {WORKFLOW.map((step, index) => (
            <div className="workflow-segment" key={step}>
              <div className="workflow-step">
                <span className="workflow-num">{index + 1}</span>
                <strong>{step}</strong>
              </div>
              {index < WORKFLOW.length - 1 && (
                <ArrowRight className="workflow-arrow" size={14} aria-hidden="true" />
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="agent-grid" aria-label="AI agents">
        {agents.map((agent) => {
          const Icon = AGENT_ICONS[agent.icon] ?? Bot

          return (
            <article className="card agent-card" key={agent.id}>
              <div className="agent-head">
                <span className={`agent-icon tone-${agent.tone}`} aria-hidden="true">
                  <Icon size={19} />
                </span>
                <div>
                  <h3>{agent.name}</h3>
                  <div className="agent-role">{agent.role}</div>
                </div>
                <span className={`agent-status ${agent.status}`}>
                  <span className="agent-status-dot" aria-hidden="true" />
                  {agent.status === 'learning' ? 'Learning' : 'Active'}
                </span>
              </div>

              <p className="agent-desc">{agent.description}</p>

              <div className="agent-metrics">
                <div className="agent-metric">
                  <span>Handled</span>
                  <strong>{formatNumber(agent.handled)}</strong>
                </div>
                <div className="agent-metric">
                  <span>Accuracy</span>
                  <strong>{agent.accuracy}%</strong>
                </div>
                <div className="agent-metric">
                  <span>Response</span>
                  <strong>{agent.avgResponse}</strong>
                </div>
              </div>

              <div className="agent-caps">
                {agent.capabilities.map((capability) => (
                  <span className="agent-cap" key={capability}>
                    {capability}
                  </span>
                ))}
              </div>

              <div className="agent-last">
                <Activity size={12} aria-hidden="true" />
                {agent.lastAction}
              </div>
            </article>
          )
        })}
      </section>

      <section className="card activity-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Recent agent actions</h2>
            <p className="card-subtitle">Live log written by the backend orchestrator</p>
          </div>
          <Link to="/analytics" className="link">
            See analytics <ArrowUpRight size={13} />
          </Link>
        </div>
        <div className="activity-list">
          {activity.map((item) => (
            <div className="activity-item" key={item.id}>
              <span className="activity-icon" aria-hidden="true">
                <Bot size={14} />
              </span>
              <div className="activity-text">
                <strong>{item.agent}</strong> {item.action}{' '}
                {item.target.startsWith('GRV-') ? (
                  <Link to={`/grievances/${item.target}`} className="activity-target">
                    {item.target}
                  </Link>
                ) : (
                  <span className="activity-target">{item.target}</span>
                )}{' '}
                {item.detail}
                <span className="activity-time">{timeAgo(item.at)}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
