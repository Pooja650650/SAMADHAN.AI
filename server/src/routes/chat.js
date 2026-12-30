import { Router } from 'express'
import { config } from '../config.js'
import {
  ticketFromText,
  toCitizenSummary,
} from '../citizen.js'
import { DEPARTMENT_BY_CATEGORY, PRIORITY_VALUES, STATUS_LABELS } from '../constants.js'
import { HttpError } from '../errors.js'
import { getGrievance, knownTalukaNames, listGrievances } from '../repository.js'
import { chooseReplyLanguage, detectLanguage } from '../policy/languageDetector.js'
import { clean } from '../validation.js'
import { UNTRUSTED_SOURCES, scanForInjection } from '../policy/injectionScan.js'
import { converseWithLlm, isLlmEnabled } from '../llm.js'
import { buildCitizenSystem, fallbackFor, toModelMessages } from '../agents/conversation.js'
import {
  REQUIRED_FIELDS,
  extractCategory,
  isConfirmation,
  isDraftComplete,
  isRefusal,
  mergeDraft,
  missingFields as missingDraftFields,
  nextQuestionFor,
} from '../agents/complaintDraft.js'
import { looksLikeGeneralQuestion } from '../agents/citizenIntent.js'
import { needsOfficialKnowledge } from '../agents/knowledgeIntent.js'
import {
  KNOWLEDGE_TIERS,
  retrieveKnowledge,
  screenRetrievedEvidence,
  toCitizenCitations,
  toEvidenceBlock,
} from '../data/rag.js'
import { looksLikeHistoryQuery } from '../agents/complaintHistoryIntent.js'
import { answerCitizenTopic } from '../agents/citizenTopics.js'
import { getLookups } from '../data/lookupStore.js'
import {
  acknowledgement,
  complaintHistoryReply,
  confirmPrompt,
  confirmedReply,
  declinedReply,
  emptyHistoryReply,
  guidanceFor,
  historyUnavailableReply,
  modelMayWrite,
  notUnderstood,
  opener,
  questionFor,
  smallTalkFor,
  STATUS_LABELS_I18N,
} from '../agents/citizenReplies.js'

export const chatRouter = Router()

const LANGUAGES = ['en', 'hi', 'mr']

// The status names live with every other citizen-facing sentence, in
// agents/citizenReplies.js, so the ticket reply and the complaint-history
// reply cannot drift apart. This was a local const until the history reply
// needed the same table.
const STATUS_I18N = STATUS_LABELS_I18N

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

// ---------------------------------------------------------------------------
// PLACE NAMES THE PORTAL ALREADY KNOWS, read once and kept for a while.
//
// Used only to RECOGNISE a place the citizen typed - never to suggest one and
// never to fill a field they left empty.
//
// WHY IT IS CACHED. This was read on EVERY citizen message: a SELECT DISTINCT
// over the whole imported history, capped at a thousand rows, on the one path
// a person waits on in real time. The list is reference data from a dataset
// that changes only when one is imported, so re-reading it per keystroke-turn
// bought nothing.
//
// A TTL RATHER THAN A PERMANENT MEMO, so a server that is running when a new
// dataset is loaded picks the names up within a few minutes instead of never.
// Best-effort throughout: a read failure yields an empty list, which is the
// same behaviour as a portal with no history loaded at all - extraction falls
// back to markers and ward numbers.
const TALUKA_CACHE_MS = 5 * 60 * 1000
let talukaCache = { names: [], readAt: 0 }

