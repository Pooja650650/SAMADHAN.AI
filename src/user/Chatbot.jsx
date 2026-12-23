import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Bot,
  CheckCircle2,
  Globe2,
  Loader2,
  Mic,
  MicOff,
  Send,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'
import { api } from '../api/client'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { useAuth } from '../context/useAuth'

const LANGUAGES = [
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'हिंदी' },
  { value: 'mr', label: 'मराठी' },
]

const PLACEHOLDERS = {
  en: 'Describe your problem…',
  hi: 'अपनी समस्या लिखें…',
  mr: 'तुमची समस्या लिहा…',
}

const INTRO = {
  en: 'Namaste! Describe your civic problem in English, हिंदी or मराठी. I can help classify it, ask for missing details, and prepare a complaint for your confirmation. You can also ask about a ticket by typing its ID.',
  hi: 'नमस्ते! अपनी नागरिक समस्या अंग्रेज़ी, हिंदी या मराठी में लिखें। मैं इसे समझने, ज़रूरी जानकारी माँगने और आपकी पुष्टि के बाद शिकायत तैयार करने में मदद करूँगा। टिकट आईडी लिखकर स्थिति भी पूछ सकते हैं।',
  mr: 'नमस्कार! तुमची नागरी समस्या इंग्रजी, हिंदी किंवा मराठीत लिहा. मी ती समजून घेण्यास, आवश्यक माहिती विचारण्यास आणि तुमच्या पुष्टीनंतर तक्रार तयार करण्यास मदत करेन. तिकट आयडी लिहून स्थितीही विचारू शकता.',
}

/**
 * Shown when detection overrode the citizen's selection.
 *
 * Written in the language that was DETECTED, not the one they had selected -
 * it is the first thing they read in the new language, so it should be in it.
 */
const LANGUAGE_NOTE = {
  en: 'Replying in English, because that is what you wrote in.',
  hi: 'आपने हिंदी में लिखा है, इसलिए उत्तर हिंदी में है। भाषा आप कभी भी बदल सकते हैं।',
  mr: 'तुम्ही मराठीत लिहिले आहे, म्हणून उत्तर मराठीत आहे. भाषा तुम्ही कधीही बदलू शकता.',
}

let messageCounter = 0
function nextId() {
  messageCounter += 1
  return `chat-${messageCounter}`
}

