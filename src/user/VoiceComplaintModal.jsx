import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Square,
  Trash2,
  TriangleAlert,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { useLang } from '../i18n/useLang'
import { useVoiceComplaint } from './useVoiceComplaint'
import { combineTranscript, VOICE_LOCALES, VOICE_STATES } from './voiceLogic.js'
import './voiceComplaint.css'

// ---------------------------------------------------------------------------
// ChatGPT-inspired voice complaint sheet for Marathi, Hindi and English.
//
// DESIGN PRINCIPLES:
//   * Real browser SpeechRecognition only — never fabricates a transcript.
//   * Confirm before use: the spoken text is editable here and only handed
//     back to the complaint form or chat box when the citizen presses Use.
//   * Nothing is recorded, stored, or uploaded as raw audio by Samadhan.
//   * Accessible: role="dialog", aria-modal, live status updates, Escape closes,
//     labelled controls, and prefers-reduced-motion respected in CSS.
// ---------------------------------------------------------------------------

const LANGUAGE_OPTIONS = [
  { code: 'mr', label: 'मराठी', locale: VOICE_LOCALES.mr },
  { code: 'hi', label: 'हिंदी', locale: VOICE_LOCALES.hi },
  { code: 'en', label: 'English', locale: VOICE_LOCALES.en },
]

