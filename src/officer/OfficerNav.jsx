import { NavLink } from 'react-router-dom'
import { Activity, Copy, FileText, Sparkles, UserRound } from 'lucide-react'

// ---------------------------------------------------------------------------
// The officer's navigation.
//
// There was none: the officer area had a landing page and a sub-page reached
// by a link, and no way to get anywhere else. Three surfaces now exist and an
// officer has to be able to move between them.
//
// DELIBERATELY SHORT. These are the only things an officer is authorised to do. There is no case list, because no department-scoped
// grievance access model has been approved - and a link to a page that
// answers 403 is worse than no link.
// ---------------------------------------------------------------------------

const TABS = [
  { to: '/officer', end: true, label: 'Overview', Icon: Copy },
  { to: '/officer/assistant', end: false, label: 'AI copilot', Icon: Sparkles },
  { to: '/officer/proposals', end: false, label: 'Resolution proposals', Icon: FileText },
  { to: '/officer/insights', end: false, label: 'Delays & risk', Icon: Activity },
  // Added because the endpoints behind it already existed and were already
  // authorised for any signed-in user. It links to a page that works, which is
  // the bar the comment above sets for every entry here.
  { to: '/officer/profile', end: false, label: 'My account', Icon: UserRound },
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
