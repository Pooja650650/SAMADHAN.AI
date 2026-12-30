import { Link, useLocation } from 'react-router-dom'
import { ClipboardList, Menu, ShieldCheck } from 'lucide-react'
import NotificationBell from '../components/NotificationBell'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'
import { useDepartmentName } from './useDepartmentName'

// ---------------------------------------------------------------------------
// The officer workspace header, matching the admin and citizen top bars.
//
// No "online" dot and no fabricated sync time: nothing measures either. The
// department name and role shown here come from the session and the official
// directory. The quick link goes to the department case list, which is a real
// officer-only surface, not a search box over data an officer may not read.
// ---------------------------------------------------------------------------

const PAGE_TITLES = {
  '/officer': 'Overview',
  '/officer/complaints': 'My department complaints',
  '/officer/assistant': 'AI copilot',
  '/officer/proposals': 'Resolution proposals',
  '/officer/insights': 'Delays & risk',
  '/officer/profile': 'My account',
}

function getTitle(pathname) {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname]
  if (pathname.startsWith('/officer/grievances/')) return 'Possible duplicates'
  return 'Officer workspace'
}

export default function OfficerTopbar({ onMenuClick, onNavigate, sidebarOpen = false }) {
  const location = useLocation()
  const { user } = useAuth()
  const { name: departmentName } = useDepartmentName(user?.departmentId)

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn menu-btn"
          onClick={onMenuClick}
          aria-label="Open menu"
          aria-expanded={sidebarOpen}
          aria-controls="officer-sidebar"
        >
          <Menu size={19} aria-hidden="true" />
        </button>
        <div className="topbar-title">
          <span className="topbar-eyebrow">Officer Workspace / {getTitle(location.pathname)}</span>
          <span className="topbar-sub">
            {departmentName ? `${departmentName} · ` : ''}
            {user?.email ?? 'Signed in'}
          </span>
        </div>
      </div>

      <div className="topbar-right">
        <Link
          to="/officer/complaints"
          className="btn btn-secondary topbar-quick-link"
          onClick={onNavigate}
        >
          <ClipboardList size={14} aria-hidden="true" /> Case list
        </Link>
        <NotificationBell />
        <span className="role-chip role-chip-lg" title="Your signed-in role">
          <ShieldCheck size={12} aria-hidden="true" />
          {user?.role === 'officer' ? 'Officer' : (user?.role ?? 'Signed in')}
        </span>
        <span className="avatar avatar-sm" title={user?.name ?? 'Signed in'} aria-hidden="true">
          {getInitials(user?.name)}
        </span>
      </div>
    </header>
  )
}
