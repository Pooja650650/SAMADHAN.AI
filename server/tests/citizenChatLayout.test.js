import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The assistant's LAYOUT: why the conversation was being squeezed to a sliver,
// and the guards that stop it happening again.
//
// THE ROOT CAUSE, MEASURED IN A REAL BROWSER. The assistant card is a
// fixed-height flex column in which only the conversation (.chat-body) could
// shrink. Everything else was non-shrinking and sat OUTSIDE it: header,
// suggestions panel, ticket chips, message box, footer line, honesty text. At
// 1907x700 with the suggestions opened those took ~590px of a 600px card and
// the conversation was left 44px. At 320-375px the message box alone, stacked
// into three full-width rows, was 213px.
//
// THE FIX IS STRUCTURAL, so so are these tests: nothing optional may sit beside
// the conversation. They are static source assertions (there is no frontend test
// runner here, and adding one would be a new dependency). The same layout was
// also driven in real Chrome at widths from 320px to 1907px with the network
// stubbed; that was a one-off check, not something these tests repeat. They
// cannot prove what a browser paints.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (...parts) => fs.readFileSync(path.join(frontend, ...parts), 'utf8')
const load = (...parts) => import(pathToFileURL(path.join(frontend, ...parts)).href)
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

const chatbotRaw = read('user', 'Chatbot.jsx')
const chatbot = code(chatbotRaw)
const css = read('index.css')
const { default: en } = await load('i18n', 'messages', 'en.js')
const { default: hi } = await load('i18n', 'messages', 'hi.js')
const { default: mr } = await load('i18n', 'messages', 'mr.js')

/** The JSX returned by the component, from the card to its end. */
const jsx = chatbot.slice(chatbot.indexOf('<section className="card chat-card chat-hero"'))
const at = (needle) => {
  const index = jsx.indexOf(needle)
  assert.ok(index > -1, `missing in the card: ${needle}`)
  return index
}

describe('STRUCTURE: the card is header, conversation, message box - and nothing else', () => {
  it('has exactly those three sections, in that order', () => {
    const head = at('<header className="chat-head">')
    const body = at('<div className="chat-body"')
    const dock = at('<div className="chat-dock">')
    assert.ok(head < body && body < dock, 'header, then conversation, then dock')
  })

  it('EVERYTHING OPTIONAL IS INSIDE THE CONVERSATION AREA, so it can never take its height', () => {
    const body = at('<div className="chat-body"')
    const dock = at('<div className="chat-dock">')
    const inside = jsx.slice(body, dock)
    for (const part of [
      'chat-welcome', // the welcome and the six questions
      'chat-log', // the messages
      'chat-suggest-more', // the way back to the questions
      '{welcomeSuggestions}', // the four questions and the expander
      '{allSuggestions}', // all six and the complaint lookup, after a conversation starts
      'chat-error', // a failed message and its retry
      'chat-end', // the scroll marker
    ]) {
      assert.ok(inside.includes(part), `${part} must be inside .chat-body`)
    }
  })

  it('the only things after the conversation are the message box and its footer line', () => {
    const afterBody = jsx.slice(at('<div className="chat-dock">'))
    for (const forbidden of ['chat-lookup', 'chat-more', 'chat-honesty', 'chat-suggest', '<details', '{welcomeSuggestions}', '{allSuggestions}', 'chat-questions', 'chat-welcome']) {
      assert.ok(!afterBody.includes(forbidden), `${forbidden} must not sit beside the conversation`)
    }
    for (const required of ['chat-compose', 'chat-foot', '<textarea']) {
      assert.ok(afterBody.includes(required), required)
    }
    // And the footer is part of the dock, not a loose sibling below it.
    const dock = at('<div className="chat-dock">')
    const foot = at('<div className="chat-foot">')
    assert.ok(foot > dock, 'the footer line is inside the dock')
  })

  it('the welcome block and the all-six block are each used once, and both are inside the scroller', () => {
    assert.equal((jsx.match(/\{welcomeSuggestions\}/g) ?? []).length, 1)
    assert.equal((jsx.match(/\{allSuggestions\}/g) ?? []).length, 1)
  })

  it('the old <details> panel that sat beside the conversation is gone', () => {
    assert.ok(!/<details|<summary/.test(chatbot))
  })

  it('the toggle is an accessible disclosure that closes when a question is sent', () => {
    assert.match(jsx, /className="chat-suggest-toggle"\s*aria-expanded=\{suggestOpen\}\s*aria-controls="chat-suggest-panel"/)
    assert.match(jsx, /id="chat-suggest-panel"/)
    const send = chatbot.slice(chatbot.indexOf('async function sendMessage'), chatbot.indexOf('try {', chatbot.indexOf('async function sendMessage')))
    assert.match(send, /setSuggestOpen\(false\)/)
  })

  it('the honesty note moved into the welcome (it no longer costs permanent height)', () => {
    const welcome = jsx.slice(at('<div className="chat-welcome">'), at('<div\n          className="chat-log"'))
    assert.match(welcome, /t\('chat\.honesty'\)/)
  })
})

