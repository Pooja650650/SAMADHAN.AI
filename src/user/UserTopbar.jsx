import { Link, useLocation } from 'react-router-dom'
import { Bell, Menu, ShieldCheck } from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'

const PAGE_TITLES = {
  '/user': 'Overview',
  '/user/complaints': 'My complaints',
  '/user/new': 'Register a complaint',
  '/user/assistant': 'AI assistant',
  '/user/notifications': 'Notifications',
  '/user/profile': 'Profile',
}

function getTitle(pathname) {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname]
  if (pathname.startsWith('/user/complaints/')) return 'Complaint details'
  return 'Citizen portal'
}

export default function UserTopbar({ onMenuClick, unread = 0 }) {
  const location = useLocation()
  const { user } = useAuth()

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button className="icon-btn menu-btn" onClick={onMenuClick} aria-label="Open menu">
          <Menu size={19} />
        </button>
        <div className="topbar-title">
          <span className="topbar-eyebrow">Citizen Portal / {getTitle(location.pathname)}</span>
          <span className="topbar-sub">Secure session · {user?.email}</span>
        </div>
      </div>

      <div className="topbar-right">
        <span className="live-pill">
          <span className="live-dot" aria-hidden="true" />
          Citizen services online
        </span>

        <Link
          to="/user/notifications"
          className="icon-btn notification-btn"
          aria-label={`Notifications${unread > 0 ? `, ${unread} unread` : ''}`}
          title="Notifications"
        >
          <Bell size={18} />
          {unread > 0 && <span className="notif-dot" aria-hidden="true" />}
        </Link>

        <span className="avatar avatar-sm" aria-hidden="true" title={user?.name}>
          {getInitials(user?.name)}
        </span>

        <span className="topbar-role" title="Signed in as citizen">
          <ShieldCheck size={13} /> Citizen
        </span>
      </div>
    </header>
  )
}
