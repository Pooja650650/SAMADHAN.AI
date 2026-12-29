import { useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Eye, EyeOff, Lock, Mail } from 'lucide-react'
import AuthShell from '../../components/AuthShell'
import RoleIcon from '../../components/RoleIcon'
import { useAuth } from '../../context/useAuth'
import { homeFor } from '../../auth/roles'
import { LOGIN_ROLES, entryMatchesRole, isLoginRole } from '../../auth/loginRoles'
import { useLang } from '../../i18n/useLang'

// ---------------------------------------------------------------------------
// Step two of signing in: the form for the chosen entry (/login/:role).
//
// THE CHOSEN ENTRY IS NEVER SENT. The request is the same email and password
// the sign-in has always sent; the server reads the role off the account.
//
// AFTER SIGN-IN THE SERVER'S ANSWER IS COMPARED WITH THE CHOICE. When they do
// not match - an officer who used the Citizen card, say - the session is ended
// at once through the ordinary logout(), and the person is returned to the role
// chooser with a message that names the card they CHOSE. It never says what the
// account actually is: that would tell anyone holding a stolen password which
// door it opens.
//
// This is a courtesy to the person, not the protection. What each role may do
// is decided by the server on every request, whichever card was used.
// ---------------------------------------------------------------------------

const EMAIL_SHAPE = /^\S+@\S+\.\S+$/

export default function Login() {
  const params = useParams()
  const entryId = params.role
  const { user, login, logout } = useAuth()
  const { t } = useLang()
  const navigate = useNavigate()

  const [form, setForm] = useState({ email: '', password: '' })
  const [showPassword, setShowPassword] = useState(false)
  // Dictionary KEYS, worded when rendered so switching language rewrites them.
  const [fieldErrors, setFieldErrors] = useState({})
  const [errorKey, setErrorKey] = useState('')
  const [submitting, setSubmitting] = useState(false)
  // True once THIS form has asked to sign in. It stops the "already signed in,
  // go home" redirect below from sending a mismatched account into the portal
  // before the mismatch has been checked.
  const [attempted, setAttempted] = useState(false)

  // Not one of the three entries (a mistyped address): back to the chooser.
  if (!isLoginRole(entryId)) return <Navigate to="/login" replace />

  const entry = LOGIN_ROLES[entryId]

  // Already signed in: go to their own home. Never into another role's area -
  // homeFor() reads the role the server reported.
  if (user && (entryMatchesRole(entryId, user.role) || !attempted)) {
    return <Navigate to={homeFor(user)} replace />
  }

  function handleChange(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
    setFieldErrors((current) => ({ ...current, [name]: undefined }))
  }

  function validate() {
    const problems = {}
    if (!form.email.trim()) problems.email = 'auth.emailRequired'
    else if (!EMAIL_SHAPE.test(form.email.trim())) problems.email = 'auth.emailInvalid'
    if (!form.password) problems.password = 'auth.passwordRequired'
    return problems
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setErrorKey('')

    const problems = validate()
    setFieldErrors(problems)
    if (problems.email || problems.password) {
      const first = problems.email ? 'login-email' : 'login-password'
      document.getElementById(first)?.focus()
      return
    }

    setSubmitting(true)
    setAttempted(true)
    try {
      const signedIn = await login({ email: form.email.trim(), password: form.password })

      if (!entryMatchesRole(entryId, signedIn?.role)) {
        // Wrong door. End the session before anything else happens, then go
        // back to the chooser. The account's real role is not shown.
        await logout()
        navigate('/login', { replace: true, state: { rejected: entryId } })
        return
      }

      navigate(homeFor(signedIn), { replace: true })
    } catch (requestError) {
      setErrorKey(requestError?.status === 401 ? 'auth.invalidCredentials' : 'auth.signInError')
      setAttempted(false)
      setSubmitting(false)
    }
  }

  return (
    <AuthShell>
      <div className="auth-flow">
        <Link to="/login" className="btn btn-secondary auth-back">
          <ArrowLeft size={18} aria-hidden="true" /> {t('auth.back')}
        </Link>

        <div className="auth-card card">
          <p className={`role-badge role-${entryId}`}>
            <span className="role-badge-icon">
              <RoleIcon name={entry.icon} size={18} />
            </span>
            <span>
              {t('auth.signingInAs')} <strong>{t(`auth.role.${entryId}.short`)}</strong>
            </span>
          </p>

          <div className="auth-card-head">
            <div>
              <h1 className="auth-form-title">{t(`auth.role.${entryId}.name`)}</h1>
              <p>{t(`auth.role.${entryId}.hint`)}</p>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleSubmit} noValidate>
            <div className="form-field">
              <label htmlFor="login-email">{t('auth.email')}</label>
              <div className="auth-input" data-invalid={fieldErrors.email ? 'true' : undefined}>
                <Mail size={18} aria-hidden="true" />
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  value={form.email}
                  onChange={handleChange}
                  placeholder="name@example.com"
                  aria-invalid={fieldErrors.email ? 'true' : undefined}
                  aria-describedby={fieldErrors.email ? 'login-email-error' : undefined}
                  required
                />
              </div>
              {fieldErrors.email && (
                <span className="field-error" id="login-email-error" role="alert">
                  {t(fieldErrors.email)}
                </span>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="login-password">{t('auth.password')}</label>
              <div className="auth-input" data-invalid={fieldErrors.password ? 'true' : undefined}>
                <Lock size={18} aria-hidden="true" />
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={form.password}
                  onChange={handleChange}
                  placeholder={t('auth.passwordPlaceholder')}
                  aria-invalid={fieldErrors.password ? 'true' : undefined}
                  aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
                  required
                />
                <button
                  type="button"
                  className="auth-eye"
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                  aria-pressed={showPassword}
                >
                  {showPassword ? (
                    <EyeOff size={18} aria-hidden="true" />
                  ) : (
                    <Eye size={18} aria-hidden="true" />
                  )}
                </button>
              </div>
              {fieldErrors.password && (
                <span className="field-error" id="login-password-error" role="alert">
                  {t(fieldErrors.password)}
                </span>
              )}
            </div>

            {errorKey && (
              <div className="form-error" role="alert">
                {t(errorKey)}
              </div>
            )}

            <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
              {submitting ? t('auth.signingIn') : t('auth.signIn')}
              {!submitting && <ArrowRight size={18} aria-hidden="true" />}
            </button>
          </form>

          {/* Only citizens register themselves. Officer and administrator
              accounts are issued, so no registration is offered for them. */}
          {entry.canRegister && (
            <div className="auth-switch">
              {t('auth.newHere')} <Link to="/register">{t('auth.createAccount')}</Link>
            </div>
          )}
        </div>
      </div>
    </AuthShell>
  )
}
