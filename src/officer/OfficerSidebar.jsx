import { useNavigate } from 'react-router-dom'
import { LogOut, ShieldCheck, X } from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { getInitials } from '../utils/format'
import OfficerNav from './OfficerNav'
import { useDepartmentName } from './useDepartmentName'

// ---------------------------------------------------------------------------
// The officer workspace sidebar - same shell, tokens and behaviour as the
// admin and citizen sidebars.
//
// Department is shown from the session and the directory, never chosen here.
// An officer who can pick a department in the sidebar would be implying a
// scope the server does not grant them.
// ---------------------------------------------------------------------------

export default function OfficerSidebar({ open, onClose }) {
  const { user, logout } = useAuth()
  const { name: departmentName } = useDepartmentName(user?.departmentId)
  const navigate = useNavigate()

  async function handleLogout() {
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <aside className={`sidebar officer-sidebar ${open ? 'open' : ''}`} id="officer-sidebar">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          <ShieldCheck size={23} />
        </span>
        <div>
          <strong>Samadhan</strong>
          <span>Officer Workspace</span>
        </div>
        <button
          type="button"
          className="icon-btn sidebar-close"
          onClick={onClose}
          aria-label="Close menu"
        >
          <X size={17} />
        </button>
      </div>

      <OfficerNav onNavigate={onClose} />

      <div className="sidebar-status">
        <span className="pulse-dot" aria-hidden="true" />
        <div>
          <strong>{departmentName ?? 'Department-scoped session'}</strong>
          <span>
            {user?.departmentId
              ? `${user.departmentId} · the server limits every query to this department`
              : 'No department assigned to this account'}
          </span>
        </div>
      </div>

      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="admin-sidebar-identity">
          <strong>{user?.name ?? 'Signed in'}</strong>
          <span className="role-chip">
            <ShieldCheck size={11} aria-hidden="true" />
            {user?.role === 'officer' ? 'Officer' : (user?.role ?? 'Unknown role')}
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
