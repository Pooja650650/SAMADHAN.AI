import { useEffect, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import OfficerSidebar from './OfficerSidebar'
import OfficerTopbar from './OfficerTopbar'

// ---------------------------------------------------------------------------
// One shell around every officer route, matching Layout and UserLayout.
//
// The navigation used to be copied into each officer page. When a page returned
// early for loading or failure, that copy had to be copied again - and when
// OfficerDuplicates was reached through the officer subtree it had no navigation
// at all. Rendering the shell around <Outlet /> makes it impossible for a new
// officer page, or an early return, to strand someone without navigation.
// ---------------------------------------------------------------------------

export default function OfficerLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const location = useLocation()

  useEffect(() => {
    // The drawer is closed by the nav link or topbar link that caused the
    // navigation, so this effect only needs to handle scrolling.
    window.scrollTo(0, 0)
  }, [location.pathname])

  return (
    <div className="app-shell officer-shell">
      <OfficerSidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      {sidebarOpen && (
        <div
          className="sidebar-overlay"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <div className="app-main">
        <OfficerTopbar
          onMenuClick={() => setSidebarOpen(true)}
          onNavigate={() => setSidebarOpen(false)}
          sidebarOpen={sidebarOpen}
        />
        <main className="page-content">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
