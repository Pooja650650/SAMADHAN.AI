import { Link, useLocation } from 'react-router-dom'
import { Bell, Menu } from 'lucide-react'
import LanguageSwitch from '../components/LanguageSwitch'
import { useAuth } from '../context/useAuth'
import { useLang } from '../i18n/useLang'
import { getInitials } from '../utils/format'

const PAGE_TITLE_KEYS = {
  '/user': 'title.home',
  '/user/complaints': 'title.complaints',
  '/user/new': 'title.new',
  '/user/notifications': 'title.notifications',
  '/user/profile': 'title.profile',
}

function titleKey(pathname) {
  if (Object.hasOwn(PAGE_TITLE_KEYS, pathname)) return PAGE_TITLE_KEYS[pathname]
  if (pathname.startsWith('/user/complaints/')) return 'title.detail'
  return 'title.portal'
}

export default function UserTopbar({ onMenuClick, unread = 0 }) {
  const location = useLocation()
  const { user } = useAuth()
  const { t } = useLang()

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn menu-btn"
          onClick={onMenuClick}
          aria-label={t('nav.openMenu')}
        >
          <Menu size={22} />
        </button>
        <div className="topbar-title">
          <span className="topbar-eyebrow">{t(titleKey(location.pathname))}</span>
        </div>
      </div>

      {/*
        WHAT USED TO BE HERE: a green "Citizen services online" pill, a
        "Secure session · email" line and a role badge. The pill was a constant -
        nothing measured whether any service was online - so it could only ever
        mislead. The citizen's language is the control that belongs here.
      */}
      <div className="topbar-right">
        <LanguageSwitch />

        <Link
          to="/user/notifications"
          className="icon-btn notification-btn"
          aria-label={
            unread > 0
              ? t('topbar.notificationsUnread', { n: unread })
              : t('topbar.notifications')
          }
          title={t('topbar.notifications')}
        >
          <Bell size={20} />
          {unread > 0 && <span className="notif-dot" aria-hidden="true" />}
        </Link>

        <span className="avatar avatar-sm" aria-hidden="true" title={user?.name}>
          {getInitials(user?.name)}
        </span>
      </div>
    </header>
  )
}
