import { useCallback, useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { Mic } from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import { useNotifications } from '../context/useNotifications'
import { useLang } from '../i18n/useLang'
import { useDocumentLanguage } from '../i18n/useDocumentLanguage'
import MobileTabBar from './MobileTabBar'
import UserSidebar from './UserSidebar'
import UserTopbar from './UserTopbar'
import VoiceAssistantOverlay from './VoiceAssistantOverlay'

export default function UserLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [voiceAssistantOpen, setVoiceAssistantOpen] = useState(false)
  const { unread: liveUnread } = useNotifications()
  const [fallbackUnread, setFallbackUnread] = useState(0)
  const unread = typeof liveUnread === 'number' ? liveUnread : fallbackUnread
  const location = useLocation()
  const { user } = useAuth()
  const { language, t } = useLang()

  // <html lang> follows the citizen's language here, and is put back to
  // English when they leave - the admin and officer areas are English only.
  useDocumentLanguage(language)

  const refreshUnread = useCallback(async () => {
    if (!user) return
    try {
      const result = await api.listMyNotifications()
      setFallbackUnread(result.unread ?? 0)
    } catch {
      // The individual page will show the API error if there is one.
    }
  }, [user])

  useEffect(() => {
    window.scrollTo(0, 0)
    setSidebarOpen(false)
  }, [location.pathname])

  useEffect(() => {
    refreshUnread()
  }, [refreshUnread, location.pathname])

  useEffect(() => {
    const handler = () => refreshUnread()
    window.addEventListener('samadhan:notifications-changed', handler)
    return () => window.removeEventListener('samadhan:notifications-changed', handler)
  }, [refreshUnread])

  // Global keyboard shortcut (Alt+V) to toggle the voice-first assistant.
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.altKey && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        setVoiceAssistantOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="app-shell user-shell">
      {/* First focusable thing on the page: a keyboard or screen-reader user can
          jump past the navigation straight to the content. */}
      <a className="skip-link" href="#main-content">
        {t('common.skip')}
      </a>

      <UserSidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        unread={unread}
      />
      {sidebarOpen && (
        <div
          className="sidebar-overlay"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <div className="app-main">
        <UserTopbar onMenuClick={() => setSidebarOpen(true)} unread={unread} />
        <main className="page-content" id="main-content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>

      <MobileTabBar unread={unread} />

      <button
        type="button"
        className="va-fab"
        onClick={() => setVoiceAssistantOpen(true)}
        aria-label={t('va.fabHint')}
        title={t('va.fabHint')}
      >
        <Mic size={22} aria-hidden="true" />
        <span>{t('va.fab')}</span>
      </button>

      <VoiceAssistantOverlay
        open={voiceAssistantOpen}
        onClose={() => setVoiceAssistantOpen(false)}
      />
    </div>
  )
}
