import { NavLink } from 'react-router-dom'
import { Bell, FileText, MessageCircle, PlusCircle } from 'lucide-react'
import { useLang } from '../i18n/useLang'

// ---------------------------------------------------------------------------
// Bottom navigation for phones.
//
// A hamburger drawer hides everything one tap further than it needs to be, and
// the thing a citizen does most - talking to the assistant - was inside it.
// These four are the whole day-to-day portal: Home (which IS the assistant),
// My complaints, Register, Notifications. Profile and sign-out stay in the
// drawer, where a rarely-used control belongs.
//
// Shown only below the width at which the sidebar becomes a drawer (CSS).
// Each target is at least 48px tall and labelled with text, not an icon alone.
// ---------------------------------------------------------------------------
export default function MobileTabBar({ unread = 0 }) {
  const { t } = useLang()

  const tabs = [
    { to: '/user', end: true, label: t('nav.home'), Icon: MessageCircle },
    { to: '/user/complaints', end: false, label: t('nav.complaints'), Icon: FileText },
    { to: '/user/new', end: false, label: t('nav.new'), Icon: PlusCircle },
    { to: '/user/notifications', end: false, label: t('nav.notifications'), Icon: Bell, badge: unread },
  ]

  return (
    <nav className="mobile-tabbar" aria-label={t('nav.tabsAria')}>
      {tabs.map(({ to, end, label, Icon, badge }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          className={({ isActive }) => `mobile-tab ${isActive ? 'active' : ''}`}
          aria-label={badge > 0 ? `${label}, ${t('nav.unread', { n: badge })}` : undefined}
        >
          <span className="mobile-tab-icon">
            <Icon size={22} aria-hidden="true" />
            {badge > 0 && (
              <span className="mobile-tab-badge" aria-hidden="true">
                {badge > 9 ? '9+' : badge}
              </span>
            )}
          </span>
          <span className="mobile-tab-label">{label}</span>
        </NavLink>
      ))}
    </nav>
  )
}
