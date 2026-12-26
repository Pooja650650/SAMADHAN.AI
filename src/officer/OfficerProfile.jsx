import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { KeyRound, LogOut, Mail, Save, ShieldCheck, UserRound } from 'lucide-react'
import { useAuth } from '../context/useAuth'
import OfficerNav from './OfficerNav'

// ---------------------------------------------------------------------------
// The officer's own account.
//
// WHY THIS ONE EXISTS AND A CASE LIST STILL DOES NOT. Both were missing from
// the officer area, and the difference matters. This page is built entirely on
// endpoints that already exist and are already authorised for any signed-in
// user - PATCH /api/auth/profile and PATCH /api/auth/password, the same two
// the citizen profile uses. No new route, no new permission, no widened scope.
//
// A department case list would need a department-scoped grievance read that
// nobody has designed, so it is still absent rather than faked.
//
// WHAT IS DELIBERATELY READ-ONLY HERE. Name and phone are the officer's own to
// change. Email, role and department are not: they identify the account to the
// authorisation layer, and a self-service control that appeared to change a
// department would either do nothing or be a privilege escalation. They are
// shown, with where to go instead.
// ---------------------------------------------------------------------------

export default function OfficerProfile() {
  const { user, updateProfile, changePassword, logout } = useAuth()
  const navigate = useNavigate()

  const [profile, setProfile] = useState({ name: user?.name ?? '', phone: user?.phone ?? '' })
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
      setProfileNotice('Your details have been updated.')
    } catch (caught) {
      setProfileError(caught?.message ?? 'Could not update your details.')
    } finally {
      setSavingProfile(false)
    }
  }

  async function handlePassword(event) {
    event.preventDefault()
    setPasswordError('')
    setPasswordNotice('')

    // Checked here so an obvious mistake does not cost a round trip. The
    // server checks the same things again and is the one that decides.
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
    } catch (caught) {
      setPasswordError(caught?.message ?? 'Could not change your password.')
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
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">My account</h1>
      <OfficerNav />

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <UserRound size={16} aria-hidden="true" /> My account
            </h2>
            <p className="card-subtitle">
              Your own details and sign-in security. Changing them affects nothing about the cases
              in your queue.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleLogout}
            disabled={loggingOut}
          >
            <LogOut size={14} aria-hidden="true" /> {loggingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>

        <div className="card-body">
          <dl className="proposal-meta">
            <div>
              <dt>
                <Mail size={12} aria-hidden="true" /> Email
              </dt>
              <dd>{user?.email ?? '—'}</dd>
            </div>
            <div>
              <dt>
                <ShieldCheck size={12} aria-hidden="true" /> Role
              </dt>
              <dd>{user?.role ?? '—'}</dd>
            </div>
            <div>
              <dt>Department</dt>
              <dd>{user?.departmentId ?? 'Not assigned'}</dd>
            </div>
          </dl>
          <p className="muted-text">
            Your email, role and department identify this account to the system, so they are
            changed by an administrator rather than here.
          </p>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Your details</h2>
            <p className="card-subtitle">The name shown against decisions you record.</p>
          </div>
        </div>
        <form className="card-body form-grid" onSubmit={handleProfile}>
          {profileNotice && (
            <div className="inline-success" role="status" aria-live="polite">
              {profileNotice}
            </div>
          )}
          {profileError && (
            <div className="form-error" role="alert">
              {profileError}
            </div>
          )}

          <label htmlFor="officer-name">Full name</label>
          <input
            id="officer-name"
            value={profile.name}
            onChange={(event) => setProfile((current) => ({ ...current, name: event.target.value }))}
            autoComplete="name"
            required
          />

          <label htmlFor="officer-phone">Phone</label>
          <input
            id="officer-phone"
            value={profile.phone}
            onChange={(event) =>
              setProfile((current) => ({ ...current, phone: event.target.value }))
            }
            autoComplete="tel"
          />

          <button type="submit" className="btn btn-primary" disabled={savingProfile}>
            <Save size={14} aria-hidden="true" /> {savingProfile ? 'Saving…' : 'Save details'}
          </button>
        </form>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <KeyRound size={16} aria-hidden="true" /> Change your password
            </h2>
            <p className="card-subtitle">
              You will stay signed in on this tab. Other tabs keep their own sessions.
            </p>
          </div>
        </div>
        <form className="card-body form-grid" onSubmit={handlePassword}>
          {passwordNotice && (
            <div className="inline-success" role="status" aria-live="polite">
              {passwordNotice}
            </div>
          )}
          {passwordError && (
            <div className="form-error" role="alert">
              {passwordError}
            </div>
          )}

          <label htmlFor="officer-current-password">Current password</label>
          <input
            id="officer-current-password"
            type="password"
            value={passwords.currentPassword}
            onChange={(event) =>
              setPasswords((current) => ({ ...current, currentPassword: event.target.value }))
            }
            autoComplete="current-password"
            required
          />

          <label htmlFor="officer-new-password">New password</label>
          <input
            id="officer-new-password"
            type="password"
            value={passwords.newPassword}
            onChange={(event) =>
              setPasswords((current) => ({ ...current, newPassword: event.target.value }))
            }
            autoComplete="new-password"
            aria-describedby="officer-password-help"
            required
          />
          <span id="officer-password-help" className="muted-text">
            At least 8 characters.
          </span>

          <label htmlFor="officer-confirm-password">Repeat the new password</label>
          <input
            id="officer-confirm-password"
            type="password"
            value={passwords.confirmPassword}
            onChange={(event) =>
              setPasswords((current) => ({ ...current, confirmPassword: event.target.value }))
            }
            autoComplete="new-password"
            required
          />

          <button type="submit" className="btn btn-primary" disabled={savingPassword}>
            {savingPassword ? 'Changing…' : 'Change password'}
          </button>
        </form>
      </section>
    </div>
  )
}
