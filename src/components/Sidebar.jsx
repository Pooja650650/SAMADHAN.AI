import { NavLink, useNavigate } from 'react-router-dom'
import {
  BarChart3,
  Bot,
  FileCog,
  Inbox,
  LayoutDashboard,
  LogOut,
  PlusCircle,
  ShieldAlert,
  ShieldCheck,
  UserCog,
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
    <aside className={`sidebar ${open ? 'open' : ''}`} id="admin-sidebar">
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

        <p className="nav-section-label">Administration</p>
        {/*
          Officer accounts. Rendered inside the admin Layout, which only an
          admin ever reaches, so this link is never shown to an officer or a
          citizen; the route and the API enforce the same thing again.
        */}
        <SidebarLink to="/officers" icon={UserCog} label="Officer accounts" onNavigate={onClose} />
        {/*
          Live policy versions. Admin-only by the same three mechanisms as the
          link above: this Layout, the route guard, and requireAdmin on
          /api/policy.
        */}
        <SidebarLink to="/policy" icon={FileCog} label="Policy versions" onNavigate={onClose} />

        <p className="nav-section-label">Intelligence</p>
        {/*
          The badge used to read "5" - a hard-coded count of agents that no
          longer matched anything if the registry changed. The agents page
          reports the real number.
        */}
        <SidebarLink to="/agents" icon={Bot} label="AI Agents" onNavigate={onClose} />
        <SidebarLink to="/analytics" icon={BarChart3} label="Analytics" onNavigate={onClose} />
      </nav>

      {/*
        A status panel here used to read "Agent network online · 5 agents ·
        last sync 12s ago". Nothing measured any of it: there is no sync, no
        heartbeat and no count behind those words. It is gone rather than
        rephrased.
      */}

      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="admin-sidebar-identity">
          <strong>{user?.name ?? 'Signed in'}</strong>
          {/* The signed-in role, as the server reported it - not a job title. */}
          <span className="role-chip">
            <ShieldCheck size={11} aria-hidden="true" />
            {user?.role === 'admin' ? 'Administrator' : (user?.role ?? 'Unknown role')}
          </span>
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
