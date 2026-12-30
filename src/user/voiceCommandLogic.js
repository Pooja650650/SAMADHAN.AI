// ---------------------------------------------------------------------------
// Pure multilingual voice command & confirmation parser for SAMADHAN.AI.
//
// No React, no DOM, no network so every intent and safety guard can be
// unit-tested directly under Node (node --test).
//
// SAFETY RULE:
//   Confirmation (`YES`) is intentionally conservative. A vague or multi-topic
//   sentence never triggers complaint submission; only clear affirmative words
//   with no negation match.
// ---------------------------------------------------------------------------

import { displayStatus } from './portalLogic.js'

export const VOICE_INTENTS = Object.freeze({
  HELP: 'help',
  NAV_HOME: 'nav_home',
  NAV_COMPLAINTS: 'nav_complaints',
  NAV_NEW_COMPLAINT: 'nav_new_complaint',
  NAV_NOTIFICATIONS: 'nav_notifications',
  NAV_PROFILE: 'nav_profile',
  OPEN_FORM: 'open_form',
  CHECK_STATUS: 'check_status',
  REPEAT: 'repeat',
  STOP: 'stop',
  CANCEL: 'cancel',
  YES: 'yes',
  NO: 'no',
  SWITCH_LANG: 'switch_lang',
  NONE: 'none',
})

