import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  BadgeCheck,
  Building2,
  CheckCircle2,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Phone,
  RefreshCw,
  Save,
  ShieldCheck,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { useAuth } from '../context/useAuth'
import PasswordRequirements from '../components/PasswordRequirements'
import { useLang } from '../i18n/useLang'
import { getInitials } from '../utils/format'
import { isPasswordValid } from '../utils/passwordValidation'
import OfficerPageHeader from './OfficerPageHeader'
import { useDepartmentName } from './useDepartmentName'

// ---------------------------------------------------------------------------
// The officer's own account.
//
// WHY THIS ONE EXISTS. This page is built entirely on endpoints that already
// exist and are already authorised for any signed-in user -
// PATCH /api/auth/profile and PATCH /api/auth/password, the same two the
// citizen profile uses. No new route, no new permission, no widened scope.
//
// The department case list is a separate screen, /officer/complaints, backed by
// the officer-only session-scoped GET /api/my-department/grievances.
//
// WHAT IS DELIBERATELY READ-ONLY HERE. Name and phone are the officer's own to
// change. Email, role and department are not: they identify the account to the
// authorisation layer, and a self-service control that appeared to change a
// department would either do nothing or be a privilege escalation. They are
// shown, with where to go instead.
//
// NOTHING IS INVENTED. The name, email, phone, role and department code come
// from the authenticated session (publicUser). The official department name
// comes from GET /api/departments, resolved by the session's departmentId. A
// failed or still-loading lookup is shown as such rather than replaced with a
// guess; there is no fabricated security score, verification badge or status.
// ---------------------------------------------------------------------------

const ROLE_LABELS = { officer: 'Officer', admin: 'Administrator', citizen: 'Citizen' }

function departmentLabel(departmentName, departmentId) {
  if (departmentName) return departmentName
  // A raw code such as D002 is never shown as the only department identifier.
  if (departmentId) return `Department code ${departmentId}`
  return 'Not assigned'
}

function LoadingAccount() {
  return (
    <div className="page-stack">
      <h1 className="sr-only">My account</h1>
      <div className="officer-account-loading" role="status" aria-live="polite">
        <Loader2 size={15} className="spin" aria-hidden="true" /> Loading your account…
      </div>
      <div className="officer-account-hero officer-account-hero-skeleton" aria-hidden="true">
        <div className="officer-account-avatar-skeleton" />
        <div className="officer-account-lines">
          <span className="skeleton-line skeleton-line-sm" />
          <span className="skeleton-line skeleton-line-lg" />
          <span className="skeleton-line skeleton-line-md" />
        </div>
      </div>
      <div className="officer-account-grid" aria-hidden="true">
        <div className="card officer-account-card">
          <div className="card-body">
            <span className="skeleton-line skeleton-line-md" />
            <span className="skeleton-line skeleton-line-lg" />
            <span className="skeleton-line skeleton-line-lg" />
          </div>
        </div>
        <div className="card officer-account-card">
          <div className="card-body">
            <span className="skeleton-line skeleton-line-md" />
            <span className="skeleton-line skeleton-line-lg" />
          </div>
        </div>
      </div>
    </div>
  )
}

function EmptyAccount() {
  return (
    <div className="page-stack">
      <h1 className="sr-only">My account</h1>
      <div className="empty-state card" role="status">
        <span className="empty-icon" aria-hidden="true">
          <UserRound size={22} />
        </span>
        <h3>No signed-in officer account</h3>
        <p>Sign in to view your department, details and sign-in security.</p>
        <div className="empty-action">
          <Link to="/login" className="btn btn-primary">
            Go to sign in
          </Link>
        </div>
      </div>
    </div>
  )
}

