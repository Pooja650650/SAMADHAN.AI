import { useCallback, useMemo, useState } from 'react'
import { LanguageContext } from './langStore'
import {
  localeFor,
  normalizeLanguage,
  readStoredLanguage,
  storeLanguage,
  translate,
} from './translate.js'

// ---------------------------------------------------------------------------
// The ONE place the citizen's language lives.
//
// Every citizen screen reads it from here, so choosing Marathi once changes the
// whole portal - not just the chat. It used to be a useState inside Chatbot,
// which reset to English on every visit and left every other screen English.
//
// The choice is remembered across visits (localStorage - not a secret, and
// deliberately different from the session token, which is not persisted).
//
// <html lang> is NOT set here. The admin and officer areas are English only, so
// a citizen's stored language must not leak onto them; useDocumentLanguage
// applies it from the citizen layout and the sign-in pages and puts it back
// when they unmount.
// ---------------------------------------------------------------------------

export function LanguageProvider({ children }) {
  const [language, setLanguageState] = useState(() => readStoredLanguage())

  const setLanguage = useCallback((value) => {
    const next = normalizeLanguage(value)
    storeLanguage(next)
    setLanguageState(next)
  }, [])

  const value = useMemo(
    () => ({
      language,
      setLanguage,
      locale: localeFor(language),
      t: (key, params) => translate(language, key, params),
    }),
    [language, setLanguage],
  )

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
}
