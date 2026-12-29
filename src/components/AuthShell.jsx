import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import LanguageSwitch from './LanguageSwitch'
import { useDocumentLanguage } from '../i18n/useDocumentLanguage'
import { useLang } from '../i18n/useLang'

// ---------------------------------------------------------------------------
// The frame shared by every sign-in screen: the role chooser, each role's form
// and registration.
//
//   white header   logo on the left, language selector in the TOP-RIGHT corner
//   light page     the content, centred
//   footer         one line
//
// The language selector is here, once, so it is in the same corner on every
// screen and the choice - which lives in the global language provider and is
// remembered - carries from one screen to the next and into the portal.
//
// <html lang> is set here for all of them (and put back to English when the
// person leaves), so a screen reader uses the right voice for Hindi and Marathi.
// ---------------------------------------------------------------------------
export default function AuthShell({ children }) {
  const { language, t } = useLang()
  useDocumentLanguage(language)

  return (
    <div className="auth-page auth-shell">
      <a className="skip-link" href="#auth-main">
        {t('common.skip')}
      </a>

      <header className="auth-header">
        <div className="auth-header-inner">
          <Link to="/login" className="auth-logo">
            <span className="brand-mark" aria-hidden="true">
              <ShieldCheck size={24} />
            </span>
            <span>
              <strong>SAMADHAN.AI</strong>
              <small>{t('auth.brandSub')}</small>
            </span>
          </Link>

          <LanguageSwitch />
        </div>
      </header>

      <main className="auth-main" id="auth-main" tabIndex={-1}>
        {children}
      </main>

      <footer className="auth-footer">{t('auth.footer')}</footer>
    </div>
  )
}
