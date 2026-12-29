import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Bell,
  CheckCheck,
  CheckCircle2,
  Clock3,
  Loader2,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
  UserCheck,
  X,
} from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { useNotifications } from '../context/useNotifications'
import { dateTimeText, timeAgoText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { notificationMessage, notificationTitle } from '../user/notificationText.js'
import './notificationBell.css'

const TYPE_ICONS = {
  submitted: CheckCircle2,
  assigned: UserCheck,
  status: Clock3,
  resolved: CheckCircle2,
  escalated: TriangleAlert,
  reopened: RotateCcw,
  update: Bell,
}

function linkForNotification(item, role) {
  if (!item?.grievanceId) return null
  if (role === 'citizen') return `/user/complaints/${encodeURIComponent(item.grievanceId)}`
  if (role === 'admin') return `/grievances/${encodeURIComponent(item.grievanceId)}`
  if (role === 'officer') return '/officer/complaints'
  return null
}

export default function NotificationBell({ showViewAll = false }) {
  const { user } = useAuth()
  const { language, t } = useLang()
  const {
    items,
    unread,
    loading,
    error,
    toast,
    dismissToast,
    refresh,
    markRead,
    markAllRead,
  } = useNotifications()

  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)
  const isCitizen = user?.role === 'citizen'

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const badgeLabel = unread > 99 ? '99+' : String(unread)
  const bellAria =
    unread > 0
      ? isCitizen
        ? t('topbar.notificationsUnread', { n: unread })
        : `Notifications (${unread} unread)`
      : isCitizen
        ? t('topbar.notifications')
        : 'Notifications'

  return (
    <div className="notif-bell-wrap" ref={wrapRef}>
      <button
        type="button"
        className="icon-btn notification-btn notif-bell-btn"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={bellAria}
        title={isCitizen ? t('topbar.notifications') : 'Notifications'}
      >
        <Bell size={20} aria-hidden="true" />
        {unread > 0 && (
          <span className="notif-count-badge" aria-hidden="true">
            {badgeLabel}
          </span>
        )}
      </button>

      {open && (
        <div
          className="notif-panel"
          role="dialog"
          aria-label={isCitizen ? t('notif.title') : 'Notifications'}
        >
          <div className="notif-panel-head">
            <div className="notif-panel-title-wrap">
              <h2 className="notif-panel-title">
                {isCitizen ? t('notif.title') : 'Notifications'}
              </h2>
              {unread > 0 && (
                <span className="notif-panel-unread">{unread}</span>
              )}
            </div>
            <div className="notif-panel-actions">
              <button
                type="button"
                className="notif-panel-action-btn"
                onClick={refresh}
                disabled={loading}
                aria-label={isCitizen ? t('common.refresh') : 'Refresh'}
                title={isCitizen ? t('common.refresh') : 'Refresh'}
              >
                <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="notif-panel-action-btn"
                onClick={markAllRead}
                disabled={unread === 0}
              >
                <CheckCheck size={14} aria-hidden="true" />{' '}
                {isCitizen ? t('notif.markAll') : 'Mark all read'}
              </button>
            </div>
          </div>

          {error && (
            <div className="notif-panel-error" role="alert">
              {error}
            </div>
          )}

          <div className="notif-panel-body">
            {loading && items.length === 0 ? (
              <div className="notif-panel-empty" role="status">
                <Loader2 size={18} className="spin" aria-hidden="true" />
                <span>{isCitizen ? t('notif.loading') : 'Loading notifications…'}</span>
              </div>
            ) : items.length === 0 ? (
              <div className="notif-panel-empty">
                <Bell size={22} aria-hidden="true" />
                <span>{isCitizen ? t('notif.emptyTitle') : 'No notifications yet'}</span>
              </div>
            ) : (
              <ul className="notif-panel-list">
                {items.slice(0, 20).map((item) => {
                  const Icon = TYPE_ICONS[item.type] ?? Bell
                  const isUnread = !item.readAt
                  const target = linkForNotification(item, user?.role)
                  const titleText = isCitizen ? notificationTitle(item.title, t) : item.title
                  const msgText = isCitizen ? notificationMessage(item.message, t) : item.message
                  return (
                    <li
                      key={item.id}
                      className={`notif-panel-item ${isUnread ? 'is-unread' : ''}`}
                    >
                      <span className={`notif-panel-icon type-${item.type}`} aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <div className="notif-panel-content">
                        <div className="notif-panel-item-head">
                          <span className="notif-panel-item-title">{titleText}</span>
                          {isUnread && (
                            <span className="notif-unread-indicator" aria-hidden="true" />
                          )}
                        </div>
                        <p className="notif-panel-item-msg">{msgText}</p>
                        <div className="notif-panel-item-meta">
                          <span title={dateTimeText(item.createdAt, language)}>
                            {timeAgoText(item.createdAt, t)}
                          </span>
                          {target && (
                            <Link
                              to={target}
                              className="notif-panel-link"
                              onClick={() => {
                                if (isUnread) markRead(item.id)
                                setOpen(false)
                              }}
                            >
                              {item.grievanceId}
                            </Link>
                          )}
                          {isUnread && (
                            <button
                              type="button"
                              className="notif-panel-action-btn"
                              onClick={() => markRead(item.id)}
                            >
                              {isCitizen ? t('notif.markRead') : 'Mark read'}
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {showViewAll && isCitizen && (
            <div className="notif-panel-foot">
              <Link
                to="/user/notifications"
                className="notif-panel-link"
                onClick={() => setOpen(false)}
              >
                {t('notif.title')}
              </Link>
            </div>
          )}
        </div>
      )}

      {toast && (
        <div className="notif-toast" role="status" aria-live="polite">
          <span className={`notif-panel-icon type-${toast.type}`} aria-hidden="true">
            <Bell size={16} />
          </span>
          <div className="notif-toast-content">
            <strong>{isCitizen ? notificationTitle(toast.title, t) : toast.title}</strong>
            <p>{isCitizen ? notificationMessage(toast.message, t) : toast.message}</p>
          </div>
          <button
            type="button"
            className="notif-toast-close"
            onClick={dismissToast}
            aria-label="Dismiss notification"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  )
}
