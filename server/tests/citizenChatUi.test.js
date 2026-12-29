import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// M3-T3 frontend guards: voice input, and the language-detection note.
//
// STATIC SOURCE ASSERTIONS, following duplicateDecisionsUi.test.js and
// officerUi.test.js - this repository has no frontend test runner and adding
// one would mean a new dependency. They cannot prove what React paints; they
// can prove the source is incapable of painting something misleading.
//
// The behaviour itself is enforced server-side and covered by
// languageDetector.test.js and chatRoutes.test.js, which assert that the
// reply language follows what a citizen wrote and that a selection is never
// overridden with English.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const chatbot = read(path.join('user', 'Chatbot.jsx'))
const css = read('index.css')
// Citizen-facing wording lives in the dictionaries; behaviour stays in the
// component. Wording is asserted against these.
const english = read(path.join('i18n', 'messages', 'en.js'))
const hindi = read(path.join('i18n', 'messages', 'hi.js'))
const marathi = read(path.join('i18n', 'messages', 'mr.js'))

describe('M3-T3 UI: the language note is shown only when it means something', () => {
  it('it renders ONLY when the selection was actually overridden', () => {
    // Detection runs on every message. Announcing it every time is noise;
    // the one thing a citizen needs told is when the reply did not follow
    // the button they pressed.
    assert.match(chatbot, /message\.languageDetection\?\.overrodeSelection && \(/)
    assert.ok(
      !/languageDetection\?\.detected &&/.test(chatbot),
      'it must not key on detection alone',
    )
  })

  it('the note is written in the language that was DETECTED', () => {
    for (const [name, source] of [['en', english], ['hi', hindi], ['mr', marathi]]) {
      assert.match(source, new RegExp(`'chat\\.langNote\\.${name}':`), `${name} must have a note`)
    }
    // The Hindi and Marathi notes must really be in Devanagari, not English
    // text with a language key - that would be the bug this test exists for.
    for (const [name, source] of [['hi', hindi], ['mr', marathi]]) {
      const line = source.split('\n').find((row) => row.includes(`'chat.langNote.${name}'`)) ?? ''
      const devanagari = (line.match(/[ऀ-ॿ]/g) ?? []).length
      assert.ok(devanagari > 30, `${name}: expected Devanagari text, found ${devanagari} characters`)
    }
  })

  it('it is keyed on the detected language, with a fallback', () => {
    assert.match(chatbot, /isKnownKey\(`chat\.langNote\.\$\{detected\}`\)/)
    assert.match(chatbot, /t\('chat\.langNote\.fallback'\)/)
    assert.match(chatbot, /noteFor\(message\.languageDetection\.detected\)/)
  })

  it('THE SELECTOR IS MOVED TO MATCH, so the control cannot disagree with the reply', () => {
    // Leaving the toggle on its old value would show a citizen a control that
    // contradicts what they just received, and their next message would be
    // sent with the stale selection again.
    assert.match(
      chatbot,
      /response\.languageDetection\?\.overrodeSelection && response\.language[\s\S]{0,60}setLanguage\(response\.language\)/,
    )
  })

  it('the note has a style, and it is quiet rather than a banner', () => {
    assert.match(css, /\.chat-language-note \{/)
    const rule = css.slice(css.indexOf('.chat-language-note {'), css.indexOf('}', css.indexOf('.chat-language-note {')))
    assert.match(rule, /font-size: 12px/)
    assert.match(rule, /color: var\(--muted\)/)
  })
})

describe('M3-T3 UI: voice input', () => {
  it('is rendered only where the browser really provides it', () => {
    assert.match(chatbot, /window\.SpeechRecognition \|\| window\.webkitSpeechRecognition/)
    assert.match(chatbot, /\{voiceSupported && \(/)
  })

  it('DICTATES INTO THE BOX AND NEVER SUBMITS', () => {
    // Speech recognition mishears. A complaint filed from a misheard sentence
    // is worse than one typed slowly, so the confirm-before-submit rule holds.
    assert.match(chatbot, /setInput\(\(current\) =>/)
    const handler = chatbot.slice(chatbot.indexOf('recognition.onresult'), chatbot.indexOf('recognition.onerror'))
    assert.ok(!handler.includes('sendMessage'), 'dictation must not send')
    assert.ok(!handler.includes('submit'), 'dictation must not submit')
  })

  it('appends rather than replacing what was already typed', () => {
    assert.match(chatbot, /current \? `\$\{current\} \$\{transcript\}` : transcript/)
  })

  it('tells the recogniser which language to expect', () => {
    // A recogniser told to expect English turns Marathi into plausible
    // nonsense, which is harder to notice than no result at all.
    assert.match(chatbot, /RECOGNITION_LOCALE/)
    assert.match(chatbot, /en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN'/)
    assert.match(chatbot, /recognition\.lang = RECOGNITION_LOCALE\[language\]/)
  })

  it('never leaves the microphone running when the page is left', () => {
    assert.match(chatbot, /recognitionRef\.current\?\.abort\(\)/)
  })

  it('a blocked microphone is explained, not swallowed', () => {
    assert.match(chatbot, /'not-allowed'/)
    assert.match(chatbot, /t\('chat\.voice\.blocked'\)/)
    assert.match(english, /You can still type your complaint/)
  })
})

describe('INFO-B2: the citizen is not told the conversation goes to n8n', () => {
  // SEEN IN A BROWSER. The assistant sidebar told citizens "The portal forwards
  // conversations to the configured n8n / AI-agent workflow", which stopped
  // being true when intake moved in-process. No webhook is configured, nothing
  // is forwarded, and a judge reading the page was told otherwise.
  //
  // Static source assertions, like every other UI test here - this repository
  // has no frontend test runner. They prove the source CANNOT render the stale
  // claim; they do not prove what React paints.
  const assistant = read(path.join('user', 'UserAssistant.jsx'))

  const CITIZEN_FACING = [
    ['UserAssistant.jsx', assistant],
    ['Chatbot.jsx', chatbot],
  ]

  it('THE FORWARDING CLAIM IS GONE FROM EVERY CITIZEN-FACING STRING', () => {
    for (const [name, source] of CITIZEN_FACING) {
      // Only rendered text matters: the API client still carries an accurate
      // comment about the optional bridge, and that is not shown to anyone.
      const rendered = source.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')
      assert.ok(
        !/forwards conversations to the/i.test(rendered),
        `${name} still claims conversations are forwarded`,
      )
      assert.ok(!/Powered by your AI workflow/i.test(rendered), `${name} still credits a workflow`)
      assert.ok(!/Sending to the AI workflow/i.test(rendered), `${name} still says it is sending`)
      assert.ok(!/AI workflow integration/i.test(rendered), `${name} still advertises integration`)
    }
  })

  it('and the replacement does not overclaim', () => {
    // The opposite failure would be just as bad: promising a model that may
    // not be connected, or a trained one that does not exist anywhere here.
    for (const text of [assistant, chatbot, english]) {
      assert.ok(!/trained model/i.test(text))
      assert.ok(!/machine learning/i.test(text))
      assert.ok(!/\bGPT\b/i.test(text))
    }
    assert.match(english, /never invents an answer/i)
    assert.match(chatbot, /t\('chat\.honesty'\)/)
  })

  it('the honesty is kept; the developer wording is not', () => {
    // "no AI model connected" was true and was jargon, and the panel under it
    // told a citizen to edit server/.env. Honesty now sits where it matters:
    // each reply says "AI assistant" only when a model actually wrote it, and
    // a line under the message box says what the assistant does not do.
    // Comments explain what was removed and may name it; only code and
    // dictionary text reach a citizen.
    const shown = (chatbot + english)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    assert.ok(!/no AI model connected/i.test(shown))
    assert.ok(!/CHATBOT_WEBHOOK_URL|server\/\.env|restart the API|n8n/i.test(shown))
  })

  it('and the optional webhook is still documented for operators', () => {
    // Removing the stale citizen-facing claim must not delete the real,
    // supported configuration option from the README.
    const readme = fs.readFileSync(path.resolve(here, '..', '..', 'README.md'), 'utf8')
    assert.match(readme, /CHATBOT_WEBHOOK_URL/)
  })
})
