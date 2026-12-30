import { useCallback, useEffect, useRef, useState } from 'react'
import {
  appendTranscript,
  createIdleLevels,
  getSpeechRecognitionConstructor,
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  localeForLanguage,
  mapRecognitionError,
  pickTtsVoice,
  VOICE_STATES,
  WAVEFORM_BAR_COUNT,
} from './voiceLogic.js'

// ---------------------------------------------------------------------------
// React hook for multilingual browser speech-to-text, live audio-level
// waveform bars, and optional text-to-speech responses.
//
// PRIVACY:
//   * No audio is recorded, saved, or uploaded by Samadhan.
//   * MediaStream tracks opened for the live waveform meter are stopped as
//     soon as listening pauses, stops, or the component unmounts.
//   * Transcript text stays in React state until the citizen explicitly
//     chooses to use it in the complaint form or chat box.
// ---------------------------------------------------------------------------

export function useVoiceComplaint({
  language = 'en',
  muted = false,
  autoStopOnPause = false,
  silenceMs = 1400,
} = {}) {
  const supported = isSpeechRecognitionSupported()
  const ttsSupported = isSpeechSynthesisSupported()

  const [state, setState] = useState(
    supported ? VOICE_STATES.IDLE : VOICE_STATES.UNSUPPORTED,
  )
  const [finalTranscript, setFinalTranscript] = useState('')
  const [interimTranscript, setInterimTranscript] = useState('')
  const [errorKey, setErrorKey] = useState(null)
  const [canRetry, setCanRetry] = useState(true)
  const [levels, setLevels] = useState(() => createIdleLevels(WAVEFORM_BAR_COUNT))
  const [speaking, setSpeaking] = useState(false)

  const recognitionRef = useRef(null)
  const intentRef = useRef('idle') // 'idle' | 'listening' | 'paused' | 'stopping'
  const finalRef = useRef('')
  const interimRef = useRef('')
  const processingTimerRef = useRef(null)
  const silenceTimerRef = useRef(null)

  // Live waveform refs (AudioContext + AnalyserNode over ephemeral mic stream)
  const audioCtxRef = useRef(null)
  const streamRef = useRef(null)
  const rafRef = useRef(null)

  const clearProcessingTimer = useCallback(() => {
    if (processingTimerRef.current !== null) {
      window.clearTimeout(processingTimerRef.current)
      processingTimerRef.current = null
    }
  }, [])

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
  }, [])

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop()
        } catch {
          // Track already stopped.
        }
      }
      streamRef.current = null
    }
    if (audioCtxRef.current) {
      try {
        audioCtxRef.current.close()
      } catch {
        // Context already closed.
      }
      audioCtxRef.current = null
    }
    setLevels(createIdleLevels(WAVEFORM_BAR_COUNT))
  }, [])

  const startMeter = useCallback(() => {
    // Avoid calling getUserMedia({ audio: true }) concurrently with
    // SpeechRecognition on the same microphone: on several browsers and
    // Windows audio drivers that contention triggers `network` or
    // `audio-capture` errors and shows a duplicate permission prompt.
    // Instead, animate the waveform bars smoothly while listening.
    let phase = 0
    const tick = () => {
      if (intentRef.current !== 'listening') return
      phase += 0.14
      const next = Array.from({ length: WAVEFORM_BAR_COUNT }, (_, idx) => {
        const wave = Math.sin(phase + idx * 0.55) * 0.5 + 0.5
        const envelope = Math.sin((idx / (WAVEFORM_BAR_COUNT - 1)) * Math.PI)
        return Math.max(0.16, Math.min(0.95, 0.2 + wave * envelope * 0.72))
      })
      setLevels(next)
      rafRef.current = window.requestAnimationFrame(tick)
    }
    rafRef.current = window.requestAnimationFrame(tick)
  }, [])

  const stopSpeaking = useCallback(() => {
    if (!ttsSupported) return
    try {
      window.speechSynthesis.cancel()
    } catch {
      // Nothing playing.
    }
    setSpeaking(false)
  }, [ttsSupported])

  const speak = useCallback(
    (text) => {
      if (!ttsSupported || muted) return
      const clean = String(text ?? '').trim()
      if (!clean) return
      try {
        window.speechSynthesis.cancel()
        const utterance = new window.SpeechSynthesisUtterance(clean)
        const locale = localeForLanguage(language)
        utterance.lang = locale
        const voice = pickTtsVoice(window.speechSynthesis.getVoices(), locale)
        if (voice) utterance.voice = voice
        utterance.onstart = () => setSpeaking(true)
        utterance.onend = () => setSpeaking(false)
        utterance.onerror = () => setSpeaking(false)
        window.speechSynthesis.speak(utterance)
      } catch {
        setSpeaking(false)
      }
    },
    [language, muted, ttsSupported],
  )

  const abortRecognition = useCallback(() => {
    const rec = recognitionRef.current
    recognitionRef.current = null
    if (!rec) return
    try {
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      rec.abort()
    } catch {
      // Already stopped.
    }
  }, [])

  const setTranscript = useCallback((value) => {
    const text = String(value ?? '')
    finalRef.current = text
    interimRef.current = ''
    setFinalTranscript(text)
    setInterimTranscript('')
    setState((current) =>
      current === VOICE_STATES.ERROR || current === VOICE_STATES.IDLE
        ? text.trim()
          ? VOICE_STATES.READY
          : VOICE_STATES.IDLE
        : current,
    )
  }, [])

  const start = useCallback(() => {
    const Ctor = getSpeechRecognitionConstructor()
    if (!Ctor) {
      setState(VOICE_STATES.UNSUPPORTED)
      setErrorKey('voice.err.unsupported')
      setCanRetry(false)
      return
    }

    stopSpeaking()
    clearProcessingTimer()
    clearSilenceTimer()
    abortRecognition()
    stopMeter()

    setErrorKey(null)
    setCanRetry(true)
    interimRef.current = ''
    setInterimTranscript('')

    try {
      const recognition = new Ctor()
      recognition.lang = localeForLanguage(language)
      recognition.continuous = true
      recognition.interimResults = true
      recognition.maxAlternatives = 1

      // Base text preserved across start/pause/resume cycles.
      let sessionFinal = finalRef.current

      recognition.onresult = (event) => {
        let addedFinal = ''
        let currentInterim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i]
          const text = result?.[0]?.transcript ?? ''
          if (!text) continue
          if (result.isFinal) addedFinal = appendTranscript(addedFinal, text)
          else currentInterim = appendTranscript(currentInterim, text)
        }
        if (addedFinal) {
          sessionFinal = appendTranscript(sessionFinal, addedFinal)
          finalRef.current = sessionFinal
          setFinalTranscript(sessionFinal)
        }
        interimRef.current = currentInterim
        setInterimTranscript(currentInterim)

        // Automatic end-of-speech detection for hands-free conversation.
        if (autoStopOnPause && (sessionFinal.trim() || currentInterim.trim())) {
          clearSilenceTimer()
          silenceTimerRef.current = window.setTimeout(() => {
            if (intentRef.current !== 'listening') return
            intentRef.current = 'stopping'
            stopMeter()
            try {
              recognitionRef.current?.stop()
            } catch {
              intentRef.current = 'idle'
              setState(finalRef.current.trim() ? VOICE_STATES.READY : VOICE_STATES.IDLE)
            }
          }, silenceMs)
        }
      }

      recognition.onerror = (event) => {
        const mapped = mapRecognitionError(event?.error)
        if (!mapped.key) return
        clearSilenceTimer()
        intentRef.current = 'idle'
        stopMeter()
        setErrorKey(mapped.key)
        setCanRetry(mapped.canRetry)
        setState(VOICE_STATES.ERROR)
      }

      recognition.onend = () => {
        clearSilenceTimer()
        stopMeter()
        // Flush any remaining interim text when the user pauses or stops.
        if (interimRef.current.trim()) {
          finalRef.current = appendTranscript(finalRef.current, interimRef.current)
          setFinalTranscript(finalRef.current)
          interimRef.current = ''
          setInterimTranscript('')
        }
        recognitionRef.current = null

        const intent = intentRef.current
        if (intent === 'paused') {
          setState(VOICE_STATES.PAUSED)
          return
        }
        if (intent === 'stopping') {
          intentRef.current = 'idle'
          setState(VOICE_STATES.PROCESSING)
          processingTimerRef.current = window.setTimeout(() => {
            setState(finalRef.current.trim() ? VOICE_STATES.READY : VOICE_STATES.IDLE)
          }, 260)
          return
        }
        if (intent === 'listening') {
          intentRef.current = 'idle'
          setState(finalRef.current.trim() ? VOICE_STATES.READY : VOICE_STATES.IDLE)
        }
      }

      recognitionRef.current = recognition
      intentRef.current = 'listening'
      setState(VOICE_STATES.LISTENING)
      recognition.start()
      startMeter()
    } catch {
      intentRef.current = 'idle'
      stopMeter()
      setErrorKey('voice.err.failed')
      setCanRetry(true)
      setState(VOICE_STATES.ERROR)
    }
  }, [
    abortRecognition,
    autoStopOnPause,
    clearProcessingTimer,
    clearSilenceTimer,
    language,
    silenceMs,
    startMeter,
    stopMeter,
    stopSpeaking,
  ])

  const pause = useCallback(() => {
    if (state !== VOICE_STATES.LISTENING) return
    clearSilenceTimer()
    intentRef.current = 'paused'
    try {
      recognitionRef.current?.stop()
    } catch {
      stopMeter()
      setState(VOICE_STATES.PAUSED)
    }
  }, [state, stopMeter])

  const resume = useCallback(() => {
    if (state !== VOICE_STATES.PAUSED && state !== VOICE_STATES.READY) return
    start()
  }, [start, state])

  const stop = useCallback(() => {
    if (state !== VOICE_STATES.LISTENING && state !== VOICE_STATES.PAUSED) return
    clearSilenceTimer()
    intentRef.current = 'stopping'
    stopMeter()
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop()
      } catch {
        intentRef.current = 'idle'
        setState(finalRef.current.trim() ? VOICE_STATES.READY : VOICE_STATES.IDLE)
      }
    } else {
      intentRef.current = 'idle'
      setState(finalRef.current.trim() ? VOICE_STATES.READY : VOICE_STATES.IDLE)
    }
  }, [state, stopMeter])

  const reset = useCallback(() => {
    intentRef.current = 'idle'
    clearProcessingTimer()
    clearSilenceTimer()
    abortRecognition()
    stopMeter()
    stopSpeaking()
    finalRef.current = ''
    interimRef.current = ''
    setFinalTranscript('')
    setInterimTranscript('')
    setErrorKey(null)
    setCanRetry(true)
    setState(supported ? VOICE_STATES.IDLE : VOICE_STATES.UNSUPPORTED)
  }, [abortRecognition, clearProcessingTimer, stopMeter, stopSpeaking, supported])

  const retry = useCallback(() => {
    setErrorKey(null)
    start()
  }, [start])

  // Stop speech when user mutes.
  useEffect(() => {
    if (!muted || !ttsSupported) return
    try {
      window.speechSynthesis.cancel()
    } catch {
      // Nothing playing.
    }
  }, [muted, ttsSupported])

  // Always release the microphone and audio resources on unmount.
  useEffect(
    () => () => {
      intentRef.current = 'idle'
      clearProcessingTimer()
      clearSilenceTimer()
      abortRecognition()
      stopMeter()
      stopSpeaking()
    },
    [abortRecognition, clearProcessingTimer, clearSilenceTimer, stopMeter, stopSpeaking],
  )

  return {
    supported,
    ttsSupported,
    state,
    finalTranscript,
    interimTranscript,
    errorKey,
    canRetry,
    levels,
    speaking,
    start,
    pause,
    resume,
    stop,
    retry,
    reset,
    setTranscript,
    speak,
    stopSpeaking,
  }
}
