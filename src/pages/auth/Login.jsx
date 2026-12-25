import { useState } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Landmark,
  Lock,
  LogIn,
  Mail,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useAuth } from '../../context/useAuth'
import { homeFor } from '../../auth/roles'



export default function Login() {
  const { user, login } = useAuth()
  const navigate = useNavigate()
  const [form, setForm] = useState({ email: '', password: '' })
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  if (user) return <Navigate to={homeFor(user)} replace />

  function handleChange(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')
    setSubmitting(true)
    try {
      const signedIn = await login({ email: form.email.trim(), password: form.password })
      navigate(homeFor(signedIn), { replace: true })
    } catch (requestError) {
      setError(requestError.message ?? 'Could not sign in. Please try again.')
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-page">
      <section className="auth-brand-panel">
        <Link to="/login" className="auth-brand">
          <span className="brand-mark" aria-hidden="true">
            <ShieldCheck size={24} />
          </span>
          <span>
            <strong>Samadhan</strong>
            <small>AI Grievance Redressal System</small>
          </span>
        </Link>

        <div className="auth-hero">
          <span className="auth-kicker">
            <Landmark size={14} /> Citizen Grievance Portal
          </span>
          <h1>Your voice reaches the right department, faster.</h1>
          <p>
            Register civic complaints, track progress, and receive verified updates from your
            municipality — in English, हिंदी or मराठी.
          </p>

          <ul className="auth-benefits">
            <li>
              <CheckCircle2 size={16} /> AI-assisted complaint intake and routing
            </li>
            <li>
              <CheckCircle2 size={16} /> Live ticket status and department updates
            </li>
            <li>
              <CheckCircle2 size={16} /> Secure access to your own complaints only
            </li>
          </ul>
        </div>

        <div className="auth-trust">
          <Sparkles size={15} />
          <span>
            Every complaint gets a unique ticket ID and an SLA-backed response target.
          </span>
        </div>
      </section>

      <section className="auth-form-panel">
        <div className="auth-card card">
          <div className="auth-card-head">
            <span className="auth-icon">
              <LogIn size={19} />
            </span>
            <div>
              <h2>Welcome back</h2>
              <p>Sign in to your Samadhan account.</p>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleSubmit}>
            <div className="form-field">
              <label htmlFor="login-email">Email address</label>
              <div className="auth-input">
                <Mail size={15} aria-hidden="true" />
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  value={form.email}
                  onChange={handleChange}
                  placeholder="citizen@example.com"
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="login-password">Password</label>
              <div className="auth-input">
                <Lock size={15} aria-hidden="true" />
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={form.password}
                  onChange={handleChange}
                  placeholder="Enter your password"
                  required
                />
                <button
                  type="button"
                  className="auth-eye"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {error && <div className="form-error">{error}</div>}

            <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
              {submitting ? 'Signing in…' : 'Sign in'}
              {!submitting && <ArrowRight size={15} />}
            </button>
          </form>

          <div className="auth-switch">
            New to Samadhan? <Link to="/register">Create a citizen account</Link>
          </div>

          {/*
            This used to read "Government officers use their official admin
            credentials", which was wrong once officers had accounts of their
            own: an officer has the officer role and a department, and an admin
            account would take them somewhere else entirely.

            There is one form and one endpoint. No role is chosen here and none
            is sent - the server reads the role off the account and the app
            follows it. A role picker would be theatre, and a misleading kind.
          */}
          <p className="auth-note">
            Officers and administrators sign in with the account their administrator created.
            Citizens can create their own account below. You will be taken to the right place
            automatically.
          </p>
        </div>
      </section>
    </div>
  )
}
