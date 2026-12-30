import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Bot,
  Building2,
  Camera,
  CheckCircle2,
  ChevronDown,
  Clock3,
  FilePlus2,
  Globe2,
  Lightbulb,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import { isKnownKey } from '../i18n/translate.js'
import { useLang } from '../i18n/useLang'
import { NextSteps, TicketCard } from './ChatCards'
import RichText from './RichText'
import StreamingRichText from './StreamingRichText'
import { validityKeyForCode } from './submissionErrors'
import { labelFor } from './portalLogic.js'
import { useMediaQuery } from './useMediaQuery'
import VoiceComplaintModal from './VoiceComplaintModal'
import { appendTranscript } from './voiceLogic.js'

// ---------------------------------------------------------------------------
// The citizen assistant - the main thing on the home screen.
//
// IT ANSWERS QUESTIONS FIRST. Registering a complaint is one thing it can help
// with, not the only thing: the six suggested questions below are all ordinary
// questions, and each is sent through exactly the same path as anything a
// citizen types. What a message turns into - an answer, a status lookup, the
// start of a complaint - is decided by the server, never here.
//
// Every word on the screen comes from the dictionary in src/i18n, in the
// language chosen in the header.
//
// WHAT IS DELIBERATELY NOT HERE
//   * a "Live" or "Online" badge: nothing measures either, so it could only
//     mislead. If the assistant cannot take messages the citizen is told so in
//     a sentence and pointed to the form.
//   * an attachment button: the chat endpoint takes text only. Photographs are
//     added on the complaint form and on a complaint's own page, and the
//     footer says so with a link.
//   * developer wording (webhooks, environment files, model names).
// ---------------------------------------------------------------------------

/**
 * Who wrote each reply, said accurately.
 *
 * "AI assistant" is reserved for turns a model actually generated. The guided
 * and written replies are sentences chosen by the server, and labelling those
 * as AI output would be a claim about this product that is not true.
 */
const SOURCE_LABEL_KEY = {
  'ai-agent': 'chat.source.ai',
  'in-process-model': 'chat.source.ai',
  'status-lookup': 'chat.source.ticket',
  'assistant-intake': 'chat.source.assistant',
  'assistant-guidance': 'chat.source.assistant',
  'complaint-history': 'chat.source.assistant',
  'history-unavailable': 'chat.source.assistant',
  'assistant-unavailable': 'chat.source.samadhan',
  system: 'chat.source.samadhan',
  portal: 'chat.source.samadhan',
}

/**
 * The six questions the assistant offers. Four lead - the welcome shows only
 * those, so the first screen is a handful of choices, not a menu - and the other
 * two, with the rest, are one tap away under "More questions".
 */
const QUESTIONS = [
  { id: 'register', Icon: FilePlus2, lead: true },
  { id: 'department', Icon: Building2, lead: false },
  { id: 'timeline', Icon: Clock3, lead: true },
  { id: 'track', Icon: Search, lead: true },
  { id: 'unresolved', Icon: RotateCcw, lead: true },
  { id: 'evidence', Icon: Camera, lead: false },
]

