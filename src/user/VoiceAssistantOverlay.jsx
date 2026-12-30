import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Check,
  FileText,
  HelpCircle,
  ListChecks,
  Loader2,
  Mic,
  PlusCircle,
  RotateCcw,
  Search,
  Square,
  TriangleAlert,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { useLang } from '../i18n/useLang'
import {
  complaintCounts,
  deriveTitle,
  isKnownKind,
  KIND_VALUES,
  labelFor,
  recentComplaints,
} from './portalLogic.js'
import { validityKeyForCode } from './submissionErrors'
import { useVoiceComplaint } from './useVoiceComplaint'
import {
  formatStatusSpeech,
  isAffirmative,
  isNegative,
  parseVoiceCommand,
  VOICE_INTENTS,
} from './voiceCommandLogic.js'
import { combineTranscript, VOICE_LOCALES, VOICE_STATES } from './voiceLogic.js'
import './voiceAssistant.css'

// ---------------------------------------------------------------------------
// Inclusive Voice-First AI Assistant Overlay for SAMADHAN.AI.
//
// Designed for blind/visually impaired users, low-literacy citizens, elderly
// users, and anyone who prefers speaking over typing:
//   * Natural two-way voice turns in Marathi (mr-IN), Hindi (hi-IN) and
//     English (en-IN) using real browser SpeechRecognition & speechSynthesis.
//   * Spoken commands control navigation, complaint status, help, repeat,
//     stop, language switching and step-by-step complaint filing.
//   * Strict verbal confirmation before submitting any complaint.
//   * Zero raw audio saved or uploaded by Samadhan.
// ---------------------------------------------------------------------------

const LANGUAGE_OPTIONS = [
  { code: 'mr', label: 'मराठी', locale: VOICE_LOCALES.mr },
  { code: 'hi', label: 'हिंदी', locale: VOICE_LOCALES.hi },
  { code: 'en', label: 'English', locale: VOICE_LOCALES.en },
]

/**
 * Reveals text character-by-character like a streaming AI reply while
 * respecting `prefers-reduced-motion`. Uses `Array.from` so Devanagari
 * and Unicode characters are never sliced mid-code-point.
 */
function useStreamingText(fullText, msPerChar = 22) {
  const [shown, setShown] = useState('')
  const [isStreaming, setIsStreaming] = useState(false)

  useEffect(() => {
    const text = String(fullText ?? '')
    if (!text) {
      setShown('')
      setIsStreaming(false)
      return undefined
    }

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    if (reducedMotion) {
      setShown(text)
      setIsStreaming(false)
      return undefined
    }

    const chars = Array.from(text)
    let index = 0
    setShown('')
    setIsStreaming(true)

    const timer = window.setInterval(() => {
      index += 1
      if (index >= chars.length) {
        setShown(text)
        setIsStreaming(false)
        window.clearInterval(timer)
        return
      }
      setShown(chars.slice(0, index).join(''))
    }, msPerChar)

    return () => window.clearInterval(timer)
  }, [fullText, msPerChar])

  return { shown, isStreaming }
}

/** Gentle, ephemeral Web Audio chime cue (fails silently if blocked). */
function playCue(type, muted) {
  if (muted || typeof window === 'undefined') return
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) return
  try {
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value =
      type === 'start' ? 520 : type === 'confirm' ? 660 : type === 'error' ? 240 : 410
    gain.gain.setValueAtTime(0.06, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.15)
    osc.onended = () => ctx.close().catch(() => {})
  } catch {
    // Audio feedback is optional enhancement.
  }
}

