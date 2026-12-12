import { Fragment, useMemo } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  CalendarDays,
  FolderOpen,
  Inbox,
  Plus,
  Route as RouteIcon,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import GrievanceTable from '../components/GrievanceTable'
import EmptyState from '../components/EmptyState'
import { useGrievances } from '../context/useGrievances'
import {
  activityFeed,
  categoryBreakdown,
  volumeTrend,
} from '../data/mockData'
import { formatNumber, timeAgo } from '../utils/format'

const PRIORITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

const PIPELINE_STEPS = [
  {
    title: '01 · Intake',
    agent: 'Triage Agent',
    icon: Inbox,
    color: '#2563eb',
    background: '#eff4ff',
  },
  {
    title: '02 · Route',
    agent: 'Routing Agent',
    icon: RouteIcon,
    color: '#7c3aed',
    background: '#f5f3ff',
  },
  {
    title: '03 · Resolve',
    agent: 'Resolution Agent',
    icon: Sparkles,
    color: '#16a34a',
    background: '#ecfdf3',
  },
  {
    title: '04 · Verify',
    agent: 'Escalation Agent',
    icon: ShieldCheck,
    color: '#dc2626',
    background: '#fef2f2',
  },
]

const tooltipStyle = {
  border: '1px solid #e6eaf2',
  borderRadius: 10,
  boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
  fontSize: 11,
}

export default function Dashboard() {
  const { grievances } = useGrievances()

  const priorityQueue = useMemo(() => {
    return [...grievances]
      .filter((grievance) => grievance.status !== 'resolved')
      .sort((a, b) => {
        const priorityDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
        if (priorityDiff !== 0) return priorityDiff
        return new Date(a.dueAt) - new Date(b.dueAt)
      })
      .slice(0, 5)
  }, [grievances])

  const openCases = grievances.filter((grievance) => grievance.status !== 'resolved').length

  // These four KPIs are computed live from the API data, so they always match
  // the queue and the case workspace. The charts below remain demo history.
  const kpis = useMemo(() => {
    const resolved = grievances.filter((grievance) => grievance.status === 'resolved')
    const closedOnTime = resolved.filter(
      (grievance) => new Date(grievance.updatedAt) <= new Date(grievance.dueAt),
    ).length
    const closedByAi = resolved.filter(
      (grievance) => grievance.assignedAgent === 'Resolution Agent',
    ).length

    return {
      total: grievances.length,
      open: openCases,
      autoResolved: resolved.length ? Math.round((closedByAi / resolved.length) * 1000) / 10 : 0,
      slaCompliance: resolved.length ? Math.round((closedOnTime / resolved.length) * 1000) / 10 : 100,
    }
  }, [grievances, openCases])

  return (
    <div className="page-stack">
      <PageHeader
        title="Operations dashboard"
        subtitle="Monitor intake, AI triage, and resolution performance across every department."
      >
        <span className="date-pill">
          <CalendarDays size={14} />
          Last 7 days
        </span>
        <Link to="/grievances/new" className="btn btn-primary">
          <Plus size={14} />
          New grievance
        </Link>
      </PageHeader>

      <section className="stat-grid" aria-label="Key performance indicators">
        <StatCard
          label="Total grievances"
          value={formatNumber(kpis.total)}
          hint="Cases stored in the API database"
          icon={Inbox}
          tone="blue"
        />
        <StatCard
          label="Open cases"
          value={formatNumber(kpis.open)}
          hint="Currently active across departments"
          icon={FolderOpen}
          tone="amber"
        />
        <StatCard
          label="Auto-resolved by AI"
          value={`${kpis.autoResolved}%`}
          hint="Share of resolved cases closed by the Resolution Agent"
          icon={Bot}
          tone="violet"
        />
        <StatCard
          label="SLA compliance"
          value={`${kpis.slaCompliance}%`}
          hint="Resolved cases closed within their target"
          icon={ShieldCheck}
          tone="green"
        />
      </section>

      <section className="card pipeline-card">
        <div className="pipeline-head">
          <div>
            <h2 className="card-title">Agentic resolution pipeline</h2>
            <p className="card-subtitle">
              Every grievance moves through four specialised agents before a human decision.
            </p>
          </div>
          <span className="live-pill">
            <span className="live-dot" aria-hidden="true" />
            Running live
          </span>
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
        <div className="card chart-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Grievance volume</h2>
              <p className="card-subtitle">Created vs. resolved · last 7 days</p>
            </div>
            <div className="chart-legend">
              <span>
                <i className="legend-dot" style={{ background: '#2563eb' }} />
                Created
              </span>
              <span>
                <i className="legend-dot" style={{ background: '#16a34a' }} />
                Resolved
              </span>
            </div>
          </div>
          <div className="card-body">
            <div className="chart-wrap">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={volumeTrend} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <defs>
                    <linearGradient id="createdFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#2563eb" stopOpacity={0.22} />
                      <stop offset="100%" stopColor="#2563eb" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="resolvedFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#16a34a" stopOpacity={0.18} />
                      <stop offset="100%" stopColor="#16a34a" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e9eef6" />
                  <XAxis
                    dataKey="day"
                    tickLine={false}
                    axisLine={false}
                    dy={8}
                    tick={{ fontSize: 11, fill: '#64748b' }}
                  />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={44}
                    tick={{ fontSize: 11, fill: '#94a3b8' }}
                  />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Area
                    type="monotone"
                    dataKey="created"
                    name="Created"
                    stroke="#2563eb"
                    strokeWidth={2}
                    fill="url(#createdFill)"
                  />
                  <Area
                    type="monotone"
                    dataKey="resolved"
                    name="Resolved"
                    stroke="#16a34a"
                    strokeWidth={2}
                    fill="url(#resolvedFill)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="card activity-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Agent activity</h2>
              <p className="card-subtitle">Latest autonomous actions</p>
            </div>
            <Link to="/agents" className="link">
              View all <ArrowUpRight size={13} />
            </Link>
          </div>
          <div className="activity-list">
            {activityFeed.slice(0, 6).map((item) => (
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
        </div>
      </section>

      <section className="dashboard-grid dashboard-grid--lower">
        <div className="card table-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Priority queue</h2>
              <p className="card-subtitle">
                {openCases} active cases · highest risk first
              </p>
            </div>
            <Link to="/grievances" className="link">
              Open workspace <ArrowUpRight size={13} />
            </Link>
          </div>
          {priorityQueue.length > 0 ? (
            <GrievanceTable rows={priorityQueue} compact />
          ) : (
            <EmptyState
              title="Queue is clear"
              description="No active grievances are waiting right now."
            />
          )}
        </div>

        <div className="card chart-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Category mix</h2>
              <p className="card-subtitle">Share of complaints this month</p>
            </div>
          </div>
          <div className="card-body">
            <div className="donut-wrap">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={categoryBreakdown}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={62}
                    outerRadius={86}
                    paddingAngle={2}
                    stroke="none"
                  >
                    {categoryBreakdown.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={tooltipStyle} formatter={(value) => `${value}%`} />
                </PieChart>
              </ResponsiveContainer>
              <div className="donut-center">
                <strong>{formatNumber(kpis.total)}</strong>
                <span>in the database</span>
              </div>
            </div>
            <div className="legend-list">
              {categoryBreakdown.map((entry) => (
                <div className="legend-row" key={entry.name}>
                  <span
                    className="legend-dot"
                    style={{ background: entry.color }}
                    aria-hidden="true"
                  />
                  <span>{entry.name}</span>
                  <span className="value">{entry.value}%</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
