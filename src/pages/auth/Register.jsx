import { useState } from 'react'
import { Link, Navigate, useNavigate } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Eye, EyeOff, Lock, Mail, Phone, User, UserPlus } from 'lucide-react'
import AuthShell from '../../components/AuthShell'
import { useAuth } from '../../context/useAuth'
import { homeFor } from '../../auth/roles'
import { loginPath } from '../../auth/loginRoles'
import PasswordRequirements from '../../components/PasswordRequirements'
import { useLang } from '../../i18n/useLang'
import { isPasswordValid } from '../../utils/passwordValidation'

const EMAIL_SHAPE = /^\S+@\S+\.\S+$/

export default function Register() {
  const { user, register } = useAuth()
  const { t } = useLang()
  const navigate = useNavigate()
  const [form, setForm] = useState({
    name: '',
    email: '',
    phone: '',
    password: '',
    confirm: '',
  })
  const [showPassword, setShowPassword] = useState(false)
  // A dictionary KEY, worded when rendered, so switching language rewrites it.
  const [errorKey, setErrorKey] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const passwordIsValid = isPasswordValid(form.password)

  if (user) return <Navigate to={homeFor(user)} replace />

  function handleChange(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
    setErrorKey('')
    setErrorMessage('')
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setErrorKey('')
    setErrorMessage('')

    if (!form.name.trim() || !form.email.trim()) {
      setErrorKey('auth.regNeedName')
      return
    }
    // Checked here, in the selected language, because the browser's own
    // message would be in the browser's language.
    if (!EMAIL_SHAPE.test(form.email.trim())) {
      setErrorKey('auth.emailInvalid')
      return
    }
    if (!passwordIsValid) {
      setErrorKey('auth.passwordWeak')
      return
    }
    if (form.password !== form.confirm) {
      setErrorKey('auth.regMismatch')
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
      setErrorMessage(requestError?.message ?? '')
      if (!requestError?.message) setErrorKey('auth.regError')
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
          <div className="auth-card-head">
            <span className="auth-icon" aria-hidden="true">
              <UserPlus size={20} />
            </span>
            <div>
              <h1 className="auth-form-title">{t('auth.regTitle')}</h1>
              <p>{t('auth.regHint')}</p>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleSubmit} noValidate>
            <div className="form-field">
              <label htmlFor="register-name">{t('auth.name')}</label>
              <div className="auth-input">
                <User size={18} aria-hidden="true" />
                <input
                  id="register-name"
                  name="name"
                  autoComplete="name"
                  value={form.name}
                  onChange={handleChange}
                  placeholder={t('auth.namePlaceholder')}
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="register-email">{t('auth.email')}</label>
              <div className="auth-input">
                <Mail size={18} aria-hidden="true" />
                <input
                  id="register-email"
                  name="email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  value={form.email}
                  onChange={handleChange}
                  placeholder="name@example.com"
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="register-phone">{t('auth.phone')}</label>
              <div className="auth-input">
                <Phone size={18} aria-hidden="true" />
                <input
                  id="register-phone"
                  name="phone"
                  autoComplete="tel"
                  inputMode="tel"
                  value={form.phone}
                  onChange={handleChange}
                  placeholder="+91 98765 43210"
                />
              </div>
            </div>

            <div className="auth-row">
              <div className="form-field">
                <label htmlFor="register-password">{t('auth.password')}</label>
                <div className="auth-input">
                  <Lock size={18} aria-hidden="true" />
                  <input
                    id="register-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={form.password}
                    onChange={handleChange}
                    placeholder={t('auth.passwordRule')}
                    maxLength={200}
                    aria-describedby="register-password-requirements"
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
                <PasswordRequirements
                  id="register-password-requirements"
                  password={form.password}
                  t={t}
                />
              </div>

              <div className="form-field">
                <label htmlFor="register-confirm">{t('auth.confirm')}</label>
                <div className="auth-input">
                  <Lock size={18} aria-hidden="true" />
                  <input
                    id="register-confirm"
                    name="confirm"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={form.confirm}
                    onChange={handleChange}
                    placeholder={t('auth.confirmPlaceholder')}
                    required
                  />
                </div>
              </div>
            </div>

            {errorKey && (
              <div className="form-error" role="alert">
                {t(errorKey)}
              </div>
            )}
            {errorMessage && (
              <div className="form-error" role="alert">
                {errorMessage}
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary auth-submit"
              disabled={submitting || !passwordIsValid}
            >
              {submitting ? t('auth.creating') : t('auth.create')}
              {!submitting && <ArrowRight size={18} aria-hidden="true" />}
            </button>
          </form>

          <div className="auth-switch">
            {t('auth.haveAccount')} <Link to={loginPath('citizen')}>{t('auth.signIn')}</Link>
          </div>
        </div>
      </div>
    </AuthShell>
  )
}
