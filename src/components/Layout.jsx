import { useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { TriangleAlert } from 'lucide-react'
import Sidebar from './Sidebar'
import Topbar from './Topbar'
import { useGrievances } from '../context/useGrievances'

export default function Layout() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const location = useLocation()
  const { error, refresh } = useGrievances()

  // Start each new page at the top. The mobile drawer closes when a nav link is
  // clicked, so this effect only needs to handle scrolling.
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [location.pathname])

  return (
    <div className="app-shell">
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      {sidebarOpen && (
        <div
          className="sidebar-overlay"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <div className="app-main">
        {/* sidebarOpen drives aria-expanded on the menu button. */}
        <Topbar onMenuClick={() => setSidebarOpen(true)} sidebarOpen={sidebarOpen} />
        {error && (
          <div className="api-banner" role="alert">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>{error}</span>
            <button type="button" className="link-button" onClick={refresh}>
              Retry connection
            </button>
          </div>
        )}
        <main className="page-content">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
