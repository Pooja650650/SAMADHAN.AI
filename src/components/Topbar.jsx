import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Bell, Menu, Search } from 'lucide-react'

const PAGE_TITLES = {
  '/': 'Operations dashboard',
  '/grievances': 'Grievance workspace',
  '/grievances/new': 'New grievance',
  '/agents': 'AI agent network',
  '/analytics': 'Analytics & insights',
}

function getTitle(pathname) {
  if (PAGE_TITLES[pathname]) return PAGE_TITLES[pathname]
  if (pathname.startsWith('/grievances/')) return 'Grievance detail'
  return 'Samadhan'
}

export default function Topbar({ onMenuClick }) {
  const location = useLocation()
  const navigate = useNavigate()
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
        <button className="icon-btn menu-btn" onClick={onMenuClick} aria-label="Open menu">
          <Menu size={19} />
        </button>
        <div className="topbar-title">
          <span className="topbar-eyebrow">Samadhan / {getTitle(location.pathname)}</span>
          <span className="topbar-sub">Agent network healthy · data synced just now</span>
        </div>
      </div>

      <div className="topbar-right">
        <form className="global-search" onSubmit={handleSearch} role="search">
          <Search size={15} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search grievances, IDs, citizens..."
            aria-label="Search grievances"
          />
          <kbd>↵</kbd>
        </form>

        <span className="live-pill">
          <span className="live-dot" aria-hidden="true" />
          AI online
        </span>

        <button className="icon-btn notification-btn" aria-label="Notifications" title="Notifications">
          <Bell size={18} />
          <span className="notif-dot" aria-hidden="true" />
        </button>

        <span className="avatar avatar-sm" aria-hidden="true">
          AK
        </span>
      </div>
    </header>
  )
}