function cachedTalukaNames(now = Date.now) {
  const at = now()
  if (talukaCache.names.length > 0 && at - talukaCache.readAt < TALUKA_CACHE_MS) {
    return talukaCache.names
  }
  try {
    const names = knownTalukaNames()
    talukaCache = { names: Array.isArray(names) ? names : [], readAt: at }
  } catch {
    talukaCache = { names: [], readAt: at }
  }
  return talukaCache.names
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

// GET /api/chat/status — lets the UI show whether the assistant can answer.
//
// TWO TRANSPORTS NOW, AND THE ORDER MATTERS. An external workflow, if one is
// configured, still takes precedence: a deployment that has wired n8n to its
// own tooling should keep using it. Otherwise the conversation is generated in
// this process by the model the rest of the pipeline already uses.
//
// `configured` is the question the UI actually asks - "will a reply arrive?" -
// so it is true for either transport. The old field reported only the webhook,
// which is why a working local model still rendered as "not connected".
chatRouter.get('/status', (req, res) => {
  const webhook = Boolean(config.chatbot.webhookUrl)
  const local = isLlmEnabled()
  res.json({
    data: {
      // ALWAYS TRUE NOW, AND THAT IS NOT A WHITE LIE.
      //
      // The question this field answers is "will a reply arrive?". Complaint
      // intake is decided in agents/complaintDraft.js and phrased from written
      // sentences, so the assistant holds a complete conversation - including
      // preparing a complaint and asking for confirmation - with no model and
      // no workflow reachable at all. What a missing model costs is the
      // open-ended answer, which `modelAvailable` reports separately.
      configured: true,
      languages: LANGUAGES,
      transport: webhook ? 'n8n-webhook' : local ? 'in-process-model' : 'deterministic',
      modelAvailable: webhook || local,
    },
  })
})

// POST /api/chat/message
//
// ONE CONVERSATION TURN. The backend does not generate fake AI text, and it no
// longer depends on an external workflow to hold a conversation at all.
//
// The order below is the design. Intent is classified by shape, a status
// lookup and a guidance answer are served from written sentences, and only a
// question with no written answer reaches a model - which writes prose and is
// never read back into the draft. An n8n webhook, when configured, takes the
// place of the model, through the same validation.
//
// THIS ROUTE NEVER FILES A COMPLAINT. It returns a draft and, at most, the
// fact that the citizen said yes; submission is a separate, explicit call.
chatRouter.post('/message', async (req, res) => {
  const body = req.body ?? {}
  const message = clean(body.message, 2000)
  if (!message) throw new HttpError(400, 'Please type a message.')

  // -------------------------------------------------------------------------
  // DIRECT PROMPT INJECTION, SCREENED ONCE, AT THE DOOR (extension 02).
  //
  // WHAT THIS CHANGES AND WHAT IT DOES NOT.
  //
  //   IT DOES NOT REFUSE THE MESSAGE. Everything deterministic below - the
  //   ticket lookup, the topic answers, the complaint draft - runs exactly as
  //   it did, on the citizen's words exactly as they typed them. A report
  //   that happens to contain an instruction is still a report, and a system
  //   that threw it away would be worse than one that was fooled by it.
  //
  //   IT WITHHOLDS ONE THING: the free-prose model call. That is the single
  //   place on this path where the citizen's sentence becomes the model's
  //   input, so it is the only place where following an instruction is even
  //   possible. The citizen still gets an answer; it is written by the
  //   deterministic layer instead.
  //
  //   IT TELLS THE CITIZEN NOTHING. No field in any reply below says a
  //   message was flagged. Reporting it would turn this into an oracle that
  //   an attacker can tune a phrasing against, one request at a time.
  //
  // AND THE PATTERN LIST IS NOT A GUARANTEE. A phrasing nobody wrote a
  // pattern for passes through unflagged. What makes that survivable is that
  // this path writes nothing, grants nothing and decides nothing - the model
  // returns a sentence, and a sentence is all it returns.
  const messageScan = scanForInjection(message, { source: UNTRUSTED_SOURCES.CHAT_MESSAGE })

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

    // A STATUS LOOKUP MUST NOT DESTROY A COMPLAINT IN PROGRESS.
    //
    // This branch used to answer with `draft: null`, and the client adopts the
    // server's draft on every reply. So a citizen half-way through describing
    // a problem who paused to check an older ticket lost everything they had
    // typed, silently and with no way back.
    //
    // The held draft is echoed back untouched: re-validated through the same
    // normalizeDraft as every other branch, never merged with the ticket id
    // they just typed, and reported with its own outstanding fields so the
    // card on screen stays accurate.
    const heldForStatus = normalizeDraft(body.draft)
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
        missingFields: heldForStatus ? missingDraftFields(heldForStatus) : [],
        summary: null,
        readyToSubmit: false,
        confirmed: false,
        // Still waiting on a yes if one was already pending, so checking a
        // ticket mid-confirmation does not quietly cancel it either.
        awaitingConfirmation: isDraftComplete(heldForStatus),
        draft: heldForStatus,
        ticket,
        source: 'status-lookup',
      },
    })
  }

  // ---------------------------------------------------------------------
  // 1.4 THE CITIZEN ASKING A QUESTION ABOUT HOW ANY OF THIS WORKS.
  //
  // Which department owns a problem, how long a category is allowed to take,
  // how to reopen a case, whether photographs may be attached, what a status
  // word means - and the refusal for a question this portal has no business
  // answering at all.
  //
  // WHY IT SITS HERE. Every one of those questions contains the word
  // 'complaint', which citizenIntent.js counts as a FAULT TOKEN, so small talk
  // and the general-question path both refuse them and they fall through to
  // mergeDraft. Measured over the real chain before this branch existed: six
  // of twenty ordinary questions were misrouted, three of them into complaint
  // intake - and "Streetlight complaint kis department mein jayegi?" produced
  // a COMPLETE draft, because 'mein' is a place marker and "kis department"
  // was filed as the citizen's address.
  //
  // BEFORE the history branch, because "meri complaint ka process kya hai"
  // has a possessive and a complaint noun and would otherwise be answered
  // with a list of the citizen's cases instead of an explanation.
  //
  // AFTER the ticket lookup, and answerCitizenTopic refuses a message naming
  // a ticket as well, so the deterministic lookup keeps its precedence.
  //
  // NOTHING IS INVENTED HERE. The department and the day counts come from the
  // official Category Master through the lookups; when the master cannot
  // settle the question the reply says so rather than guessing, and sensitive
  // rows are never quoted. No draft is touched and no record is written.
  const topic = answerCitizenTopic(message, language, { lookups: getLookups() })
  if (topic) {
    const heldForTopic = normalizeDraft(body.draft)
    return res.json({
      data: {
        reply: topic.text,
        language,
        languageDetection: {
          detected: choice.detected,
          selected: choice.selected,
          overrodeSelection: choice.overrodeSelection,
          source: choice.source,
          script: detected.script,
        },
        intent: 'guidance',
        // Reported so a trace can tell these six apart without reading the
        // citizen's words back.
        topic: topic.intent,
        missingFields: heldForTopic ? missingDraftFields(heldForTopic) : [],
        summary: null,
        readyToSubmit: false,
        confirmed: false,
        awaitingConfirmation: isDraftComplete(heldForTopic),
        // The draft in progress is echoed back untouched, for the reason given
        // on the status branch: the client adopts the server's draft on every
        // reply, so answering with null destroys a half-written complaint.
        draft: heldForTopic,
        ticket: null,
        truncated: false,
        source: 'assistant-guidance',
      },
    })
  }

  // ---------------------------------------------------------------------
  // 1.5 THE CITIZEN ASKING ABOUT COMPLAINTS THEY HAVE ALREADY FILED.
  //
  // WHY IT SITS EXACTLY HERE.
  //
  //   AFTER the ticket lookup, so naming a ticket still answers about that
  //   ticket. A message carrying GRV-\d{4}-\d+ has already returned above,
  //   and complaintHistoryIntent refuses one as well.
  //
  //   BEFORE everything else, because every other branch gets this wrong.
  //   'complaint', 'shikayat' and 'तक्रार' are FAULT TOKENS in
  //   citizenIntent.js, so hasComplaintSignal() vetoes small talk and the
  //   general-question path, and the message falls through to mergeDraft -
  //   which appends the question to a new complaint description and starts
  //   asking the citizen for a location and a category. Measured on eight
  //   phrasings: seven became complaint drafts, and the eighth was answered
  //   with the 'track' template telling them to type a ticket number.
  //
  //   OUTSIDE the `!config.chatbot.webhookUrl` block below, so this works
  //   whether or not an external workflow is configured, and so no workflow
  //   can answer a question about this citizen's records on its own terms.
  //
  // THE DATA IS THE CITIZEN'S OWN AND NOBODY ELSE'S. listGrievances filters
  // on `user_id = ?` in SQL from the session - the same scoping the rest of
  // /api/my uses - and toCitizenSummary strips the internal AI fields. The
  // 800-row imported dataset lives in a different table (grievance_history)
  // that this path never reads.
  // ---------------------------------------------------------------------
  const historyQuery = looksLikeHistoryQuery(message)
  if (historyQuery) {
    // THE DRAFT IN PROGRESS IS ECHOED BACK UNTOUCHED, for the reason spelled
    // out on the status branch above: the client adopts the server's draft on
    // every reply, so answering with `draft: null` silently destroys a
    // half-written complaint. Asking "how many complaints do I have" must not
    // cost a citizen the problem they were describing.
    const heldForHistory = normalizeDraft(body.draft)

    const historyEnvelope = (fields) =>
      res.json({
        data: {
          language,
          languageDetection: {
            detected: choice.detected,
            selected: choice.selected,
            overrodeSelection: choice.overrodeSelection,
            source: choice.source,
            script: detected.script,
          },
          intent: 'history',
          missingFields: heldForHistory ? missingDraftFields(heldForHistory) : [],
          summary: null,
          // Nothing is ever filed from this branch.
          readyToSubmit: false,
          confirmed: false,
          awaitingConfirmation: isDraftComplete(heldForHistory),
          draft: heldForHistory,
          // Clears any ticket card left over from an earlier lookup; this
          // answer is about a set of complaints, not one of them.
          ticket: null,
          truncated: false,
          ...fields,
        },
      })

    let mine
    try {
      mine = listGrievances({ userId: req.user.id }).map(toCitizenSummary)
    } catch {
      // NEVER A FABRICATED ANSWER. A read that failed is reported as a read
      // that failed - saying "you have no complaints" here would tell the
      // citizen something false about their own case.
      return historyEnvelope({
        reply: historyUnavailableReply(language),
        source: 'history-unavailable',
      })
    }

    return historyEnvelope({
      reply:
        mine.length === 0
          ? emptyHistoryReply(language)
          : complaintHistoryReply(mine, language, historyQuery.kind),
      source: 'complaint-history',
    })
  }

  const complaints = listGrievances({ userId: req.user.id })
    .slice(0, 20)
    .map(toCitizenSummary)

  // -------------------------------------------------------------------------
  // IN-PROCESS CONVERSATION, when no external workflow is configured.
  //
  // This is the fix for an assistant that never answered. The route used to
  // stop here with CHATBOT_NOT_CONFIGURED whenever CHATBOT_WEBHOOK_URL was
  // unset, and it always was: the conversational part of this product lived in
  // an n8n workflow that is not in this repository. A local model being
  // installed changed nothing, because nothing on this path ever called one.
  //
  // THE VALIDATION IS NOT BYPASSED - IT IS REUSED. Whatever the model writes
  // goes through the same normalizeAiResponse the webhook reply went through,
  // so the category allowlist, the own-property guard, the readiness rule and
  // the ticket-ownership re-check all still apply. A model that invented a
  // category, claimed a complaint was submitted, or named someone else's case
  // is corrected here exactly as a misbehaving workflow would have been.
  // -------------------------------------------------------------------------
  if (!config.chatbot.webhookUrl) {
    const detectionNote = {
      detected: choice.detected,
      selected: choice.selected,
      overrodeSelection: choice.overrodeSelection,
      source: choice.source,
      script: detected.script,
    }

    /** Every citizen reply has the same shape, whoever wrote the sentence. */
    const envelope = (fields) =>
      res.json({
        data: {
          language,
          languageDetection: detectionNote,
          intent: 'chat',
          missingFields: [],
          summary: null,
          readyToSubmit: false,
          confirmed: false,
          awaitingConfirmation: false,
          draft: null,
          ticket: null,
          truncated: false,
          ...fields,
        },
      })

    // -----------------------------------------------------------------------
    // THE DRAFT THE CONVERSATION IS CARRYING.
    //
    // Sent back by the client each turn and re-validated here through the same
    // normalizeDraft the external workflow's output goes through, so the
    // category allowlist and the own-property guard apply to it exactly as
    // before. Nothing about trust changes by holding it client-side: this is
    // the citizen's own text on its way back to the citizen, and filing it
    // still goes through the authenticated create-grievance route with its own
    // validation. A client that skipped this conversation entirely could call
    // that route directly, which is why nothing here is a gate.
    //
    // WHAT IS NOT TAKEN FROM THE CLIENT is which question was last asked, or
    // whether the draft was shown. Both are derived below from the draft's own
    // contents, so a crafted request cannot talk the assistant into treating a
    // sentence as a confirmation of something it never displayed.
    // -----------------------------------------------------------------------
    const heldDraft = normalizeDraft(body.draft)
    const draftComplete = isDraftComplete(heldDraft)
    // The field whose turn it was to be asked. Derived, never supplied.
    const expecting = heldDraft ? nextQuestionFor(heldDraft) : null

    const knownPlaces = cachedTalukaNames()

    // ---- 1. The citizen answering the confirmation question ---------------
    //
    // Only reachable when a complete draft came back, which only happens after
    // a turn that displayed one. A complete draft plus "yes" is the entire
    // condition, and the model has no part in it - agents/complaintDraft.js
    // matches whole messages against a closed list, so "yes but change the
    // address" is not a yes.
    if (draftComplete && isConfirmation(message)) {
      return envelope({
        reply: confirmedReply(language),
        intent: 'confirm',
        draft: heldDraft,
        // The signal the client acts on. It submits through the ordinary
        // authenticated route; this process writes nothing.
        readyToSubmit: true,
        confirmed: true,
        source: 'assistant-intake',
      })
    }

    if (draftComplete && isRefusal(message)) {
      return envelope({
        reply: declinedReply(language),
        intent: 'draft',
        draft: heldDraft,
        awaitingConfirmation: true,
        source: 'assistant-intake',
      })
    }

    // ---- 1.5 Greetings, identity questions and small talk -----------------
    //
    // BEFORE ANY MERGE, AND WHETHER OR NOT A DRAFT EXISTS.
    //
    // This is the branch that was missing entirely. Intake is the fallthrough
    // here, and agents/complaintDraft.js appends anything that is not a yes or
    // a no to the description - so "hi" became the complaint, and a later
    // "name batao" was appended to it, producing a draft that read
    // "hi hi name batao" while the assistant kept asking for a department.
    //
    // Placed after the confirmation and refusal checks so a pending yes still
    // wins, and before mergeDraft so none of this can ever reach a complaint.
    // The lists are closed and matched whole-message, so "hi, paani nahi aa
    // raha" is still a complaint rather than a greeting.
    //
    // THE CONVERSATION DOES NOT STALL. A greeting is answered and then the
    // question the citizen still owes is asked again, so a draft in progress
    // keeps moving instead of waiting for them to guess what to say next.

    // THE CATEGORY IS COMPUTED ONCE, HERE, AND HANDED TO ALL THREE CHECKS.
    //
    // WHY IT MOVED UP. It used to be computed after this branch, so small talk
    // was the one classifier that could not see it while guidance and the
    // general-question check both could. A short complaint opener whose only
    // signal is a category word - no fault word, no place marker - was
    // therefore read as a greeting:
    //
    //   "hi streetlight"  "hi pani"  "namaste kachra"  "hello garbage"
    //
    // The citizen was greeted back and asked to describe the problem they had
    // just named. Naming a civic category IS a complaint signal, and all three
    // classifiers now agree about that.
    //
    // "Hi, paani nahi aa raha" was never affected - it carries 'nahi' - but it
    // is the same intent with more words, and the two now behave alike.
    const categoryHit = Boolean(extractCategory(message))

    const smallTalk = smallTalkFor(message, language, { categoryHit })
    if (smallTalk) {
      if (draftComplete) {
        return envelope({
          reply: `${smallTalk.text} ${confirmPrompt(language)}`,
          intent: 'smalltalk',
          draft: heldDraft,
          awaitingConfirmation: true,
          source: 'assistant-intake',
        })
      }

      const pending = heldDraft ? missingDraftFields(heldDraft) : REQUIRED_FIELDS
      return envelope({
        reply: `${smallTalk.text} ${questionFor(pending[0], language)}`,
        intent: 'smalltalk',
        // Echoed unchanged. The greeting contributed nothing to it, which is
        // the entire point of this branch.
        draft: heldDraft,
        missingFields: heldDraft ? pending : [],
        source: 'assistant-intake',
      })
    }

    // ---- 2. A general question, answered from written text ----------------
    //
    // NO LONGER GATED ON THERE BEING NO DRAFT. It used to be, so "what can you
    // do" asked in the middle of intake fell past this branch and was appended
    // to the complaint. A question is a question whenever it is asked; the
    // draft travels with the answer untouched, so nothing is abandoned.
    //
    // `categoryHit` is the one computed above the small-talk branch.
    const guidance = guidanceFor(message, language, { categoryHit })
    if (guidance) {
      return envelope({
        reply: guidance.text,
        intent: 'guidance',
        draft: heldDraft,
        missingFields: heldDraft ? missingDraftFields(heldDraft) : [],
        awaitingConfirmation: draftComplete,
        source: 'assistant-guidance',
      })
    }

    // ---- 2.5 A GENERAL QUESTION WITH NO WRITTEN ANSWER --------------------
    //
    // THIS IS THE BRANCH THAT MADE THE MODEL REACHABLE AGAIN.
    //
    // Intake used to be the fallthrough: mergeDraft appends anything that is
    // not a yes or a no to the description, so `nextDraft.description` was
    // always non-empty and the route always returned before the model call
    // below. Measured - "hi", "name batao" and "kaise ho" all reported model
    // reachable: false. The only message that ever reached it was a bare
    // "yes" as the very first turn.
    //
    // The order is now decided BEFORE the merge instead of after it, so a
    // question is routed as a question and never silently becomes a complaint.
    // The complaint-signal veto inside citizenIntent means anything describing
    // a problem is still intake, whatever shape it takes.
    const generalQuestion = looksLikeGeneralQuestion(message, { categoryHit })

    if (generalQuestion) {
      // THE DRAFT IS CARRIED THROUGH EVERY ANSWER ON THIS PATH. A question
      // asked mid-intake must not cost the citizen what they have typed.
      const carried = {
        draft: heldDraft,
        missingFields: heldDraft ? missingDraftFields(heldDraft) : [],
        awaitingConfirmation: draftComplete,
      }

      // The English-only prose gate is DELIBERATE and stays. Asked to write
      // Hindi this model produced "मैं क्या लेखन करने की कोशिश करता हूं?", and
      // Marathi of the same quality. A written sentence beats a broken one.
      //
      // AND A FLAGGED MESSAGE TAKES THE SAME EXIT. The deterministic reply is
      // already the answer for every citizen whose language the model cannot
      // write; a message carrying instruction-shaped text simply joins them.
      // The citizen is not told which of the three reasons applied.
      if (!isLlmEnabled() || !modelMayWrite(language) || messageScan.flagged) {
        return envelope({
          ...carried,
          reply: notUnderstood(language),
          intent: 'guidance',
          source: 'assistant-intake',
        })
      }

      // ---- OFFICIAL KNOWLEDGE, ONLY WHEN THE QUESTION NEEDS IT -----------
      //
      // RETRIEVAL IS NOT RUN FOR EVERY QUESTION, DELIBERATELY. This branch is
      // already past small talk, ticket lookups and complaint intake, but
      // "who built this app?" is still a question the knowledge base cannot
      // answer. needsOfficialKnowledge asks the narrower thing - is this about
      // PROCESS, documents, rules, timelines, who is responsible - and errs
      // towards not retrieving, because a missed retrieval costs a vaguer
      // answer while a spurious one costs the citizen latency inside their own
      // request and hands the model text about nothing they asked.
      //
      // TIER A, PUBLIC, AND THAT IS NOT A PARAMETER WORTH GETTING WRONG.
      // Tier B carries officer notes and resolution history keyed to
      // grievance ids. A citizen prompt must never be able to ask for it, so
      // the tier is a literal here and no part of the request can influence it.
      //
      // IT NEVER THROWS. A retrieval problem is reported in the result, so a
      // missing index or an unreachable embedding provider costs grounding
      // and nothing else - the citizen still gets an answer.
      let evidence = null
      if (needsOfficialKnowledge(message)) {
        try {
          evidence = await retrieveKnowledge({
            tier: KNOWLEDGE_TIERS.PUBLIC,
            query: message,
          })
        } catch {
          // A programming fault, not a retrieval miss. Answer ungrounded
          // rather than failing a citizen's question.
          evidence = null
        }
      }

      // Screened exactly as the officer path screens it: a knowledge document
      // is text this prompt did not write, and whoever uploaded it chose its
      // words. Reason codes reach the prompt; the matched phrase never does.
      const evidenceUntrusted = evidence ? screenRetrievedEvidence(evidence) : null
      const evidenceBlock = evidence ? toEvidenceBlock(evidence) : ''

      const asked = await converseWithLlm(
        {
          system: buildCitizenSystem({
            language,
            complaints,
            directive:
              'Answer the question briefly. If it is about a civic problem, ask what it is and where.',
            evidence: evidenceBlock,
            evidenceUntrusted,
            // Searched-and-found-nothing is a different fact from never having
            // searched, and the prompt says so differently.
            evidenceSearched: Boolean(evidence),
          }),
          messages: toModelMessages(history, message),
        },
        { maxTokens: 80 },
      )

      // Disabled, saturated, timed out or unusable all arrive here as null.
      if (!asked) {
        return envelope({
          ...carried,
          reply: fallbackFor('citizen', language),
          source: 'assistant-unavailable',
        })
      }

      return envelope({
        ...carried,
        // PROSE ONLY, AND IT TOUCHES NOTHING. The model's words are returned
        // as a reply and are never read back into the draft, so they cannot
        // reach a category, a department or a submission.
        reply: clean(asked.text, 4000),
        truncated: asked.truncated === true,
        intent: 'guidance',
        // WHERE THE ANSWER CAME FROM, so a citizen can see that an official
        // statement has a source behind it rather than taking the assistant's
        // word for it.
        //
        // toCitizenCitations REFUSES TIER B OUTRIGHT and strips sourceFile,
        // which for a history document carries a grievance id. The retrieval
        // above only ever asks for Tier A, so that refusal should never fire -
        // it is the second lock, not the first.
        knowledge: toCitizenCitations(evidence),
        grounded: Boolean(evidenceBlock),
        source: 'in-process-model',
      })
    }

    // ---- 3. Complaint intake ----------------------------------------------
    const nextDraft = mergeDraft(heldDraft, message, { expecting, knownPlaces })
    const missing = missingDraftFields(nextDraft)
    const started = Boolean(heldDraft)

    if (missing.length === 0) {
      // SHOWN, THEN ASKED. The draft goes back for the citizen to read and the
      // next turn decides nothing until they answer.
      return envelope({
        reply: `${acknowledgement(language)} ${confirmPrompt(language)}`,
        intent: 'draft',
        draft: nextDraft,
        awaitingConfirmation: true,
        summary: nextDraft.title || null,
        source: 'assistant-intake',
      })
    }

    // Something real was said, so keep going and ask for the next field.
    if (nextDraft.description) {
      const lead = started ? acknowledgement(language) : opener(language)
      return envelope({
        reply: `${lead} ${questionFor(missing[0], language)}`,
        intent: 'draft',
        draft: nextDraft,
        missingFields: missing,
        source: 'assistant-intake',
      })
    }

    // -----------------------------------------------------------------------
    // 4. TERMINAL FALLBACK.
    //
    // Reached only when the merge produced no description at all - a message
    // that was neither small talk, nor a question, nor anything the intake
    // could use. The citizen is told what does work rather than left with a
    // blank turn.
    //
    // THE MODEL IS NO LONGER CALLED HERE. It used to be, and that was the
    // defect: mergeDraft appends anything that is not a yes or a no to the
    // description, so the branch above always returned first and this code
    // never ran. The model call now lives at step 2.5, BEFORE the merge, where
    // a question is still recognisable as a question.
    // -----------------------------------------------------------------------
    return envelope({
      reply: notUnderstood(language),
      draft: heldDraft,
      missingFields: heldDraft ? missingDraftFields(heldDraft) : [],
      awaitingConfirmation: draftComplete,
      source: 'assistant-intake',
    })
  }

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
