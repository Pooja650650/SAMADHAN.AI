import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

import { readCsvFile } from '../src/data/csv.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { looksLikeGeneralQuestion } from '../src/agents/citizenIntent.js'
import { looksLikeHistoryQuery } from '../src/agents/complaintHistoryIntent.js'
import { guidanceFor, smallTalkFor } from '../src/agents/citizenReplies.js'
import { extractCategory, mergeDraft, missingFields } from '../src/agents/complaintDraft.js'
import { ticketFromText } from '../src/citizen.js'
import { detectLanguage, chooseReplyLanguage } from '../src/policy/languageDetector.js'
import { answerCitizenTopic } from '../src/agents/citizenTopics.js'

// ---------------------------------------------------------------------------
// The citizen home: the assistant first, "Your complaints" beside it.
//
// TWO KINDS OF CHECK. The pure logic (complaint counts, the rich-text reader,
// the next-step mapping) and the six suggested questions are IMPORTED AND RUN -
// the questions through the server's own classifiers, in the order routes/
// chat.js applies them. The screens are STATIC SOURCE ASSERTIONS, like every
// other UI test here: the repository has no frontend test runner and adding
// one would be a new dependency.
//
// WHAT THEY CANNOT PROVE. How the page looks at any width, that the columns sit
// where the CSS says in a real browser, that a typed message reaches a live API,
// that voice input works on a device, or how Hindi and Marathi render. Those
// need a browser, a running server and a person, and are reported as not
// browser-tested.
//
// Read-only. No server, no database, no network, no model.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (...parts) => fs.readFileSync(path.join(frontend, ...parts), 'utf8')
const load = (...parts) => import(pathToFileURL(path.join(frontend, ...parts)).href)
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

const logic = await load('user', 'portalLogic.js')
const rich = await load('user', 'richTextParse.js')
const steps = await load('user', 'nextSteps.js')
const { translatorFor } = await load('i18n', 'translate.js')
const { default: en } = await load('i18n', 'messages', 'en.js')
const { default: hi } = await load('i18n', 'messages', 'hi.js')
const { default: mr } = await load('i18n', 'messages', 'mr.js')

const DEVANAGARI = /[ऀ-ॿ]/
const QUESTION_IDS = ['register', 'department', 'timeline', 'track', 'unresolved', 'evidence']

// ===========================================================================
// Layout
// ===========================================================================

