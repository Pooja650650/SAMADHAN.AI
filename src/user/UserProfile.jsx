import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  BadgeCheck,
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
import { useAuth } from '../context/useAuth'
import { formatDate, getInitials } from '../utils/format'

export default function UserProfile() {
  const { user, updateProfile, changePassword, logout } = useAuth()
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
      setProfileError('Your name cannot be empty.')
      return
    }

    setSavingProfile(true)
    try {
      await updateProfile({ name: profile.name.trim(), phone: profile.phone.trim() })
      setProfileNotice('Your profile has been updated.')
    } catch (requestError) {
      setProfileError(requestError.message ?? 'Could not update your profile.')
    } finally {
      setSavingProfile(false)
    }
  }

  async function handlePassword(event) {
    event.preventDefault()
    setPasswordError('')
    setPasswordNotice('')

    if (passwords.newPassword.length < 8) {
      setPasswordError('The new password must be at least 8 characters long.')
      return
    }
    if (passwords.newPassword !== passwords.confirmPassword) {
      setPasswordError('The two new passwords do not match.')
      return
    }

    setSavingPassword(true)
    try {
      await changePassword({
        currentPassword: passwords.currentPassword,
        newPassword: passwords.newPassword,
      })
      setPasswords({ currentPassword: '', newPassword: '', confirmPassword: '' })
      setPasswordNotice('Your password has been changed.')
    } catch (requestError) {
      setPasswordError(requestError.message ?? 'Could not change your password.')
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
      <PageHeader
        title="My profile"
        subtitle="Manage your citizen account details and sign-in security."
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleLogout}
          disabled={loggingOut}
        >
          <LogOut size={14} /> {loggingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </PageHeader>

      <section className="card profile-hero">
        <span className="avatar avatar-lg" aria-hidden="true">
          {getInitials(user?.name)}
        </span>
        <div className="profile-hero-text">
          <h2>{user?.name}</h2>
          <p>{user?.email}</p>
          <div className="profile-tags">
            <span className="profile-tag">
              <ShieldCheck size={12} /> Citizen account
            </span>
            <span className="profile-tag">
              <BadgeCheck size={12} /> Verified session
            </span>
            <span className="profile-tag">
              <UserRound size={12} /> {user?.role}
            </span>
          </div>
        </div>
        <div className="profile-hero-meta">
          <span className="meta-label">Member since</span>
          <strong>{formatDate(user?.createdAt)}</strong>
        </div>
      </section>

      <div className="profile-grid">
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Account details</h2>
              <p className="card-subtitle">Used on complaints you register</p>
            </div>
          </div>
          <form className="card-body" onSubmit={handleProfile}>
            <div className="form-field">
              <label htmlFor="profile-name">Full name</label>
              <div className="profile-input">
                <UserRound size={15} aria-hidden="true" />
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
              <label>Email address</label>
              <div className="profile-input readonly">
                <Mail size={15} aria-hidden="true" />
                <input value={user?.email ?? ''} readOnly />
                <span className="profile-lock">Locked</span>
              </div>
              <span className="form-hint">
                Your email identifies your account and cannot be changed here.
              </span>
            </div>

            <div className="form-field">
              <label htmlFor="profile-phone">Phone number</label>
              <div className="profile-input">
                <Phone size={15} aria-hidden="true" />
                <input
                  id="profile-phone"
                  value={profile.phone}
                  onChange={(event) =>
                    setProfile((current) => ({ ...current, phone: event.target.value }))
                  }
                  maxLength={40}
                  autoComplete="tel"
                  placeholder="+91 98765 43210"
                />
              </div>
            </div>

            {profileError && (
              <div className="form-error" role="alert">
                <TriangleAlert size={14} /> {profileError}
              </div>
            )}
            {profileNotice && (
              <div className="inline-success" role="status">
                <CheckCircle2 size={14} /> {profileNotice}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingProfile}>
                {savingProfile ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
                {savingProfile ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </form>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Change password</h2>
              <p className="card-subtitle">Keep your ticket history private</p>
            </div>
            <span className="profile-secure">
              <KeyRound size={13} /> Scrypt protected
            </span>
          </div>
          <form className="card-body" onSubmit={handlePassword}>
            <div className="form-field">
              <label htmlFor="current-password">Current password</label>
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
              <label htmlFor="new-password">New password</label>
              <input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={passwords.newPassword}
                onChange={(event) =>
                  setPasswords((current) => ({ ...current, newPassword: event.target.value }))
                }
                minLength={8}
                required
              />
              <span className="form-hint">At least 8 characters.</span>
            </div>

            <div className="form-field">
              <label htmlFor="confirm-password">Confirm new password</label>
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
                <TriangleAlert size={14} /> {passwordError}
              </div>
            )}
            {passwordNotice && (
              <div className="inline-success" role="status">
                <CheckCircle2 size={14} /> {passwordNotice}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingPassword}>
                {savingPassword ? <Loader2 size={14} className="spin" /> : <KeyRound size={14} />}
                {savingPassword ? 'Updating…' : 'Update password'}
              </button>
            </div>
          </form>
        </section>
      </div>

      <div className="info-callout">
        <ShieldCheck size={17} aria-hidden="true" />
        <p>
          <strong>Your data stays private.</strong> Complaints are linked to your account, and
          admin-only case data such as internal AI notes and officer assignments is never shown in
          the citizen portal.
        </p>
      </div>
    </div>
  )
}
