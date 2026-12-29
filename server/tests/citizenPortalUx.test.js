import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'


// ---------------------------------------------------------------------------
// The citizen portal redesign: behaviour that can be proved without a browser.
//
// TWO KINDS OF CHECK, KEPT APART.
//   * The pure helpers (pending count, title, notification wording) are IMPORTED
//     AND RUN.
//   * Screens are STATIC SOURCE ASSERTIONS, like every other UI test here - the
//     repository has no frontend test runner and adding one would be a new
//     dependency. They prove the source cannot do a given wrong thing. They do
//     NOT prove what React paints, how it looks, contrast, touch comfort on a
//     real phone, voice input, or how Devanagari renders. Those need a browser
//     and a person, and have not been done.
//
// Read-only. No server, no database, no model.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (...parts) => fs.readFileSync(path.join(frontend, ...parts), 'utf8')
const load = (...parts) => import(pathToFileURL(path.join(frontend, ...parts)).href)
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

const logic = await load('user', 'portalLogic.js')
const notices = await load('user', 'notificationText.js')
const { translatorFor } = await load('i18n', 'translate.js')
const t = translatorFor('en')
const tHi = translatorFor('hi')

describe('pending is Received + In progress + Priority review - everything not resolved', () => {
  it('IS COUNTED FROM THE CITIZEN’S OWN COMPLAINT LIST, each complaint exactly once', () => {
    // GET /api/my/summary reports `pending`, but that counts status 'open'
    // ALONE, and its `escalated` overlaps open and in-progress - so its
    // columns did not add up. One list, one definition instead.
    const list = [
      { status: 'open' },
      { status: 'open' },
      { status: 'in-progress' },
      { status: 'in-progress', escalated: true },
      { status: 'escalated' },
      { status: 'resolved' },
      { status: 'resolved', escalated: true },
    ]
    const counts = logic.complaintCounts(list)
    assert.deepEqual(counts, { total: 7, pending: 5, open: 2, inProgress: 1, escalated: 2, resolved: 2 })
    assert.equal(counts.open + counts.inProgress + counts.escalated + counts.resolved, counts.total)
    assert.equal(counts.pending, counts.open + counts.inProgress + counts.escalated)
  })

  it('an escalated complaint is counted once, under Priority review - never also as in progress', () => {
    const counts = logic.complaintCounts([{ status: 'in-progress', escalated: true }])
    assert.equal(counts.escalated, 1)
    assert.equal(counts.inProgress, 0)
    assert.equal(counts.pending, 1)
  })

  it('an unrecognised status is treated as still waiting, not dropped', () => {
    const counts = logic.complaintCounts([{ status: 'something-new' }, {}])
    assert.equal(counts.open, 2)
    assert.equal(counts.total, 2)
  })

  it('survives a missing or malformed list', () => {
    for (const bad of [null, undefined, {}, 'x', 5]) {
      assert.deepEqual(logic.complaintCounts(bad), { total: 0, pending: 0, open: 0, inProgress: 0, escalated: 0, resolved: 0 })
    }
  })

  it('isPending is "anything but resolved", matching the assistant’s count', () => {
    for (const status of ['open', 'in-progress', 'escalated']) {
      assert.equal(logic.isPending({ status }), true)
    }
    assert.equal(logic.isPending({ status: 'resolved' }), false)
  })

  it('the home panel counts from the list, and reads neither summary column', () => {
    const panel = code(read('user', 'ComplaintsPanel.jsx'))
    const dashboard = code(read('user', 'UserDashboard.jsx'))
    assert.match(panel, /const counts = complaintCounts\(complaints\)/)
    assert.match(dashboard, /api\.listMyGrievances\(\)/)
    // /api/my/summary is not used here: its `pending` is the open-only count
    // and its `escalated` overlaps the other statuses.
    assert.ok(!/mySummary|summary\?\.|summary\./.test(dashboard + panel), 'must not read the summary columns')
  })

  it('the status shown prefers Priority review over the stored status, and Resolved always wins', () => {
    assert.equal(logic.displayStatus({ status: 'open', escalated: true }), 'escalated')
    assert.equal(logic.displayStatus({ status: 'in-progress', escalated: true }), 'escalated')
    assert.equal(logic.displayStatus({ status: 'resolved', escalated: true }), 'resolved')
    assert.equal(logic.displayStatus({ status: 'in-progress' }), 'in-progress')
    assert.equal(logic.displayStatus(null), 'open')
  })

  it('the backend status semantics were not touched: still exactly four values', () => {
    const constants = read('utils', 'constants.js')
    for (const status of ['open', 'in-progress', 'resolved', 'escalated']) {
      assert.match(constants, new RegExp(`'${status}'`))
    }
  })
})

