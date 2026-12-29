// ---------------------------------------------------------------------------
// Pure helpers for multilingual browser voice complaint input.
//
// No DOM globals required at import time so these functions can be unit-tested
// directly under Node (node --test). Nothing here records, encodes, or sends
// audio anywhere.
// ---------------------------------------------------------------------------

/** BCP-47 speech recognition and synthesis locales supported by the portal. */
export const VOICE_LOCALES = Object.freeze({
  en: 'en-IN',
  hi: 'hi-IN',
  mr: 'mr-IN',
})

/** Finite states of the voice complaint session. */
export const VOICE_STATES = Object.freeze({
  IDLE: 'idle',
  LISTENING: 'listening',
  PAUSED: 'paused',
  PROCESSING: 'processing',
  READY: 'ready',
  ERROR: 'error',
  UNSUPPORTED: 'unsupported',
})

/**
 * Resolve a UI language code ('en' | 'hi' | 'mr') to a BCP-47 locale tag.
 * Defaults to 'en-IN' for unknown inputs.
 */
export function localeForLanguage(language) {
  return VOICE_LOCALES[language] ?? VOICE_LOCALES.en
}

/**
 * Return the browser SpeechRecognition constructor, or null if unsupported.
 */
export function getSpeechRecognitionConstructor(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win || typeof win !== 'object') return null
  const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition
  return typeof Ctor === 'function' ? Ctor : null
}

/** True when browser-native speech recognition is available. */
export function isSpeechRecognitionSupported(win = typeof window !== 'undefined' ? window : undefined) {
  return getSpeechRecognitionConstructor(win) !== null
}

/** True when browser-native speech synthesis (text-to-speech) is available. */
export function isSpeechSynthesisSupported(win = typeof window !== 'undefined' ? window : undefined) {
  return Boolean(win && typeof win === 'object' && win.speechSynthesis && typeof win.SpeechSynthesisUtterance === 'function')
}

/**
 * Map a Web Speech API error code to a localised message key and retry policy.
 *
 * @param {string} errorCode
 * @returns {{ key: string | null, fatal: boolean, canRetry: boolean }}
 */
export function mapRecognitionError(errorCode) {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return { key: 'voice.err.blocked', fatal: true, canRetry: false }
    case 'audio-capture':
      return { key: 'voice.err.noMic', fatal: true, canRetry: true }
    case 'no-speech':
      return { key: 'voice.err.noSpeech', fatal: false, canRetry: true }
    case 'network':
      return { key: 'voice.err.network', fatal: false, canRetry: true }
    case 'language-not-supported':
      return { key: 'voice.err.language', fatal: false, canRetry: true }
    case 'aborted':
      // Intentional stop/pause/unmount; never show an error for it.
      return { key: null, fatal: false, canRetry: true }
    default:
      return { key: 'voice.err.failed', fatal: false, canRetry: true }
  }
}

/**
 * Append newly recognised text to an existing draft without replacing it
 * or introducing duplicate spaces.
 */
export function appendTranscript(existing, addition) {
  const base = String(existing ?? '').trim()
  const next = String(addition ?? '').trim()
  if (!base) return next
  if (!next) return base
  return `${base} ${next}`
}

/**
 * Combine finalised text with the live interim hypothesis for display.
 */
export function combineTranscript(finalText, interimText) {
  return appendTranscript(finalText, interimText)
}

/**
 * Choose the best available speechSynthesis voice for a BCP-47 locale.
 * Prefers an exact case-insensitive match, then a matching primary language
 * tag (for example 'mr' for 'mr-IN'). Returns null if none match.
 */
export function pickTtsVoice(voices, locale) {
  if (!Array.isArray(voices) || voices.length === 0) return null
  const target = String(locale ?? '').toLowerCase()
  const primary = target.split('-')[0]

  const exact = voices.find((v) => String(v?.lang ?? '').toLowerCase() === target)
  if (exact) return exact

  const sameLang = voices.find((v) =>
    String(v?.lang ?? '').toLowerCase().startsWith(`${primary}-`) ||
    String(v?.lang ?? '').toLowerCase() === primary,
  )
  return sameLang ?? null
}

/** Default bar count for the animated waveform visualiser. */
export const WAVEFORM_BAR_COUNT = 20

/**
 * Produce a silent baseline array of waveform bar levels (0..1).
 */
export function createIdleLevels(count = WAVEFORM_BAR_COUNT) {
  return Array.from({ length: count }, () => 0.14)
}
