import { useState } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Landmark,
  Lock,
  Mail,
  Phone,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus,
} from 'lucide-react'
import { useAuth } from '../../context/useAuth'

function homeFor(user) {
  return user?.role === 'admin' ? '/' : '/user'
}

export default function Register() {
  const { user, register } = useAuth()
  const navigate = useNavigate()
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    password: '',
    confirm: '',
  })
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

    if (!form.name.trim() || !form.email.trim()) {
      setError('Please enter your name and email address.')
      return
    }
    if (form.password.length < 8) {
      setError('Password must be at least 8 characters long.')
      return
    }
    if (form.password !== form.confirm) {
      setError('The two passwords do not match.')
      return
    }

    setSubmitting(true)
    try {
      await register({
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        password: form.password,
      })
      navigate('/user', { replace: true })
    } catch (requestError) {
      setError(requestError.message ?? 'Could not create your account. Please try again.')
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
            <Landmark size={14} /> Citizen Registration
          </span>
          <h1>One account for every civic issue.</h1>
          <p>
            Create your secure citizen account to raise complaints, follow the resolution, and
            receive updates from the responsible department.
          </p>

          <ul className="auth-benefits">
            <li>
              <CheckCircle2 size={16} /> Unique ticket ID for every complaint
            </li>
            <li>
              <CheckCircle2 size={16} /> Department and priority assigned automatically
            </li>
            <li>
              <CheckCircle2 size={16} /> Reopen a resolved complaint if needed
            </li>
          </ul>
        </div>

        <div className="auth-trust">
          <Sparkles size={15} />
          <span>Your contact details are only shared with the grievance cell.</span>
        </div>
      </section>

      <section className="auth-form-panel">
        <div className="auth-card card">
          <div className="auth-card-head">
            <span className="auth-icon">
              <UserPlus size={19} />
            </span>
            <div>
              <h2>Create citizen account</h2>
              <p>It only takes a minute.</p>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleSubmit}>
            <div className="form-field">
              <label htmlFor="register-name">Full name</label>
              <div className="auth-input">
                <User size={15} aria-hidden="true" />
                <input
                  id="register-name"
                  name="name"
                  autoComplete="name"
                  value={form.name}
                  onChange={handleChange}
                  placeholder="e.g. Ananya Sharma"
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="register-email">Email address</label>
              <div className="auth-input">
                <Mail size={15} aria-hidden="true" />
                <input
                  id="register-email"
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
              <label htmlFor="register-phone">Phone number (optional)</label>
              <div className="auth-input">
                <Phone size={15} aria-hidden="true" />
                <input
                  id="register-phone"
                  name="phone"
                  autoComplete="tel"
                  value={form.phone}
                  onChange={handleChange}
                  placeholder="+91 98765 43210"
                />
              </div>
            </div>

            <div className="auth-row">
              <div className="form-field">
                <label htmlFor="register-password">Password</label>
                <div className="auth-input">
                  <Lock size={15} aria-hidden="true" />
                  <input
                    id="register-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={form.password}
                    onChange={handleChange}
                    placeholder="At least 8 characters"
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

              <div className="form-field">
                <label htmlFor="register-confirm">Confirm password</label>
                <div className="auth-input">
                  <Lock size={15} aria-hidden="true" />
                  <input
                    id="register-confirm"
                    name="confirm"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={form.confirm}
                    onChange={handleChange}
                    placeholder="Repeat password"
                    required
                  />
                </div>
              </div>
            </div>

            {error && <div className="form-error">{error}</div>}

            <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
              {submitting ? 'Creating account…' : 'Create account'}
              {!submitting && <ArrowRight size={15} />}
            </button>
          </form>

          <div className="auth-switch">
            Already have an account? <Link to="/login">Sign in</Link>
          </div>
        </div>
      </section>
    </div>
  )
}