export default function OfficerProfile() {
  const { user, loading, updateProfile, changePassword, logout } = useAuth()
  const { t } = useLang()
  const [departmentRetry, setDepartmentRetry] = useState(0)
  const { name: departmentName, state: departmentState } = useDepartmentName(
    user?.departmentId,
    departmentRetry,
  )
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
    if (!isPasswordValid(passwords.newPassword)) {
      setPasswordError(t('profile.passwordWeak'))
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

  if (loading && !user) return <LoadingAccount />
  if (!user) return <EmptyAccount />

  const roleLabel = ROLE_LABELS[user.role] ?? user.role ?? 'Not stated'
  const officialDepartment = departmentLabel(departmentName, user.departmentId)

  return (
    <div className="page-stack officer-account-page">
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">My account</h1>
      <OfficerPageHeader
        title="My account"
        subtitle="Your officer identity, official department and sign-in security."
        actions={
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleLogout}
            disabled={loggingOut}
          >
            <LogOut size={14} aria-hidden="true" /> {loggingOut ? 'Signing out…' : 'Sign out'}
          </button>
        }
      />

      {/* POLISHED PROFILE HEADER — real session identity, official department name. */}
      <section className="officer-account-hero" aria-label="Officer identity">
        <div className="officer-account-hero-main">
          <span className="officer-account-avatar" aria-hidden="true">
            {getInitials(user.name)}
          </span>
          <div className="officer-account-identity">
            <span className="officer-account-eyebrow">Officer account</span>
            <h2 className="officer-account-name">{user.name ?? 'Officer'}</h2>
            <p className="officer-account-email">
              <Mail size={14} aria-hidden="true" /> {user.email ?? 'Email not stated'}
            </p>
            <div className="officer-account-badges">
              <span className="officer-account-role-badge">
                <ShieldCheck size={13} aria-hidden="true" /> {roleLabel}
              </span>
              {user.departmentId && (
                <span className="officer-account-dept-badge">
                  <Building2 size={13} aria-hidden="true" /> {officialDepartment}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="officer-account-scope">
          <span className="officer-account-scope-label">Official department</span>
          {departmentState === 'loading' ? (
            <span className="skeleton-line skeleton-line-md" aria-label="Loading department name" />
          ) : (
            <strong className="officer-account-scope-name">{officialDepartment}</strong>
          )}
          <span className="officer-account-scope-meta">
            {user.departmentId
              ? departmentName
                ? `Department code · ${user.departmentId}`
                : 'Official name could not be loaded'
              : 'Ask an administrator to assign a department'}
          </span>
        </div>
      </section>

      <div className="officer-account-grid">
        {/* CARD 1: PERSONAL INFORMATION — the fields an officer can actually edit. */}
        <section className="card officer-account-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <UserRound size={16} aria-hidden="true" /> Personal Information
              </h2>
              <p className="card-subtitle">The name shown against decisions you record.</p>
            </div>
          </div>
          <form className="card-body" onSubmit={handleProfile}>
            <div className="form-field">
              <label htmlFor="officer-name">Full name</label>
              <div className="profile-input">
                <UserRound size={15} aria-hidden="true" />
                <input
                  id="officer-name"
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
                <input value={user.email ?? ''} readOnly />
                <span className="profile-lock">Locked</span>
              </div>
              <span className="form-hint">
                Your email identifies your account and is changed by an administrator.
              </span>
            </div>

            <div className="form-field">
              <label htmlFor="officer-phone">Phone</label>
              <div className="profile-input">
                <Phone size={15} aria-hidden="true" />
                <input
                  id="officer-phone"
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
                <TriangleAlert size={14} aria-hidden="true" /> {profileError}
              </div>
            )}
            {profileNotice && (
              <div className="inline-success" role="status" aria-live="polite">
                <CheckCircle2 size={14} aria-hidden="true" /> {profileNotice}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingProfile}>
                {savingProfile ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
                {savingProfile ? 'Saving…' : 'Save details'}
              </button>
            </div>
          </form>
        </section>

        {/* CARD 2: OFFICIAL DEPARTMENT INFORMATION — from the session + directory. */}
        <section className="card officer-account-card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                <Building2 size={16} aria-hidden="true" /> Official Department Information
              </h2>
              <p className="card-subtitle">The department that scopes every case list and queue here.</p>
            </div>
          </div>
          <div className="card-body">
            {!user.departmentId ? (
              <div className="empty-state officer-account-empty" role="status">
                <span className="empty-icon" aria-hidden="true">
                  <Building2 size={22} />
                </span>
                <h3>No department assigned</h3>
                <p>An administrator must assign a department before cases can be routed here.</p>
              </div>
            ) : (
              <>
                <div className="officer-account-department-display">
                  <span className="officer-account-department-icon" aria-hidden="true">
                    <Building2 size={20} />
                  </span>
                  <div>
                    <span className="officer-account-scope-label">Assigned department</span>
                    {departmentState === 'loading' ? (
                      <span className="skeleton-line skeleton-line-md" role="status" aria-live="polite" />
                    ) : (
                      <strong className="officer-account-department-name">
                        {officialDepartment}
                      </strong>
                    )}
                    <span className="officer-account-department-sub">
                      {departmentName
                        ? `Department code: ${user.departmentId}`
                        : 'Directory name unavailable'}
                    </span>
                  </div>
                </div>

                {departmentState === 'failed' && (
                  <div className="officer-account-dept-error" role="alert">
                    <span>
                      <TriangleAlert size={14} aria-hidden="true" /> The official department name
                      could not be loaded. Only your assigned code is shown; try again.
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setDepartmentRetry((current) => current + 1)}
                    >
                      <RefreshCw size={14} aria-hidden="true" /> Retry
                    </button>
                  </div>
                )}

                <dl className="officer-account-facts">
                  <div>
                    <dt>
                      <ShieldCheck size={13} aria-hidden="true" /> Role
                    </dt>
                    <dd>{roleLabel}</dd>
                  </div>
                  <div>
                    <dt>
                      <BadgeCheck size={13} aria-hidden="true" /> Department code
                    </dt>
                    <dd>{user.departmentId}</dd>
                  </div>
                  <div>
                    <dt>
                      <Lock size={13} aria-hidden="true" /> Assignment
                    </dt>
                    <dd>Set by an administrator</dd>
                  </div>
                </dl>

                <div className="info-callout info-callout--soft officer-account-callout">
                  <ShieldCheck size={16} aria-hidden="true" />
                  <p>
                    Your email, role and department identify this account to the authorisation
                    layer, so they are changed by an administrator rather than here. Every query on
                    your behalf is limited to this department by the server.
                  </p>
                </div>
              </>
            )}
          </div>
        </section>
      </div>

      {/* CARD 3: ACCOUNT & SECURITY — supported password and session controls only. */}
      <section className="card officer-account-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <KeyRound size={16} aria-hidden="true" /> Account &amp; Security
            </h2>
            <p className="card-subtitle">
              Update your password or end your current session. No security status is inferred here.
            </p>
          </div>
        </div>
        <div className="officer-account-security-grid">
          <form className="card-body" onSubmit={handlePassword}>
            <div className="form-field">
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
            </div>

            <div className="form-field">
              <label htmlFor="officer-new-password">New password</label>
              <input
                id="officer-new-password"
                type="password"
                value={passwords.newPassword}
                onChange={(event) =>
                  setPasswords((current) => ({ ...current, newPassword: event.target.value }))
                }
                autoComplete="new-password"
                maxLength={200}
                aria-describedby="officer-new-password-requirements"
                required
              />
              <PasswordRequirements
                id="officer-new-password-requirements"
                password={passwords.newPassword}
                t={t}
              />
            </div>

            <div className="form-field">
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
            </div>

            {passwordError && (
              <div className="form-error" role="alert">
                <TriangleAlert size={14} aria-hidden="true" /> {passwordError}
              </div>
            )}
            {passwordNotice && (
              <div className="inline-success" role="status" aria-live="polite">
                <CheckCircle2 size={14} aria-hidden="true" /> {passwordNotice}
              </div>
            )}

            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={savingPassword}>
                {savingPassword ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <KeyRound size={14} aria-hidden="true" />}
                {savingPassword ? 'Changing…' : 'Change password'}
              </button>
            </div>
          </form>

          <aside className="officer-account-security-aside" aria-label="Session controls">
            <span className="officer-account-aside-icon" aria-hidden="true">
              <Lock size={18} />
            </span>
            <h3>Sign-in &amp; sessions</h3>
            <ul>
              <li>
                Passwords are stored as salted scrypt hashes on the server, never in plain text.
              </li>
              <li>
                Changing your password ends your other sessions and issues a new session for this
                tab.
              </li>
              <li>Signing out ends this tab&rsquo;s session.</li>
            </ul>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleLogout}
              disabled={loggingOut}
            >
              <LogOut size={14} aria-hidden="true" /> {loggingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </aside>
        </div>
      </section>
    </div>
  )
}
