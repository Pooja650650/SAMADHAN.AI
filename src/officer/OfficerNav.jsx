import { NavLink } from 'react-router-dom'
import { Activity, Copy, FileText } from 'lucide-react'

// ---------------------------------------------------------------------------
// The officer's navigation.
//
// There was none: the officer area had a landing page and a sub-page reached
// by a link, and no way to get anywhere else. Three surfaces now exist and an
// officer has to be able to move between them.
//
// DELIBERATELY SHORT. These are the only three things an officer is
// authorised to do. There is no case list, because no department-scoped
// grievance access model has been approved - and a link to a page that
// answers 403 is worse than no link.
// ---------------------------------------------------------------------------

const TABS = [
  { to: '/officer', end: true, label: 'Duplicates', Icon: Copy },
  { to: '/officer/proposals', end: false, label: 'Drafted resolutions', Icon: FileText },
  { to: '/officer/insights', end: false, label: 'Delays & risk', Icon: Activity },
]

export default function OfficerNav() {
  return (
    <nav className="officer-nav" aria-label="Officer sections">
      {TABS.map(({ to, end, label, Icon }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          className={({ isActive }) => `officer-tab ${isActive ? 'active' : ''}`}
        >
          <Icon size={14} /> {label}
        </NavLink>
      ))}
    </nav>
  )
}