export default function VoiceAssistantOverlay({ open, onClose }) {
  const navigate = useNavigate()
  const { language, setLanguage, t } = useLang()

  const [muted, setMuted] = useState(false)
  const [flowStep, setFlowStep] = useState('idle')
  // flowStep: 'idle' | 'collect_description' | 'collect_location' | 'classifying' | 'collect_category' | 'confirm_submit' | 'submitting'
  const [draft, setDraft] = useState({ description: '', location: '', category: null })
  const [assistantMessage, setAssistantMessage] = useState('')
  const [lastSpoken, setLastSpoken] = useState('')
  const [lastTicketId, setLastTicketId] = useState(null)
  const [busy, setBusy] = useState(false)
  const [fallbackInput, setFallbackInput] = useState('')
  const [sessionId] = useState(
    () => `va-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  )

  const dialogRef = useRef(null)
  const handledTurnRef = useRef(false)
  const wasOpenRef = useRef(false)

  const voice = useVoiceComplaint({
    language,
    muted,
    autoStopOnPause: true,
    silenceMs: 1400,
  })
  const streamedReply = useStreamingText(assistantMessage, 22)
  const combined = combineTranscript(voice.finalTranscript, voice.interimTranscript)
  const isListening = voice.state === VOICE_STATES.LISTENING
  const isUnsupported = voice.state === VOICE_STATES.UNSUPPORTED
  const isError = voice.state === VOICE_STATES.ERROR

  const say = useCallback(
    (text) => {
      setAssistantMessage(text)
      setLastSpoken(text)
      if (!muted) voice.speak(text)
    },
    [muted, voice],
  )

  // Keep greeting text in sync when the user switches languages while idle.
  useEffect(() => {
    if (!open || flowStep !== 'idle' || lastTicketId) return
    const greeting = t('va.greeting')
    setAssistantMessage(greeting)
    setLastSpoken(greeting)
  }, [language, open, flowStep, lastTicketId, t])
  // Greet once when opened, clean up when closed.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setFlowStep('idle')
      setDraft({ description: '', location: '', category: null })
      setLastTicketId(null)
      setFallbackInput('')
      setBusy(false)
      const greeting = t('va.greeting')
      setAssistantMessage(greeting)
      setLastSpoken(greeting)
      if (!muted) voice.speak(greeting)
      dialogRef.current?.focus()
    }
    if (!open && wasOpenRef.current) {
      voice.reset()
    }
    wasOpenRef.current = open
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // Close cleanly on Escape.
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        voice.reset()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, voice])

  const fillFormWithDraft = useCallback(
    (targetDraft) => {
      const payload = {
        description: targetDraft.description.trim(),
        location: targetDraft.location.trim(),
        category: targetDraft.category,
      }
      setFlowStep('idle')
      say(t('va.nav.formFilled'))
      navigate('/user/new', { state: { draft: payload } })
      voice.reset()
      onClose()
    },
    [navigate, onClose, say, t, voice],
  )

  const submitConfirmedDraft = useCallback(
    async (targetDraft) => {
      if (!targetDraft.description.trim() || !targetDraft.location.trim() || !targetDraft.category) {
        say(t('va.intake.askProblem'))
        setFlowStep('collect_description')
        return
      }
      setFlowStep('submitting')
      setBusy(true)
      say(t('va.intake.submitting'))
      try {
        const result = await api.createMyGrievance({
          title: deriveTitle(targetDraft.description.trim()),
          description: targetDraft.description.trim(),
          location: targetDraft.location.trim(),
          category: targetDraft.category,
          channel: 'AI Assistant',
        })
        window.dispatchEvent(new Event('samadhan:notifications-changed'))
        setLastTicketId(result.id)
        setFlowStep('idle')
        setDraft({ description: '', location: '', category: null })
        playCue('confirm', muted)
        say(t('va.intake.submitted', { id: result.id }))
      } catch (requestError) {
        playCue('error', muted)
        // THE REASON IS SPOKEN, NOT SWALLOWED.
        //
        // This caught with no binding and said "something went wrong" for
        // every failure, so a citizen whose complaint needed one more
        // sentence was told nothing they could act on - and in a voice flow
        // there is no error text on screen to read instead. The draft is
        // kept and the step stays at confirm, so they can simply say more.
        const key = validityKeyForCode(requestError?.code, requestError?.reason)
        setFlowStep('confirm_submit')
        say(key ? t(key) : t('va.intake.submitError'))
      } finally {
        setBusy(false)
      }
    },
    [muted, say, t],
  )

  const classifyAndPromptConfirm = useCallback(
    async (description, location) => {
      setFlowStep('classifying')
      setBusy(true)
      say(t('va.intake.checking'))
      let found = null
      try {
        const response = await api.sendChatMessage({
          message: description,
          language,
          sessionId,
          history: [],
          draft: null,
        })
        const raw = response?.draft?.category
        found = isKnownKind(raw) ? raw : null
      } catch {
        found = null
      } finally {
        setBusy(false)
      }

      if (!found) {
        setDraft({ description, location, category: null })
        setFlowStep('collect_category')
        const options = KIND_VALUES.map((k) => labelFor('kind', k, t)).join(', ')
        say(t('va.intake.askCategory', { options }))
        return
      }

      const nextDraft = { description, location, category: found }
      setDraft(nextDraft)
      setFlowStep('confirm_submit')
      say(
        t('va.intake.confirm', {
          problem: description,
          place: location,
          kind: labelFor('kind', found, t),
        }),
      )
    },
    [language, say, sessionId, t],
  )

  const checkStatus = useCallback(
    async (ticketId = null) => {
      setBusy(true)
      say(t('va.status.loading'))
      try {
        const list = await api.listMyGrievances()
        const complaints = Array.isArray(list) ? list : []
        if (ticketId) {
          const found = complaints.find(
            (item) => String(item.id ?? '').toUpperCase() === ticketId.toUpperCase(),
          )
          say(found ? formatStatusSpeech(found, t) : t('va.status.notFound', { id: ticketId }))
          return
        }
        if (complaints.length === 0) {
          say(t('va.status.none'))
          return
        }
        const counts = complaintCounts(complaints)
        const latest = recentComplaints(complaints, 1)[0]
        say(
          t('va.status.summary', {
            total: counts.total,
            pending: counts.pending,
            resolved: counts.resolved,
            latest: formatStatusSpeech(latest, t),
          }),
        )
      } catch {
        playCue('error', muted)
        say(t('va.status.error'))
      } finally {
        setBusy(false)
      }
    },
    [muted, say, t],
  )

  const startNewComplaintFlow = useCallback(() => {
    setDraft({ description: '', location: '', category: null })
    setLastTicketId(null)
    setFlowStep('collect_description')
    say(t('va.intake.askProblem'))
  }, [say, t])

  const handleUtterance = useCallback(
    async (rawText) => {
      const text = String(rawText ?? '').trim()
      if (!text) return
      const cmd = parseVoiceCommand(text)

      // Always allow global control commands in any step.
      if (cmd.intent === VOICE_INTENTS.REPEAT) {
        if (lastSpoken) say(lastSpoken)
        return
      }
      if (cmd.intent === VOICE_INTENTS.STOP) {
        voice.stopSpeaking()
        return
      }
      if (cmd.intent === VOICE_INTENTS.SWITCH_LANG && cmd.language) {
        setLanguage(cmd.language)
        const confirmKeys = {
          en: 'Language switched to English.',
          hi: 'भाषा हिंदी कर दी गई है।',
          mr: 'भाषा मराठी केली आहे.',
        }
        const msg = confirmKeys[cmd.language] ?? t('va.lang.switched')
        setAssistantMessage(msg)
        setLastSpoken(msg)
        return
      }
      if (cmd.intent === VOICE_INTENTS.CANCEL) {
        setFlowStep('idle')
        setDraft({ description: '', location: '', category: null })
        say(t('va.intake.cancelled'))
        return
      }
      if (cmd.intent === VOICE_INTENTS.OPEN_FORM) {
        fillFormWithDraft(draft)
        return
      }

      // Guided complaint registration steps.
      if (flowStep === 'collect_description') {
        if (text.length < 10) {
          say(t('va.intake.problemTooShort'))
          return
        }
        setDraft((prev) => ({ ...prev, description: text }))
        setFlowStep('collect_location')
        say(t('va.intake.askLocation'))
        return
      }

      if (flowStep === 'collect_location') {
        setDraft((prev) => ({ ...prev, location: text }))
        await classifyAndPromptConfirm(draft.description, text)
        return
      }

      if (flowStep === 'collect_category') {
        const lower = text.toLowerCase()
        const matched = KIND_VALUES.find((value) => {
          const label = labelFor('kind', value, t).toLowerCase()
          return lower.includes(value.toLowerCase()) || lower.includes(label)
        })
        if (!matched) {
          const options = KIND_VALUES.map((k) => labelFor('kind', k, t)).join(', ')
          say(t('va.intake.askCategory', { options }))
          return
        }
        const nextDraft = { ...draft, category: matched }
        setDraft(nextDraft)
        setFlowStep('confirm_submit')
        say(
          t('va.intake.confirm', {
            problem: nextDraft.description,
            place: nextDraft.location,
            kind: labelFor('kind', matched, t),
          }),
        )
        return
      }

      if (flowStep === 'confirm_submit') {
        if (isAffirmative(text)) {
          await submitConfirmedDraft(draft)
          return
        }
        if (isNegative(text)) {
          setFlowStep('idle')
          setDraft({ description: '', location: '', category: null })
          say(t('va.intake.cancelled'))
          return
        }
        // Ambiguous utterance — NEVER submit; ask clearly again.
        say(t('va.intake.confirmAgain'))
        return
      }

      // General navigation & status commands.
      switch (cmd.intent) {
        case VOICE_INTENTS.HELP:
          say(t('va.help'))
          break
        case VOICE_INTENTS.NAV_NEW_COMPLAINT:
          startNewComplaintFlow()
          break
        case VOICE_INTENTS.CHECK_STATUS:
          await checkStatus(cmd.ticketId ?? null)
          break
        case VOICE_INTENTS.NAV_COMPLAINTS:
          say(t('va.nav.complaints'))
          navigate('/user/complaints')
          break
        case VOICE_INTENTS.NAV_HOME:
          say(t('va.nav.home'))
          navigate('/user')
          break
        case VOICE_INTENTS.NAV_NOTIFICATIONS:
          say(t('va.nav.notifications'))
          navigate('/user/notifications')
          break
        case VOICE_INTENTS.NAV_PROFILE:
          say(t('va.nav.profile'))
          navigate('/user/profile')
          break
        default:
          say(t('va.fallback'))
      }
    },
    [
      checkStatus,
      classifyAndPromptConfirm,
      draft,
      fillFormWithDraft,
      flowStep,
      lastSpoken,
      navigate,
      say,
      setLanguage,
      startNewComplaintFlow,
      submitConfirmedDraft,
      t,
      voice,
    ],
  )

  // Process the final recognised utterance once dictation finishes.
  useEffect(() => {
    if (voice.state === VOICE_STATES.LISTENING) {
      handledTurnRef.current = false
      return
    }
    if (
      voice.state === VOICE_STATES.READY &&
      voice.finalTranscript.trim() &&
      !handledTurnRef.current
    ) {
      handledTurnRef.current = true
      const spoken = voice.finalTranscript.trim()
      voice.reset()
      handleUtterance(spoken)
    }
  }, [voice.state, voice.finalTranscript, voice, handleUtterance])

  if (!open) return null

  const toggleMic = () => {
    if (isUnsupported || busy) return
    if (isListening) {
      playCue('stop', muted)
      voice.stop()
    } else {
      voice.stopSpeaking()
      playCue('start', muted)
      voice.start()
    }
  }

  return (
    <div
      className="va-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          voice.reset()
          onClose()
        }
      }}
    >
      <div
        ref={dialogRef}
        className="va-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="va-title"
        aria-describedby="va-privacy"
        tabIndex={-1}
      >
        <header className="va-head">
          <div>
            <h2 id="va-title" className="va-title">
              {t('va.title')}
            </h2>
            <p className="va-subtitle">{t('va.subtitle')}</p>
          </div>
          <div className="va-head-actions">
            {voice.ttsSupported && (
              <button
                type="button"
                className="va-icon-btn"
                onClick={() => setMuted((prev) => !prev)}
                aria-pressed={!muted}
                aria-label={muted ? t('voice.tts.unmute') : t('voice.tts.mute')}
                title={muted ? t('voice.tts.unmute') : t('voice.tts.mute')}
              >
                {muted ? <VolumeX size={20} aria-hidden="true" /> : <Volume2 size={20} aria-hidden="true" />}
              </button>
            )}
            <button
              type="button"
              className="va-icon-btn"
              onClick={() => {
                voice.reset()
                onClose()
              }}
              aria-label={t('va.close')}
              title={t('va.close')}
            >
              <X size={20} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Language selector */}
        <div className="va-lang-row" role="group" aria-label={t('voice.langLabel')}>
          {LANGUAGE_OPTIONS.map((opt) => (
            <button
              key={opt.code}
              type="button"
              className={`va-lang-btn ${language === opt.code ? 'active' : ''}`}
              aria-pressed={language === opt.code}
              onClick={() => setLanguage(opt.code)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {/* Assistant spoken reply (streams letter-by-letter visually; full text for screen readers) */}
        <div className="va-reply">
          <span className="va-reply-label">{t('va.assistantLabel')}</span>
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {assistantMessage}
          </span>
          <p className="va-reply-text" aria-hidden="true">
            {streamedReply.shown}
            {streamedReply.isStreaming && <span className="va-stream-cursor" />}
          </p>
          <div className="va-reply-actions">
            <button
              type="button"
              className="va-small-btn"
              onClick={() => say(lastSpoken || t('va.greeting'))}
              disabled={!voice.ttsSupported}
            >
              <RotateCcw size={15} aria-hidden="true" /> {t('va.repeat')}
            </button>
            {voice.speaking && (
              <button
                type="button"
                className="va-small-btn"
                onClick={voice.stopSpeaking}
              >
                <Square size={14} aria-hidden="true" /> {t('va.stopSpeaking')}
              </button>
            )}
          </div>
        </div>

        {/* Prominent Voice Orb + waveform */}
        <div className="va-stage">
          <button
            type="button"
            className={`va-orb ${isListening ? 'is-listening' : ''}`}
            onClick={toggleMic}
            disabled={isUnsupported || busy}
            aria-label={isListening ? t('va.stopListening') : t('va.speak')}
            aria-pressed={isListening}
          >
            <span className="va-orb-ring" aria-hidden="true" />
            <span className="va-orb-core" aria-hidden="true">
              {busy ? (
                <Loader2 size={42} className="spin" />
              ) : isListening ? (
                <Square size={34} />
              ) : (
                <Mic size={42} />
              )}
            </span>
          </button>

          <div className={`va-wave ${isListening ? 'is-active' : ''}`} aria-hidden="true">
            {voice.levels.map((level, i) => (
              <span
                key={i}
                className="va-wave-bar"
                style={{ '--level': level.toFixed(2) }}
              />
            ))}
          </div>

          <p className="va-hint">
            {isUnsupported
              ? t('voice.err.unsupported')
              : isListening
                ? t('voice.state.listening')
                : t('va.speak')}
          </p>

          {combined && (
            <p className="va-transcript" aria-live="polite">
              <strong>{t('va.youSaid')}:</strong> {combined}
            </p>
          )}
        </div>

        {/* Explicit category choice when unclear */}
        {flowStep === 'collect_category' && (
          <div className="va-actions-block" role="group" aria-label={t('form.clarify.title')}>
            {KIND_VALUES.map((value) => (
              <button
                key={value}
                type="button"
                className="btn btn-secondary"
                onClick={() => handleUtterance(labelFor('kind', value, t))}
              >
                {labelFor('kind', value, t)}
              </button>
            ))}
          </div>
        )}

        {/* Explicit confirmation step (NEVER auto-submits) */}
        {flowStep === 'confirm_submit' && (
          <div className="va-confirm-block">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => submitConfirmedDraft(draft)}
              disabled={busy}
            >
              <Check size={17} aria-hidden="true" /> {t('va.intake.confirmBtn')}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => fillFormWithDraft(draft)}
              disabled={busy}
            >
              <FileText size={17} aria-hidden="true" /> {t('va.intake.fillFormBtn')}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setFlowStep('idle')
                setDraft({ description: '', location: '', category: null })
                say(t('va.intake.cancelled'))
              }}
              disabled={busy}
            >
              {t('va.intake.cancelBtn')}
            </button>
          </div>
        )}

        {/* Link to newly submitted ticket */}
        {lastTicketId && (
          <div className="va-confirm-block">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                navigate(`/user/complaints/${lastTicketId}`)
                voice.reset()
                onClose()
              }}
            >
              {t('chat.ticket.details')}: {lastTicketId}
            </button>
          </div>
        )}

        {/* Errors */}
        {(isError || isUnsupported) && voice.errorKey && (
          <div className="form-error va-error" role="alert">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>{t(voice.errorKey)}</span>
            {voice.canRetry && (
              <button type="button" className="va-small-btn" onClick={voice.retry}>
                {t('voice.retry')}
              </button>
            )}
          </div>
        )}

        {/* Fallback text input when speech recognition is unavailable or hits a network error */}
        {(isError || isUnsupported) && (
          <form
            className="va-fallback-form"
            onSubmit={(event) => {
              event.preventDefault()
              const clean = fallbackInput.trim()
              if (!clean || busy) return
              setFallbackInput('')
              handleUtterance(clean)
            }}
          >
            <input
              type="text"
              className="va-fallback-input"
              value={fallbackInput}
              onChange={(event) => setFallbackInput(event.target.value)}
              placeholder={t('chat.placeholderShort')}
              aria-label={t('chat.inputLabel')}
            />
            <button type="submit" className="btn btn-primary" disabled={!fallbackInput.trim() || busy}>
              {t('chat.send')}
            </button>
          </form>
        )}

        {/* Large accessible quick command buttons */}
        {flowStep === 'idle' && (
          <div className="va-quick-grid">
            <button type="button" className="va-quick-btn" onClick={startNewComplaintFlow}>
              <PlusCircle size={18} aria-hidden="true" /> {t('va.quick.new')}
            </button>
            <button type="button" className="va-quick-btn" onClick={() => checkStatus(null)}>
              <Search size={18} aria-hidden="true" /> {t('va.quick.status')}
            </button>
            <button
              type="button"
              className="va-quick-btn"
              onClick={() => {
                say(t('va.nav.complaints'))
                navigate('/user/complaints')
              }}
            >
              <ListChecks size={18} aria-hidden="true" /> {t('va.quick.list')}
            </button>
            <button type="button" className="va-quick-btn" onClick={() => say(t('va.help'))}>
              <HelpCircle size={18} aria-hidden="true" /> {t('va.quick.help')}
            </button>
          </div>
        )}

        <p id="va-privacy" className="va-privacy">
          {t('va.privacy')}
        </p>
      </div>
    </div>
  )
}