describe('layout: the assistant is the hero, the complaints panel sits beside it', () => {
  const dashboard = code(read('user', 'UserDashboard.jsx'))
  const css = read('index.css')

  it('the assistant comes FIRST in the page, and the panel after it', () => {
    assert.ok(dashboard.indexOf('<Chatbot') > -1)
    assert.ok(dashboard.indexOf('<Chatbot') < dashboard.indexOf('<ComplaintsPanel'))
    assert.match(dashboard, /className="home-assistant"/)
    assert.match(dashboard, /className="home-side"/)
  })

  it('on a desktop it is a 68 / 32 split', () => {
    assert.match(css, /\.home-layout \{\s*display: grid;\s*grid-template-columns: minmax\(0, 68fr\) minmax\(300px, 32fr\);/)
  })

  it('on a tablet or phone the columns stack, with the assistant still first', () => {
    const phone = css.slice(css.indexOf('tablet and phone: the assistant stays first'))
    assert.match(phone, /@media \(max-width: 960px\) \{\s*\.home-layout \{\s*grid-template-columns: minmax\(0, 1fr\)/)
    // Stacking keeps source order, and the assistant is first in the source.
    // (A real `order:` property - not the tail of `border:` or `border-radius:`.)
    assert.ok(!/(?<![-\w])order:\s*-?\d/.test(phone), 'no reordering that could put the panel first')
  })

  it('on a TABLET the assistant fits the visible screen (a phone flows with the page instead - see citizenChatLayout)', () => {
    const phone = css.slice(css.indexOf('tablet and phone: the assistant stays first'))
    assert.match(phone, /\.home-layout \.chat-hero \{\s*height: calc\(100vh - 170px\);\s*height: calc\(100dvh - 170px\)/)
  })

  it('NOTHING CAN FORCE A HORIZONTAL SCROLL: columns may shrink and long words wrap', () => {
    assert.match(css, /\.home-assistant,\s*\.home-side \{\s*min-width: 0;/)
    assert.match(css, /\.chat-bubble,\s*\.chat-draft-fields dd \{\s*overflow-wrap: anywhere;/)
    assert.match(css, /\.review-facts dd,\s*\.success-facts dd \{[^}]*overflow-wrap: anywhere/)
  })

  it('the page keeps a heading for screen readers while the visible greeting is the welcome', () => {
    assert.match(dashboard, /<h1 className="sr-only">\{t\('title\.home'\)\}<\/h1>/)
    assert.match(code(read('user', 'UserAssistant.jsx')), /<h1 className="sr-only">/)
  })

  it('the assistant is not a floating widget or a small card', () => {
    assert.ok(!/position:\s*fixed/.test(css.slice(css.indexOf('Citizen home: the assistant first'))
      .replace(/\.mobile-tabbar[\s\S]*?\}/g, '')), 'no floating chat')
    assert.match(css, /\.home-layout \.chat-hero \{\s*height: clamp\(600px/)
  })
})

// ===========================================================================
// The six suggested questions
// ===========================================================================

describe('the six suggested questions go through the real assistant and answer, not file', () => {
  const categories = readCsvFile(path.join(repoRoot, 'grievance_category_master.csv')).rows
  const departments = readCsvFile(path.join(repoRoot, 'department_directory.csv')).rows
  const lookups = buildLookupsFromRows({ categories, departments })

  /** routes/chat.js's own decision order for a first message with no draft. */
  function route(message, selected) {
    const detected = detectLanguage(message)
    const language = chooseReplyLanguage(detected, selected).language
    if (ticketFromText(message)) return { intent: 'TICKET_LOOKUP', language }
    const topic = answerCitizenTopic(message, language, { lookups })
    if (topic) return { intent: topic.intent, language }
    if (looksLikeHistoryQuery(message)) return { intent: 'COMPLAINT_HISTORY', language }
    const categoryHit = Boolean(extractCategory(message))
    if (smallTalkFor(message, language, { categoryHit })) return { intent: 'SMALL_TALK', language }
    const guidance = guidanceFor(message, language, { categoryHit })
    if (guidance) return { intent: 'GUIDANCE', guide: guidance.id, language }
    if (looksLikeGeneralQuestion(message, { categoryHit })) return { intent: 'GENERAL_QUESTION', language }
    const draft = mergeDraft(null, message, { expecting: null, knownPlaces: [] })
    if (draft.description) return { intent: 'NEW_COMPLAINT', language, missing: missingFields(draft) }
    return { intent: 'UNKNOWN', language }
  }

  const EXPECTED = {
    register: { intent: 'GUIDANCE', guide: 'how-to-file' },
    department: { intent: 'DEPARTMENT_INFORMATION' },
    timeline: { intent: 'SLA_INFORMATION' },
    track: { intent: 'GUIDANCE', guide: 'track' },
    unresolved: { intent: 'RESOLUTION_DISPUTE' },
    evidence: { intent: 'EVIDENCE_INFORMATION' },
  }

  for (const language of ['en', 'hi', 'mr']) {
    const tr = translatorFor(language)
    for (const id of QUESTION_IDS) {
      it(`[${language}] "${id}" is answered as ${EXPECTED[id].intent}${EXPECTED[id].guide ? `/${EXPECTED[id].guide}` : ''}`, () => {
        const result = route(tr(`chat.q.${id}`), language)
        assert.equal(result.intent, EXPECTED[id].intent, JSON.stringify(result))
        if (EXPECTED[id].guide) assert.equal(result.guide, EXPECTED[id].guide)
        // Never the start of a complaint, never a miss.
        assert.notEqual(result.intent, 'NEW_COMPLAINT')
        assert.notEqual(result.intent, 'UNKNOWN')
        assert.equal(result.language, language, 'the reply stays in the language chosen')
      })
    }
  }

  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('there are exactly six, in the specified order; four lead and two are held back', () => {
    assert.match(chatbot, /const QUESTIONS = \[\s*\{ id: 'register', Icon: FilePlus2, lead: true \},\s*\{ id: 'department', Icon: Building2, lead: false \},\s*\{ id: 'timeline', Icon: Clock3, lead: true \},\s*\{ id: 'track', Icon: Search, lead: true \},\s*\{ id: 'unresolved', Icon: RotateCcw, lead: true \},\s*\{ id: 'evidence', Icon: Camera, lead: false \},\s*\]/)
    assert.equal((chatbot.match(/lead: true/g) ?? []).length, 4)
    assert.equal((chatbot.match(/lead: false/g) ?? []).length, 2)
  })

  it('a chip sends its question through the ordinary sendMessage - there is no second path', () => {
    assert.match(chatbot, /onClick=\{\(\) => sendMessage\(t\(`chat\.q\.\$\{id\}`\)\)\}/)
    assert.equal((chatbot.match(/api\.sendChatMessage/g) ?? []).length, 1, 'one chat call in the component')
    // The visible text and the sent text are the same string.
    assert.match(chatbot, /<span>\{t\(`chat\.q\.\$\{id\}`\)\}<\/span>/)
  })

  it('shows them before a message is sent, and keeps them one tap away afterwards', () => {
    assert.match(chatbot, /\{empty && \(\s*<div className="chat-welcome">/)
    // Afterwards: a toggle at the end of the conversation (not a panel beside it).
    assert.match(chatbot, /\{!empty && \(\s*<div className="chat-suggest-more">/)
    assert.match(chatbot, /aria-expanded=\{suggestOpen\}/)
  })

  it('the English wording is the specified one (one is lengthened so the router answers it)', () => {
    assert.equal(en['chat.q.register'], 'How do I register a complaint?')
    assert.equal(en['chat.q.department'], 'Which department handles my issue?')
    assert.equal(en['chat.q.timeline'], 'How long will resolution take?')
    assert.equal(en['chat.q.track'], 'How can I track my complaint?')
    assert.equal(en['chat.q.evidence'], 'How can I upload evidence?')
    // "My complaint is not resolved. What should I do?" is read by the router
    // as a request for their complaint list; adding "can I reopen it?" is what
    // makes it reach the reopen answer, without changing the router.
    assert.match(en['chat.q.unresolved'], /^My complaint is not resolved\. What should I do/)
    assert.match(en['chat.q.unresolved'], /reopen/)
  })

  it('Hindi and Marathi are real Devanagari questions', () => {
    for (const id of QUESTION_IDS) {
      assert.ok(DEVANAGARI.test(hi[`chat.q.${id}`]), `hi ${id}`)
      assert.ok(DEVANAGARI.test(mr[`chat.q.${id}`]), `mr ${id}`)
    }
  })
})

// ===========================================================================
// The conversation
// ===========================================================================

describe('the conversation: structured replies, safely', () => {
  it('numbered steps, bullets, bold and headings are recognised', () => {
    const blocks = rich.parseRichText(
      ['## What to do', '1. Open **My complaints**', '2) Choose the case', '', '- first', '* second', '• third', '', 'Plain closing line.'].join('\n'),
    )
    assert.deepEqual(blocks.map((b) => b.type), ['p', 'ol', 'ul', 'p'])
    assert.equal(blocks[0].lines[0][0].bold, true, 'heading shown bold')
    assert.equal(blocks[1].items.length, 2)
    assert.deepEqual(blocks[1].items[0].map((p) => [p.text, p.bold]), [['Open ', false], ['My complaints', true]])
    assert.equal(blocks[2].items.length, 3)
  })

  it('A REPLY WITH NO STRUCTURE IS ONE PARAGRAPH, so the written answers look as they did', () => {
    const blocks = rich.parseRichText('Just describe the problem here in your own words.')
    assert.deepEqual(blocks, [{ type: 'p', lines: [[{ text: 'Just describe the problem here in your own words.', bold: false }]] }])
  })

  it('keeps line breaks inside a paragraph and copes with CRLF and emptiness', () => {
    assert.equal(rich.parseRichText('one\r\ntwo')[0].lines.length, 2)
    for (const empty of ['', '   ', null, undefined, '\n\n']) assert.deepEqual(rich.parseRichText(empty), [])
  })

  it('A LIST THAT CHANGES KIND STARTS A NEW LIST', () => {
    assert.deepEqual(rich.parseRichText('1. a\n- b').map((b) => b.type), ['ol', 'ul'])
  })

  it('NOTHING IS EVER TREATED AS MARKUP: html, links and scripts stay literal text', () => {
    const hostile = '<script>alert(1)</script> <img src=x onerror=alert(1)> [click](javascript:alert(1)) **<b>x</b>**'
    const text = JSON.stringify(rich.parseRichText(hostile))
    assert.ok(text.includes('<script>alert(1)</script>'), 'kept as characters')
    // The parser outputs only {text, bold} pieces and block types - no href, no html field.
    for (const block of rich.parseRichText(hostile)) assert.ok(['p', 'ol', 'ul'].includes(block.type))
    assert.ok(!/"html"|"href"|"src"/.test(text))
  })

  it('the component renders React elements only - never raw HTML', () => {
    // StreamingRichText.jsx renders EVERY newest assistant reply and was
    // absent from this list, so the one component that touches live model
    // output most often was the one component not guarded here.
    for (const file of [
      'RichText.jsx',
      'StreamingRichText.jsx',
      'Chatbot.jsx',
      'ChatCards.jsx',
      'ComplaintsPanel.jsx',
    ]) {
      assert.ok(!/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write/.test(code(read('user', file))), file)
    }
  })

  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('assistant replies are laid out; the citizen’s own words are shown as typed', () => {
    // ASSERTED BY BEHAVIOUR, NOT BY FORMATTING.
    //
    // This was one regex matching a two-branch ternary written on a single
    // line. Commit 763f593 added streaming replies, which made it three
    // branches across seven lines - so the assertion broke while every
    // guarantee it existed to protect stayed exactly as it was. A test that
    // fails when the code is reformatted, and would have passed if the
    // behaviour had silently changed on one line, is guarding the wrong thing.
    //
    // The citizen's own words are a bare string, never parsed: React escapes
    // them, which is what "shown as typed" means and why no markup of theirs
    // can ever render.
    assert.match(chatbot, /message\.role === 'user' \? \(\s*message\.text\s*\) :/)
    // The newest reply streams and older ones are laid out directly. BOTH go
    // through RichText - StreamingRichText delegates to it - so the parser
    // this suite guards is the only thing that ever renders assistant text.
    assert.match(chatbot, /<StreamingRichText text=\{message\.text\} active \/>/)
    assert.match(chatbot, /<RichText text=\{message\.text\} \/>/)
    // Only the LAST message streams; replaying the whole conversation
    // character by character on every render would be unreadable.
    assert.match(chatbot, /index === messages\.length - 1 \?/)
  })

  it('citizen and assistant are visibly different: side, avatar, colour and a name', () => {
    assert.match(chatbot, /from-user' : 'from-assistant'/)
    assert.match(chatbot, /<UserRound size=\{18\} \/> : <Bot size=\{18\} \/>/)
    const css = read('index.css')
    assert.match(css, /\.user-shell \.chat-message\.from-user \.chat-bubble \{[^}]*background: var\(--primary-strong\)/)
  })

  it('a typing indicator is shown while a reply is awaited, and announced', () => {
    assert.match(chatbot, /\{sending && \(/)
    assert.match(chatbot, /className="chat-bubble chat-typing" role="status"/)
    assert.match(chatbot, /t\('chat\.sending'\)/)
  })

  it('the conversation is a polite live region', () => {
    assert.match(chatbot, /className="chat-log"\s*role="log"\s*aria-live="polite"\s*aria-relevant="additions"/)
  })

  it('a failed message can be tried again WITHOUT being added to the conversation twice', () => {
    assert.match(chatbot, /setFailedText\(trimmed\)/)
    assert.match(chatbot, /if \(!retry\) addMessage\(\{ role: 'user'/)
    assert.match(chatbot, /onClick=\{\(\) => sendMessage\(failedText, \{ retry: true \}\)\}/)
    assert.match(chatbot, /const earlier = retry \? messages\.slice\(0, -1\) : messages/)
    assert.match(chatbot, /role="alert"/)
  })

  it('the newest message is kept in view', () => {
    assert.match(chatbot, /node\.scrollTop = node\.scrollHeight/)
  })
})

describe('the message box', () => {
  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('ENTER SENDS, SHIFT+ENTER MAKES A NEW LINE', () => {
    assert.match(chatbot, /if \(event\.key !== 'Enter' \|\| event\.shiftKey \|\| event\.nativeEvent\?\.isComposing\) return/)
    assert.match(chatbot, /event\.preventDefault\(\)\s*sendMessage\(input\)/)
    assert.match(chatbot, /<textarea/)
  })

  it('AN INPUT METHOD COMPOSING A WORD IS NOT INTERRUPTED (Hindi and Marathi keyboards)', () => {
    assert.match(chatbot, /isComposing/)
  })

  it('is a large, growing box with a placeholder, a label and a hint', () => {
    assert.match(chatbot, /placeholder=\{t\(phone \? 'chat\.placeholderShort' : 'chat\.placeholder'\)\}/)
    assert.match(chatbot, /aria-label=\{t\('chat\.inputLabel'\)\}/)
    assert.match(chatbot, /aria-describedby="chat-compose-hint"/)
    assert.match(chatbot, /enterKeyHint="send"/)
    assert.match(chatbot, /MAX_INPUT_HEIGHT = 160/)
    assert.match(read('index.css'), /\.user-shell \.chat-compose textarea \{[^}]*min-height: 52px/)
  })

  it('THE BOX IS NOT DISABLED WHILE A REPLY COMES, because that closes a phone keyboard', () => {
    const area = chatbot.slice(chatbot.indexOf('<textarea'), chatbot.indexOf('/>', chatbot.indexOf('<textarea')))
    assert.ok(!/disabled=/.test(area))
    // Sending twice is still prevented.
    assert.match(chatbot, /if \(!trimmed \|\| sending\) return/)
    assert.match(chatbot, /disabled=\{sending \|\| !input\.trim\(\)\}/)
  })

  it('VOICE INPUT IS INTACT: rendered only where supported, dictates into the box, never sends', () => {
    assert.match(chatbot, /window\.SpeechRecognition \|\| window\.webkitSpeechRecognition/)
    assert.match(chatbot, /\{voiceSupported && \(/)
    const handler = chatbot.slice(chatbot.indexOf('recognition.onresult'), chatbot.indexOf('recognition.onerror'))
    assert.ok(!/sendMessage|submit/.test(handler), 'dictation must not send')
    assert.match(chatbot, /setInput\(\(current\) => \(current \? `\$\{current\} \$\{transcript\}` : transcript\)\)/)
    assert.match(chatbot, /recognition\.lang = RECOGNITION_LOCALE\[language\] \?\? 'en-IN'/)
    assert.match(chatbot, /recognitionRef\.current\?\.abort\(\)/)
    assert.match(chatbot, /aria-pressed=\{listening\}/)
  })

  it('does NOT pretend to take attachments: the chat endpoint is text only', () => {
    assert.ok(!/type="file"|<input[^>]*accept=|Paperclip|ImagePlus/.test(chatbot))
    // What it does instead is say, truthfully, where photographs ARE added.
    assert.match(chatbot, /<Link to="\/user\/new" className="chat-form-link">/)
    assert.match(en['chat.formLink'], /photos/i)
  })

  it('every control has an accessible name and a 44px target', () => {
    const css = read('index.css')
    assert.match(css, /\.user-shell \.chat-compose \.btn \{[^}]*min-height: 52px/)
    assert.match(css, /\.chat-question \{[^}]*min-height: 48px/)
    assert.match(css, /\.chat-form-link \{[^}]*min-height: 44px/)
    assert.match(chatbot, /aria-label=\{listening \? t\('chat\.voice\.stop'\) : t\('chat\.voice\.start'\)\}/)
  })
})

describe('the existing chatbot flow is untouched', () => {
  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('still sends the draft, the history and the session with every message', () => {
    const call = chatbot.slice(chatbot.indexOf('api.sendChatMessage({'))
    for (const field of ['message: trimmed', 'language,', 'sessionId,', 'history,', 'draft,']) {
      assert.ok(call.slice(0, 700).includes(field), field)
    }
  })

  it('still files only through the authenticated create route, only on confirmation', () => {
    assert.equal((chatbot.match(/api\.createMyGrievance/g) ?? []).length, 1)
    assert.match(chatbot, /response\.confirmed && response\.readyToSubmit && response\.draft/)
    assert.match(chatbot, /disabled=\{submitting \|\| missingFields\.length > 0\}/)
    assert.match(chatbot, /if \(!candidate\.category\)/)
    assert.ok(!/category: candidate\.category \?\? '/.test(chatbot))
  })

  it('still lets the server’s detected language move the global selector', () => {
    assert.match(chatbot, /response\.languageDetection\?\.overrodeSelection && response\.language/)
    assert.match(chatbot, /setLanguage\(response\.language\)/)
  })

  it('still shows a status ticket only for the reply that carried it', () => {
    assert.match(chatbot, /setStatusTicket\(response\.ticket \?\? null\)/)
  })

  it('still labels "AI assistant" only for model-written turns', () => {
    assert.match(chatbot, /'in-process-model': 'chat\.source\.ai'/)
    assert.match(chatbot, /'assistant-guidance': 'chat\.source\.assistant'/)
  })

  it('the chat API client and the server route were not changed by this work', () => {
    assert.match(code(read('api', 'client.js')), /sendChatMessage: \(payload\) =>/)
  })
})

// ===========================================================================
// Response cards - only from real data
// ===========================================================================

describe('response cards come only from what the server said', () => {
  it('the next steps depend on the reported topic, and nothing else', () => {
    const ids = (reply) => steps.nextStepsFor(reply).map((a) => a.id)
    assert.deepEqual(ids({ topic: 'EVIDENCE_INFORMATION' }), ['complaints'])
    assert.deepEqual(ids({ topic: 'RESOLUTION_DISPUTE' }), ['complaints'])
    assert.deepEqual(ids({ topic: 'STATUS_MEANING' }), ['complaints'])
    assert.deepEqual(ids({ topic: 'DEPARTMENT_INFORMATION' }), ['register'])
    assert.deepEqual(ids({ topic: 'SLA_INFORMATION' }), ['register'])
    assert.deepEqual(ids({ topic: 'OUT_OF_SCOPE' }), [])
  })

  it('a written how-to answer (no topic) offers the two portal screens; anything else offers nothing', () => {
    assert.deepEqual(steps.nextStepsFor({ source: 'assistant-guidance' }).map((a) => a.id), ['register', 'complaints'])
    for (const reply of [{}, null, undefined, { source: 'in-process-model' }, { source: 'assistant-intake' }, { source: 'status-lookup' }]) {
      assert.deepEqual(steps.nextStepsFor(reply), [])
    }
  })

  it('an unknown or hostile topic offers nothing (own-property lookup)', () => {
    for (const topic of ['constructor', '__proto__', 'toString', 'nope', 3, {}, null]) {
      assert.deepEqual(steps.nextStepsFor({ topic }), [], String(topic))
    }
  })

  it('every action points at a screen that exists in the portal', () => {
    const app = code(read('App.jsx'))
    for (const action of Object.values(steps.NEXT_ACTIONS)) {
      const segment = action.to.replace('/user/', '').replace('/user', '')
      assert.match(app, new RegExp(`path="${segment}"`), action.to)
      assert.ok(en[action.labelKey] && hi[action.labelKey] && mr[action.labelKey], action.labelKey)
    }
    assert.ok(Object.isFrozen(steps.NEXT_ACTIONS))
  })

  const cards = code(read('user', 'ChatCards.jsx'))

  it('the complaint card shows the complaint’s own department, status and target date', () => {
    assert.match(cards, /displayStatus\(ticket\)/)
    assert.match(cards, /labelFor\('dept', ticket\.department, t\)/)
    assert.match(cards, /dateText\(ticket\.dueAt, language\)/)
    assert.match(cards, /t\(`statusPlain\.\$\{status\}`\)/)
    // A resolved complaint has no target date to show.
    assert.match(cards, /status !== 'resolved' && ticket\.dueAt/)
  })

  it('NO CITIZEN-FACING COMPONENT CONTAINS A FAKE TICKET, NUMBER, DEPARTMENT OR DAY COUNT', () => {
    for (const file of ['Chatbot.jsx', 'ChatCards.jsx', 'ComplaintsPanel.jsx', 'UserDashboard.jsx']) {
      const source = code(read('user', file))
      assert.ok(!/GRV-\d/.test(source), `${file}: a hard-coded ticket id`)
      assert.ok(!/\b\d+\s*(days?|hours?|working days)\b/i.test(source.replace(/\{[^}]*\}/g, '')), `${file}: a hard-coded deadline`)
      for (const department of ['Water Board', 'Public Works', 'Municipal Sanitation', 'Electricity Board']) {
        assert.ok(!source.includes(department), `${file}: a hard-coded department`)
      }
    }
  })

  it('the department and day counts inside answers are the server’s own words, rendered as given', () => {
    // The route builds them from the official category master (citizenTopics.js);
    // the page renders reply text and does not rewrite or add to it.
    assert.match(code(read('user', 'Chatbot.jsx')), /<RichText text=\{message\.text\} \/>/)
  })
})

// ===========================================================================
// The simplified home: four questions, a lookup on request, a compact summary
// ===========================================================================

describe('the welcome shows FOUR questions, not a menu', () => {
  const chatbot = code(read('user', 'Chatbot.jsx'))
  const jsx = chatbot.slice(chatbot.indexOf('<section className="card chat-card chat-hero"'))

  it('only the four lead questions are in the welcome; the other two are behind "More questions"', () => {
    assert.match(chatbot, /const leadQuestions = QUESTIONS\.filter\(\(question\) => question\.lead\)/)
    assert.match(chatbot, /const otherQuestions = QUESTIONS\.filter\(\(question\) => !question\.lead\)/)
    const welcome = chatbot.slice(chatbot.indexOf('const welcomeSuggestions = ('), chatbot.indexOf('const allSuggestions = ('))
    assert.match(welcome, /questionRow\(leadQuestions\)/)
    // The two held back are inside the expander, nowhere else in the welcome.
    const before = welcome.slice(0, welcome.indexOf('{moreOpen && ('))
    assert.ok(!before.includes('otherQuestions'))
    assert.match(welcome, /\{moreOpen && \([\s\S]*questionRow\(otherQuestions\)/)
  })

  it('"More questions" is an accessible disclosure', () => {
    assert.match(chatbot, /className="chat-more-toggle"\s*aria-expanded=\{moreOpen\}\s*aria-controls="chat-more-panel"/)
    assert.match(chatbot, /id="chat-more-panel"/)
    assert.equal(en['chat.more'], 'More questions')
  })

  it('which four lead: register, how long, track, not resolved', () => {
    const lead = [...chatbot.matchAll(/\{ id: '(\w+)', Icon: \w+, lead: true \}/g)].map((m) => m[1])
    assert.deepEqual(lead, ['register', 'timeline', 'track', 'unresolved'])
  })

  it('after a conversation starts, all six are one toggle away', () => {
    const all = chatbot.slice(chatbot.indexOf('const allSuggestions = ('), chatbot.indexOf('return (\n    <section'))
    assert.match(all, /questionRow\(QUESTIONS\)/)
  })

  it('opening or sending closes the expander', () => {
    const send = chatbot.slice(chatbot.indexOf('async function sendMessage'), chatbot.indexOf('try {', chatbot.indexOf('async function sendMessage')))
    assert.match(send, /setMoreOpen\(false\)/)
  })

  it('there is no permanent row of grievance-ID chips any more', () => {
    assert.ok(!/chat-quick|chat-quick-chip|complaints\.slice\(0, 3\)|t\('chat\.quick'\)/.test(chatbot))
    assert.ok(!Object.hasOwn(en, 'chat.quick'))
    // The only place ticket numbers are offered is the lookup list, below.
    assert.ok(!/item\.id\}\s*<\/button>/.test(jsx))
  })
})

describe('"check one of your complaints": a simple list, only where asked for', () => {
  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('is a plain select of the citizen’s own complaints, from the authenticated list', () => {
    const lookup = chatbot.slice(chatbot.indexOf('const lookup = '), chatbot.indexOf('const formRow'))
    assert.match(lookup, /complaints\.length > 0 && \(/)
    assert.match(lookup, /<select\s*id="chat-lookup-select"\s*value=""/)
    assert.match(lookup, /complaints\.map\(\(item\) =>/)
    assert.match(lookup, /<label htmlFor="chat-lookup-select">\{t\('chat\.lookup\.label'\)\}<\/label>/)
  })

  it('choosing one sends the same message a typed "status of ..." would, through sendMessage', () => {
    const lookup = chatbot.slice(chatbot.indexOf('const lookup = '), chatbot.indexOf('const formRow'))
    assert.match(lookup, /if \(id\) sendMessage\(t\('chat\.quickText', \{ id \}\)\)/)
    assert.equal((chatbot.match(/api\.sendChatMessage/g) ?? []).length, 1)
  })

  it('it is NOT in the default view: only inside the expander and the post-conversation toggle', () => {
    const welcome = chatbot.slice(chatbot.indexOf('const welcomeSuggestions = ('), chatbot.indexOf('const allSuggestions = ('))
    assert.ok(welcome.indexOf('{lookup}') > welcome.indexOf('{moreOpen && ('))
    const all = chatbot.slice(chatbot.indexOf('const allSuggestions = ('), chatbot.indexOf('return (\n    <section'))
    assert.match(all, /\{lookup\}/)
  })

  it('the dashboard hands it every complaint, newest first (not three)', () => {
    const dashboard = code(read('user', 'UserDashboard.jsx'))
    assert.match(dashboard, /<Chatbot complaints=\{recentComplaints\(complaints, complaints\?\.length \?\? 0\)\} onSubmitted=\{load\} \/>/)
  })

  it('the words are in all three languages', () => {
    for (const key of ['chat.lookup.label', 'chat.lookup.placeholder', 'chat.more']) {
      assert.ok(en[key] && hi[key] && mr[key], key)
      assert.ok(DEVANAGARI.test(hi[key]) && DEVANAGARI.test(mr[key]), key)
    }
  })
})

// ===========================================================================
// Your complaints
// ===========================================================================

describe('"Your complaints": real numbers, real rows', () => {
  const panel = code(read('user', 'ComplaintsPanel.jsx'))
  const dashboard = code(read('user', 'UserDashboard.jsx'))

  it('recentComplaints still sorts newest first without changing the list (the lookup list uses it)', () => {
    const list = [
      { id: 'A', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'D', createdAt: '2026-04-01T00:00:00Z' },
      { id: 'B', createdAt: '2026-02-01T00:00:00Z' },
      { id: 'C', createdAt: '2026-03-01T00:00:00Z' },
      { id: 'X' },
    ]
    const copy = JSON.stringify(list)
    assert.deepEqual(logic.recentComplaints(list, 3).map((c) => c.id), ['D', 'C', 'B'])
    assert.equal(JSON.stringify(list), copy, 'the argument is not sorted in place')
    assert.deepEqual(logic.recentComplaints(null), [])
    assert.deepEqual(logic.recentComplaints(list, 0), [])
  })

  it('comes from the authenticated API, and the home does not wait for it to start chatting', () => {
    assert.match(dashboard, /api\.listMyGrievances\(\)/)
    assert.match(dashboard, /<Chatbot complaints=\{recentComplaints\(complaints, complaints\?\.length \?\? 0\)\} onSubmitted=\{load\} \/>/)
    assert.ok(!/useState\(\[\{|id: 'GRV|mockComplaints|demoComplaints/.test(dashboard + panel))
  })

  it('is a COMPACT SUMMARY: total and active, each from the counts, and a link', () => {
    assert.match(panel, /<dt>\{t\('home\.total'\)\}<\/dt>\s*<dd>\{counts\.total\}<\/dd>/)
    assert.match(panel, /<dt>\{t\('home\.active'\)\}<\/dt>\s*<dd>\{counts\.pending\}<\/dd>/)
    assert.equal((panel.match(/<dt>/g) ?? []).length, 2, 'exactly two figures')
  })

  it('"Active" is the existing pending definition: everything not resolved', () => {
    // Same count as the Pending filter on My complaints and the assistant's answer.
    assert.equal(logic.complaintCounts([{ status: 'open' }, { status: 'in-progress' }, { status: 'escalated' }, { status: 'resolved' }]).pending, 3)
    assert.match(en['home.pendingHint'], /Received, in progress or in priority review/)
    assert.equal(en['home.active'], 'Active')
  })

  it('THE STATUS ROWS AND THE RECENT-COMPLAINT CARDS ARE GONE FROM THE HOME', () => {
    assert.ok(!/recentComplaints|StatusBadge|displayStatus|labelFor|dateText|cp-breakdown|cp-recent|cp-item|cp-dot/.test(panel))
    assert.ok(!/<ul|<li/.test(panel), 'no list of complaints or statuses')
    const css = read('index.css')
    assert.ok(!/\.cp-(breakdown|recent|item|dot)/.test(css), 'and their styles are removed')
    for (const key of ['home.recent', 'home.breakdownAria', 'home.pending']) assert.ok(!Object.hasOwn(en, key), key)
  })

  it('MY COMPLAINTS IS UNTOUCHED: the full list, filters, search and each complaint’s page are still there', () => {
    const list = code(read('user', 'MyComplaints.jsx'))
    assert.match(list, /const FILTERS = \['all', 'pending', 'resolved'\]/)
    assert.match(list, /api\.listMyGrievances\(\)/)
    assert.match(list, /to=\{`\/user\/complaints\/\$\{complaint\.id\}`\}/)
    const app = code(read('App.jsx'))
    assert.match(app, /path="complaints" element=\{<MyComplaints \/>\}/)
    assert.match(app, /path="complaints\/:id" element=\{<UserComplaintDetail \/>\}/)
    assert.ok(!/ComplaintsPanel/.test(list), 'the list does not depend on the home panel')
  })

  it('the link says "View all my complaints", in all three languages', () => {
    assert.equal(en['home.viewAll'], 'View all my complaints')
    assert.ok(DEVANAGARI.test(hi['home.viewAll']) && DEVANAGARI.test(mr['home.viewAll']))
  })

  it('LOADING AND FAILURE ARE NOT SHOWN AS ZEROS', () => {
    assert.match(panel, /const loaded = Array\.isArray\(complaints\)/)
    assert.match(panel, /\{!loaded && loading && \(/)
    assert.match(panel, /\{loaded && counts\.total === 0 && \(/)
    assert.match(panel, /\{loaded && counts\.total > 0 && \(/)
    assert.match(panel, /role="alert"/)
    assert.match(panel, /onClick=\{onRetry\}/)
    // A failed load keeps whatever was already shown rather than blanking it.
    assert.ok(!/setComplaints\(\[\]\)[\s\S]{0,40}catch/.test(dashboard))
    assert.match(dashboard, /useState\(null\)/)
  })

  it('has a clear empty state and a link to all complaints', () => {
    assert.match(panel, /t\('home\.emptyTitle'\)/)
    assert.match(panel, /to="\/user\/new"/)
    assert.match(panel, /to="\/user\/complaints" className="btn btn-secondary cp-viewall"/)
    assert.match(panel, /t\('home\.viewAll'\)/)
  })

  it('status labels (used on My complaints and in the assistant) are still the plain-language ones', () => {
    assert.equal(en['status.open'], 'Received')
    assert.equal(en['status.escalated'], 'Priority review')
    assert.ok(DEVANAGARI.test(hi['status.escalated']) && DEVANAGARI.test(mr['status.escalated']))
  })
})

// ===========================================================================
// Honesty and wording
// ===========================================================================

describe('no fake badges, no developer words, no overclaiming', () => {
  const sources = ['Chatbot.jsx', 'ChatCards.jsx', 'ComplaintsPanel.jsx', 'UserDashboard.jsx'].map((f) => [f, code(read('user', f))])

  it('there is no Live / Online / Ready / AI-powered badge anywhere on the home', () => {
    for (const [name, source] of sources) {
      assert.ok(!/live-dot|live-pill|chat-conn|chat-status-row|pulse/i.test(source), name)
    }
    const wording = ['chat.', 'home.'].flatMap((prefix) =>
      Object.entries(en).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value),
    ).join(' ')
    assert.ok(!/\b(live|online|powered by|real-?time|24\/7)\b/i.test(wording), wording.match(/\b(live|online|powered by|real-?time|24\/7)\b/i)?.[0])
  })

  it('the welcome is exactly the specified wording', () => {
    assert.equal(en['chat.welcomeTitle'], 'Namaste! How can I help you today?')
    assert.equal(
      en['chat.welcomeBody'],
      'Ask me about government services, complaints, departments, resolution timelines, or grievance status.',
    )
  })

  it('says it answers first and files only on confirmation - which the code enforces', () => {
    assert.match(en['chat.subtitle'], /answered first/i)
    assert.match(en['chat.subtitle'], /only after you confirm/i)
    assert.match(en['chat.honesty'], /never invents an answer/i)
  })

  it('makes no claim about email, SMS or delivery', () => {
    const wording = Object.entries(en).filter(([key]) => /^(chat|home)\./.test(key)).map(([, v]) => v).join(' ')
    assert.ok(!/\b(e-?mail|sms|whatsapp|text message|notified by)\b/i.test(wording))
  })

  it('no developer terminology reaches the citizen', () => {
    for (const table of [en, hi, mr]) {
      const wording = Object.entries(table).filter(([key]) => /^(chat|home)\./.test(key)).map(([, v]) => v).join(' ')
      assert.ok(!/webhook|\.env|n8n|langfuse|\bLLM\b|\bprompt\b|\bAPI\b|\btoken\b|\bJSON\b|\bagent/i.test(wording))
    }
  })
})

describe('language: every new string is in all three, one at a time', () => {
  const KEYS = Object.keys(en).filter((key) => /^(chat|home)\./.test(key))

  it('every chat and home key exists in hi and mr with the same placeholders', () => {
    const holders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join()
    for (const [name, table] of [['hi', hi], ['mr', mr]]) {
      for (const key of KEYS) {
        assert.ok(Object.hasOwn(table, key), `${name} missing ${key}`)
        assert.equal(holders(table[key]), holders(en[key]), `${name}.${key}`)
      }
    }
    assert.equal(Object.keys(hi).length, Object.keys(en).length)
    assert.equal(Object.keys(mr).length, Object.keys(en).length)
  })

  it('the new keys are translated, not copies of English', () => {
    const NEW_KEYS = ['chat.welcomeTitle', 'chat.welcomeBody', 'chat.suggestedTitle', 'chat.retry', 'chat.composeHint', 'chat.formLink', 'chat.next.title', 'chat.next.register', 'chat.next.complaints', 'chat.ticket.department', 'chat.ticket.target', 'home.viewAll', 'home.active', 'home.refreshAria', 'chat.subtitle', 'chat.placeholder', 'chat.more', 'chat.lookup.label', 'chat.lookup.placeholder']
    for (const key of NEW_KEYS) {
      assert.ok(DEVANAGARI.test(hi[key]), `hi ${key}`)
      assert.ok(DEVANAGARI.test(mr[key]), `mr ${key}`)
      assert.notEqual(hi[key], en[key])
      assert.notEqual(mr[key], en[key])
    }
  })

  it('no chat or home string names the other languages, so only the selector ever shows all three', () => {
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      for (const key of KEYS.filter((k) => !k.startsWith('chat.langNote'))) {
        assert.ok(!/English|हिंदी|मराठी|Hindi|Marathi/.test(table[key]), `${name}.${key}`)
      }
    }
  })

  it('every screen of the home takes its words from the language context', () => {
    for (const file of ['Chatbot.jsx', 'ChatCards.jsx', 'ComplaintsPanel.jsx', 'UserDashboard.jsx']) {
      assert.match(read('user', file), /useLang\(\)/, file)
    }
  })

  it('the obsolete keys are gone', () => {
    for (const key of ['chat.ready', 'chat.unavailable', 'chat.checking', 'chat.intro', 'chat.starters', 'home.greeting', 'home.subtitle', 'home.useForm']) {
      assert.ok(!Object.hasOwn(en, key), key)
    }
  })
})

describe('motion and focus', () => {
  const css = read('index.css')

  it('a spinner holds still when the person asks for less motion', () => {
    const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
    assert.match(reduced, /\.user-shell \.spin,\s*\.auth-page \.spin \{\s*animation: none/)
  })

  it('the home adds no animation of its own', () => {
    const block = css.slice(css.indexOf('Citizen home: the assistant first'))
    assert.ok(!/@keyframes|animation:|transition:/.test(block))
  })

  it('keyboard focus is clearly visible on every home control', () => {
    assert.match(css, /\.user-shell :focus-visible,\s*\.auth-page :focus-visible \{\s*outline: 3px solid/)
    assert.match(css, /\.user-shell \.chat-compose textarea:focus \{[^}]*border-color: var\(--primary\)/)
  })
})
