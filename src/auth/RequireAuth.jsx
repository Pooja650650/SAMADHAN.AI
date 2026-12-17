import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { useAuth } from '../context/useAuth'
import { homeFor } from './roles'

function SessionSplash() {
  return (
    <div className="auth-splash">
      <span className="brand-mark" aria-hidden="true">
        <ShieldCheck size={24} />
      </span>
      <div>
        <strong>Samadhan</strong>
        <span>Checking your secure session…</span>
      </div>
    </div>
  )
}

/**
 * Guard a route subtree by role.
 *
 * `role` accepts a single role or a list, so a surface can be shared without
 * widening either role's own area.
 *
 * The redirect target comes from homeFor(), which knows every role. Sending a
 * rejected user to a hard-coded '/user' was safe with two roles and became an
 * infinite redirect with three: an officer was bounced from the admin tree to
 * the citizen tree, which bounced them straight back.
 *
 * This is convenience, not security. Every route behind it is enforced again
 * on the server, where the real decision is made.
 */
export default function RequireAuth({ role }) {
  const { user, loading } = useAuth()
  const location = useLocation()

  if (loading) return <SessionSplash />
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />

  const allowed = role === undefined || role === null
    ? null
    : Array.isArray(role)
      ? role
      : [role]

  if (allowed && !allowed.includes(user.role)) {
    const home = homeFor(user)
    // Never redirect to the page we are already on; render nothing rather than
    // loop if a role's own home is somehow guarded against it.
    if (home === location.pathname) return null
    return <Navigate to={home} replace />
  }

  return <Outlet />
}
