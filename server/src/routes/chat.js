import { Router } from 'express'
import { config } from '../config.js'
import {
  ticketFromText,
  toCitizenSummary,
} from '../citizen.js'
import { DEPARTMENT_BY_CATEGORY, PRIORITY_VALUES, STATUS_LABELS } from '../constants.js'
import { HttpError } from '../errors.js'
import { getGrievance, listGrievances } from '../repository.js'
import { chooseReplyLanguage, detectLanguage } from '../policy/languageDetector.js'
import { clean } from '../validation.js'

export const chatRouter = Router()

const LANGUAGES = ['en', 'hi', 'mr']

const STATUS_I18N = {
  en: {
    open: 'Open',
    'in-progress': 'In progress',
    resolved: 'Resolved',
    escalated: 'Escalated',
  },
  hi: {
    open: 'खुली',
    'in-progress': 'प्रगति पर',
    resolved: 'निस्तारित',
    escalated: 'उच्च स्तर पर',
  },
  mr: {
    open: 'खुली',
    'in-progress': 'प्रगतीत',
    resolved: 'निकाली',
    escalated: 'वरिष्ठ स्तरावर',
  },
}

function normalizeLanguage(value) {
  return LANGUAGES.includes(value) ? value : 'en'
}

function statusReply(complaint, language) {
  const label = STATUS_I18N[language][complaint.status] ?? STATUS_LABELS[complaint.status] ?? complaint.status
  const updated = String(complaint.updatedAt ?? '').slice(0, 10)
  const templates = {
    en: `Ticket ${complaint.id} is currently ${label}. Last update: ${updated}.`,
    hi: `टिकट ${complaint.id} की वर्तमान स्थिति ${label} है। अंतिम अपडेट: ${updated}।`,
    mr: `तिकट ${complaint.id} ची सध्याची स्थिती ${label} आहे. शेवटचे अपडेट: ${updated}.`,
  }
  return templates[language]
}

function findStatusTicket(message, userId) {
  const ticketId = ticketFromText(message)
  if (!ticketId) return null
  const grievance = getGrievance(ticketId)
  if (!grievance || grievance.userId !== userId) return { ticketId, found: null }
  return { ticketId, found: grievance }
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return []
  return history
    .slice(-10)
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
    .map((item) => ({
      role: item.role,
      text: clean(item.text, 2000),
    }))
    .filter((item) => item.text)
}

function normalizeDraft(value) {
  if (!value || typeof value !== 'object') return null
  // Own-property check: a plain DEPARTMENT_BY_CATEGORY[value.category] test
  // also accepts inherited Object.prototype keys such as 'constructor' and
  // '__proto__' as valid categories. See agents/triage.js and llm.js.
  const category = Object.hasOwn(DEPARTMENT_BY_CATEGORY, value.category) ? value.category : null
  const priority = PRIORITY_VALUES.includes(value.priority) ? value.priority : null
  const draft = {
    title: clean(value.title, 160),
    description: clean(value.description, 4000),
    location: clean(value.location, 200),
    category,
    priority,
    channel: clean(value.channel, 40) || 'Citizen Portal',
  }
  if (!draft.title && !draft.description && !draft.location) return null
  return draft
}

function normalizeAiResponse(raw, { language, userId, message }) {
  const ai = raw?.data && typeof raw.data === 'object' ? raw.data : raw
  const reply = ai?.reply ?? ai?.message ?? ai?.output ?? ai?.text
  if (!reply) return null

  const draft = normalizeDraft(ai.draft ?? ai.complaintDraft)
  const missingFields = Array.isArray(ai.missingFields ?? ai.missing_fields)
    ? (ai.missingFields ?? ai.missing_fields).slice(0, 10).map((field) => clean(field, 40))
    : []

  const readyFlag = Boolean(ai.readyToSubmit ?? ai.ready_to_submit)
  const readyToSubmit = Boolean(
    readyFlag && draft && draft.title && draft.description && draft.location,
  )

  const responseLanguage = LANGUAGES.includes(ai.language) ? ai.language : language
  const explicitTicket =
    ai.ticketId ?? ai.ticket_id ?? (ai.intent === 'status' ? ticketFromText(message) : null)

  let ticket = null
  if (explicitTicket) {
    const grievance = getGrievance(String(explicitTicket).toUpperCase())
    if (grievance && grievance.userId === userId) ticket = toCitizenSummary(grievance)
  }

  return {
    reply: clean(reply, 4000),
    language: responseLanguage,
    intent: clean(ai.intent, 40) || 'chat',
    missingFields,
    summary: clean(ai.summary ?? ai.complaintSummary, 2000) || null,
    readyToSubmit,
    draft,
    ticket,
    source: 'ai-agent',
  }
}

