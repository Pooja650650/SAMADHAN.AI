import { LANGUAGES } from '../i18n/translate.js'
import { useLang } from '../i18n/useLang'

// ---------------------------------------------------------------------------
// The one language control, used by the citizen shell and the sign-in pages.
//
// Each button is labelled in ITS OWN language (English / हिंदी / मराठी), never
// translated, so a citizen who cannot read the current language can still find
// theirs. `lang` is set on each so a screen reader pronounces the name
// correctly, and aria-pressed says which is chosen.
//
// On a narrow screen the short form (EN / हिं / मरा) is shown to save room; the
// accessible name is always the full one.
// ---------------------------------------------------------------------------
export default function LanguageSwitch() {
  const { language, setLanguage, t } = useLang()

  return (
    <div className="lang-switch" role="group" aria-label={t('lang.label')}>
      {LANGUAGES.map((item) => (
        <button
          key={item.value}
          type="button"
          lang={item.htmlLang}
          className={`lang-switch-btn ${language === item.value ? 'active' : ''}`}
          aria-pressed={language === item.value}
          aria-label={item.label}
          onClick={() => setLanguage(item.value)}
        >
          <span className="lang-full" aria-hidden="true">
            {item.label}
          </span>
          <span className="lang-short" aria-hidden="true">
            {item.short}
          </span>
        </button>
      ))}
    </div>
  )
}
