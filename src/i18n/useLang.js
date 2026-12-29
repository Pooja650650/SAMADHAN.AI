import { useContext } from 'react'
import { LanguageContext } from './langStore'

/** { language, setLanguage, locale, t } for the citizen's chosen language. */
export function useLang() {
  const context = useContext(LanguageContext)
  if (!context) {
    throw new Error('useLang must be used inside a LanguageProvider')
  }
  return context
}
