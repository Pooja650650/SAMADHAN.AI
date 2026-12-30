import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  LogOut,
  Mail,
  Phone,
  Save,
  ShieldCheck,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import PasswordRequirements from '../components/PasswordRequirements'
import { useAuth } from '../context/useAuth'
import { dateText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { getInitials } from '../utils/format'
import { isPasswordValid } from '../utils/passwordValidation'

// Messages are held as dictionary KEYS and worded when rendered, so changing
// language while one is on screen rewrites it rather than leaving it behind.
export default function UserProfile() {
  const { user, updateProfile, changePassword, logout } = useAuth()
  const { language, t } = useLang()
  const navigate = useNavigate()

  const [profile, setProfile] = useState({
    name: user?.name ?? '',
    phone: user?.phone ?? '',
  })
  const [profileError, setProfileError] = useState('')
  const [profileNotice, setProfileNotice] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)

  const [passwords, setPasswords] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  })
  const [passwordError, setPasswordError] = useState('')
  const [passwordNotice, setPasswordNotice] = useState('')
  const [savingPassword, setSavingPassword] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)

  async function handleProfile(event) {
    event.preventDefault()
    setProfileError('')
    setProfileNotice('')

    if (!profile.name.trim()) {
      setProfileError('profile.nameEmpty')
      return
    }

    setSavingProfile(true)
    try {
      await updateProfile({ name: profile.name.trim(), phone: profile.phone.trim() })
      setProfileNotice('profile.updated')
    } catch {
      setProfileError('profile.updateError')
    } finally {
      setSavingProfile(false)
    }
  }

  async function handlePassword(event) {
    event.preventDefault()
    setPasswordError('')
    setPasswordNotice('')

    if (!isPasswordValid(passwords.newPassword)) {
      setPasswordError('profile.passwordWeak')
      return
    }
    if (passwords.newPassword !== passwords.confirmPassword) {
      setPasswordError('profile.mismatch')
      return
    }

    setSavingPassword(true)
    try {
      await changePassword({
        currentPassword: passwords.currentPassword,
        newPassword: passwords.newPassword,
      })
      setPasswords({ currentPassword: '', newPassword: '', confirmPassword: '' })
      setPasswordNotice('profile.changed')
    } catch {
      setPasswordError('profile.changeError')
    } finally {
      setSavingPassword(false)
    }
  }

  async function handleLogout() {
    setLoggingOut(true)
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <div className="page-stack">
      <PageHeader title={t('profile.title')} subtitle={t('profile.subtitle')}>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleLogout}
          disabled={loggingOut}
        >
          <LogOut size={16} aria-hidden="true" />{' '}
          {loggingOut ? t('profile.signingOut') : t('nav.signOut')}
        </button>
      </PageHeader>

      <section className="card profile-hero">
        <span className="avatar avatar-lg" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="profile-hero-text">
          <h2>{user?.name}</h2>
          <p>{user?.email}</p>
        </div>
        <div className="profile-hero-meta">
          <span className="meta-label">{t('profile.memberSince')}</span>
          <strong>{dateText(user?.createdAt, language)}</strong>
        </div>
      </section>

      <div className="profile-grid">
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">{t('profile.details')}</h2>
              <p className="card-subtitle">{t('profile.detailsHint')}</p>
            </div>
          </div>
          <form className="card-body" onSubmit={handleProfile}>
            <div className="form-field">
              <label htmlFor="profile-name">{t('profile.name')}</label>
              <div className="profile-input">
                <UserRound size={16} aria-hidden="true" />
                <input
                  id="profile-name"
                  value={profile.name}
                  onChange={(event) =>
                    setProfile((current) => ({ ...current, name: event.target.value }))
                  }
                  maxLength={120}
                  autoComplete="name"
                  required
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="profile-email">{t('profile.email')}</label>
              <div className="profile-input readonly">
                <Mail size={16} aria-hidden="true" />
                <input
                  id="profile-email"
                  value={user?.email ?? ''}
                  readOnly
                  aria-describedby="profile-email-hint"
                />
                <span className="profile-lock">{t('profile.locked')}</span>
              </div>
              <span className="form-hint" id="profile-email-hint">
                {t('profile.emailHint')}
              </span>
            </div>

            <div className="form-field">
              <label htmlFor="profile-phone">{t('profile.phone')}</label>
              <div className="profile-input">
                <Phone size={16} aria-hidden="true" />
                <input
                  id="profile-phone"
                  value={profile.phone}
                  onChange={(event) =>
                    setProfile((current) => ({ ...current, phone: event.target.value }))
                  }
                  maxLength={40}
                  autoComplete="tel"
                  inputMode="tel"
                  placeholder="+91 98765 43210"
                />
              </div>
            </div>

            {profileError && (
              <div className="form-error" role="alert">
                <TriangleAlert size={16} aria-hidden="true" /> {t(profileError)}
              </div>
            )}
            {profileNotice && (
              <div className="inline-success" role="status">
                <CheckCircle2 size={16} aria-hidden="true" /> {t(profileNotice)}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingProfile}>
                {savingProfile ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <Save size={16} aria-hidden="true" />
                )}{' '}
                {savingProfile ? t('common.saving') : t('common.save')}
              </button>
            </div>
          </form>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">{t('profile.password')}</h2>
              <p className="card-subtitle">{t('profile.passwordHint')}</p>
            </div>
          </div>
          <form className="card-body" onSubmit={handlePassword}>
            <div className="form-field">
              <label htmlFor="current-password">{t('profile.current')}</label>
              <input
                id="current-password"
                type="password"
                autoComplete="current-password"
                value={passwords.currentPassword}
                onChange={(event) =>
                  setPasswords((current) => ({ ...current, currentPassword: event.target.value }))
                }
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="new-password">{t('profile.new')}</label>
              <input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={passwords.newPassword}
                onChange={(event) =>
                  setPasswords((current) => ({ ...current, newPassword: event.target.value }))
                }
                maxLength={200}
                required
                aria-describedby="new-password-requirements"
              />
              <PasswordRequirements
                id="new-password-requirements"
                password={passwords.newPassword}
                t={t}
              />
            </div>

            <div className="form-field">
              <label htmlFor="confirm-password">{t('profile.confirm')}</label>
              <input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                value={passwords.confirmPassword}
                onChange={(event) =>
                  setPasswords((current) => ({ ...current, confirmPassword: event.target.value }))
                }
                required
              />
            </div>

            {passwordError && (
              <div className="form-error" role="alert">
                <TriangleAlert size={16} aria-hidden="true" /> {t(passwordError)}
              </div>
            )}
            {passwordNotice && (
              <div className="inline-success" role="status">
                <CheckCircle2 size={16} aria-hidden="true" /> {t(passwordNotice)}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingPassword}>
                {savingPassword ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <KeyRound size={16} aria-hidden="true" />
                )}{' '}
                {savingPassword ? t('profile.updatingPassword') : t('profile.update')}
              </button>
            </div>
          </form>
        </section>
      </div>

      <div className="info-callout">
        <ShieldCheck size={18} aria-hidden="true" />
        <p>
          <strong>{t('profile.privateTitle')}</strong> {t('profile.private')}
        </p>
      </div>
    </div>
  )
}
