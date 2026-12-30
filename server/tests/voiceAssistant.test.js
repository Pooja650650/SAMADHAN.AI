import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const load = (relative) => import(pathToFileURL(path.join(frontend, relative)).href)
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const cmd = await load(path.join('user', 'voiceCommandLogic.js'))
const { VOICE_INTENTS } = cmd

describe('voiceCommandLogic: multilingual navigation and control', () => {
  it('recognises English, Hindi and Marathi navigation commands', () => {
    assert.equal(cmd.parseVoiceCommand('register a complaint').intent, VOICE_INTENTS.NAV_NEW_COMPLAINT)
    assert.equal(cmd.parseVoiceCommand('नई शिकायत दर्ज करनी है').intent, VOICE_INTENTS.NAV_NEW_COMPLAINT)
    assert.equal(cmd.parseVoiceCommand('नवीन तक्रार नोंदवायची आहे').intent, VOICE_INTENTS.NAV_NEW_COMPLAINT)

    assert.equal(cmd.parseVoiceCommand('my complaints').intent, VOICE_INTENTS.NAV_COMPLAINTS)
    assert.equal(cmd.parseVoiceCommand('मेरी शिकायतें दिखाओ').intent, VOICE_INTENTS.NAV_COMPLAINTS)
    assert.equal(cmd.parseVoiceCommand('माझ्या तक्रारी दाखवा').intent, VOICE_INTENTS.NAV_COMPLAINTS)

    assert.equal(cmd.parseVoiceCommand('open notifications').intent, VOICE_INTENTS.NAV_NOTIFICATIONS)
    assert.equal(cmd.parseVoiceCommand('open profile').intent, VOICE_INTENTS.NAV_PROFILE)
    assert.equal(cmd.parseVoiceCommand('go home').intent, VOICE_INTENTS.NAV_HOME)
    assert.equal(cmd.parseVoiceCommand('help').intent, VOICE_INTENTS.HELP)
    assert.equal(cmd.parseVoiceCommand('मदत').intent, VOICE_INTENTS.HELP)
    assert.equal(cmd.parseVoiceCommand('repeat').intent, VOICE_INTENTS.REPEAT)
    assert.equal(cmd.parseVoiceCommand('stop speaking').intent, VOICE_INTENTS.STOP)
    assert.equal(cmd.parseVoiceCommand('cancel').intent, VOICE_INTENTS.CANCEL)
    assert.equal(cmd.parseVoiceCommand('open form').intent, VOICE_INTENTS.OPEN_FORM)
  })

  it('extracts spoken ticket IDs and routes to status lookup', () => {
    assert.equal(cmd.extractTicketId('check GRV 2026 1048 please'), 'GRV-2026-1048')
    assert.equal(cmd.extractTicketId('grv-2026-0099'), 'GRV-2026-0099')
    assert.equal(cmd.extractTicketId('no ticket here'), null)

    assert.deepEqual(cmd.parseVoiceCommand('status of GRV 2026 1048'), {
      intent: VOICE_INTENTS.CHECK_STATUS,
      ticketId: 'GRV-2026-1048',
    })
    assert.equal(cmd.parseVoiceCommand('तक्रारीची स्थिती सांगा').intent, VOICE_INTENTS.CHECK_STATUS)
    assert.equal(cmd.parseVoiceCommand('शिकायत की स्थिति क्या है').intent, VOICE_INTENTS.CHECK_STATUS)
  })

  it('detects explicit language switches', () => {
    assert.deepEqual(cmd.parseVoiceCommand('speak marathi'), {
      intent: VOICE_INTENTS.SWITCH_LANG,
      language: 'mr',
    })
    assert.deepEqual(cmd.parseVoiceCommand('हिंदी में बोलो'), {
      intent: VOICE_INTENTS.SWITCH_LANG,
      language: 'hi',
    })
    assert.deepEqual(cmd.parseVoiceCommand('switch to english'), {
      intent: VOICE_INTENTS.SWITCH_LANG,
      language: 'en',
    })
  })
})

describe('voiceCommandLogic: strict verbal confirmation safety', () => {
  it('accepts clear yes responses in English, Hindi and Marathi', () => {
    assert.equal(cmd.isAffirmative('yes'), true)
    assert.equal(cmd.isAffirmative('Yes, confirm'), true)
    assert.equal(cmd.isAffirmative('हाँ'), true)
    assert.equal(cmd.isAffirmative('होय'), true)
    assert.equal(cmd.isAffirmative('होय नोंदवा'), true)
  })

  it('rejects ambiguous, mixed, or negative utterances', () => {
    assert.equal(cmd.isAffirmative('no'), false)
    assert.equal(cmd.isAffirmative('yes wait no'), false)
    assert.equal(cmd.isAffirmative('maybe later'), false)
    assert.equal(cmd.isAffirmative('water has been off since morning'), false)
    assert.equal(cmd.isAffirmative('नाही'), false)
    assert.equal(cmd.isAffirmative('नहीं'), false)
    assert.equal(cmd.isNegative('no change it'), true)
    assert.equal(cmd.isNegative('रद्द करा'), true)
  })

  it('formats complaint status speech clearly', () => {
    const t = (key, vars = {}) => {
      if (key === 'va.status.item') return `Ticket ${vars.id}, ${vars.title}, is ${vars.status}.`
      if (key === 'va.status.escalated') return 'escalated'
      if (key === 'va.status.none') return 'No complaints.'
      return key
    }
    assert.equal(cmd.formatStatusSpeech(null, t), 'No complaints.')
    assert.equal(
      cmd.formatStatusSpeech({ id: 'GRV-2026-1001', title: 'Water leak', status: 'open', escalated: true }, t),
      'Ticket GRV-2026-1001, Water leak, is escalated.',
    )
  })
})

describe('VoiceAssistantOverlay integration & accessibility guards', () => {
  const overlay = read(path.join('user', 'VoiceAssistantOverlay.jsx'))
  const layout = read(path.join('user', 'UserLayout.jsx'))

  it('mounts globally inside UserLayout with Alt+V shortcut', () => {
    assert.match(layout, /VoiceAssistantOverlay/)
    assert.match(layout, /className="va-fab"/)
    assert.match(layout, /event\.altKey/)
  })

  it('requires explicit confirmation before calling createMyGrievance', () => {
    assert.match(overlay, /if \(flowStep === 'confirm_submit'\)/)
    assert.match(overlay, /isAffirmative\(text\)/)
    assert.match(overlay, /isNegative\(text\)/)
    assert.match(overlay, /api\.createMyGrievance/)
    assert.match(overlay, /role="dialog"/)
    assert.match(overlay, /aria-modal="true"/)
    assert.match(overlay, /aria-live="polite"/)
  })
})
