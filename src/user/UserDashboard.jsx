import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  Bell,
  Bot,
  CheckCircle2,
  Clock3,
  FileText,
  FolderOpen,
  Inbox,
  Loader2,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import StatCard from '../components/StatCard'
import StatusBadge from '../components/StatusBadge'
import PriorityBadge from '../components/PriorityBadge'
import EmptyState from '../components/EmptyState'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import { formatDate, timeAgo } from '../utils/format'

function DashboardSkeleton() {
  return (
    <div className="page-stack">
      <div className="skeleton-line skeleton-title" />
      <div className="stat-grid">
        {[0, 1, 2, 3].map((item) => (
          <div className="card skeleton-card" key={item}>
            <div className="skeleton-line" />
            <div className="skeleton-line skeleton-value" />
            <div className="skeleton-line skeleton-short" />
          </div>
        ))}
      </div>
    </div>
  )
}

export default function UserDashboard() {
  const { user } = useAuth()
  const [summary, setSummary] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.mySummary()
      setSummary(result)
      setError('')
    } catch (requestError) {
      setError(requestError.message ?? 'Could not load your dashboard.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const firstName = (user?.name ?? 'Citizen').split(' ')[0]
  const recent = summary?.recent ?? []

  if (loading && !summary) return <DashboardSkeleton />

  return (
    <div className="page-stack">
      <PageHeader
        title={`Namaste, ${firstName}`}
        subtitle="Track your civic complaints and see how each department is responding."
      >
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> Refresh
        </button>
        <Link to="/user/new" className="btn btn-primary">
          <PlusCircle size={14} /> Register new complaint
        </Link>
      </PageHeader>

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={load}>
            Try again
          </button>
        </div>
      )}

      <section className="user-hero">
        <div className="user-hero-main">
          <span className="auth-kicker">
            <ShieldCheck size={14} /> Secure citizen account
          </span>
          <h2>Your complaints, one clear timeline.</h2>
          <p>
            Register an issue in the form or describe it to the AI assistant. Every complaint gets
            a unique ticket ID, a responsible department, and an SLA-backed target.
          </p>
          <div className="user-hero-actions">
            <Link to="/user/new" className="btn btn-primary">
              <PlusCircle size={14} /> Raise a complaint
            </Link>
            <Link to="/user/assistant" className="btn btn-secondary">
              <Bot size={14} /> Ask the AI assistant
            </Link>
          </div>
        </div>
        <div className="user-hero-side">
          <div className="hero-metric">
            <span>Unread updates</span>
            <strong>{summary?.unreadNotifications ?? 0}</strong>
            <Link to="/user/notifications" className="link">
              View notifications <ArrowRight size={13} />
            </Link>
          </div>
        </div>
      </section>

      <section className="stat-grid" aria-label="Your complaint counts">
        <StatCard
          label="Total complaints"
          value={summary?.total ?? 0}
          hint="Complaints registered from your account"
          icon={Inbox}
          tone="blue"
        />
        <StatCard
          label="Pending"
          value={summary?.pending ?? 0}
          hint="Open and awaiting action"
          icon={FolderOpen}
          tone="amber"
        />
        <StatCard
          label="In progress"
          value={summary?.inProgress ?? 0}
          hint="Being worked on by a department"
          icon={Clock3}
          tone="violet"
        />
        <StatCard
          label="Resolved"
          value={summary?.resolved ?? 0}
          hint="Closed complaints"
          icon={CheckCircle2}
          tone="green"
        />
      </section>

      {summary?.escalated > 0 && (
        <div className="info-callout info-callout--amber">
          <TriangleAlert size={17} aria-hidden="true" />
          <p>
            <strong>{summary.escalated} escalated complaint{summary.escalated > 1 ? 's' : ''}.</strong>{' '}
            The grievance cell has flagged these for priority review. Open the complaint to see the
            latest update.
          </p>
        </div>
      )}

      <section className="dashboard-grid dashboard-grid--lower">
        <div className="card table-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Recent complaints</h2>
              <p className="card-subtitle">Your latest five submissions</p>
            </div>
            <Link to="/user/complaints" className="link">
              View all <ArrowRight size={13} />
            </Link>
          </div>

          {recent.length === 0 ? (
            <EmptyState
              icon={FileText}
              title="No complaints yet"
              description="Register your first civic complaint to get a ticket ID and start tracking progress."
              action={
                <Link to="/user/new" className="btn btn-primary">
                  <PlusCircle size={14} /> Register a complaint
                </Link>
              }
            />
          ) : (
            <div className="user-recent-list">
              {recent.map((item) => (
                <Link
                  key={item.id}
                  to={`/user/complaints/${item.id}`}
                  className="user-recent-row"
                >
                  <span className="user-recent-icon" aria-hidden="true">
                    <FileText size={16} />
                  </span>
                  <div className="user-recent-text">
                    <strong>{item.title}</strong>
                    <span>
                      {item.id} · {item.department} · {formatDate(item.createdAt)}
                    </span>
                  </div>
                  <div className="user-recent-badges">
                    <PriorityBadge priority={item.priority} />
                    <StatusBadge status={item.status} />
                  </div>
                  <ArrowRight size={15} className="row-chevron" aria-hidden="true" />
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="card user-side-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Need help filing?</h2>
              <p className="card-subtitle">AI-assisted intake · English, हिंदी, मराठी</p>
            </div>
          </div>
          <div className="card-body">
            <div className="assistant-preview">
              <span className="ai-spark" aria-hidden="true">
                <Bot size={18} />
              </span>
              <p>
                Describe the problem in your own words. The assistant asks for missing details,
                prepares a summary, and submits only after you confirm.
              </p>
            </div>
            <ul className="assistant-list">
              <li>
                <CheckCircle2 size={14} /> Identifies category and department
              </li>
              <li>
                <CheckCircle2 size={14} /> Asks follow-up questions when details are missing
              </li>
              <li>
                <CheckCircle2 size={14} /> Shows your ticket ID after submission
              </li>
            </ul>
            <Link to="/user/assistant" className="btn btn-primary btn-block">
              <Bot size={14} /> Open the AI assistant
            </Link>
          </div>
        </div>
      </section>

      <section className="card user-status-strip">
        <div>
          <span className="meta-label">Account status</span>
          <div className="status-strip-value">
            <ShieldCheck size={15} /> Verified citizen session
          </div>
        </div>
        <div>
          <span className="meta-label">Last sign-in</span>
          <div className="status-strip-value">{timeAgo(user?.createdAt)} account created</div>
        </div>
        <div>
          <span className="meta-label">Notifications</span>
          <div className="status-strip-value">
            <Bell size={14} /> {summary?.unreadNotifications ?? 0} unread
          </div>
        </div>
        <Link to="/user/profile" className="link">
          Manage profile <ArrowRight size={13} />
        </Link>
      </section>

      {loading && summary && (
        <p className="muted-text inline-loading">
          <Loader2 size={13} className="spin" /> Refreshing your dashboard…
        </p>
      )}
    </div>
  )
}
