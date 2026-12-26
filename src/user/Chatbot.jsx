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

/**
 * Who wrote each reply, said accurately.
 *
 * "AI assistant" is reserved for turns a model actually generated. The guided
 * intake replies are written sentences chosen by the server, and labelling
 * those as AI output would be a claim about this product that is not true.
 */
const SOURCE_LABEL = {
  'ai-agent': 'AI assistant',
  'in-process-model': 'AI assistant',
  'status-lookup': 'Ticket lookup',
  'assistant-intake': 'Samadhan assistant',
  'assistant-guidance': 'Samadhan assistant',
  'assistant-unavailable': 'Samadhan',
  system: 'Samadhan',
  portal: 'Samadhan',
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

  const [modelAvailable, setModelAvailable] = useState(null)

  useEffect(() => {
    api
      .getChatStatus()
      .then((result) => {
        setConfigured(result.configured)
        setModelAvailable(result.modelAvailable ?? false)
      })
      .catch(() => {
        setConfigured(false)
        setModelAvailable(false)
      })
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

    // WHAT IS WORTH SENDING BACK AS CONTEXT.
    //
    // The citizen's own turns, and replies that were part of the conversation.
    // Not the language-switch intro, which is a banner rather than something
    // anyone said, and which cost a few hundred tokens of prompt evaluation on
    // every message for no benefit. Six turns rather than eight for the same
    // reason: on this hardware prompt evaluation is measurable time a citizen
    // spends watching a spinner.
    const history = messages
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
        // each turn. Nothing is trusted because it came from here: which
        // question was last asked and whether the draft was shown are both
        // worked out on the server from the draft's own contents.
        draft,
      })

      addMessage({
        role: 'assistant',
        source: response.source,
        text: response.reply,
        missingFields: response.missingFields,
        // Carried onto the message so the note sits with the reply it
        // explains, rather than floating at the top of the conversation.
        languageDetection: response.languageDetection,
        truncated: response.truncated,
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

      // THE TICKET CARD BELONGS TO THE REPLY THAT CARRIED IT, AND NOTHING ELSE.
      //
      // It used to be cleared only when a reply had intent 'status' and no
      // ticket. Every intake reply has intent 'draft', so a card from an
      // earlier lookup stayed on screen indefinitely - sitting beside an
      // unrelated half-finished complaint, where a real ticket number looks
      // very much like a number the portal has just issued for it.
      setStatusTicket(response.ticket ?? null)

      // THE SERVER'S DRAFT IS THE DRAFT.
      //
      // It used to be adopted only when readyToSubmit was already true, which
      // meant a half-finished complaint was never shown and never sent back on
      // the next turn - so the conversation could not build one up at all. The
      // card now appears as soon as there is something in it, and says what is
      // still missing.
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
      setError('The draft still needs a title, description, and location.')
      return
    }
    // THE DEPARTMENT IS NEVER GUESSED HERE.
    //
    // This used to fall back to 'Infrastructure' when the category was still
    // unknown, which quietly filed complaints against a department nobody had
    // chosen. The assistant does not finish a draft without a category, so an
    // empty one means something went wrong and the citizen should say which it
    // is rather than have one picked for them.
    if (!candidate.category) {
      setError('Please tell the assistant what kind of problem this is before filing.')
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
              Complaint intake in English, हिंदी and मराठी · you confirm before anything is filed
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

      {/*
        WHAT THIS INDICATOR NOW CLAIMS.

        It used to say "AI workflow connected" or not, as though the whole
        assistant hung on one webhook. It did not: complaint intake is decided
        on the server and phrased from written text, so the conversation works
        with no model reachable at all. The two facts are now reported
        separately, because "the assistant is ready" and "a model is answering
        open questions" are different things and conflating them is how a
        working portal ended up labelled broken.
      */}
      <div className="chat-status-row">
        <span className={`chat-conn ${configured ? 'online' : 'offline'}`}>
          <span className="live-dot" aria-hidden="true" />
          {configured === null
            ? 'Checking assistant…'
            : configured
              ? 'Assistant ready'
              : 'Assistant unavailable'}
        </span>
        <span className="chat-hint">
          {modelAvailable === false
            ? 'Guided complaint intake · ticket lookup · no AI model connected'
            : 'Guided complaint intake · ticket lookup · AI answers'}
        </span>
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
                {message.role === 'user' ? 'You' : (SOURCE_LABEL[message.source] ?? 'Samadhan')}
              </span>
              <div className="chat-bubble">{message.text}</div>
              {/*
                The model stopped at its output ceiling, so this reply is cut
                short. Said rather than hidden: a sentence that stops mid-word
                is otherwise indistinguishable from a finished one.
              */}
              {message.truncated && (
                <div className="chat-missing">
                  <TriangleAlert size={13} /> This answer was cut short. Ask again for the rest.
                </div>
              )}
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
                <Loader2 size={14} className="spin" /> Reading your message…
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
          <div className="chat-draft" role="group" aria-label="Complaint draft">
            <div className="chat-draft-head">
              <span>
                <Sparkles size={14} />{' '}
                {missingFields.length > 0
                  ? 'Complaint draft — still being prepared'
                  : 'Complaint draft — please confirm'}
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
                  onClick={() => submitComplaint(draft)}
                  // Disabled while anything is still missing, rather than
                  // enabled and then refused. A button that files an
                  // incomplete complaint is worse than one that waits.
                  disabled={submitting || missingFields.length > 0}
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