/** Normalise spoken text for matching across English, Hindi and Marathi. */
export function normaliseSpeech(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[।,!?;:."'`()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extract a Samadhan ticket ID from spoken or typed text.
 * Handles spaces or spoken dashes such as "GRV 2026 1048" or "grv-2026-1048".
 */
export function extractTicketId(text) {
  const raw = String(text ?? '').toUpperCase()
  const match = raw.match(/\bGRV[\s-]*(\d{4})[\s-]*(\d{3,6})\b/)
  if (!match) return null
  return `GRV-${match[1]}-${match[2]}`
}

const YES_PATTERNS = [
  /^(yes|yep|yeah|sure|ok|okay|confirm|submit|proceed|send|file it|go ahead|yes please|yes submit|yes confirm)$/,
  /^(haan|ha|han|ji|ji haan|theek hai|thik hai|sahi hai|bhejo|darj karo|confirm karo)$/,
  /^(हाँ|हां|हाँजी|जी हाँ|जी|ठीक है|सही है|पुष्टि|भेजो|दर्ज करो|जमा करो|हाँ भेजो|हाँ दर्ज करो|हा)$/,
  /^(होय|हो|नक्की|बरोबर|पाठवा|नोंदवा|होय पाठवा|होय नोंदवा|चालेल|मान्य)$/,
]

const NO_PATTERNS = [
  /\b(no|nope|don't|do not|wait|wrong|change|edit|modify|stop|not now|cancel)\b/,
  /\b(nahi|nahin|naa|mat|galat|badlo|ruko|radd)\b/,
  /(नहीं|नही|मत|गलत|बदलो|रुको|रद्द|नको|नाही|चूक|बदला|थांबा)/,
]

/** True only when the utterance is a clear, unambiguous affirmative reply. */
export function isAffirmative(text) {
  const clean = normaliseSpeech(text)
  if (!clean) return false
  if (isNegative(text)) return false
  return YES_PATTERNS.some((pattern) => pattern.test(clean))
}

/** True when the utterance expresses refusal, correction, or cancellation. */
export function isNegative(text) {
  const clean = normaliseSpeech(text)
  if (!clean) return false
  return NO_PATTERNS.some((pattern) => pattern.test(clean))
}

/** Detect an explicit request to switch the spoken language. */
export function detectLanguageSwitch(text) {
  const clean = normaliseSpeech(text)
  if (!clean) return null

  const asksSwitch =
    /\b(switch|change|speak|talk|use|language|bhasha|bole|bolo|bola|in)\b/.test(clean) ||
    /(बोल|भाषा|बदल|वापर|मध्ये|में)/.test(clean)
  if (!asksSwitch) return null

  if (/\b(marathi)\b/.test(clean) || /(मराठी|मराठीत)/.test(clean)) return 'mr'
  if (/\b(hindi)\b/.test(clean) || /(हिंदी|हिन्दी)/.test(clean)) return 'hi'
  if (/\b(english)\b/.test(clean) || /(इंग्रजी|अंग्रेज़ी|अंग्रेजी|इंग्लिश)/.test(clean)) return 'en'
  return null
}

/**
 * Parse a spoken utterance into an application intent and optional payload.
 *
 * @param {string} text
 * @returns {{ intent: string, ticketId?: string, language?: string }}
 */
export function parseVoiceCommand(text) {
  const clean = normaliseSpeech(text)
  if (!clean) return { intent: VOICE_INTENTS.NONE }

  const switchedLang = detectLanguageSwitch(clean)
  if (switchedLang) return { intent: VOICE_INTENTS.SWITCH_LANG, language: switchedLang }

  const ticketId = extractTicketId(text)
  if (ticketId) return { intent: VOICE_INTENTS.CHECK_STATUS, ticketId }

  if (
    /^(repeat|say again|say that again|pardon|again)$/.test(clean) ||
    /\b(repeat that|read again|speak again)\b/.test(clean) ||
    /(दोहरा|फिर से बोल|फिर बोलो|पुन्हा सांग|परत सांग)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.REPEAT }
  }

  if (
    /^(stop|stop speaking|be quiet|quiet|silence|mute)$/.test(clean) ||
    /(चुप|बोलना बंद|थांबा|आवाज बंद|आवाज़ बंद)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.STOP }
  }

  if (
    /^(cancel|never mind|abort|exit|close|quit)$/.test(clean) ||
    /\b(cancel complaint|stop this|go back)\b/.test(clean) ||
    /(रद्द|कैंसल|कॅन्सल|बंद करा|मागे जा|बाहर निकलो|नको)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.CANCEL }
  }

  if (
    /\b(open form|fill form|go to form|complaint form|use form)\b/.test(clean) ||
    /(फॉर्म खोल|फ़ॉर्म खोल|फॉर्ममध्ये भर|फ़ॉर्म में भर)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.OPEN_FORM }
  }

  if (
    /\b(help|what can you do|how to use|guide me|commands|instructions)\b/.test(clean) ||
    /(मदद|सहायता|मदत|क्या कर सकते|कसे वापर|काय करू शक|मार्गदर्शन)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.HELP }
  }

  if (
    /\b(check status|complaint status|track complaint|track my complaint|my status|where is my complaint|status of)\b/.test(clean) ||
    /(स्थिति|स्टेटस|तक्रार कुठे|शिकायत कहाँ|तक्रारीची स्थिती|शिकायत की स्थिति|ट्रैक|ट्रॅक)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.CHECK_STATUS }
  }

  if (
    /\b(new complaint|register complaint|register a complaint|file complaint|file a complaint|submit complaint|report problem|report issue|make complaint|lodge complaint)\b/.test(clean) ||
    /(नई शिकायत|शिकायत दर्ज|शिकायत करनी|शिकायत लिख|समस्या बतानी|नवीन तक्रार|तक्रार नोंद|तक्रार करायची|तक्रार दाखल)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.NAV_NEW_COMPLAINT }
  }

  if (
    /\b(my complaints|show complaints|open complaints|list complaints|all complaints|past complaints|complaint history)\b/.test(clean) ||
    /(मेरी शिकायत|शिकायतें दिखा|सभी शिकायत|माझ्या तक्रारी|तक्रारी दाखव|सर्व तक्रारी|जुनी तक्रार)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.NAV_COMPLAINTS }
  }

  if (
    /\b(notifications|alerts|updates|messages)\b/.test(clean) ||
    /(सूचना|अलर्ट|अपडेट|संदेश|नोंदी)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.NAV_NOTIFICATIONS }
  }

  if (
    /\b(profile|my account|account|settings)\b/.test(clean) ||
    /(प्रोफ़ाइल|प्रोफाइल|मेरा खाता|खाते|माझे खाते|सेटिंग)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.NAV_PROFILE }
  }

  if (
    /\b(home|go home|dashboard|main screen|main page|assistant)\b/.test(clean) ||
    /(होम|मुख्य पृष्ठ|घर|डैशबोर्ड|सहायक|सहाय्यक)/.test(clean)
  ) {
    return { intent: VOICE_INTENTS.NAV_HOME }
  }

  if (isAffirmative(clean)) return { intent: VOICE_INTENTS.YES }
  if (isNegative(clean)) return { intent: VOICE_INTENTS.NO }

  return { intent: VOICE_INTENTS.NONE }
}

/**
 * Format a single complaint into a short, clear spoken sentence.
 */
export function formatStatusSpeech(complaint, t) {
  if (!complaint) return t('va.status.none')
  const status = displayStatus(complaint)
  const statusKey = {
    open: 'va.status.open',
    'in-progress': 'va.status.inProgress',
    escalated: 'va.status.escalated',
    resolved: 'va.status.resolved',
  }[status] ?? 'va.status.open'

  return t('va.status.item', {
    id: complaint.id ?? '',
    title: complaint.title ?? complaint.description?.slice(0, 60) ?? '',
    status: t(statusKey),
  })
}
