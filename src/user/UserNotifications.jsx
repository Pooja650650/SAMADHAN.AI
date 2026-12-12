import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  Bell,
  CheckCheck,
  CheckCircle2,
  Clock3,
  Loader2,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import EmptyState from '../components/EmptyState'
import { api } from '../api/client'
import { formatDateTime, timeAgo } from '../utils/format'

const TYPE_ICONS = {
  submitted: CheckCircle2,
  status: Clock3,
  escalated: TriangleAlert,
  reopened: RotateCcw,
  update: Bell,
}

export default function UserNotifications() {
  const [items, setItems] = useState([])
  const [unread, setUnread] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.listMyNotifications()
      setItems(result.items ?? [])
      setUnread(result.unread ?? 0)
      setError('')
    } catch (requestError) {
      setError(requestError.message ?? 'Could not load your notifications.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function markRead(item) {
    if (item.readAt) return
    try {
      const result = await api.markNotificationRead(item.id)
      setItems((current) =>
        current.map((row) =>
          row.id === item.id ? { ...row, readAt: new Date().toISOString() } : row,
        ),
      )
      setUnread(result.unread ?? Math.max(0, unread - 1))
      window.dispatchEvent(new Event('samadhan:notifications-changed'))
    } catch (requestError) {
      setError(requestError.message ?? 'Could not update the notification.')
    }
  }

  async function markAll() {
    setWorking(true)
    try {
      await api.markAllNotificationsRead()
      const now = new Date().toISOString()
      setItems((current) => current.map((row) => ({ ...row, readAt: row.readAt ?? now })))
      setUnread(0)
      window.dispatchEvent(new Event('samadhan:notifications-changed'))
    } catch (requestError) {
      setError(requestError.message ?? 'Could not mark notifications as read.')
    } finally {
      setWorking(false)
    }
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="Notifications"
        subtitle="Status changes, escalations, and department responses on your complaints."
      >
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> Refresh
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={markAll}
          disabled={working || unread === 0}
        >
          <CheckCheck size={14} /> {working ? 'Updating…' : 'Mark all as read'}
        </button>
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

      <section className="card">
        <div className="results-bar">
          <span>
            <strong>{items.length}</strong> notifications · <strong>{unread}</strong> unread
          </span>
          <span className="results-hint">Newest first</span>
        </div>

        {loading && items.length === 0 ? (
          <div className="loading-block">
            <Loader2 size={18} className="spin" /> Loading notifications…
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Bell}
            title="No notifications yet"
            description="When a department updates one of your complaints, the update will appear here."
            action={
              <Link to="/user/complaints" className="btn btn-secondary">
                View my complaints
              </Link>
            }
          />
        ) : (
          <ul className="notification-list">
            {items.map((item) => {
              const Icon = TYPE_ICONS[item.type] ?? Bell
              const isUnread = !item.readAt
              return (
                <li
                  key={item.id}
                  className={`notification-item ${isUnread ? 'unread' : 'read'}`}
                >
                  <span className={`notification-icon type-${item.type}`} aria-hidden="true">
                    <Icon size={16} />
                  </span>
                  <div className="notification-content">
                    <div className="notification-title-row">
                      <strong>{item.title}</strong>
                      {isUnread && <span className="unread-pill">New</span>}
                    </div>
                    <p>{item.message}</p>
                    <div className="notification-meta">
                      <span title={formatDateTime(item.createdAt)}>{timeAgo(item.createdAt)}</span>
                      {item.grievanceId && (
                        <>
                          <span aria-hidden="true">·</span>
                          <Link
                            to={`/user/complaints/${item.grievanceId}`}
                            className="link"
                            onClick={() => markRead(item)}
                          >
                            {item.grievanceId} <ArrowRight size={12} />
                          </Link>
                        </>
                      )}
                    </div>
                  </div>
                  {isUnread && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm notification-read"
                      onClick={() => markRead(item)}
                    >
                      Mark read
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
