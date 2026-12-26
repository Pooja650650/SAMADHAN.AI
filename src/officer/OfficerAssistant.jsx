import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  CornerDownLeft,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import OfficerPageHeader from './OfficerPageHeader'

// ---------------------------------------------------------------------------
// The officer copilot.
//
// WHAT THIS SCREEN CAN AND CANNOT DO, STATED WHERE THE OFFICER CAN SEE IT.
//
// It reads nothing and writes nothing. It sends what the officer typed to
// /api/officer-chat, which is officer-only and scopes its context to the
// officer's own department from their session. The reply is prose.
//
// There is no approve button here, and there will not be one. A case is closed
// in exactly one place in this system - the Resolution proposals screen, by an
// officer of the owning department - and routing that decision through a chat
// window would move a consequential action somewhere it cannot be audited
// properly. The banner below says so, because an officer should not have to
// infer it.
//
// CONVERSATION STATE LIVES IN THIS COMPONENT ONLY. It is not persisted, not
// shared between tabs, and not sent anywhere except as the history on the next
// request. Closing the tab ends it.
// ---------------------------------------------------------------------------

const STARTERS = [
  { label: 'Summarise a complaint', text: 'Summarise the complaints waiting in my queue.' },
  { label: 'Explain delay risk', text: 'Which of my cases look likely to miss their deadline, and why?' },
  { label: 'Explain a duplicate', text: 'Explain why two of my complaints were flagged as possible duplicates.' },
  { label: 'Suggest next action', text: 'What should I do next on the oldest case in my queue?' },
  { label: 'Draft a citizen reply', text: 'Draft a short reply to a citizen whose water supply complaint is still being investigated.' },
  { label: 'Draft in Marathi', text: 'Draft that same reply in Marathi.' },
]

/** Offered once the officer has put a specific case in context. */
const CASE_STARTERS = [
  { label: 'Summarise this case', text: 'Summarise this case for me.' },
  { label: 'Why does it need attention?', text: 'Why does this case need my attention?' },
  { label: 'What should I do next?', text: 'What should I do next on this case?' },
  { label: 'Explain the duplicate flag', text: 'Explain why this case was flagged as a possible duplicate.' },
  { label: 'Draft a citizen reply', text: 'Draft a short reply to the citizen on this case.' },
]

let messageCounter = 0
const nextId = () => {
  messageCounter += 1
  return `copilot-${messageCounter}`
}

