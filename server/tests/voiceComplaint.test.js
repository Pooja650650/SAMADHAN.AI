import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const load = (relative) => import(pathToFileURL(path.join(frontend, relative)).href)
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const voice = await load(path.join('user', 'voiceLogic.js'))

describe('voiceLogic: multilingual locales and support checks', () => {
  it('maps English, Hindi and Marathi to Indian BCP-47 locales', () => {
    assert.equal(voice.localeForLanguage('en'), 'en-IN')
    assert.equal(voice.localeForLanguage('hi'), 'hi-IN')
    assert.equal(voice.localeForLanguage('mr'), 'mr-IN')
    assert.equal(voice.localeForLanguage('unknown'), 'en-IN')
  })

  it('detects SpeechRecognition and webkitSpeechRecognition safely', () => {
    function FakeRecognition() {}
    assert.equal(voice.isSpeechRecognitionSupported(undefined), false)
    assert.equal(voice.isSpeechRecognitionSupported({}), false)
    assert.equal(voice.isSpeechRecognitionSupported({ SpeechRecognition: FakeRecognition }), true)
    assert.equal(voice.isSpeechRecognitionSupported({ webkitSpeechRecognition: FakeRecognition }), true)
    assert.equal(voice.getSpeechRecognitionConstructor({ SpeechRecognition: FakeRecognition }), FakeRecognition)
  })

  it('detects speechSynthesis support safely', () => {
    function FakeUtterance() {}
    assert.equal(voice.isSpeechSynthesisSupported(undefined), false)
    assert.equal(voice.isSpeechSynthesisSupported({ speechSynthesis: {} }), false)
    assert.equal(
      voice.isSpeechSynthesisSupported({ speechSynthesis: {}, SpeechSynthesisUtterance: FakeUtterance }),
      true,
    )
  })
})

describe('voiceLogic: error mapping and transcript helpers', () => {
  it('maps browser recognition error codes to localised keys', () => {
    assert.deepEqual(voice.mapRecognitionError('not-allowed'), {
      key: 'voice.err.blocked',
      fatal: true,
      canRetry: false,
    })
    assert.deepEqual(voice.mapRecognitionError('service-not-allowed'), {
      key: 'voice.err.blocked',
      fatal: true,
      canRetry: false,
    })
    assert.equal(voice.mapRecognitionError('audio-capture').key, 'voice.err.noMic')
    assert.equal(voice.mapRecognitionError('no-speech').key, 'voice.err.noSpeech')
    assert.equal(voice.mapRecognitionError('network').key, 'voice.err.network')
    assert.equal(voice.mapRecognitionError('language-not-supported').key, 'voice.err.language')
    assert.equal(voice.mapRecognitionError('aborted').key, null)
    assert.equal(voice.mapRecognitionError('something-else').key, 'voice.err.failed')
  })

  it('appends and combines transcripts without duplicate spaces', () => {
    assert.equal(voice.appendTranscript('', 'No water'), 'No water')
    assert.equal(voice.appendTranscript('No water  ', '  in Ward 5'), 'No water in Ward 5')
    assert.equal(voice.appendTranscript('पाणी नाही', ''), 'पाणी नाही')
    assert.equal(voice.combineTranscript('तीन दिन से', 'पानी बंद'), 'तीन दिन से पानी बंद')
  })

  it('picks the best matching TTS voice for Marathi, Hindi and English', () => {
    const voices = [
      { name: 'English US', lang: 'en-US' },
      { name: 'Hindi India', lang: 'hi-IN' },
      { name: 'Marathi India', lang: 'mr-IN' },
    ]
    assert.equal(voice.pickTtsVoice(voices, 'mr-IN')?.name, 'Marathi India')
    assert.equal(voice.pickTtsVoice(voices, 'hi-IN')?.name, 'Hindi India')
    assert.equal(voice.pickTtsVoice(voices, 'en-IN')?.name, 'English US')
    assert.equal(voice.pickTtsVoice(voices, 'ta-IN'), null)
    assert.equal(voice.pickTtsVoice([], 'en-IN'), null)
  })
})

describe('voice complaint integration & privacy guards', () => {
  const hook = read(path.join('user', 'useVoiceComplaint.js'))
  const modal = read(path.join('user', 'VoiceComplaintModal.jsx'))
  const form = read(path.join('user', 'UserNewComplaint.jsx'))

  it('does not record or upload raw audio', () => {
    assert.ok(!/MediaRecorder/.test(hook), 'must not record raw audio with MediaRecorder')
    assert.ok(!/fetch\(/.test(hook), 'voice hook must not upload audio')
    assert.ok(!/localStorage/.test(hook), 'voice hook must not persist audio/transcripts')
    assert.match(hook, /track\.stop\(\)/, 'ephemeral mic stream tracks must be stopped')
  })

  it('never auto-submits the complaint from the voice dialog', () => {
    assert.ok(!/createMyGrievance/.test(modal), 'voice dialog must not call submission API')
    assert.ok(!/api\./.test(modal), 'voice dialog must not make API calls directly')
    assert.match(form, /VoiceComplaintModal/, 'complaint form must integrate VoiceComplaintModal')
    assert.match(form, /appendTranscript\(current\.description, transcript\)/)
  })

  it('provides accessible dialog, live status and language options', () => {
    assert.match(modal, /role="dialog"/)
    assert.match(modal, /aria-modal="true"/)
    assert.match(modal, /aria-live="polite"/)
    assert.match(modal, /VOICE_LOCALES\.mr/)
    assert.match(modal, /VOICE_LOCALES\.hi/)
    assert.match(modal, /VOICE_LOCALES\.en/)
    assert.match(modal, /voice\.privacy/)
  })
})
