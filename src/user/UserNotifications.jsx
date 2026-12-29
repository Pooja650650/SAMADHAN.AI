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
import { dateTimeText, timeAgoText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { notificationMessage, notificationTitle } from './notificationText.js'

const TYPE_ICONS = {
  submitted: CheckCircle2,
  assigned: Bell,
  status: Clock3,
  resolved: CheckCircle2,
  escalated: TriangleAlert,
  reopened: RotateCcw,
  update: Bell,
}

export default function UserNotifications() {
  const { language, t } = useLang()
  const [items, setItems] = useState([])
  const [unread, setUnread] = useState(0)
  const [loading, setLoading] = useState(true)
  // The KEY of the problem, not its sentence, so it is worded in whichever
  // language is selected when it is read.
  const [errorKey, setErrorKey] = useState('')
  const [working, setWorking] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.listMyNotifications()
      setItems(result.items ?? [])
      setUnread(result.unread ?? 0)
      setErrorKey('')
    } catch {
      setErrorKey('notif.loadError')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    const onChanged = () => load()
    window.addEventListener('samadhan:notifications-changed', onChanged)
    return () => window.removeEventListener('samadhan:notifications-changed', onChanged)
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
    } catch {
      setErrorKey('notif.updateError')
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
    } catch {
      setErrorKey('notif.markAllError')
    } finally {
      setWorking(false)
    }
  }

  return (
    <div className="page-stack">
      <PageHeader title={t('notif.title')} subtitle={t('notif.subtitle')}>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={16} className={loading ? 'spin' : undefined} aria-hidden="true" />{' '}
          {t('common.refresh')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={markAll}
          disabled={working || unread === 0}
        >
          <CheckCheck size={16} aria-hidden="true" />{' '}
          {working ? t('notif.updating') : t('notif.markAll')}
        </button>
      </PageHeader>

      {errorKey && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{t(errorKey)}</span>
          <button type="button" className="link-button" onClick={load}>
            {t('common.tryAgain')}
          </button>
        </div>
      )}

      <section className="card">
        <div className="results-bar">
          <span>{t('notif.count', { total: items.length, unread })}</span>
          <span className="results-hint">{t('notif.newest')}</span>
        </div>

        {loading && items.length === 0 ? (
          <div className="loading-block" role="status">
            <Loader2 size={18} className="spin" aria-hidden="true" /> {t('notif.loading')}
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Bell}
            title={t('notif.emptyTitle')}
            description={t('notif.emptyBody')}
            action={
              <Link to="/user/complaints" className="btn btn-secondary">
                {t('notif.viewComplaints')}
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
                    <Icon size={18} />
                  </span>
                  <div className="notification-content">
                    <div className="notification-title-row">
                      <strong>{notificationTitle(item.title, t)}</strong>
                      {isUnread && <span className="unread-pill">{t('notif.new')}</span>}
                    </div>
                    <p>{notificationMessage(item.message, t)}</p>
                    <div className="notification-meta">
                      <span title={dateTimeText(item.createdAt, language)}>
                        {timeAgoText(item.createdAt, t)}
                      </span>
                      {item.grievanceId && (
                        <>
                          <span aria-hidden="true">·</span>
                          <Link
                            to={`/user/complaints/${item.grievanceId}`}
                            className="link"
                            onClick={() => markRead(item)}
                          >
                            {item.grievanceId} <ArrowRight size={14} aria-hidden="true" />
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
                      {t('notif.markRead')}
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
