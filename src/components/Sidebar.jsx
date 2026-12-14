import { NavLink, useNavigate } from 'react-router-dom'
import {
  BarChart3,
  Bot,
  Inbox,
  LayoutDashboard,
  LogOut,
  PlusCircle,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'

function SidebarLink({ to, icon: Icon, label, end = false, badge, onNavigate }) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
    >
      <Icon size={18} aria-hidden="true" />
      <span>{label}</span>
      {badge && <span className="nav-badge">{badge}</span>}
    </NavLink>
  )
}

export default function Sidebar({ open, onClose }) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()

  async function handleLogout() {
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <aside className={`sidebar ${open ? 'open' : ''}`}>
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          <ShieldCheck size={23} />
        </span>
        <div>
          <strong>Samadhan</strong>
          <span>AI Grievance Redressal</span>
        </div>
        <button className="icon-btn sidebar-close" onClick={onClose} aria-label="Close menu">
          <X size={17} />
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Main navigation">
        <p className="nav-section-label">Workspace</p>
        <SidebarLink to="/" icon={LayoutDashboard} label="Dashboard" end onNavigate={onClose} />
        <SidebarLink to="/grievances" icon={Inbox} label="Grievances" onNavigate={onClose} />
        <SidebarLink
          to="/grievances/new"
          icon={PlusCircle}
          label="New Grievance"
          onNavigate={onClose}
        />
        <SidebarLink
          to="/review-queue"
          icon={ShieldAlert}
          label="Needs Attention"
          onNavigate={onClose}
        />

        <p className="nav-section-label">Intelligence</p>
        <SidebarLink to="/agents" icon={Bot} label="AI Agents" badge="5" onNavigate={onClose} />
        <SidebarLink to="/analytics" icon={BarChart3} label="Analytics" onNavigate={onClose} />
      </nav>

      <div className="sidebar-status">
        <span className="pulse-dot" aria-hidden="true" />
        <div>
          <strong>Agent network online</strong>
          <span>5 agents · last sync 12s ago</span>
        </div>
      </div>

      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="admin-sidebar-identity">
          <strong>{user?.name ?? 'Administrator'}</strong>
          <span>{user?.role === 'admin' ? 'Grievance Officer' : 'Signed in'}</span>
        </div>
        <button
          type="button"
          className="user-logout"
          onClick={handleLogout}
          title="Sign out"
          aria-label="Sign out"
        >
          <LogOut size={15} />
        </button>
      </div>
    </aside>
  )
}
