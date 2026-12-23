import { useEffect, useState } from 'react'
import { Bot, CheckCircle2, Clock3, ShieldCheck } from 'lucide-react'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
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
import { api } from '../api/client'
import {
  categoryBreakdown,
  dashboardStats,
  departmentPerformance,
  priorityBreakdown,
  resolutionTrend,
} from '../data/mockData'
import { formatNumber } from '../utils/format'

const tooltipStyle = {
  border: '1px solid #e6eaf2',
  borderRadius: 10,
  boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
  fontSize: 11,
}

export default function Analytics() {
  // The charts stay as realistic demo history, while this snapshot is computed
  // live from the SQLite database via GET /api/analytics/summary.
  const [live, setLive] = useState(null)

  useEffect(() => {
    let cancelled = false
    api
      .getSummary()
      .then((summary) => {
        if (!cancelled) setLive(summary)
      })
      .catch(() => {
        // The static demo numbers remain visible when the API is offline.
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="page-stack">
      <PageHeader
        title="Analytics & insights"
        subtitle="Understand demand, resolution speed, and department performance across the city."
      >
        <span className="date-pill">
          <Clock3 size={14} /> Last 8 weeks
        </span>
      </PageHeader>

      {live && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Live database snapshot</h2>
              <p className="card-subtitle">
                Computed from the {live.total} grievances stored by the API right now
              </p>
            </div>
            <span className="live-pill">
              <span className="live-dot" aria-hidden="true" />
              Live
            </span>
          </div>
          <div className="card-body">
            <div className="preview-grid">
              <div>
                <span className="meta-label">Active cases</span>
                <div className="meta-value">{live.active}</div>
              </div>
              <div>
                <span className="meta-label">Resolved</span>
                <div className="meta-value">{live.resolved}</div>
              </div>
              <div>
                <span className="meta-label">Past SLA</span>
                <div className="meta-value">{live.overdue}</div>
              </div>
              <div>
                <span className="meta-label">Escalated</span>
                <div className="meta-value">{live.escalated}</div>
              </div>
              <div>
                <span className="meta-label">Avg resolution</span>
                <div className="meta-value">{live.avgResolutionHours}h</div>
              </div>
              <div>
                <span className="meta-label">Avg AI confidence</span>
                {/* null when no case carries a measured confidence. */}
                <div className="meta-value">
                  {typeof live.avgAiConfidence === 'number' ? `${live.avgAiConfidence}%` : '—'}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      <section className="stat-grid" aria-label="Analytics highlights">
        <StatCard
          label="Average resolution"
          value={`${dashboardStats.avgResolutionHours}h`}
          hint="From intake to closure"
          trend="-22%"
          direction="down"
          icon={Clock3}
          tone="blue"
        />
        <StatCard
          label="SLA compliance"
          value={`${dashboardStats.slaCompliance}%`}
          hint="Across all departments"
          trend={`+${dashboardStats.slaChange}%`}
          icon={ShieldCheck}
          tone="green"
        />
        <StatCard
          label="Citizen satisfaction"
          value="4.6/5"
          hint="Based on 842 feedback responses"
          trend="+0.3"
          icon={CheckCircle2}
          tone="violet"
        />
        <StatCard
          label="AI deflection rate"
          value={`${dashboardStats.autoResolved}%`}
          hint="Cases closed without an officer"
          trend={`+${dashboardStats.autoResolvedChange}%`}
          icon={Bot}
          tone="amber"
        />
      </section>

      <section className="card chart-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Intake vs. resolution</h2>
            <p className="card-subtitle">Eight-week operating trend</p>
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
          <div className="chart-wrap chart-wrap--tall">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={resolutionTrend} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <defs>
                  <linearGradient id="analyticsCreated" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#2563eb" stopOpacity={0.2} />
                    <stop offset="100%" stopColor="#2563eb" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="analyticsResolved" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#16a34a" stopOpacity={0.18} />
                    <stop offset="100%" stopColor="#16a34a" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e9eef6" />
                <XAxis
                  dataKey="week"
                  tickLine={false}
                  axisLine={false}
                  dy={8}
                  tick={{ fontSize: 11, fill: '#64748b' }}
                />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  width={48}
                  tick={{ fontSize: 11, fill: '#94a3b8' }}
                />
                <Tooltip contentStyle={tooltipStyle} />
                <Area
                  type="monotone"
                  dataKey="created"
                  name="Created"
                  stroke="#2563eb"
                  strokeWidth={2}
                  fill="url(#analyticsCreated)"
                />
                <Area
                  type="monotone"
                  dataKey="resolved"
                  name="Resolved"
                  stroke="#16a34a"
                  strokeWidth={2}
                  fill="url(#analyticsResolved)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </section>

      <section className="analytics-grid">
        <div className="card chart-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Priority mix</h2>
              <p className="card-subtitle">Active caseload by urgency</p>
            </div>
          </div>
          <div className="card-body">
            <div className="chart-wrap">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={priorityBreakdown}
                  layout="vertical"
                  margin={{ top: 4, right: 16, left: 4, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#e9eef6" />
                  <XAxis
                    type="number"
                    tickLine={false}
                    axisLine={false}
                    tick={{ fontSize: 10, fill: '#94a3b8' }}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    tickLine={false}
                    axisLine={false}
                    width={70}
                    tick={{ fontSize: 11, fill: '#64748b' }}
                  />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="value" name="Grievances" barSize={18} radius={[0, 6, 6, 0]}>
                    {priorityBreakdown.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="card chart-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Category share</h2>
              <p className="card-subtitle">Where complaints come from</p>
            </div>
          </div>
          <div className="card-body">
            <div className="donut-wrap donut-wrap--short">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={categoryBreakdown}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={58}
                    outerRadius={82}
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
                <strong>{formatNumber(dashboardStats.total)}</strong>
                <span>grievances</span>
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

      <section className="card table-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Department scorecard</h2>
            <p className="card-subtitle">Resolution rate, speed, and SLA compliance</p>
          </div>
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Department</th>
                <th>Grievances</th>
                <th>Resolved</th>
                <th>Resolution rate</th>
                <th>Avg. days</th>
                <th>SLA</th>
              </tr>
            </thead>
            <tbody>
              {departmentPerformance.map((row) => {
                const rate = Math.round((row.resolved / row.total) * 100)
                const slaTone = row.sla >= 95 ? 'sla-ok' : row.sla >= 90 ? 'sla-warning' : 'sla-danger'

                return (
                  <tr className="static-row" key={row.department}>
                    <td className="cell-owner">{row.department}</td>
                    <td className="cell-muted">{formatNumber(row.total)}</td>
                    <td className="cell-muted">{formatNumber(row.resolved)}</td>
                    <td>
                      <div className="rate-cell">
                        <span>{rate}%</span>
                        <div className="progress">
                          <span style={{ width: `${rate}%` }} />
                        </div>
                      </div>
                    </td>
                    <td className="cell-muted">{row.avgDays}</td>
                    <td>
                      <span className={`sla ${slaTone}`}>{row.sla}%</span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
