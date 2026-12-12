import { NavLink, useNavigate } from 'react-router-dom'
import {
  Bell,
  Bot,
  FileText,
  LayoutDashboard,
  LogOut,
  PlusCircle,
  ShieldCheck,
  UserRound,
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
      {badge > 0 && <span className="nav-badge">{badge > 9 ? '9+' : badge}</span>}
    </NavLink>
  )
}

export default function UserSidebar({ open, onClose, unread = 0 }) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()

  async function handleLogout() {
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <aside className={`sidebar user-sidebar ${open ? 'open' : ''}`}>
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          <ShieldCheck size={23} />
        </span>
        <div>
          <strong>Samadhan</strong>
          <span>Citizen Grievance Portal</span>
        </div>
        <button className="icon-btn sidebar-close" onClick={onClose} aria-label="Close menu">
          <X size={17} />
        </button>
      </div>

      <nav className="sidebar-nav" aria-label="Citizen navigation">
        <p className="nav-section-label">My portal</p>
        <SidebarLink
          to="/user"
          icon={LayoutDashboard}
          label="Overview"
          end
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/complaints"
          icon={FileText}
          label="My Complaints"
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/new"
          icon={PlusCircle}
          label="New Complaint"
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/assistant"
          icon={Bot}
          label="AI Assistant"
          onNavigate={onClose}
        />

        <p className="nav-section-label">Account</p>
        <SidebarLink
          to="/user/notifications"
          icon={Bell}
          label="Notifications"
          badge={unread}
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/profile"
          icon={UserRound}
          label="Profile"
          onNavigate={onClose}
        />
      </nav>

      <div className="sidebar-status">
        <span className="pulse-dot" aria-hidden="true" />
        <div>
          <strong>Citizen session secure</strong>
          <span>Tickets are private to your account</span>
        </div>
      </div>

      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="user-sidebar-identity">
          <strong>{user?.name ?? 'Citizen'}</strong>
          <span>{user?.email ?? ''}</span>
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