const RECOGNITION_LOCALE = { en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN' }

/** Tallest the message box grows before it scrolls inside itself. */
const MAX_INPUT_HEIGHT = 160

let messageCounter = 0
function nextId() {
  messageCounter += 1
  return `chat-${messageCounter}`
}

/** "where it is, what kind of problem it is" - never the raw field names. */
function describeFields(fields, t) {
  return (Array.isArray(fields) ? fields : [])
    .map((field) => {
      const key = `chat.field.${field}`
      return isKnownKey(key) ? t(key) : field
    })
    .join(', ')
}

export default function Chatbot({ complaints = [], onSubmitted }) {
  const { user } = useAuth()
  const { language, setLanguage, t } = useLang()
  // A phone's message box has room for a few words, not a sentence, and a
  // placeholder that does not fit is cut off mid-word.
  const phone = useMediaQuery('(max-width: 767px)')
  const [configured, setConfigured] = useState(null)
  // The welcome is NOT a message in this list. It is rendered from the
  // dictionary, so switching language rewrites it in place, and it can never be
  // sent back to the server as if somebody had said it.
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  // The message that failed, kept so "Try again" can send it once more.
  const [failedText, setFailedText] = useState('')
  const [draft, setDraft] = useState(null)
  const [draftSummary, setDraftSummary] = useState('')
  const [missingFields, setMissingFields] = useState([])
  const [statusTicket, setStatusTicket] = useState(null)
  const [submittedTicket, setSubmittedTicket] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  // The suggested questions, reopened from the end of a conversation.
  const [suggestOpen, setSuggestOpen] = useState(false)
  // The rest of the questions, opened from the welcome.
  const [moreOpen, setMoreOpen] = useState(false)
  const [sessionId] = useState(
    () => `citizen-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  )
  const scrollRef = useRef(null)
  const endRef = useRef(null)
  const inputRef = useRef(null)

  // ---- voice input --------------------------------------------------------
  //
  // Browser-native speech recognition. No dependency is added and nothing is
  // sent anywhere by this code: the browser transcribes and hands back text,
  // which goes into the message box for the citizen to check.
  //
  // The recognition LANGUAGE follows the selected one, because a recogniser
  // told to expect English will mangle Marathi into nonsense words rather
  // than failing - and nonsense that looks like words is harder to notice
  // than no result at all.
  const [listening, setListening] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [voiceModalOpen, setVoiceModalOpen] = useState(false)
  const recognitionRef = useRef(null)
  const voiceSupported =
    typeof window !== 'undefined' &&
    Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)

  const stopListening = () => {
    try {
      recognitionRef.current?.stop()
    } catch {
      // Already stopped. Nothing to report to a citizen.
    }
    setListening(false)
  }

  const startListening = () => {
    setVoiceError('')
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!Recognition) return

    try {
      const recognition = new Recognition()
      recognition.lang = RECOGNITION_LOCALE[language] ?? 'en-IN'
      recognition.interimResults = false
      recognition.maxAlternatives = 1
      // One utterance at a time. Continuous dictation into a complaint box
      // invites a citizen to keep talking while nothing visibly happens.
      recognition.continuous = false

      recognition.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript ?? ''
        if (!transcript) return
        // APPENDED, never replacing what they already typed.
        setInput((current) => (current ? `${current} ${transcript}` : transcript))
      }
      recognition.onerror = (event) => {
        setListening(false)
        setVoiceError(
          event?.error === 'not-allowed' ? t('chat.voice.blocked') : t('chat.voice.failed'),
        )
      }
      recognition.onend = () => setListening(false)

      recognitionRef.current = recognition
      recognition.start()
      setListening(true)
    } catch {
      setListening(false)
      setVoiceError(t('chat.voice.unsupported'))
    }
  }

  // Never leave the microphone running when the citizen leaves the page.
  useEffect(
    () => () => {
      try {
        recognitionRef.current?.abort()
      } catch {
        // Nothing to clean up.
      }
    },
    [],
  )

  useEffect(() => {
    api
      .getChatStatus()
      .then((result) => setConfigured(result.configured))
      .catch(() => setConfigured(false))
  }, [])

  // Keep the newest thing in view as the conversation grows.
  //
  // NOT ON FIRST PAINT. This used to run on mount as well, which scrolled the
  // welcome - the heading and the suggested questions - out of sight before
  // anyone had seen it: measured, the scroll area opened already 550-680px down.
  // Nothing has happened yet, so nothing is scrolled to.
  //
  // WHICH THING SCROLLS DEPENDS ON THE LAYOUT. On a phone the card has no
  // scroll area of its own - the page scrolls, so there is one scrollbar, not
  // two - and the marker at the foot of the conversation is brought into view.
  // 'nearest' means it does not move the page at all when the newest message is
  // already visible. On a larger screen the conversation scrolls inside the card.
  useEffect(() => {
    const started =
      messages.length > 0 ||
      sending ||
      draft ||
      submittedTicket ||
      statusTicket ||
      error ||
      suggestOpen ||
      moreOpen
    if (!started) return

    if (window.matchMedia('(max-width: 767px)').matches) {
      // 'instant', not the page's smooth scrolling: a chat should land on the
      // new message, not glide to it, and it is less motion for everyone.
      endRef.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    } else {
      const node = scrollRef.current
      if (node) node.scrollTop = node.scrollHeight
    }
  }, [messages, draft, submittedTicket, statusTicket, sending, error, suggestOpen, moreOpen])

  // The message box grows with what is typed (or dictated), up to a limit.
  //
  // EMPTY MEANS ITS RESTING HEIGHT. On a narrow screen the placeholder wraps to
  // two lines, and scrollHeight counts it - which left an empty box 70px tall
  // instead of one line. With nothing typed the height is handed back to the CSS.
  useEffect(() => {
    const node = inputRef.current
    if (!node) return
    node.style.height = ''
    if (input) node.style.height = `${Math.min(node.scrollHeight, MAX_INPUT_HEIGHT)}px`
  }, [input])

  function addMessage(message) {
    setMessages((current) => [...current, { id: nextId(), ...message }])
  }

  async function sendMessage(text, { retry = false } = {}) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed || sending) return

    // A retry re-sends a message that is already on screen; it is not added a
    // second time.
    if (!retry) addMessage({ role: 'user', source: 'user', text: trimmed })
    setInput('')
    setError('')
    setFailedText('')
    setSuggestOpen(false)
    setMoreOpen(false)
    setSending(true)

    // WHAT IS WORTH SENDING BACK AS CONTEXT.
    //
    // The citizen's own turns, and replies that were part of the conversation.
    // Six turns, because on this hardware prompt evaluation is measurable time
    // a citizen spends watching a spinner. On a retry the failed message is the
    // one being sent, so it is left out of its own context.
    const earlier = retry ? messages.slice(0, -1) : messages
    const history = earlier
      .filter(
        (item) =>
          item.role === 'user' ||
          item.source === 'ai-agent' ||
          item.source === 'in-process-model' ||
          item.source === 'assistant-intake',
      )
      .slice(-6)
      .map((item) => ({ role: item.role, text: item.text }))

    try {
      const response = await api.sendChatMessage({
        message: trimmed,
        language,
        sessionId,
        history,
        // THE DRAFT GOES BACK WITH EVERY MESSAGE.
        //
        // The conversation is stateless on the server, so the complaint being
        // assembled travels with the request and the server re-validates it
        // each turn. Nothing is trusted because it came from here.
        draft,
      })

      addMessage({
        role: 'assistant',
        source: response.source,
        text: response.reply,
        // What KIND of answer this was, as the server reported it. It decides
        // which next-step links are offered underneath - nothing else does.
        topic: response.topic ?? null,
        intent: response.intent ?? null,
        missingFields: response.missingFields,
        // Carried onto the message so the note sits with the reply it
        // explains, rather than floating at the top of the conversation.
        languageDetection: response.languageDetection,
        truncated: response.truncated,
      })

      // THE SELECTOR FOLLOWS THE DETECTION, VISIBLY. The language is global, so
      // the WHOLE portal follows - and the note under the reply says why.
      if (response.languageDetection?.overrodeSelection && response.language) {
        setLanguage(response.language)
      }

      // THE TICKET CARD BELONGS TO THE REPLY THAT CARRIED IT, AND NOTHING ELSE.
      setStatusTicket(response.ticket ?? null)

      // THE SERVER'S DRAFT IS THE DRAFT. It is shown as soon as there is
      // something in it, and says what is still missing.
      setDraft(response.draft ?? null)
      setDraftSummary(response.summary ?? '')
      setMissingFields(response.missingFields ?? [])

      // The citizen said yes, in words, and the server confirmed that against
      // a draft it had already shown them. Filing still happens here, through
      // the ordinary authenticated route - the chat endpoint writes nothing.
      if (response.confirmed && response.readyToSubmit && response.draft) {
        await submitComplaint(response.draft)
      }
    } catch (requestError) {
      if (requestError.code === 'CHATBOT_NOT_CONFIGURED') {
        setConfigured(false)
        addMessage({ role: 'assistant', source: 'system', text: t('chat.unavailableMsg') })
      } else {
        setError(t('chat.err.reply'))
        setFailedText(trimmed)
      }
    } finally {
      setSending(false)
    }
  }

  /**
   * File the complaint through the ordinary authenticated route.
   *
   * Takes the draft as an argument rather than reading state, because it is
   * called both from the Confirm button and straight out of a reply where the
   * citizen typed "yes" - and in that second case the state holding the draft
   * has not been applied yet.
   */
  async function submitComplaint(candidate) {
    if (!candidate) return
    if (!candidate.title || !candidate.description || !candidate.location) {
      setError(t('chat.err.incomplete'))
      return
    }
    // THE DEPARTMENT IS NEVER GUESSED HERE. The assistant does not finish a
    // draft without a category, so an empty one means something went wrong and
    // the citizen should say which it is rather than have one picked for them.
    if (!candidate.category) {
      setError(t('chat.err.noCategory'))
      return
    }

    setSubmitting(true)
    setError('')
    try {
      const created = await api.createMyGrievance({
        title: candidate.title,
        description: candidate.description,
        location: candidate.location,
        category: candidate.category,
        priority: candidate.priority ?? 'medium',
        channel: 'AI Assistant',
        email: user?.email,
        phone: user?.phone,
      })
      setSubmittedTicket(created)
      setDraft(null)
      setDraftSummary('')
      addMessage({
        role: 'assistant',
        source: 'system',
        text: t('chat.submitted', { id: created.id }),
      })
      // The registration notification is already waiting; refresh the badge.
      window.dispatchEvent(new Event('samadhan:notifications-changed'))
      onSubmitted?.(created)
    } catch (requestError) {
      // THE SERVER'S SENTENCE IS ENGLISH, AND THIS CHAT MAY BE IN MARATHI.
      //
      // Until now this line showed `requestError.message` verbatim, so a
      // citizen conversing entirely in Marathi was refused in English by the
      // one screen whose whole premise is that it speaks their language. The
      // code travelling with the refusal is what gets translated; anything
      // unrecognised still falls back to the server's own words rather than
      // to silence.
      const key = validityKeyForCode(requestError.code, requestError.reason)
      setError(key ? t(key) : (requestError.message ?? t('chat.err.submit')))
    } finally {
      setSubmitting(false)
    }
  }

  function handleKeyDown(event) {
    // Enter sends, Shift+Enter makes a new line. While an input method (the
    // Hindi and Marathi keyboards use one) is composing a word, Enter belongs
    // to it and must not send a half-written message.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing) return
    event.preventDefault()
    sendMessage(input).then(() => inputRef.current?.focus())
  }

  const noteFor = (detected) =>
    isKnownKey(`chat.langNote.${detected}`) ? t(`chat.langNote.${detected}`) : t('chat.langNote.fallback')

  const empty = messages.length === 0

  // THE SUGGESTED QUESTIONS, and a way to pick one of the citizen's own
  // complaints.
  //
  // Everything here lives INSIDE the scrolling conversation area - in the
  // welcome, and behind a toggle at the end of a conversation - so none of it can
  // take height from the conversation (measured: opened beside it, it left 44px).
  const questionRow = (list) => (
    <div className="chat-questions">
      {list.map(({ id, Icon }) => (
        <button
          key={id}
          type="button"
          className="chat-question"
          onClick={() => sendMessage(t(`chat.q.${id}`))}
          disabled={sending}
        >
          <span className="chat-question-icon" aria-hidden="true">
            <Icon size={20} />
          </span>
          <span>{t(`chat.q.${id}`)}</span>
        </button>
      ))}
    </div>
  )

  // "Check one of your complaints": a plain list of the citizen's own, shown
  // only where it is asked for - not as a permanent row of ticket numbers. It
  // sends the same message a typed "status of GRV-..." would, so the lookup is
  // the server's, and the list is the one the authenticated API returned.
  const lookup = complaints.length > 0 && (
    <div className="chat-lookup">
      <label htmlFor="chat-lookup-select">{t('chat.lookup.label')}</label>
      <select
        id="chat-lookup-select"
        value=""
        disabled={sending}
        onChange={(event) => {
          const id = event.target.value
          if (id) sendMessage(t('chat.quickText', { id }))
        }}
      >
        <option value="">{t('chat.lookup.placeholder')}</option>
        {complaints.map((item) => (
          <option key={item.id} value={item.id}>
            {item.id} - {item.title}
          </option>
        ))}
      </select>
    </div>
  )

  // Where the footer's link to the form goes when the footer is not shown (a
  // phone, or a narrow column).
  const formRow = (
    <div className="chat-formrow">
      <Link to="/user/new" className="chat-form-link">
        {t('chat.formLink')}
      </Link>
    </div>
  )

  const leadQuestions = QUESTIONS.filter((question) => question.lead)
  const otherQuestions = QUESTIONS.filter((question) => !question.lead)

  // The welcome: four questions, and the rest behind one button.
  const welcomeSuggestions = (
    <>
      <div className="chat-suggested" role="group" aria-label={t('chat.suggestedTitle')}>
        <span className="chat-suggested-title">{t('chat.suggestedTitle')}</span>
        {questionRow(leadQuestions)}
      </div>
      <button
        type="button"
        className="chat-more-toggle"
        aria-expanded={moreOpen}
        aria-controls="chat-more-panel"
        onClick={() => setMoreOpen((open) => !open)}
      >
        <span>{t('chat.more')}</span>
        <ChevronDown size={18} aria-hidden="true" className={moreOpen ? 'flip' : undefined} />
      </button>
      {moreOpen && (
        <div id="chat-more-panel" className="chat-more-panel">
          {questionRow(otherQuestions)}
          {lookup}
          {formRow}
        </div>
      )}
    </>
  )

  // After a conversation has started: all six, and the lookup.
  const allSuggestions = (
    <>
      <div className="chat-suggested" role="group" aria-label={t('chat.suggestedTitle')}>
        <span className="chat-suggested-title">{t('chat.suggestedTitle')}</span>
        {questionRow(QUESTIONS)}
      </div>
      {lookup}
      {formRow}
    </>
  )

  return (
    <section className="card chat-card chat-hero" aria-label={t('chat.title')}>
      <header className="chat-head">
        <span className="ai-spark" aria-hidden="true">
          <Bot size={22} />
        </span>
        <div>
          <strong className="chat-head-title">{t('chat.title')}</strong>
          <p className="chat-head-sub">{t('chat.subtitle')}</p>
        </div>
      </header>

      <div className="chat-body" ref={scrollRef}>
        {empty && (
          <div className="chat-welcome">
            <h2>{t('chat.welcomeTitle')}</h2>
            <p>{t('chat.welcomeBody')}</p>
            {welcomeSuggestions}
            <p className="chat-honesty">{t('chat.honesty')}</p>
          </div>
        )}

        {/* The conversation. A live region, so a screen reader announces each
            new reply without the person having to go looking for it. */}
        <div
          className="chat-log"
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          aria-label={t('chat.log')}
        >
          {messages.map((message, index) => (
            <div
              key={message.id}
              className={`chat-message ${message.role === 'user' ? 'from-user' : 'from-assistant'}`}
            >
              <span className="chat-avatar" aria-hidden="true">
                {message.role === 'user' ? <UserRound size={18} /> : <Bot size={18} />}
              </span>
              <div className="chat-bubble-wrap">
                <span className="chat-source">
                  {message.role === 'user'
                    ? t('chat.you')
                    : t(SOURCE_LABEL_KEY[message.source] ?? 'chat.source.samadhan')}
                </span>
                <div className="chat-bubble">
                  {message.role === 'user' ? (
                    message.text
                  ) : index === messages.length - 1 ? (
                    <StreamingRichText text={message.text} active />
                  ) : (
                    <RichText text={message.text} />
                  )}
                </div>
                {/* The model stopped at its output ceiling, so this reply is
                    cut short. Said rather than hidden. */}
                {message.truncated && (
                  <div className="chat-missing">
                    <TriangleAlert size={16} aria-hidden="true" /> {t('chat.truncated')}
                  </div>
                )}
                {message.missingFields?.length > 0 && (
                  <div className="chat-missing">
                    <TriangleAlert size={16} aria-hidden="true" />{' '}
                    {t('chat.needs', { fields: describeFields(message.missingFields, t) })}
                  </div>
                )}
                {/* SHOWN ONLY WHEN THE SELECTION WAS OVERRIDDEN: the one case
                    where the reply did not follow the button the citizen
                    pressed. */}
                {message.languageDetection?.overrodeSelection && (
                  <div className="chat-language-note">
                    <Globe2 size={16} aria-hidden="true" />{' '}
                    {noteFor(message.languageDetection.detected)}
                  </div>
                )}
                {message.role === 'assistant' && <NextSteps reply={message} />}
              </div>
            </div>
          ))}

          {sending && (
            <div className="chat-message from-assistant">
              <span className="chat-avatar" aria-hidden="true">
                <Bot size={18} />
              </span>
              <div className="chat-bubble-wrap">
                <span className="chat-source">{t('chat.source.samadhan')}</span>
                <div className="chat-bubble chat-typing" role="status">
                  <Loader2 size={16} className="spin" aria-hidden="true" /> {t('chat.sending')}
                </div>
              </div>
            </div>
          )}
        </div>

        {configured === false && (
          <div className="chat-setup" role="status">
            <TriangleAlert size={20} aria-hidden="true" />
            <div>
              <p>{t('chat.unavailableMsg')}</p>
              <Link to="/user/new" className="btn btn-secondary btn-sm">
                {t('chat.unavailableAction')}
              </Link>
            </div>
          </div>
        )}

        {draft && (
          <div className="chat-draft" role="group" aria-label={t('chat.draft.group')}>
            <div className="chat-draft-head">
              <span>
                <Sparkles size={16} aria-hidden="true" />{' '}
                {missingFields.length > 0 ? t('chat.draft.preparing') : t('chat.draft.confirm')}
              </span>
            </div>
            <div className="chat-draft-body">
              {draftSummary && <p className="chat-draft-summary">{draftSummary}</p>}
              <dl className="chat-draft-fields">
                <div>
                  <dt>{t('chat.draft.title')}</dt>
                  <dd>{draft.title || t('common.none')}</dd>
                </div>
                <div>
                  <dt>{t('chat.draft.description')}</dt>
                  <dd>{draft.description || t('common.none')}</dd>
                </div>
                <div>
                  <dt>{t('chat.draft.location')}</dt>
                  <dd>{draft.location || t('common.none')}</dd>
                </div>
                <div>
                  <dt>{t('chat.draft.category')}</dt>
                  <dd>
                    {draft.category
                      ? labelFor('kind', draft.category, t)
                      : t('chat.draft.undecided')}
                  </dd>
                </div>
              </dl>
              {missingFields.length > 0 && (
                <div className="chat-missing">
                  <TriangleAlert size={16} aria-hidden="true" />{' '}
                  {t('chat.draft.stillNeeded', { fields: describeFields(missingFields, t) })}
                </div>
              )}
              <div className="chat-draft-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => submitComplaint(draft)}
                  // Disabled while anything is still missing, rather than
                  // enabled and then refused. A button that files an
                  // incomplete complaint is worse than one that waits.
                  disabled={submitting || missingFields.length > 0}
                >
                  <CheckCircle2 size={18} aria-hidden="true" />{' '}
                  {submitting ? t('chat.draft.submitting') : t('chat.draft.confirmBtn')}
                </button>
                <Link to="/user/new" state={{ draft }} className="btn btn-secondary">
                  {t('chat.draft.editForm')}
                </Link>
                <button type="button" className="link-button" onClick={() => setDraft(null)}>
                  {t('chat.draft.discard')}
                </button>
              </div>
            </div>
          </div>
        )}

        {submittedTicket && (
          <div className="chat-ticket success">
            <div>
              <strong>{t('chat.ticket.submitted')}</strong>
              <span>{t('chat.ticket.id')}</span>
            </div>
            <code>{submittedTicket.id}</code>
            <Link to={`/user/complaints/${submittedTicket.id}`} className="link">
              {t('chat.ticket.track')}
            </Link>
          </div>
        )}

        {statusTicket && <TicketCard ticket={statusTicket} />}

        {/* A failed message is the last thing IN the conversation, so it is
            where the eye already is - not tucked beside the message box, which
            on a phone can be a screen away. */}
        {error && (
          <div className="form-error chat-error" role="alert">
            <span>{error}</span>
            {failedText && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => sendMessage(failedText, { retry: true })}
                disabled={sending}
              >
                <RotateCcw size={16} aria-hidden="true" /> {t('chat.retry')}
              </button>
            )}
          </div>
        )}

        {/* Once a conversation is under way the welcome is gone, but the
            questions stay one tap away - here, at the end of the conversation,
            where the eye already is. Opening it adds to the scrolling area; it
            can not shrink it. */}
        {!empty && (
          <div className="chat-suggest-more">
            <button
              type="button"
              className="chat-suggest-toggle"
              aria-expanded={suggestOpen}
              aria-controls="chat-suggest-panel"
              onClick={() => setSuggestOpen((open) => !open)}
            >
              <Lightbulb size={18} aria-hidden="true" />
              <span>{t('chat.suggestedTitle')}</span>
              <ChevronDown size={18} aria-hidden="true" className={suggestOpen ? 'flip' : undefined} />
            </button>
            {suggestOpen && (
              <div id="chat-suggest-panel" className="chat-suggest-panel">
                {allSuggestions}
              </div>
            )}
          </div>
        )}

        {/* The marker the page scrolls to on a phone. */}
        <div ref={endRef} className="chat-end" aria-hidden="true" />
      </div>

      {/* THE DOCK: the message box and what belongs with it. On a phone it is
          pinned to the bottom of the screen, just above the tab bar, so the box
          is always within reach while the conversation scrolls past. */}
      <div className="chat-dock">
        {listening && (
          <div className="chat-listening" role="status" aria-live="polite">
            {t('chat.voice.listening')}
          </div>
        )}
        {voiceError && (
          <div className="form-error chat-error" role="alert">
            {voiceError}
          </div>
        )}

        <form
          className="chat-compose"
          onSubmit={(event) => {
            event.preventDefault()
            sendMessage(input).then(() => inputRef.current?.focus())
          }}
        >
          {/* A box that grows rather than a single line, so a longer description
              can be read back before it is sent. Not disabled while a reply is
              coming: disabling it closes the keyboard on a phone. */}
          <textarea
            ref={inputRef}
            value={input}
            rows={1}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t(phone ? 'chat.placeholderShort' : 'chat.placeholder')}
            aria-label={t('chat.inputLabel')}
            aria-describedby="chat-compose-hint"
            enterKeyHint="send"
            autoComplete="off"
            maxLength={2000}
          />
          {/*
            VOICE INPUT. Rendered only where the browser really provides
            SpeechRecognition, so a browser without it shows no button rather
            than a button that does nothing.

            It dictates INTO THE BOX and never submits. A citizen sees what was
            transcribed, can correct it, and presses Send themselves - the same
            confirm-before-submit rule the drafted complaint already follows.
            Speech recognition mishears, and a complaint filed from a misheard
            sentence is worse than one typed slowly.
          */}
          {voiceSupported && (
            <button
              type="button"
              className={`btn btn-secondary chat-mic ${listening ? 'listening' : ''}`}
              onClick={listening ? stopListening : startListening}
              disabled={sending}
              aria-pressed={listening}
              aria-label={listening ? t('chat.voice.stop') : t('chat.voice.start')}
              title={listening ? t('chat.voice.stop') : t('chat.voice.start')}
            >
              {listening ? <MicOff size={22} /> : <Mic size={22} />}
            </button>
          )}
          {/* The word is hidden on a narrow screen to save room, so the name the
              screen reader announces is set here rather than left to the text. */}
          <button
            type="submit"
            className="btn btn-primary chat-send"
            disabled={sending || !input.trim()}
            aria-label={t('chat.send')}
          >
            <Send size={18} aria-hidden="true" /> <span>{t('chat.send')}</span>
          </button>
        </form>

        <div className="chat-foot">
          <p id="chat-compose-hint">{t('chat.composeHint')}</p>
          <div className="chat-foot-links">
            <button
              type="button"
              className="chat-voice-studio-link"
              onClick={() => {
                if (listening) stopListening()
                setVoiceModalOpen(true)
              }}
              disabled={sending}
            >
              <Mic size={14} aria-hidden="true" /> {t('voice.openShort')}
            </button>
            <Link to="/user/new" className="chat-form-link">
              {t('chat.formLink')}
            </Link>
          </div>
        </div>
      </div>

      <VoiceComplaintModal
        open={voiceModalOpen}
        onClose={() => setVoiceModalOpen(false)}
        actionLabelKey="voice.useInChat"
        onUseTranscript={(transcript) => {
          setInput((current) => appendTranscript(current, transcript))
          window.setTimeout(() => inputRef.current?.focus(), 0)
        }}
      />
    </section>
  )
}
