import { useEffect } from 'react'
import { htmlLangFor } from './translate.js'

/**
 * Keep <html lang> in step with the citizen's language.
 *
 * WHY IT MATTERS. A screen reader chooses its voice from the document
 * language. A page that says lang="en" and contains Marathi is read aloud with
 * an English voice, which is unintelligible; the same goes for hyphenation and
 * for which font a browser picks for Devanagari.
 *
 * USED ONLY WHERE THE CITIZEN'S LANGUAGE APPLIES - the citizen layout and the
 * sign-in pages. On unmount it puts 'en' back, so leaving for the English-only
 * admin or officer areas never inherits a Hindi document.
 */
export function useDocumentLanguage(language) {
  useEffect(() => {
    document.documentElement.lang = htmlLangFor(language)
    return () => {
      document.documentElement.lang = 'en'
    }
  }, [language])
}
