import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { useAuth } from '../context/useAuth'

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

export default function RequireAuth({ role }) {
  const { user, loading } = useAuth()
  const location = useLocation()

  if (loading) return <SessionSplash />
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />

  if (role && user.role !== role) {
    return <Navigate to={user.role === 'admin' ? '/' : '/user'} replace />
  }

  return <Outlet />
}