// GET /api/chat/status — lets the UI show whether the AI workflow is connected.
chatRouter.get('/status', (req, res) => {
  res.json({
    data: {
      configured: Boolean(config.chatbot.webhookUrl),
      languages: LANGUAGES,
      transport: config.chatbot.webhookUrl ? 'n8n-webhook' : 'none',
    },
  })
})

// POST /api/chat/message
// The backend does not generate fake AI text. It forwards the conversation to
// the configured n8n / AI-agent webhook and returns that workflow's reply.
chatRouter.post('/message', async (req, res) => {
  const body = req.body ?? {}
  const message = clean(body.message, 2000)
  if (!message) throw new HttpError(400, 'Please type a message.')

  // WHAT THEY WROTE, not only what they selected.
  //
  // `body.language` is a toggle in the UI and its default is English, so a
  // citizen typing Marathi into an untouched form used to be answered in
  // English and nothing noticed. policy/languageDetector.js reads the message
  // itself; chooseReplyLanguage decides which wins, and overrides a selection
  // in one direction only - never towards English.
  const selectedLanguage = normalizeLanguage(body.language)
  const detected = detectLanguage(message)
  const choice = chooseReplyLanguage(detected, selectedLanguage)
  const language = choice.language

  const sessionId = clean(body.sessionId, 80) || `session-${req.user.id}`
  const history = normalizeHistory(body.history)

  // Deterministic ticket lookup. This is real database data, not simulated AI.
  const lookup = findStatusTicket(message, req.user.id)
  if (lookup) {
    const ticket = lookup.found ? toCitizenSummary(lookup.found) : null
    const reply = ticket
      ? statusReply(lookup.found, language)
      : language === 'hi'
        ? `${lookup.ticketId} आपके खाते में नहीं मिला। कृपया टिकट आईडी जाँचें।`
        : language === 'mr'
          ? `${lookup.ticketId} तुमच्या खात्यात सापडला नाही. कृपया तिकट आयडी तपासा.`
          : `${lookup.ticketId} was not found in your account. Please check the ticket ID.`
    return res.json({
      data: {
        reply,
        language,
        // Reported, never silent: a citizen whose selection was overridden can
        // see that it happened and what the message was detected as.
        languageDetection: {
          detected: choice.detected,
          selected: choice.selected,
          overrodeSelection: choice.overrodeSelection,
          source: choice.source,
          script: detected.script,
        },
        intent: 'status',
        missingFields: [],
        summary: null,
        readyToSubmit: false,
        draft: null,
        ticket,
        source: 'status-lookup',
      },
    })
  }

  if (!config.chatbot.webhookUrl) {
    throw new HttpError(
      503,
      'The AI assistant is not connected yet. Set CHATBOT_WEBHOOK_URL on the server to your n8n or AI-agent workflow. You can still check a ticket by typing its ID (for example GRV-2026-1048).',
      { code: 'CHATBOT_NOT_CONFIGURED' },
    )
  }

  const complaints = listGrievances({ userId: req.user.id })
    .slice(0, 20)
    .map(toCitizenSummary)

  const payload = {
    channel: 'samadhan-citizen-portal',
    sessionId,
    message,
    language,
    // The workflow replies in a language too, so it is told what the citizen
    // actually wrote in - not only what the toggle said.
    languageDetection: {
      detected: choice.detected,
      selected: choice.selected,
      script: detected.script,
      source: choice.source,
    },
    user: {
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      phone: req.user.phone,
    },
    complaints,
    history,
  }

  let response
  try {
    response = await fetch(config.chatbot.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.chatbot.webhookToken
          ? { Authorization: `Bearer ${config.chatbot.webhookToken}` }
          : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.chatbot.timeoutMs),
    })
  } catch {
    throw new HttpError(
      502,
      'The AI workflow could not be reached. Please try again in a moment.',
      { code: 'CHATBOT_UNREACHABLE' },
    )
  }

  if (!response.ok) {
    throw new HttpError(502, `The AI workflow returned an error (${response.status}).`, {
      code: 'CHATBOT_ERROR',
    })
  }

  let raw
  try {
    raw = await response.json()
  } catch {
    throw new HttpError(502, 'The AI workflow returned an invalid response.', {
      code: 'CHATBOT_INVALID_RESPONSE',
    })
  }

  const normalized = normalizeAiResponse(raw, {
    language,
    userId: req.user.id,
    message,
  })
  if (!normalized) {
    throw new HttpError(502, 'The AI workflow returned no usable reply.', {
      code: 'CHATBOT_INVALID_RESPONSE',
    })
  }

  res.json({ data: normalized })
})