export default function OfficerAssistant() {
  const { user } = useAuth()
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [available, setAvailable] = useState(null)

  // ---- the case in context ------------------------------------------------
  //
  // An id, sent with the message, which the server authorises against the
  // officer's own department BEFORE it reads anything about the case. Picking
  // one here grants nothing: an id for another department comes back 403, and
  // this list only ever holds cases the officer's own authorised screens
  // already returned.
  const [caseId, setCaseId] = useState('')
  const [caseOptions, setCaseOptions] = useState([])

  const scrollRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    api
      .getOfficerChatStatus()
      .then((status) => {
        if (!cancelled) setAvailable(Boolean(status?.available))
      })
      .catch(() => {
        if (!cancelled) setAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The cases this officer can already open, from the two officer-scoped
  // endpoints their own screens use. Failures are silent: the picker is a
  // convenience, and an officer can type an id either way.
  useEffect(() => {
    let cancelled = false
    Promise.allSettled([api.getProposalQueue(), api.getAtRiskCases()])
      .then(([queue, atRisk]) => {
        if (cancelled) return
        const seen = new Map()
        const add = (row) => {
          const id = row?.id ?? row?.grievanceId
          if (typeof id !== 'string' || seen.has(id)) return
          seen.set(id, { id, title: typeof row.title === 'string' ? row.title : '' })
        }
        if (queue.status === 'fulfilled') (queue.value ?? []).forEach(add)
        if (atRisk.status === 'fulfilled') (atRisk.value ?? []).forEach(add)
        setCaseOptions([...seen.values()].slice(0, 50))
      })
      .catch(() => {
        // The picker is optional. Nothing to tell the officer.
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Keep the newest message in view without yanking the page around.
  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, sending])

  const send = useCallback(
    async (text) => {
      const trimmed = text.trim()
      if (!trimmed || sending) return

      setError('')
      const outgoing = { id: nextId(), role: 'user', text: trimmed }
      // The history sent is what was on screen BEFORE this turn, so the server
      // never receives the new message twice.
      const priorHistory = messages.map((item) => ({ role: item.role, text: item.text }))

      setMessages((current) => [...current, outgoing])
      setInput('')
      setSending(true)

      try {
        const response = await api.sendOfficerChatMessage({
          message: trimmed,
          history: priorHistory,
          // Omitted entirely when nothing is in context, rather than sent as
          // an empty string, so the server's "no case asked about" branch is
          // the one that runs.
          ...(caseId ? { grievanceId: caseId } : {}),
        })
        setMessages((current) => [
          ...current,
          {
            id: nextId(),
            role: 'assistant',
            text: response?.reply ?? '',
            unavailable: response?.source === 'assistant-unavailable',
            truncated: response?.truncated === true,
            caseId: response?.caseId ?? null,
          },
        ])
        if (response?.available === false) setAvailable(false)
      } catch (caught) {
        // The server's own message. A 403 for an officer with no department is
        // the one an officer most needs to read, and it says what to do.
        setError(caught?.message ?? 'The assistant could not be reached.')
      } finally {
        setSending(false)
        inputRef.current?.focus()
      }
    },
    [messages, sending, caseId],
  )

  function handleSubmit(event) {
    event.preventDefault()
    send(input)
  }

  function handleKeyDown(event) {
    // Enter sends, Shift+Enter makes a new line - the convention for a chat box
    // that also has to hold a drafted paragraph.
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      send(input)
    }
  }

  const startNew = () => {
    setMessages([])
    setError('')
    setInput('')
    inputRef.current?.focus()
  }

  return (
    <div className="page-stack">
      {/* The page's own name, for anyone navigating by heading. */}
      <h1 className="sr-only">AI copilot</h1>
      <OfficerPageHeader
        title="AI copilot"
        subtitle="Ask about the cases in your own department. Everything here is a suggestion for you to use — it changes nothing on its own."
        actions={
          <>
            <span className="pill">
              <ShieldCheck size={14} aria-hidden="true" />
              {user?.departmentId ?? 'No department'}
            </span>
            {messages.length > 0 && (
              <button type="button" className="btn btn-secondary" onClick={startNew}>
                <RotateCcw size={14} aria-hidden="true" /> New conversation
              </button>
            )}
          </>
        }
      />

      <section className="card copilot-card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Sparkles size={16} aria-hidden="true" /> Conversation
            </h2>
            <p className="card-subtitle">
              Context is limited to your own department and stays in this tab only.
            </p>
          </div>
        </div>

        {/*
          THE CASE IN CONTEXT.

          A select rather than free text where the officer has a queue, because
          the ids in it are ones their own screens returned. It is still only a
          convenience: the server authorises whatever arrives against the
          department on the session, so nothing here is a permission.
        */}
        <div className="copilot-context">
          <label htmlFor="copilot-case">Case in context</label>
          <select
            id="copilot-case"
            value={caseId}
            onChange={(event) => setCaseId(event.target.value)}
            disabled={sending}
            aria-describedby="copilot-case-help"
          >
            <option value="">No specific case — my whole queue</option>
            {caseOptions.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}
                {item.title ? ` — ${item.title}` : ''}
              </option>
            ))}
          </select>
          <span id="copilot-case-help" className="muted-text copilot-context-help">
            {caseOptions.length === 0
              ? 'No cases are queued for your department right now.'
              : 'Only cases in your own department can be discussed.'}
          </span>
        </div>

        {available === null && (
          <div className="copilot-notice" role="status" aria-live="polite">
            <AlertCircle size={15} aria-hidden="true" />
            <span>Checking whether the assistant is available on this server…</span>
          </div>
        )}

        {available === false && (
          <div className="copilot-notice" role="status">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              The assistant is not available on this server right now. Your Duplicates, Resolution
              proposals and Delays &amp; risk screens are unaffected.
            </span>
          </div>
        )}

        <div className="copilot-body" ref={scrollRef}>
          {messages.length === 0 ? (
            <div className="copilot-empty">
              <span className="copilot-empty-icon" aria-hidden="true">
                <Bot size={26} />
              </span>
              <h3>What would you like help with?</h3>
              <p>
                The copilot can summarise, explain a measure, suggest steps and draft wording. It
                cannot approve, resolve or reassign anything — those stay with you.
              </p>
              <div className="copilot-starters">
                {(caseId ? CASE_STARTERS : STARTERS).map((starter) => (
                  <button
                    key={starter.label}
                    type="button"
                    className="copilot-chip"
                    onClick={() => send(starter.text)}
                    disabled={sending || available === false}
                  >
                    {starter.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ul className="copilot-thread">
              {messages.map((item) => (
                <li
                  key={item.id}
                  className={`copilot-turn copilot-turn-${item.role}${
                    item.unavailable ? ' copilot-turn-muted' : ''
                  }`}
                >
                  <span className="copilot-avatar" aria-hidden="true">
                    {item.role === 'user' ? <User size={14} /> : <Bot size={14} />}
                  </span>
                  <div className="copilot-bubble">
                    <span className="copilot-who">
                      {item.role === 'user' ? 'You' : 'Copilot'}
                      {/* WHAT THIS ANSWER WAS READING. Echoed from the server
                          rather than from the picker, so it reflects the case
                          the reply was actually grounded in. */}
                      {item.role === 'assistant' && item.caseId && (
                        <span className="copilot-grounded"> · {item.caseId}</span>
                      )}
                    </span>
                    {/* Plain text, deliberately: nothing the model writes is
                        rendered as markup. */}
                    <p>{item.text}</p>
                    {/* The model stopped at its output ceiling. An officer who
                        cannot tell a finished answer from a clipped one may
                        act on half an explanation. */}
                    {item.truncated && (
                      <p className="copilot-truncated" role="note">
                        <AlertCircle size={13} aria-hidden="true" /> This answer was cut short —
                        ask a narrower question for the rest.
                      </p>
                    )}
                  </div>
                </li>
              ))}
              {sending && (
                <li className="copilot-turn copilot-turn-assistant">
                  <span className="copilot-avatar" aria-hidden="true">
                    <Bot size={14} />
                  </span>
                  <div className="copilot-bubble">
                    <span className="copilot-who">Copilot</span>
                    <p className="muted-text" role="status" aria-live="polite">
                      Thinking…
                    </p>
                  </div>
                </li>
              )}
            </ul>
          )}
        </div>

        {error && (
          <div className="copilot-error" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{error}</span>
            <button type="button" className="link-button" onClick={() => send(input || 'Hello')}>
              <RefreshCw size={12} aria-hidden="true" /> Try again
            </button>
          </div>
        )}

        <form className="copilot-composer" onSubmit={handleSubmit}>
          <label className="sr-only" htmlFor="copilot-input">
            Ask the copilot
          </label>
          <textarea
            id="copilot-input"
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask about a case, a delay, or ask for a draft…"
            disabled={sending}
          />
          <button
            type="submit"
            className="btn btn-primary copilot-send"
            disabled={sending || !input.trim()}
          >
            {sending ? 'Sending…' : 'Send'}
            <CornerDownLeft size={14} aria-hidden="true" />
          </button>
        </form>

        <p className="copilot-foot muted-text">
          Suggestions only. A case is resolved in one place — Resolution proposals — and only when
          you approve it.
        </p>
      </section>
    </div>
  )
}
