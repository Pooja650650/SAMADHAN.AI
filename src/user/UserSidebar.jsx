import { NavLink, useNavigate } from 'react-router-dom'
import {
  Bell,
  FileText,
  LogOut,
  MessageCircle,
  PlusCircle,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { useLang } from '../i18n/useLang'
import { getInitials } from '../utils/format'

function SidebarLink({ to, icon: Icon, label, end = false, badge, onNavigate, badgeLabel }) {
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
      aria-label={badge > 0 ? `${label}, ${badgeLabel}` : undefined}
    >
      <Icon size={20} aria-hidden="true" />
      <span>{label}</span>
      {badge > 0 && (
        <span className="nav-badge" aria-hidden="true">
          {badge > 9 ? '9+' : badge}
        </span>
      )}
    </NavLink>
  )
}

export default function UserSidebar({ open, onClose, unread = 0 }) {
  const { user, logout } = useAuth()
  const { t } = useLang()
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
          <strong>{t('common.appName')}</strong>
          <span>{t('common.tagline')}</span>
        </div>
        <button
          type="button"
          className="icon-btn sidebar-close"
          onClick={onClose}
          aria-label={t('nav.closeMenu')}
        >
          <X size={17} />
        </button>
      </div>

      <nav className="sidebar-nav" aria-label={t('nav.aria')}>
        <p className="nav-section-label">{t('nav.sectionPortal')}</p>
        <SidebarLink to="/user" icon={MessageCircle} label={t('nav.home')} end onNavigate={onClose} />
        <SidebarLink
          to="/user/complaints"
          icon={FileText}
          label={t('nav.complaints')}
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/new"
          icon={PlusCircle}
          label={t('nav.newLong')}
          onNavigate={onClose}
        />

        <p className="nav-section-label">{t('nav.sectionAccount')}</p>
        <SidebarLink
          to="/user/notifications"
          icon={Bell}
          label={t('nav.notifications')}
          badge={unread}
          badgeLabel={t('nav.unread', { n: unread })}
          onNavigate={onClose}
        />
        <SidebarLink
          to="/user/profile"
          icon={UserRound}
          label={t('nav.profile')}
          onNavigate={onClose}
        />
      </nav>

      {/*
        THE "citizen session secure / pulsing dot" PANEL WAS REMOVED. A pulsing
        green dot reads as a live service-health indicator, and nothing measured
        one. What is TRUE and useful here is a single plain sentence.
      */}
      <p className="sidebar-note">{t('nav.privacy')}</p>

      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="user-sidebar-identity">
          <strong>{user?.name ?? ''}</strong>
          <span>{user?.email ?? ''}</span>
        </div>
        <button
          type="button"
          className="user-logout"
          onClick={handleLogout}
          title={t('nav.signOut')}
          aria-label={t('nav.signOut')}
        >
          <LogOut size={18} />
        </button>
      </div>
    </aside>
  )
}
