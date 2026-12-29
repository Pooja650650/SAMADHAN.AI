import en from './messages/en.js'
import hi from './messages/hi.js'
import mr from './messages/mr.js'

// ---------------------------------------------------------------------------
// Pure translation core. No React, no DOM, no network - so it can be tested
// under plain Node and so the provider that wraps it stays small.
//
// THREE LANGUAGES, ONE SOURCE OF TRUTH. English is the reference: every key
// must exist there, and a key that is missing from Hindi or Marathi falls back
// to the English sentence rather than to a blank or to the key itself - a
// citizen reading a slightly-English screen can still use it, a citizen
// reading "chat.draft.confirmBtn" cannot.
//
// THE LANGUAGE CHOICE IS NOT A SECRET. It is kept in localStorage so it
// survives closing the tab, which the session token (deliberately kept in
// sessionStorage) does not. Nothing identifying is stored with it.
// ---------------------------------------------------------------------------

export const LANGUAGES = Object.freeze([
  Object.freeze({ value: 'en', label: 'English', short: 'EN', locale: 'en-IN', htmlLang: 'en' }),
  Object.freeze({ value: 'hi', label: 'हिंदी', short: 'हिं', locale: 'hi-IN', htmlLang: 'hi' }),
  Object.freeze({ value: 'mr', label: 'मराठी', short: 'मरा', locale: 'mr-IN', htmlLang: 'mr' }),
])

export const DEFAULT_LANGUAGE = 'en'
export const LANGUAGE_STORAGE_KEY = 'samadhan.language'

export const MESSAGES = Object.freeze({ en, hi, mr })

/** Any value in, one of the three supported codes out. */
export function normalizeLanguage(value) {
  return LANGUAGES.some((entry) => entry.value === value) ? value : DEFAULT_LANGUAGE
}

/** The BCP-47 locale used for dates and numbers. */
export function localeFor(language) {
  return LANGUAGES.find((entry) => entry.value === normalizeLanguage(language))?.locale ?? 'en-IN'
}

/** The value for <html lang>. */
export function htmlLangFor(language) {
  return LANGUAGES.find((entry) => entry.value === normalizeLanguage(language))?.htmlLang ?? 'en'
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    // Some privacy modes throw merely on touching the property.
    return null
  }
}

/** The remembered language, or English. Never throws. */
export function readStoredLanguage(storage = defaultStorage()) {
  try {
    return normalizeLanguage(storage?.getItem(LANGUAGE_STORAGE_KEY))
  } catch {
    return DEFAULT_LANGUAGE
  }
}

/** Remember a language. A storage failure is not the citizen's problem. */
export function storeLanguage(language, storage = defaultStorage()) {
  try {
    storage?.setItem(LANGUAGE_STORAGE_KEY, normalizeLanguage(language))
  } catch {
    // Private browsing: the choice still holds for this visit, in memory.
  }
}

/** Does this language carry its own wording for the key (no fallback)? */
export function hasOwnMessage(language, key) {
  const table = MESSAGES[normalizeLanguage(language)]
  return Object.hasOwn(table, key)
}

/** Is the key known at all? (English is the reference.) */
export function isKnownKey(key) {
  return Object.hasOwn(en, key)
}

function interpolate(template, params) {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  )
}

/**
 * The sentence for a key, in a language, with {placeholders} filled in.
 *
 * OWN-PROPERTY LOOKUPS ONLY. A plain table[key] read also reaches inherited
 * members of Object.prototype, so a key of 'constructor' would answer with a
 * function - the same defect the rest of this codebase has closed wherever a
 * lookup is keyed by something a caller supplies.
 */
export function translate(language, key, params) {
  const table = MESSAGES[normalizeLanguage(language)]
  let template = key
  if (Object.hasOwn(table, key)) template = table[key]
  else if (Object.hasOwn(en, key)) template = en[key]
  return interpolate(String(template), params)
}

/** The translator for one language, as the `t(key, params)` screens call. */
export function translatorFor(language) {
  return (key, params) => translate(language, key, params)
}
