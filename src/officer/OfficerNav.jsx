import { NavLink } from 'react-router-dom'
import {
  Activity,
  ClipboardList,
  FileText,
  LayoutDashboard,
  ListChecks,
  Sparkles,
  UserRound,
} from 'lucide-react'

// ---------------------------------------------------------------------------
// The officer's navigation, rendered inside OfficerSidebar by OfficerLayout.
//
// It used to be a row of pills repeated at the top of every officer page, with
// no application header and no way out of a loading or error state except the
// copy of the tabs on that page. The layout now renders the navigation ONCE,
// around <Outlet />, so the same guarantee holds on every officer route -
// including the loading and failure branches that render early.
//
// DELIBERATELY SHORT. These are the only things an officer is authorised to do,
// and a link to a page that answers 403 is worse than no link. Every path here
// is inside RequireAuth role="officer" and every endpoint behind it is mounted
// behind an officer check on the server.
//
// GET /api/my-department/grievances is what makes the case list possible:
// officer-only, scoped from the session, excluding records with no department.
// ---------------------------------------------------------------------------

const SECTIONS = ['Department', 'Assistance', 'Account']

const TABS = [
  { to: '/officer', end: true, label: 'Overview', Icon: LayoutDashboard, section: 'Department' },
  {
    to: '/officer/complaints',
    end: false,
    label: 'My department complaints',
    Icon: ClipboardList,
    section: 'Department',
  },
  {
    to: '/officer/tasks',
    end: false,
    label: 'Department tasks',
    Icon: ListChecks,
    section: 'Department',
  },
  {
    to: '/officer/proposals',
    end: false,
    label: 'Resolution proposals',
    Icon: FileText,
    section: 'Department',
  },
  {
    to: '/officer/insights',
    end: false,
    label: 'Delays & risk',
    Icon: Activity,
    section: 'Department',
  },
  { to: '/officer/assistant', end: false, label: 'AI copilot', Icon: Sparkles, section: 'Assistance' },
  { to: '/officer/profile', end: false, label: 'My account', Icon: UserRound, section: 'Account' },
]

export default function OfficerNav({ onNavigate }) {
  return (
    <nav className="sidebar-nav" aria-label="Officer sections">
      {SECTIONS.map((section) => (
        <div key={section}>
          <p className="nav-section-label">{section}</p>
          {TABS.filter((tab) => tab.section === section).map(({ to, end, label, Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onClick={onNavigate}
              className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  )
}
