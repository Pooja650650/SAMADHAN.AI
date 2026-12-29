import { Link, Navigate, useLocation } from 'react-router-dom'
import { ArrowRight, TriangleAlert } from 'lucide-react'
import AuthShell from '../../components/AuthShell'
import RoleIcon from '../../components/RoleIcon'
import { useAuth } from '../../context/useAuth'
import { homeFor } from '../../auth/roles'
import { LOGIN_ROLES, LOGIN_ROLE_IDS, isLoginRole, loginPath } from '../../auth/loginRoles'
import { useLang } from '../../i18n/useLang'

// ---------------------------------------------------------------------------
// Step one of signing in: choose how to access the portal.
//
// Three equal cards, one per role the system issues. Choosing one only opens
// that role's form (/login/:role); nothing is sent anywhere from here. Who the
// person actually is is decided by the server when they sign in, and a choice
// that does not match their account is turned away there (see Login.jsx).
//
// Each card has ONE tab stop - its button - rather than the whole card being a
// link, so a keyboard or screen-reader user does not meet every card twice.
// ---------------------------------------------------------------------------
export default function RoleSelect() {
  const { user } = useAuth()
  const { t } = useLang()
  const location = useLocation()

  // Already signed in: this screen has nothing for them.
  if (user) return <Navigate to={homeFor(user)} replace />

  // Sent back here by Login.jsx because the account did not match the card it
  // was entered through. Only the card that was CHOSEN is named, never the
  // account's own role.
  const rejected = isLoginRole(location.state?.rejected) ? location.state.rejected : null

  return (
    <AuthShell>
      <section className="role-select" aria-labelledby="role-heading">
        <div className="role-intro">
          <h1 id="role-heading">{t('auth.portalTitle')}</h1>
          <p>{t('auth.portalSubtitle')}</p>
        </div>

        {rejected && (
          <div className="role-alert" role="alert">
            <TriangleAlert size={20} aria-hidden="true" />
            <span>{t('auth.wrongPortal', { role: t(`auth.role.${rejected}.name`) })}</span>
          </div>
        )}

        <div className="role-grid" role="list" aria-label={t('auth.chooseAria')}>
          {LOGIN_ROLE_IDS.map((id) => (
            <article key={id} className={`role-card role-${id}`} role="listitem">
              <span className="role-icon">
                <RoleIcon name={LOGIN_ROLES[id].icon} size={30} />
              </span>
              <h2>{t(`auth.role.${id}.name`)}</h2>
              <p>{t(`auth.role.${id}.desc`)}</p>
              <Link to={loginPath(id)} className="btn btn-primary role-cta">
                {t(`auth.role.${id}.cta`)} <ArrowRight size={18} aria-hidden="true" />
              </Link>
            </article>
          ))}
        </div>
      </section>
    </AuthShell>
  )
}