describe('FLEX: only the conversation flexes, with a floor, and nothing inside it shrinks', () => {
  it('the card is a flex column with a constrained height', () => {
    assert.match(css, /\.chat-card \{\s*display: flex;\s*flex-direction: column;\s*overflow: hidden;/)
    assert.match(css, /\.home-layout \.chat-hero \{\s*height: clamp\(600px/)
  })

  it('the header and the message box never shrink', () => {
    assert.match(css, /\.chat-head \{\s*display: flex;\s*flex: 0 0 auto;/)
    assert.match(css, /\.chat-compose \{\s*display: flex;\s*flex: 0 0 auto;/)
  })

  it('THE CONVERSATION TAKES WHAT IS LEFT (basis 0) AND CAN NOT BE SQUEEZED BELOW A FLOOR', () => {
    assert.match(css, /\.user-shell \.chat-hero \.chat-body \{[^}]*flex: 1 1 0;[^}]*min-height: 220px;/)
  })

  it('and it scrolls on its own', () => {
    const base = css.slice(css.indexOf('.chat-body {'), css.indexOf('}', css.indexOf('.chat-body {')))
    assert.match(base, /overflow-y: auto/)
  })

  it('NOTHING INSIDE A SCROLLING FLEX COLUMN MAY SHRINK (that clips a message instead of scrolling to it)', () => {
    assert.match(css, /\.chat-body > \* \{\s*flex-shrink: 0;/)
  })

  it('the chrome around the conversation is small: a compact header and a one-line footer', () => {
    assert.match(css, /\.chat-head \{[^}]*padding: 12px 22px/)
    assert.match(css, /\.chat-foot \{\s*display: flex;/)
  })

  it('the welcome and the six questions are compact on the first screen', () => {
    assert.match(css, /\.chat-welcome \{\s*padding: 20px 22px 18px;/)
    assert.match(css, /\.chat-question \{[^}]*min-height: 48px/)
    assert.match(css, /\.chat-questions \{[^}]*gap: 8px/)
  })

  it('the lookup, the expander and the honesty note are styled for INSIDE the conversation, not beside it', () => {
    assert.match(css, /\.chat-more-panel \{\s*display: flex;\s*flex-direction: column;/)
    assert.match(css, /\.user-shell \.chat-lookup select \{[^}]*width: 100%/)
    assert.match(css, /\.user-shell \.chat-welcome \.chat-honesty \{/)
    assert.ok(!/\.user-shell \.chat-body \.chat-quick/.test(css), 'the ticket-chip row styles are gone')
    assert.ok(!/\.user-shell \.chat-hero \.chat-honesty \{/.test(css), 'the old footer-honesty rule is gone')
  })
})

describe('PHONE: the message box is one row and the page does the scrolling', () => {
  // A tiny brace-depth reader: which rules sit at the top level of a block, and
  // which only inside a media or container query?
  function topLevel(block) {
    const text = block.replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = []
    let depth = 0
    let start = 0
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '{') {
        if (depth === 0) rules.push(text.slice(start, i).trim())
        depth += 1
      } else if (text[i] === '}') {
        depth -= 1
        if (depth === 0) start = i + 1
      }
    }
    return rules
  }

  const marker = css.indexOf('The assistant on a phone')
  assert.ok(marker > -1, 'the phone block must exist')
  const phoneBlock = css.slice(css.indexOf('*/', marker) + 2)

  it('DESKTOP IS NOT TOUCHED: apart from a few neutral rules, every phone rule is inside a query', () => {
    const outside = topLevel(phoneBlock).filter((selector) => !selector.startsWith('@'))
    // The first four are the layout fixes; the rest style the new "More
    // questions" expander and complaint list, which exist at every width.
    assert.deepEqual(outside.sort(), [
      '.chat-body .chat-error',
      '.chat-end',
      '.home-assistant',
      '.user-shell .sidebar-close',
      '.chat-more-toggle',
      '.chat-more-toggle:hover',
      '.chat-more-toggle .flip',
      '.chat-more-panel',
      '.chat-lookup',
      '.chat-more-panel .chat-lookup',
      '.chat-lookup label',
      '.user-shell .chat-lookup select',
      '.user-shell .chat-lookup select:focus',
    ].sort())
  })

  it('the narrow-column rules are keyed to the assistant’s OWN width, so a wide desktop never matches', () => {
    assert.match(phoneBlock, /\.home-assistant \{\s*container-type: inline-size;\s*container-name: assistant;/)
    assert.match(phoneBlock, /@container assistant \(max-width: 560px\) \{/)
  })

  it('THE THREE-ROW COMPOSER IS UNDONE: one row, round 48px buttons, no wrap', () => {
    const compact = phoneBlock.slice(phoneBlock.indexOf('@container assistant'), phoneBlock.indexOf('@media (max-width: 767px)'))
    assert.match(compact, /\.chat-compose \{\s*flex-wrap: nowrap;/)
    assert.match(compact, /\.user-shell \.chat-compose \.btn \{[^}]*width: 48px;[^}]*min-width: 48px;[^}]*min-height: 48px;[^}]*border-radius: 50%/)
    assert.match(compact, /\.user-shell \.chat-send span \{\s*display: none;/)
  })

  it('every phone touch target is at least 44px', () => {
    const compact = phoneBlock.slice(phoneBlock.indexOf('@container assistant'), phoneBlock.indexOf('@media (max-width: 767px)'))
    assert.match(compact, /\.chat-question \{[^}]*min-height: 44px/)
    assert.match(css, /\.chat-suggest-toggle \{[^}]*min-height: 44px/)
    assert.match(css, /\.chat-form-link \{[^}]*min-height: 44px/)
  })

  it('suggested questions wrap as compact chips instead of six full-width rows', () => {
    const compact = phoneBlock.slice(phoneBlock.indexOf('@container assistant'), phoneBlock.indexOf('@media (max-width: 767px)'))
    assert.match(compact, /\.chat-questions \{\s*display: flex;\s*flex-wrap: wrap;/)
    assert.match(compact, /\.chat-question \{[^}]*max-width: 100%/)
  })

  it('bubbles use the width and long words wrap', () => {
    const compact = phoneBlock.slice(phoneBlock.indexOf('@container assistant'), phoneBlock.indexOf('@media (max-width: 767px)'))
    assert.match(compact, /\.user-shell \.chat-avatar \{\s*display: none;/)
    assert.match(compact, /\.user-shell \.chat-bubble \{[^}]*overflow-wrap: anywhere/)
    assert.match(compact, /\.user-shell \.chat-message\.from-assistant \{\s*max-width: 96%;/)
  })

  it('the footer line is not shown in a narrow column; its link moves in with the suggestions', () => {
    const compact = phoneBlock.slice(phoneBlock.indexOf('@container assistant'), phoneBlock.indexOf('@media (max-width: 767px)'))
    assert.match(compact, /\.chat-foot \{\s*display: none;/)
    assert.match(compact, /\.chat-formrow \{\s*display: block;/)
    assert.match(css, /\.chat-formrow \{\s*display: none;/)
    // The link itself is rendered with the suggestions, inside the scroller.
    const formRow = chatbot.slice(chatbot.indexOf('const formRow = ('), chatbot.indexOf('const leadQuestions'))
    assert.match(formRow, /className="chat-formrow"[\s\S]*to="\/user\/new" className="chat-form-link"/)
    // And it is part of both suggestion blocks, which live in the scroller.
    assert.ok((chatbot.match(/\{formRow\}/g) ?? []).length >= 2)
  })

  const media = phoneBlock.slice(phoneBlock.indexOf('@media (max-width: 767px)'))

  it('ON A PHONE THERE IS ONE SCROLLBAR: the card grows and the page scrolls', () => {
    assert.match(media, /\.home-layout \.chat-hero \{[^}]*height: auto;[^}]*max-height: none;[^}]*overflow: visible;[^}]*overflow: clip;/)
    assert.match(media, /\.user-shell \.chat-hero \.chat-body \{[^}]*flex: 1 0 auto;[^}]*overflow: visible;/)
  })

  it('the card is at least a screen tall, so the message box rests at the bottom like a chat app', () => {
    assert.match(media, /min-height: 100vh;\s*min-height: 100dvh;/)
  })

  it('THE MESSAGE BOX IS PINNED JUST ABOVE THE TAB BAR, never under it', () => {
    assert.match(media, /\.chat-dock \{\s*position: sticky;\s*bottom: calc\(var\(--tabbar-h\) \+ env\(safe-area-inset-bottom, 0px\)\);/)
    // The offset is a pixel shorter than the bar, so there is no gap to peek through.
    assert.match(media, /--tabbar-h: 64px;/)
    assert.match(css, /\.mobile-tab \{[^}]*min-height: 60px/)
  })

  it('the newest message is scrolled clear of the pinned box', () => {
    assert.match(media, /\.chat-end \{\s*scroll-margin-bottom: 150px;/)
  })

  it('the card goes edge to edge and the page keeps room under the tab bar', () => {
    assert.match(media, /\.user-shell \.page-content:has\(\.home-layout\) \{\s*padding: 0 0 96px;/)
    assert.match(media, /\.user-shell \.chat-hero,\s*\.home-layout \.chat-hero \{[^}]*border-radius: 0/)
  })

  it('the squeezed page title and the stray drawer shadow are fixed', () => {
    assert.match(phoneBlock, /@media \(max-width: 480px\) \{\s*\.user-shell \.topbar-title \{\s*display: none;/)
    assert.match(phoneBlock, /@media \(max-width: 960px\) \{\s*\.user-shell \.sidebar:not\(\.open\) \{\s*box-shadow: none;/)
  })

  it('the drawer’s close button no longer shows beside the brand on a desktop', () => {
    assert.match(phoneBlock, /\.user-shell \.sidebar-close \{\s*display: none;/)
    assert.match(phoneBlock, /@media \(max-width: 960px\) \{\s*\.user-shell \.sidebar-close \{\s*display: inline-grid;/)
  })

  it('TABLET (768-960) KEEPS ITS EXISTING FIXED-HEIGHT LAYOUT: no phone rule applies there', () => {
    assert.match(css, /@media \(max-width: 960px\) \{\s*\.home-layout \{\s*grid-template-columns: minmax\(0, 1fr\)/)
    // 767, not 768: the phone rules stop one pixel short of a tablet.
    assert.ok(!/@media \(max-width: 768px\)[^{]*\{[^}]*chat-dock/.test(css))
    assert.ok(media.startsWith('@media (max-width: 767px)'))
  })
})

describe('BEHAVIOUR that the layout depends on', () => {
  it('NOTHING IS SCROLLED TO ON FIRST PAINT, so the welcome is seen', () => {
    // It used to scroll to the bottom on mount, which put the welcome out of sight.
    assert.match(chatbot, /const started =[\s\S]{0,260}moreOpen\s*if \(!started\) return/)
  })

  it('a phone scrolls the PAGE to a marker, instantly; a larger screen scrolls the conversation', () => {
    assert.match(chatbot, /window\.matchMedia\('\(max-width: 767px\)'\)\.matches/)
    assert.match(chatbot, /endRef\.current\?\.scrollIntoView\(\{ block: 'nearest', behavior: 'instant' \}\)/)
    assert.match(chatbot, /node\.scrollTop = node\.scrollHeight/)
  })

  it('an empty message box returns to its resting height (a wrapped placeholder inflated it)', () => {
    assert.match(chatbot, /node\.style\.height = ''\s*if \(input\) node\.style\.height = `\$\{Math\.min\(node\.scrollHeight, MAX_INPUT_HEIGHT\)\}px`/)
  })

  it('the phone gets a short placeholder that fits, chosen by a media-query hook', () => {
    assert.match(chatbot, /const phone = useMediaQuery\('\(max-width: 767px\)'\)/)
    const hook = code(read('user', 'useMediaQuery.js'))
    assert.match(hook, /useSyncExternalStore/)
    assert.match(hook, /window\.matchMedia\(query\)/)
    assert.match(hook, /addEventListener\('change', notify\)/)
    assert.match(hook, /removeEventListener\('change', notify\)/)
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      assert.ok(table['chat.placeholderShort'], name)
      assert.ok([...table['chat.placeholderShort']].length <= 20, `${name}: short enough for a 320px box`)
    }
    assert.ok(/[ऀ-ॿ]/.test(hi['chat.placeholderShort']) && /[ऀ-ॿ]/.test(mr['chat.placeholderShort']))
  })

  it('SEND HAS A NAME EVEN WHEN ITS WORD IS HIDDEN (icon-only on a phone)', () => {
    assert.match(chatbot, /className="btn btn-primary chat-send"\s*disabled=\{sending \|\| !input\.trim\(\)\}\s*aria-label=\{t\('chat\.send'\)\}/)
  })

  it('a failed message sits in the conversation, where the eye is, with its retry', () => {
    const body = jsx.slice(at('<div className="chat-body"'), at('<div className="chat-dock">'))
    assert.match(body, /\{error && \(\s*<div className="form-error chat-error" role="alert">/)
    assert.match(body, /sendMessage\(failedText, \{ retry: true \}\)/)
  })

  it('the existing behaviour is intact: Enter, Shift+Enter, composition, voice, one chat call', () => {
    assert.match(chatbot, /event\.key !== 'Enter' \|\| event\.shiftKey \|\| event\.nativeEvent\?\.isComposing/)
    assert.match(chatbot, /\{voiceSupported && \(/)
    assert.match(chatbot, /recognitionRef\.current\?\.abort\(\)/)
    assert.equal((chatbot.match(/api\.sendChatMessage/g) ?? []).length, 1)
    assert.equal((chatbot.match(/api\.createMyGrievance/g) ?? []).length, 1)
    assert.match(chatbot, /<RichText text=\{message\.text\} \/>/)
  })
})
