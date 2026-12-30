import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Menu, Search, ShieldCheck } from 'lucide-react'
import NotificationBell from './NotificationBell'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'

// ---------------------------------------------------------------------------
// The admin top bar.
//
// THREE CLAIMS WERE REMOVED FROM HERE.
//   * "Agent network healthy · data synced just now" - nothing measured either
//     half of that sentence; there is no health check and no sync.
//   * An "AI online" pill - the same, with a live-looking dot beside it.
//   * A notifications button with an unread dot. The dot was decorative and
//     the button did nothing: there is no admin notifications endpoint, only a
//     citizen one. A control that cannot act is worse than no control.
//
// The avatar read a hard-coded "AK" for every user. It now shows the signed-in
// user's own initials, beside the role the server reported - which is the one
// piece of status this bar can state truthfully.
// ---------------------------------------------------------------------------

const PAGE_TITLES = {
  '/': 'Operations dashboard',
  '/grievances': 'Grievance workspace',
  '/grievances/new': 'New grievance',
  '/review-queue': 'Needs attention',
  '/officers': 'Officer accounts',
  '/agents': 'AI agent network',
  '/analytics': 'Analytics',
}

const ROLE_LABEL = {
  admin: 'Administrator',
  officer: 'Officer',
  citizen: 'Citizen',
}

function getTitle(pathname) {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname]
  if (pathname.startsWith('/grievances/')) return 'Grievance detail'
  return 'Samadhan'
}

export default function Topbar({ onMenuClick, sidebarOpen = false }) {
  const location = useLocation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const [query, setQuery] = useState('')

  function handleSearch(event) {
    event.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) return

    navigate(`/grievances?q=${encodeURIComponent(trimmed)}`)
    setQuery('')
  }

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn menu-btn"
          onClick={onMenuClick}
          aria-label="Open menu"
          aria-expanded={sidebarOpen}
          aria-controls="admin-sidebar"
        >
          <Menu size={19} aria-hidden="true" />
        </button>
        <div className="topbar-title">
          <span className="topbar-eyebrow">Samadhan</span>
          <span className="topbar-sub">{getTitle(location.pathname)}</span>
        </div>
      </div>

      <div className="topbar-right">
        <form className="global-search" onSubmit={handleSearch} role="search">
          <Search size={15} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search grievances, IDs…"
            aria-label="Search grievances"
          />
          <kbd aria-hidden="true">↵</kbd>
        </form>

        <NotificationBell />

        {/* The role the server authenticated, not a chosen label. */}
        <span className="role-chip role-chip-lg" title="Your signed-in role">
          <ShieldCheck size={12} aria-hidden="true" />
          {ROLE_LABEL[user?.role] ?? 'Signed in'}
        </span>

        <span className="avatar avatar-sm" title={user?.name ?? 'Signed in'} aria-hidden="true">
          {getInitials(user?.name)}
        </span>
      </div>
    </header>
  )
}
