import { useCallback, useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import UserSidebar from './UserSidebar'
import UserTopbar from './UserTopbar'

export default function UserLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [unread, setUnread] = useState(0)
  const location = useLocation()
  const { user } = useAuth()

  const refreshUnread = useCallback(async () => {
    if (!user) return
    try {
      const result = await api.listMyNotifications()
      setUnread(result.unread ?? 0)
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

  return (
    <div className="app-shell user-shell">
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
        <main className="page-content">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
