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
    assert.match(chatbot, /Complaint draft — still being prepared/)
    assert.match(chatbot, /Complaint draft — please confirm/)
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
    assert.match(chatbot, /'in-process-model': 'AI assistant'/)
    assert.match(chatbot, /'assistant-intake': 'Samadhan assistant'/)
    assert.match(chatbot, /'assistant-guidance': 'Samadhan assistant'/)
  })

  it('the status line separates "ready" from "a model is connected"', () => {
    // It used to say "AI workflow connected" or not, as though the whole
    // assistant hung on one webhook - which is why a working portal rendered
    // as broken.
    assert.match(chatbot, /Assistant ready/)
    assert.match(chatbot, /no AI model connected/)
    assert.match(chatbot, /result\.modelAvailable/)
  })

  it('a cut-short answer is marked as cut short', () => {
    assert.match(chatbot, /truncated: response\.truncated/)
    assert.match(chatbot, /This answer was cut short/)
  })
})

describe('citizen chat: only what is worth sending is sent as context', () => {
  it('the language-switch banner is not treated as conversation', () => {
    // It is a banner rather than something anyone said, and it cost a few
    // hundred tokens of prompt evaluation on every message.
    const history = chatbot.slice(chatbot.indexOf('const history = messages'))
    assert.ok(!/item\.source === 'portal'/.test(history.slice(0, 500)))
    assert.match(history.slice(0, 600), /item\.source === 'assistant-intake'/)
  })

  it('the history is capped', () => {
    assert.match(chatbot, /\.slice\(-6\)/)
  })
})