export default function VoiceComplaintModal({
  open,
  onClose,
  onUseTranscript,
  actionLabelKey = 'voice.useInForm',
  titleKey = 'voice.title',
}) {
  const { language, setLanguage, t } = useLang()
  const [muted, setMuted] = useState(true)
  const [voiceLang, setVoiceLang] = useState(language)
  const [editing, setEditing] = useState(false)
  const dialogRef = useRef(null)
  const editorRef = useRef(null)
  const wasOpenRef = useRef(false)

  const voice = useVoiceComplaint({ language: voiceLang, muted })
  const combined = combineTranscript(voice.finalTranscript, voice.interimTranscript)
  const hasText = Boolean(combined.trim())

  const isListening = voice.state === VOICE_STATES.LISTENING
  const isPaused = voice.state === VOICE_STATES.PAUSED
  const isProcessing = voice.state === VOICE_STATES.PROCESSING
  const isError = voice.state === VOICE_STATES.ERROR
  const isUnsupported = voice.state === VOICE_STATES.UNSUPPORTED

  // Sync voice language when modal opens.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setVoiceLang(language)
      setEditing(false)
    }
    if (!open && wasOpenRef.current) {
      voice.reset()
      setEditing(false)
    }
    wasOpenRef.current = open
  }, [open, language]) // eslint-disable-line react-hooks/exhaustive-deps

  // Close cleanly on Escape.
  useEffect(() => {
    if (!open) return undefined
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        voice.reset()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [open, onClose, voice])

  // Focus the dialog on open for keyboard users.
  useEffect(() => {
    if (open) {
      dialogRef.current?.focus()
    }
  }, [open])

  // Move focus into the editor when switching to manual edit mode.
  useEffect(() => {
    if (editing && !isListening) {
      editorRef.current?.focus()
    }
  }, [editing, isListening])

  if (!open) return null

  const handleLanguageChange = (code) => {
    if (code === voiceLang) return
    const wasListening = isListening
    if (wasListening) voice.pause()
    setVoiceLang(code)
    setLanguage(code)
  }

  const handlePrimaryOrb = () => {
    if (isUnsupported) return
    if (isListening) {
      voice.stop()
      voice.speak(t('voice.tts.stopped'))
      return
    }
    if (isPaused) {
      voice.resume()
      voice.speak(t('voice.tts.listening'))
      return
    }
    setEditing(false)
    voice.start()
    voice.speak(t('voice.tts.listening'))
  }

  const handleUse = () => {
    const clean = combined.trim()
    if (!clean) return
    voice.speak(t('voice.tts.added'))
    onUseTranscript(clean)
    voice.reset()
    onClose()
  }

  const handleClose = () => {
    voice.reset()
    onClose()
  }

  const stateLabelKey = {
    [VOICE_STATES.IDLE]: 'voice.state.idle',
    [VOICE_STATES.LISTENING]: 'voice.state.listening',
    [VOICE_STATES.PAUSED]: 'voice.state.paused',
    [VOICE_STATES.PROCESSING]: 'voice.state.processing',
    [VOICE_STATES.READY]: 'voice.state.ready',
    [VOICE_STATES.ERROR]: 'voice.state.error',
    [VOICE_STATES.UNSUPPORTED]: 'voice.state.unsupported',
  }[voice.state]

  const orbAriaLabel = isListening
    ? t('voice.stop')
    : isPaused
      ? t('voice.resume')
      : t('voice.start')

  return (
    <div
      className="voice-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <div
        ref={dialogRef}
        className={`voice-sheet voice-sheet--${voice.state}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="voice-dialog-title"
        aria-describedby="voice-dialog-privacy"
        tabIndex={-1}
      >
        {/* Header */}
        <header className="voice-sheet-head">
          <div>
            <h2 id="voice-dialog-title" className="voice-sheet-title">
              {t(titleKey)}
            </h2>
            <p className="voice-sheet-sub">{t('voice.subtitle')}</p>
          </div>
          <div className="voice-sheet-head-actions">
            {voice.ttsSupported && (
              <button
                type="button"
                className="voice-icon-btn"
                onClick={() => setMuted((prev) => !prev)}
                aria-pressed={!muted}
                aria-label={muted ? t('voice.tts.unmute') : t('voice.tts.mute')}
                title={muted ? t('voice.tts.unmute') : t('voice.tts.mute')}
              >
                {muted ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
              </button>
            )}
            <button
              type="button"
              className="voice-icon-btn"
              onClick={handleClose}
              aria-label={t('voice.close')}
              title={t('voice.close')}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Language selector */}
        <div className="voice-lang-row" role="group" aria-label={t('voice.langLabel')}>
          {LANGUAGE_OPTIONS.map((option) => (
            <button
              key={option.code}
              type="button"
              className={`voice-lang-pill ${voiceLang === option.code ? 'active' : ''}`}
              aria-pressed={voiceLang === option.code}
              onClick={() => handleLanguageChange(option.code)}
              disabled={isProcessing}
            >
              <span>{option.label}</span>
              <small>{option.locale}</small>
            </button>
          ))}
        </div>

        {/* Orb + animated waveform stage */}
        <div className="voice-stage">
          <button
            type="button"
            className={`voice-orb ${isListening ? 'is-listening' : ''} ${isPaused ? 'is-paused' : ''}`}
            onClick={handlePrimaryOrb}
            disabled={isUnsupported || isProcessing}
            aria-label={orbAriaLabel}
            aria-pressed={isListening}
          >
            <span className="voice-orb-ring" aria-hidden="true" />
            <span className="voice-orb-ring voice-orb-ring--outer" aria-hidden="true" />
            <span className="voice-orb-core" aria-hidden="true">
              {isProcessing ? (
                <Loader2 size={38} className="spin" />
              ) : isListening ? (
                <Square size={30} />
              ) : (
                <Mic size={38} />
              )}
            </span>
          </button>

          <div
            className={`voice-wave ${isListening ? 'is-active' : ''}`}
            aria-hidden="true"
          >
            {voice.levels.map((level, index) => (
              <span
                key={index}
                className="voice-wave-bar"
                style={{
                  '--level': level.toFixed(2),
                  '--delay': `${(index % 7) * 70}ms`,
                }}
              />
            ))}
          </div>

          <p className="voice-status" role="status" aria-live="polite">
            <span className={`voice-status-dot voice-status-dot--${voice.state}`} aria-hidden="true" />
            {t(stateLabelKey)}
          </p>
        </div>

        {/* Live transcript / editable text */}
        <div className="voice-transcript-card">
          <div className="voice-transcript-head">
            <label htmlFor="voice-transcript-editor">{t('voice.transcriptLabel')}</label>
            {!isListening && hasText && (
              <button
                type="button"
                className="voice-link-btn"
                onClick={() => setEditing((prev) => !prev)}
              >
                {editing ? t('voice.doneEditing') : t('voice.editTranscript')}
              </button>
            )}
          </div>

          {!isListening && (editing || voice.state === VOICE_STATES.READY || voice.state === VOICE_STATES.PAUSED || (isError && hasText)) ? (
            <textarea
              id="voice-transcript-editor"
              ref={editorRef}
              className="voice-transcript-editor"
              value={combined}
              rows={4}
              maxLength={4000}
              onChange={(event) => voice.setTranscript(event.target.value)}
              placeholder={t('voice.transcriptPlaceholder')}
            />
          ) : (
            <div className="voice-transcript-live" aria-live="polite">
              {hasText ? (
                <>
                  <span>{voice.finalTranscript}</span>
                  {voice.interimTranscript && (
                    <span className="voice-transcript-interim">
                      {voice.finalTranscript ? ' ' : ''}
                      {voice.interimTranscript}
                    </span>
                  )}
                </>
              ) : (
                <span className="voice-transcript-placeholder">
                  {t(isUnsupported ? 'voice.err.unsupported' : 'voice.transcriptPlaceholder')}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Errors / unsupported notice */}
        {(isError || isUnsupported) && voice.errorKey && (
          <div className="form-error voice-error" role="alert">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>{t(voice.errorKey)}</span>
          </div>
        )}
        {isUnsupported && !voice.errorKey && (
          <div className="form-error voice-error" role="alert">
            <TriangleAlert size={16} aria-hidden="true" />
            <span>{t('voice.err.unsupported')}</span>
          </div>
        )}

        {/* Controls */}
        <div className="voice-controls">
          {!isUnsupported && !isListening && !isPaused && !isError && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handlePrimaryOrb}
              disabled={isProcessing}
            >
              <Mic size={16} aria-hidden="true" /> {t('voice.start')}
            </button>
          )}

          {isListening && (
            <>
              <button type="button" className="btn btn-secondary" onClick={voice.pause}>
                <Pause size={16} aria-hidden="true" /> {t('voice.pause')}
              </button>
              <button type="button" className="btn btn-secondary" onClick={voice.stop}>
                <Square size={15} aria-hidden="true" /> {t('voice.stop')}
              </button>
            </>
          )}

          {isPaused && (
            <>
              <button type="button" className="btn btn-secondary" onClick={voice.resume}>
                <Play size={16} aria-hidden="true" /> {t('voice.resume')}
              </button>
              <button type="button" className="btn btn-secondary" onClick={voice.stop}>
                <Square size={15} aria-hidden="true" /> {t('voice.stop')}
              </button>
            </>
          )}

          {isError && voice.canRetry && (
            <button type="button" className="btn btn-secondary" onClick={voice.retry}>
              <RotateCcw size={16} aria-hidden="true" /> {t('voice.retry')}
            </button>
          )}

          {hasText && !isListening && (
            <button type="button" className="btn btn-secondary" onClick={voice.reset}>
              <Trash2 size={16} aria-hidden="true" /> {t('voice.clear')}
            </button>
          )}

          <button
            type="button"
            className="btn btn-primary voice-use-btn"
            onClick={handleUse}
            disabled={!hasText || isListening || isProcessing}
          >
            <Check size={16} aria-hidden="true" /> {t(actionLabelKey)}
          </button>
        </div>

        {/* Privacy notice */}
        <p id="voice-dialog-privacy" className="voice-privacy">
          {t('voice.privacy')}
        </p>
      </div>
    </div>
  )
}