export default function Chatbot({ complaints = [], onSubmitted }) {
  const { user } = useAuth()
  const [language, setLanguage] = useState('en')
  const [configured, setConfigured] = useState(null)
  const [messages, setMessages] = useState(() => [
    { id: nextId(), role: 'assistant', source: 'portal', text: INTRO.en },
  ])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [showSetup, setShowSetup] = useState(false)
  const [draft, setDraft] = useState(null)
  const [draftSummary, setDraftSummary] = useState('')
  const [missingFields, setMissingFields] = useState([])
  const [statusTicket, setStatusTicket] = useState(null)
  const [submittedTicket, setSubmittedTicket] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [sessionId] = useState(
    () => `citizen-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  )
  const scrollRef = useRef(null)

  // ---- voice input --------------------------------------------------------
  //
  // Browser-native speech recognition. No dependency is added and nothing is
  // sent anywhere by this code: the browser transcribes and hands back text,
  // which goes into the input box for the citizen to check.
  //
  // The recognition LANGUAGE follows the selected one, because a recogniser
  // told to expect English will mangle Marathi into nonsense words rather
  // than failing - and nonsense that looks like words is harder to notice
  // than no result at all.
  const [listening, setListening] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const recognitionRef = useRef(null)
  const voiceSupported =
    typeof window !== 'undefined' &&
    Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)

  const RECOGNITION_LOCALE = { en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN' }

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
          event?.error === 'not-allowed'
            ? 'Microphone access was blocked. You can still type your complaint.'
            : 'Could not hear that clearly. Please try again, or type instead.',
        )
      }
      recognition.onend = () => setListening(false)

      recognitionRef.current = recognition
      recognition.start()
      setListening(true)
    } catch {
      setListening(false)
      setVoiceError('Voice input is unavailable in this browser. Please type instead.')
    }
  }

  // Never leave the microphone running when the citizen leaves the page.
  useEffect(() => () => {
    try {
      recognitionRef.current?.abort()
    } catch {
      // Nothing to clean up.
    }
  }, [])

  useEffect(() => {
    api
      .getChatStatus()
      .then((result) => setConfigured(result.configured))
      .catch(() => setConfigured(false))
  }, [])

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, draft, submittedTicket])

  function addMessage(message) {
    setMessages((current) => [...current, { id: nextId(), ...message }])
  }

  function changeLanguage(value) {
    setLanguage(value)
    setMessages((current) => [
      ...current,
      { id: nextId(), role: 'assistant', source: 'portal', text: INTRO[value] },
    ])
  }

  async function sendMessage(text) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed || sending) return

    addMessage({ role: 'user', source: 'user', text: trimmed })
    setInput('')
    setError('')
    setShowSetup(false)
    setSending(true)

    const history = messages
      .filter((item) => item.role === 'user' || item.source === 'ai-agent')
      .slice(-8)
      .map((item) => ({ role: item.role, text: item.text }))

    try {
      const response = await api.sendChatMessage({
        message: trimmed,
        language,
        sessionId,
        history,
      })

      addMessage({
        role: 'assistant',
        source: response.source,
        text: response.reply,
        missingFields: response.missingFields,
        // Carried onto the message so the note sits with the reply it
        // explains, rather than floating at the top of the conversation.
        languageDetection: response.languageDetection,
      })

      // THE SELECTOR FOLLOWS THE DETECTION, VISIBLY.
      //
      // The server already decided which language to reply in and reported
      // both values. Leaving the toggle on its old setting would show the
      // citizen a control that disagrees with what they just received, and
      // their next message would be sent with the stale selection again.
      if (response.languageDetection?.overrodeSelection && response.language) {
        setLanguage(response.language)
      }

      if (response.ticket) setStatusTicket(response.ticket)
      else if (response.intent === 'status') setStatusTicket(null)

      if (response.draft && response.readyToSubmit) {
        setDraft(response.draft)
        setDraftSummary(response.summary ?? '')
        setMissingFields([])
      } else {
        setMissingFields(response.missingFields ?? [])
      }
    } catch (requestError) {
      if (requestError.code === 'CHATBOT_NOT_CONFIGURED') {
        setConfigured(false)
        setShowSetup(true)
        addMessage({
          role: 'assistant',
          source: 'system',
          text: 'The conversational AI workflow is not connected yet. Your portal is ready: set CHATBOT_WEBHOOK_URL on the server to connect the n8n / AI-agent workflow. You can still type a ticket ID such as GRV-2026-1048 to check its status.',
        })
      } else {
        setError(requestError.message ?? 'The assistant could not reply. Please try again.')
      }
    } finally {
      setSending(false)
    }
  }

  async function confirmDraft() {
    if (!draft) return
    if (!draft.title || !draft.description || !draft.location) {
      setError('The draft still needs a title, description, and location.')
      return
    }

    setSubmitting(true)
    setError('')
    try {
      const created = await api.createMyGrievance({
        title: draft.title,
        description: draft.description,
        location: draft.location,
        category: draft.category ?? 'Infrastructure',
        priority: draft.priority ?? 'medium',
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
        text: `Your complaint has been submitted. Ticket ID: ${created.id}. You can track it from My Complaints.`,
      })
      onSubmitted?.(created)
    } catch (requestError) {
      setError(requestError.message ?? 'The complaint could not be submitted.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="card chat-card">
      <div className="card-header chat-head">
        <div className="chat-title">
          <span className="ai-spark" aria-hidden="true">
            <Bot size={17} />
          </span>
          <div>
            <h2 className="card-title">Samadhan AI assistant</h2>
            <p className="card-subtitle">
              Complaint intake in English, हिंदी and मराठी · AI workflow integration
            </p>
          </div>
        </div>
        <div className="chat-lang" role="group" aria-label="Chat language">
          <Globe2 size={14} aria-hidden="true" />
          {LANGUAGES.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`chat-lang-btn ${language === item.value ? 'active' : ''}`}
              onClick={() => changeLanguage(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-status-row">
        <span className={`chat-conn ${configured ? 'online' : 'offline'}`}>
          <span className="live-dot" aria-hidden="true" />
          {configured === null
            ? 'Checking AI workflow…'
            : configured
              ? 'AI workflow connected'
              : 'AI workflow not configured'}
        </span>
        <span className="chat-hint">Ticket-ID status lookup always available</span>
      </div>

      <div className="chat-body" ref={scrollRef}>
        {messages.map((message) => (
          <div
            key={message.id}
            className={`chat-message ${message.role === 'user' ? 'from-user' : 'from-assistant'}`}
          >
            <span className="chat-avatar" aria-hidden="true">
              {message.role === 'user' ? 'You' : <Bot size={14} />}
            </span>
            <div className="chat-bubble-wrap">
              <span className="chat-source">
                {message.role === 'user'
                  ? 'You'
                  : message.source === 'ai-agent'
                    ? 'AI assistant'
                    : message.source === 'status-lookup'
                      ? 'Ticket lookup'
                      : 'Samadhan'}
              </span>
              <div className="chat-bubble">{message.text}</div>
              {message.missingFields?.length > 0 && (
                <div className="chat-missing">
                  <TriangleAlert size={13} /> Needs: {message.missingFields.join(', ')}
                </div>
              )}
              {/*
                SHOWN ONLY WHEN THE SELECTION WAS OVERRIDDEN.
                The server detects a language on every message, but saying so
                each time is noise. What a citizen needs to know is the one
                case where the reply did not follow the button they pressed -
                otherwise the override is silent, which is exactly what the
                server takes care to avoid reporting.
              */}
              {message.languageDetection?.overrodeSelection && (
                <div className="chat-language-note">
                  <Globe2 size={13} />{' '}
                  {LANGUAGE_NOTE[message.languageDetection.detected] ??
                    'Replying in the language you wrote in.'}
                </div>
              )}
            </div>
          </div>
        ))}

        {sending && (
          <div className="chat-message from-assistant">
            <span className="chat-avatar" aria-hidden="true">
              <Bot size={14} />
            </span>
            <div className="chat-bubble-wrap">
              <span className="chat-source">AI assistant</span>
              <div className="chat-bubble chat-typing">
                <Loader2 size={14} className="spin" /> Sending to the AI workflow…
              </div>
            </div>
          </div>
        )}

        {showSetup && (
          <div className="chat-setup">
            <TriangleAlert size={16} />
            <div>
              <strong>Connect your AI workflow</strong>
              <p>
                The frontend and backend bridge are ready. Add{' '}
                <code>CHATBOT_WEBHOOK_URL</code> to <code>server/.env</code> pointing to your n8n
                or AI-agent webhook, then restart the API. Replies are never simulated.
              </p>
            </div>
          </div>
        )}

        {draft && (
          <div className="chat-draft">
            <div className="chat-draft-head">
              <span>
                <Sparkles size={14} /> Complaint summary — please confirm
              </span>
            </div>
            <div className="chat-draft-body">
              {draftSummary && <p className="chat-draft-summary">{draftSummary}</p>}
              <dl className="chat-draft-fields">
                <div>
                  <dt>Title</dt>
                  <dd>{draft.title || '—'}</dd>
                </div>
                <div>
                  <dt>Description</dt>
                  <dd>{draft.description || '—'}</dd>
                </div>
                <div>
                  <dt>Location</dt>
                  <dd>{draft.location || '—'}</dd>
                </div>
                <div>
                  <dt>Category</dt>
                  <dd>{draft.category || 'To be classified'}</dd>
                </div>
                <div>
                  <dt>Priority</dt>
                  <dd>{draft.priority || 'medium'}</dd>
                </div>
              </dl>
              {missingFields.length > 0 && (
                <div className="chat-missing">
                  <TriangleAlert size={13} /> Still needed: {missingFields.join(', ')}
                </div>
              )}
              <div className="chat-draft-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={confirmDraft}
                  disabled={submitting}
                >
                  <CheckCircle2 size={14} /> {submitting ? 'Submitting…' : 'Confirm & submit'}
                </button>
                <Link
                  to="/user/new"
                  state={{ draft }}
                  className="btn btn-secondary btn-sm"
                >
                  Edit in form
                </Link>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => setDraft(null)}
                >
                  Discard
                </button>
              </div>
            </div>
          </div>
        )}

        {submittedTicket && (
          <div className="chat-ticket success">
            <div>
              <strong>Complaint submitted</strong>
              <span>Ticket ID</span>
            </div>
            <code>{submittedTicket.id}</code>
            <Link to={`/user/complaints/${submittedTicket.id}`} className="link">
              Track complaint
            </Link>
          </div>
        )}

        {statusTicket && (
          <div className="chat-ticket">
            <div>
              <strong>{statusTicket.id}</strong>
              <span>{statusTicket.title}</span>
            </div>
            <StatusBadge status={statusTicket.status} />
            <PriorityBadge priority={statusTicket.priority} />
            <Link to={`/user/complaints/${statusTicket.id}`} className="link">
              View details
            </Link>
          </div>
        )}
      </div>

      {complaints.length > 0 && (
        <div className="chat-quick">
          <span>Ask about a ticket:</span>
          {complaints.slice(0, 3).map((item) => (
            <button
              key={item.id}
              type="button"
              className="chat-quick-chip"
              onClick={() => sendMessage(`What is the status of ${item.id}?`)}
              disabled={sending}
            >
              {item.id}
            </button>
          ))}
        </div>
      )}

      <form
        className="chat-compose"
        onSubmit={(event) => {
          event.preventDefault()
          sendMessage(input)
        }}
      >
        <input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder={PLACEHOLDERS[language]}
          aria-label="Message the grievance assistant"
          disabled={sending}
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
            className={`btn btn-ghost chat-mic ${listening ? 'listening' : ''}`}
            onClick={listening ? stopListening : startListening}
            disabled={sending}
            aria-pressed={listening}
            aria-label={listening ? 'Stop dictating' : 'Dictate your complaint'}
            title={listening ? 'Stop dictating' : 'Dictate your complaint'}
          >
            {listening ? <MicOff size={14} /> : <Mic size={14} />}
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={sending || !input.trim()}>
          <Send size={14} /> Send
        </button>
      </form>

      {listening && (
        <div className="chat-listening" role="status" aria-live="polite">
          Listening… speak now, then check the text before sending.
        </div>
      )}
      {voiceError && <div className="form-error chat-error">{voiceError}</div>}

      {error && <div className="form-error chat-error">{error}</div>}
    </section>
  )
}