describe('the title is made from the description, so the citizen answers one question', () => {
  it('keeps the first sentence', () => {
    assert.equal(
      logic.deriveTitle('Water has not come for three days. We have children at home.'),
      'Water has not come for three days.',
    )
    assert.equal(logic.deriveTitle('नल में तीन दिन से पानी नहीं आया। बच्चे परेशान हैं।'), 'नल में तीन दिन से पानी नहीं आया।')
  })

  it('shortens a long one at a word boundary, with an ellipsis, to at most 100 characters', () => {
    const long = `${'streetlight is broken near the temple '.repeat(6)}`.trim()
    const title = logic.deriveTitle(long)
    assert.ok(title.length <= 100, `${title.length}`)
    assert.ok(title.endsWith('…'))
    assert.ok(!/\s…$/.test(title))
  })

  it('collapses whitespace and returns an empty string for nothing', () => {
    assert.equal(logic.deriveTitle('  garbage \n\n not   picked up  '), 'garbage not picked up')
    assert.equal(logic.deriveTitle(''), '')
    assert.equal(logic.deriveTitle(null), '')
  })
})

describe('server notification wording is recognised, and falls back to the original', () => {
  it('translates each template the server really uses', () => {
    assert.equal(
      notices.notificationMessage('Your complaint GRV-2026-1048 has been registered and routed to Water Board.', tHi),
      tHi('notif.msg.registered', { id: 'GRV-2026-1048', department: 'Water Board' }),
    )
    assert.equal(
      notices.notificationMessage('Your complaint GRV-1 has been reopened for review.', tHi),
      tHi('notif.msg.reopened', { id: 'GRV-1' }),
    )
    assert.equal(
      notices.notificationMessage('Your complaint GRV-1 has been escalated for priority review.', tHi),
      tHi('notif.msg.escalated', { id: 'GRV-1' }),
    )
    assert.match(notices.notificationMessage('Your complaint GRV-1 is now In progress.', tHi), /GRV-1/)
    assert.equal(notices.notificationTitle('Complaint registered', tHi), tHi('notif.title.registered'))
    assert.equal(notices.timelineAction('Case reopened by citizen', tHi), tHi('timeline.reopened'))
    assert.equal(notices.timelineAction('Grievance submitted', tHi), tHi('timeline.submitted'))
    assert.equal(
      notices.timelineAction('Status changed to In progress', tHi),
      tHi('timeline.statusChanged', { status: tHi('status.in-progress') }),
    )
  })

  it('AN OFFICER’S TEXT IS NEVER TRANSLATED OR ALTERED, only appended', () => {
    const note = 'The pipe was replaced on 4 March. Please run the tap for ten minutes.'
    const message = notices.notificationMessage(`Your complaint GRV-9 has been resolved. ${note}`, tHi)
    assert.ok(message.endsWith(note), message)
    assert.ok(message.startsWith(tHi('notif.msg.resolved', { id: 'GRV-9' })))
  })

  it('AN UNRECOGNISED SENTENCE IS SHOWN EXACTLY AS THE SERVER WROTE IT', () => {
    for (const text of ['A brand new server message.', '', 'Your complaint is delayed.']) {
      assert.equal(notices.notificationMessage(text, tHi), text)
      assert.equal(notices.notificationTitle(text, tHi), text)
      assert.equal(notices.timelineAction(text, tHi), text)
    }
    assert.equal(notices.notificationMessage(undefined, tHi), '')
  })

  it('English output is the same meaning as what the server sends', () => {
    assert.match(
      notices.notificationMessage('Your complaint GRV-1 has been registered and routed to Public Works.', t),
      /GRV-1.*Public Works/,
    )
  })

  it('THE TEMPLATES STILL EXIST IN THE SERVER SOURCE - drift is caught here, not by a citizen', () => {
    // If someone rewords a server message, the mapping above silently stops
    // matching and the citizen gets English. This fails first instead.
    const server = (file) => fs.readFileSync(path.join(repoRoot, 'server', 'src', ...file), 'utf8')
    const my = server(['routes', 'my.js'])
    assert.match(my, /has been registered and routed to/)
    assert.match(my, /has been reopened for review/)
    assert.match(server(['routes', 'proposals.js']), /has been resolved\./)
    assert.match(server(['agents', 'pipeline.js']), /has been escalated for priority review/)
    assert.match(server(['routes', 'grievances.js']), /is now \$\{/)
  })
})

describe('the complaint form does not guess the problem type', () => {
  const form = read('user', 'UserNewComplaint.jsx')
  const body = code(form)

  it('HAS NO CATEGORY OR PRIORITY DROPDOWN AND NO <select> AT ALL', () => {
    assert.ok(!/<select/i.test(body))
    assert.ok(!/CATEGORY_OPTIONS|PRIORITY_OPTIONS/.test(body.replace(/KIND_VALUES/g, '')))
    assert.ok(!/name="(category|priority|title|email|phone)"/.test(body))
  })

  it('NEVER DEFAULTS TO INFRASTRUCTURE (or to any category)', () => {
    assert.ok(!/'Infrastructure'/.test(body))
    assert.ok(!/category:\s*[^,\n]*\?\?\s*'/.test(body))
    assert.ok(!/useState\(['"]Infrastructure/.test(body))
  })

  it('SENDS ONLY A CATEGORY THAT WAS WORKED OUT OR CHOSEN, and sends nothing without one', () => {
    assert.match(body, /if \(!kind\) return/)
    assert.match(body, /category: kind,/)
    // The submit button exists only once there is a kind.
    assert.match(body, /\{kind && \(\s*<button[\s\S]{0,120}onClick=\{handleSubmit\}/)
  })

  it('ASKS THE SERVER’S OWN CLASSIFIER, which writes nothing', () => {
    assert.match(body, /api\.sendChatMessage\(\{/)
    assert.match(body, /response\?\.draft\?\.category/)
    assert.match(body, /isKnownKind\(found\) \? found : null/)
    // The chat endpoint is the only thing consulted before submission.
    assert.equal((body.match(/api\.createMyGrievance/g) ?? []).length, 1)
  })

  it('WHEN THE SERVER CANNOT TELL, THE CITIZEN IS ASKED rather than assigned a category', () => {
    assert.match(body, /setNeedsChoice\(found === null\)/)
    assert.match(body, /KIND_VALUES\.map\(\(value\) =>/)
    assert.match(body, /onClick=\{\(\) => chooseKind\(value\)\}/)
    assert.match(body, /t\('form\.clarify\.title'\)/)
  })

  it('a kind is trusted only for the exact text it came from', () => {
    assert.match(body, /classifiedFor === description/)
  })

  it('NOTHING IS SUBMITTED SILENTLY: there is a review step before the one create call', () => {
    assert.match(body, /phase === 'review'/)
    assert.match(body, /onSubmit=\{handleReview\}/)
    // Submitting the edit form only moves to review; it never creates.
    const review = body.slice(body.indexOf('async function handleReview'), body.indexOf('function chooseKind'))
    assert.ok(!/createMyGrievance/.test(review))
  })

  it('does not claim a department before the server has decided one', () => {
    const review = body.slice(body.indexOf("if (phase === 'review')"), body.indexOf('// ---- step one'))
    assert.ok(!/created\.department|labelFor\('dept'/.test(review), 'no department in the review step')
    assert.match(review, /form\.review\.routing/)
    assert.match(t('form.review.routing'), /after you submit|as soon as|on your ticket/i)
  })

  it('still sends the location and the optional photos the way it did', () => {
    assert.match(body, /location: form\.location\.trim\(\)/)
    assert.match(body, /<EvidencePicker/)
    assert.match(body, /uploadStagedEvidence\(/)
    assert.match(body, /useEvidenceLocation\(\)/)
  })

  it('priority is no longer sent, so the server’s default applies (as it did before)', () => {
    const create = body.slice(body.indexOf('api.createMyGrievance('), body.indexOf('})', body.indexOf('api.createMyGrievance(')))
    assert.ok(!/priority/.test(create))
  })

  it('the minimum description length is modest', () => {
    assert.match(body, /description\.length < 10/)
  })
})

describe('the success screen stays until the citizen leaves, and shows what the server recorded', () => {
  const form = code(read('user', 'UserNewComplaint.jsx'))

  it('THERE IS NO TIMED REDIRECT', () => {
    assert.ok(!/navigate\(/.test(form), 'no programmatic navigation')
    assert.ok(!/useNavigate/.test(form))
    // The only timer left clears the "Copied" tick.
    const timers = form.match(/setTimeout\(/g) ?? []
    assert.equal(timers.length, 1, 'exactly one timer')
    assert.match(form, /window\.setTimeout\(\(\) => setCopied\(false\), \d+\)/)
  })

  it('has a copy-ticket button that does not claim success when the clipboard refuses', () => {
    assert.match(form, /navigator\.clipboard\.writeText\(created\.id\)/)
    assert.match(form, /setCopied\(true\)/)
    assert.match(form, /catch \{[\s\S]{0,200}setCopied\(false\)/)
    assert.match(form, /navigator\.clipboard &&/, 'the button is hidden where there is no clipboard')
  })

  it('SHOWS THE REAL dueAt, department and category the server returned', () => {
    assert.match(form, /created\.dueAt/)
    assert.match(form, /dateText\(created\.dueAt, language\)/)
    assert.match(form, /created\.department/)
    assert.match(form, /created\.category/)
    assert.match(t('form.success.dueNote'), /target set for this kind of complaint, not a promise/i)
  })

  it('does not promise email, SMS or WhatsApp delivery', () => {
    const en = read('i18n', 'messages', 'en.js')
    assert.ok(!/(e-?mail|sms|whatsapp|text message)/i.test(en.replace(/'auth\.[^\n]*\n/g, '').replace(/'profile\.email[^\n]*\n/g, '')))
    assert.match(t('form.success.updates'), /in this portal/i)
  })

  it('lets the citizen go on: view, register another, or go home', () => {
    assert.match(form, /to=\{`\/user\/complaints\/\$\{created\.id\}`\}/)
    assert.match(form, /onClick=\{startAnother\}/)
    assert.match(form, /to="\/user"/)
  })

  it('the complaint is registered before any photo is uploaded, as before', () => {
    assert.ok(form.indexOf('setCreated(result)') < form.indexOf('uploadStagedEvidence('))
  })
})

describe('the shell: home is the assistant, and phones get a bottom bar', () => {
  const layout = code(read('user', 'UserLayout.jsx'))
  const sidebar = code(read('user', 'UserSidebar.jsx'))
  const topbar = code(read('user', 'UserTopbar.jsx'))
  const tabbar = code(read('user', 'MobileTabBar.jsx'))
  const dashboard = code(read('user', 'UserDashboard.jsx'))
  const chatbot = code(read('user', 'Chatbot.jsx'))

  it('HOME RENDERS THE ASSISTANT FIRST', () => {
    assert.match(dashboard, /<Chatbot complaints=\{recentComplaints\(complaints, complaints\?\.length \?\? 0\)\}/)
    // First in the source - so first for a screen reader and first when the
    // columns stack on a phone - and the panel follows it.
    assert.ok(dashboard.indexOf('<Chatbot') < dashboard.indexOf('<ComplaintsPanel'))
  })

  it('there is a skip link and a main landmark to jump to', () => {
    assert.match(layout, /className="skip-link" href="#main-content"/)
    assert.match(layout, /<main className="page-content" id="main-content" tabIndex=\{-1\}>/)
  })

  it('there is a bottom tab bar with the four things citizens do', () => {
    assert.match(layout, /<MobileTabBar unread=\{unread\} \/>/)
    for (const to of ["'/user'", "'/user/complaints'", "'/user/new'", "'/user/notifications'"]) {
      assert.ok(tabbar.includes(`to: ${to}`), to)
    }
    assert.match(tabbar, /<nav className="mobile-tabbar" aria-label=/)
  })

  it('the tab bar is hidden on desktop and shown at the sidebar-drawer breakpoint', () => {
    const css = read('index.css')
    assert.match(css, /\.mobile-tabbar \{\s*display: none;\s*\}/)
    // From the tab-bar section on; the sign-in block appended after it has
    // its own 960px query.
    const shown = css.slice(css.indexOf('phone navigation: a bottom tab bar'))
    assert.match(shown, /\.mobile-tabbar \{[\s\S]*?position: fixed/)
    assert.match(shown, /\.user-shell \.page-content \{\s*padding-bottom: 96px/, 'content clears the bar')
  })

  it('the header has the language control and NO fake service indicator', () => {
    assert.match(topbar, /<LanguageSwitch \/>/)
    for (const [name, source] of [['topbar', topbar], ['sidebar', sidebar], ['dashboard', dashboard]]) {
      assert.ok(!/live-pill|Citizen services online|Secure session|Verified citizen session/i.test(source), name)
      assert.ok(!/pulse/i.test(source), `${name} must not pulse a status dot`)
    }
  })

  it('the form page no longer has a "Live" pill, an agent panel or a priority picker', () => {
    const form = code(read('user', 'UserNewComplaint.jsx'))
    assert.ok(!/live-pill|>Live<|agent/i.test(form))
  })

  it('the chat is an accessible live region', () => {
    assert.match(chatbot, /role="log"/)
    assert.match(chatbot, /aria-live="polite"/)
    assert.match(chatbot, /aria-label=\{t\('chat\.inputLabel'\)\}/)
    assert.match(chatbot, /role="alert"/, 'errors are announced')
  })

  it('the sidebar has no separate AI Assistant item any more, and no agent names', () => {
    assert.ok(!/\/user\/assistant/.test(sidebar))
    assert.ok(!/agent/i.test(sidebar + topbar + dashboard))
  })

  it('the deep link /user/assistant still works', () => {
    assert.match(code(read('App.jsx')), /path="assistant" element=\{<UserAssistant \/>\}/)
  })

  it('the language switch is labelled in each language’s own name and exposes its state', () => {
    const lang = code(read('components', 'LanguageSwitch.jsx'))
    assert.match(lang, /aria-pressed=\{language === item\.value\}/)
    assert.match(lang, /lang=\{item\.htmlLang\}/)
    assert.match(lang, /role="group"/)
  })
})

describe('My complaints is simple', () => {
  const page = code(read('user', 'MyComplaints.jsx'))

  it('filters by All / Pending / Resolved and keeps search', () => {
    assert.match(page, /const FILTERS = \['all', 'pending', 'resolved'\]/)
    assert.match(page, /type="search"|aria-label=\{t\('complaints\.searchLabel'\)\}/)
  })

  it('no priority, category or sort controls, and no <select>', () => {
    assert.ok(!/<select/i.test(page))
    assert.ok(!/PRIORITY_OPTIONS|PriorityBadge|setPriority|setSort|setCategory/.test(page))
  })

  it('the Pending chip uses the same definition as the home screen and the assistant', () => {
    assert.match(page, /isPending\(complaint\)/)
  })
})

describe('sizes and touch targets', () => {
  const css = read('index.css')
  // Everything after the block's own header comment.
  const marker = css.indexOf('Citizen portal - readable sizes')
  assert.ok(marker > -1, 'the citizen block must exist')
  const portal = css.slice(css.indexOf('*/', marker) + 2)

  it('the larger sizing is SCOPED to the citizen shell and sign-in pages', () => {
    // Comments removed first, or their prose would be read as selectors.
    const rules = portal.replace(/\/\*[\s\S]*?\*\//g, '')
    const selectors = [...rules.matchAll(/^([^\s{}@/][^{}]*)\{/gm)].map((m) => m[1])
    const unscoped = selectors
      .flatMap((list) => list.split(','))
      .map((selector) => selector.trim())
      .filter(Boolean)
      .filter((selector) => !/^(\.user-shell|\.auth-page|\.auth-lang|\.skip-link|#main-content|\.lang-|\.home-|\.chat-|\.clarify-|\.complaint-review|\.review-facts|\.success-|\.sidebar-note|\.mobile-tab|\.user-shell\s|\.auth-|\.role-|\.field-error|\.cp-|\.rich-)/.test(selector))
      .filter((selector) => !/^(0%|50%|100%|from|to)$/.test(selector))
    assert.deepEqual(unscoped, [], 'a citizen-only rule would change admin/officer screens')
  })

  it('NO CITIZEN TEXT RULE IN THE NEW BLOCK IS BELOW 14px, and body text is 16px', () => {
    const sizes = [...portal.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]))
    assert.ok(sizes.length > 20)
    // 11px is allowed only for the unread-count badge on the tab bar.
    const small = sizes.filter((size) => size < 14)
    assert.ok(small.length <= 2, `font sizes under 14px: ${small}`)
    assert.match(portal, /\.user-shell,\s*\.auth-page \{[\s\S]*?font-size: 16px/)
  })

  it('interactive elements are at least 44px tall and inputs are 16px (no iOS zoom)', () => {
    assert.match(portal, /\.user-shell \.btn,[\s\S]*?min-height: 44px/)
    assert.match(portal, /\.lang-switch-btn \{[^}]*min-height: 44px/)
    assert.match(portal, /\.user-shell input,[\s\S]*?\{\s*min-height: 44px;\s*font-size: 16px/)
    assert.match(portal, /\.mobile-tab \{[^}]*min-height: 60px/)
  })

  it('keyboard focus is clearly visible', () => {
    assert.match(portal, /:focus-visible \{\s*outline: 3px solid/)
  })

  it('motion is reduced when the person asks for that', () => {
    // Folded into the existing reduced-motion block rather than a second one.
    const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
    assert.match(reduced, /\.user-shell \*,\s*\.auth-page \* \{[^}]*transition-duration: 0\.01ms/)
    assert.match(reduced, /\.skeleton-line\s*\{[^}]*animation: none/)
  })
})

describe('Devanagari is rendered with a real font, not whatever the device picks', () => {
  it('the page loads Noto Sans Devanagari and the portal font stack names it', () => {
    const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8')
    assert.match(html, /family=Noto\+Sans\+Devanagari/)
    assert.match(read('index.css'), /\.user-shell,\s*\.auth-page \{\s*font-family:[\s\S]*?'Noto Sans Devanagari'/)
  })

  it('and the Windows/Android system fallbacks are listed too, for an offline first load', () => {
    assert.match(read('index.css'), /'Nirmala UI', 'Mangal'/)
  })
})
