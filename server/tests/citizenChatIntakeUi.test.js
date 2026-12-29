import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The citizen chat screen after the architecture change.
//
// WHAT THESE ASSERT. The screen's half of a conversation whose structured
// decisions now live on the server: it has to send the draft back each turn,
// show one while it is still being built, never file anything without an
// explicit yes, and never describe a written reply as something a model wrote.
//
// Static source assertions. They cannot show what React paints; the server
// side of the same behaviour is exercised over HTTP in citizenIntake.test.js,
// which is where the guarantees actually live.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const chatbot = fs.readFileSync(path.join(frontend, 'user', 'Chatbot.jsx'), 'utf8')
// Every citizen-facing sentence now lives in the English dictionary and is
// looked up by key, so wording is asserted against it and behaviour against the
// component.
const english = fs.readFileSync(path.join(frontend, 'i18n', 'messages', 'en.js'), 'utf8')

describe('citizen chat: the draft travels with the conversation', () => {
  it('IT IS SENT BACK ON EVERY MESSAGE', () => {
    // The conversation is stateless on the server, so a draft that is not
    // echoed is a draft that restarts from nothing every turn.
    const send = chatbot.slice(chatbot.indexOf('api.sendChatMessage({'))
    assert.match(send.slice(0, 600), /\n\s*draft,/)
  })

  it('AND THE SERVER’S DRAFT REPLACES THE LOCAL ONE', () => {
    // It used to be adopted only when readyToSubmit was already true, so a
    // half-finished complaint was never shown and never sent back - the
    // conversation could not build one up at all.
    assert.match(chatbot, /setDraft\(response\.draft \?\? null\)/)
    assert.ok(
      !/if \(response\.draft && response\.readyToSubmit\)/.test(chatbot),
      'the draft must not be gated on readiness',
    )
  })

  it('an in-progress draft is shown, labelled as unfinished', () => {
    assert.match(chatbot, /missingFields\.length > 0 \? t\('chat\.draft\.preparing'\) : t\('chat\.draft\.confirm'\)/)
    assert.match(english, /'chat\.draft\.preparing': 'Your complaint — still being prepared'/)
    assert.match(english, /'chat\.draft\.confirm': 'Your complaint — please check it'/)
  })
})

describe('citizen chat: nothing is filed without an explicit yes', () => {
  it('a typed confirmation files only when the SERVER confirmed it', () => {
    // Three conditions, all decided server-side: the draft is complete, it was
    // shown on a previous turn, and this message is a whole-message yes.
    assert.match(chatbot, /response\.confirmed && response\.readyToSubmit && response\.draft/)
  })

  it('filing goes through the ordinary authenticated create route', () => {
    // The chat endpoint writes nothing. This is the only call that files.
    assert.match(chatbot, /api\.createMyGrievance\(\{/)
    const calls = (chatbot.match(/api\.createMyGrievance/g) ?? []).length
    assert.equal(calls, 1, 'exactly one submission path')
  })

  it('THE CONFIRM BUTTON IS DISABLED WHILE ANYTHING IS MISSING', () => {
    // A button that files an incomplete complaint and is then refused is worse
    // than one that waits.
    assert.match(chatbot, /disabled=\{submitting \|\| missingFields\.length > 0\}/)
  })

  it('A DEPARTMENT IS NEVER GUESSED AT SUBMISSION TIME', () => {
    // This used to fall back to 'Infrastructure' when the category was still
    // unknown, which quietly filed complaints against a department nobody had
    // chosen.
    assert.ok(
      !/category: candidate\.category \?\? '/.test(chatbot),
      'no default category may be substituted',
    )
    assert.match(chatbot, /if \(!candidate\.category\)/)
    assert.match(chatbot, /category: candidate\.category,/)
  })
})

describe('citizen chat: a ticket card belongs to the reply that carried it', () => {
  it('THE CARD IS CLEARED WHENEVER A REPLY ARRIVES WITHOUT A TICKET', () => {
    // It used to be cleared only when a reply had intent 'status' and no
    // ticket. Every intake reply has intent 'draft', so a card from an earlier
    // lookup stayed on screen indefinitely - beside an unrelated half-finished
    // complaint, where a real ticket number reads very much like one the
    // portal has just issued for it.
    assert.match(chatbot, /setStatusTicket\(response\.ticket \?\? null\)/)
    assert.ok(
      !/else if \(response\.intent === 'status'\)/.test(chatbot),
      'the stale-card branch must be gone',
    )
  })
})

describe('citizen chat: it says who wrote each reply', () => {
  it('"AI assistant" is reserved for turns a model generated', () => {
    // The guided intake replies are written sentences chosen by the server.
    // Labelling those as AI output would be a claim about this product that is
    // not true.
    assert.match(chatbot, /'in-process-model': 'chat\.source\.ai'/)
    assert.match(chatbot, /'assistant-intake': 'chat\.source\.assistant'/)
    assert.match(chatbot, /'assistant-guidance': 'chat\.source\.assistant'/)
    assert.match(english, /'chat\.source\.ai': 'AI assistant'/)
    assert.match(english, /'chat\.source\.assistant': 'Samadhan assistant'/)
    // The written, rule-based replies must never carry the AI label.
    assert.ok(!/'assistant-intake': 'chat\.source\.ai'/.test(chatbot))
    assert.ok(!/'assistant-guidance': 'chat\.source\.ai'/.test(chatbot))
  })

  it('there is no status badge, and nothing developer-facing', () => {
    // It used to read "no AI model connected" and tell the citizen to edit
    // server/.env; later it showed an "Assistant ready" line. Nothing measures
    // a service being "ready" or "online", so no badge claims it. The only
    // statement left is the plain sentence shown when the assistant cannot
    // take a message.
    assert.ok(!/chat\.ready|chat\.checking|live-dot|chat-conn/.test(chatbot + english))
    assert.match(chatbot, /configured === false/)
    // Comments explain what was removed and may name it; only code and
    // dictionary text reach a citizen.
    const shown = (chatbot + english)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    assert.ok(!/no AI model connected/i.test(shown))
    assert.ok(!/CHATBOT_WEBHOOK_URL|server\/\.env|restart the API/i.test(shown))
  })

  it('a cut-short answer is marked as cut short', () => {
    assert.match(chatbot, /truncated: response\.truncated/)
    assert.match(english, /This answer was cut short/)
  })
})

describe('citizen chat: only what is worth sending is sent as context', () => {
  it('the language-switch banner is not treated as conversation', () => {
    // It is a banner rather than something anyone said, and it cost a few
    // hundred tokens of prompt evaluation on every message.
    const history = chatbot.slice(chatbot.indexOf('const history = earlier'))
    assert.ok(!/item\.source === 'portal'/.test(history.slice(0, 500)))
    assert.match(history.slice(0, 600), /item\.source === 'assistant-intake'/)
  })

  it('the history is capped', () => {
    assert.match(chatbot, /\.slice\(-6\)/)
  })
})
