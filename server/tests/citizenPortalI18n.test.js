import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The citizen portal in three languages.
//
// WHAT THESE PROVE. That the dictionaries are complete and consistent, that the
// translator behaves, that every key a screen asks for exists, that the date
// and deadline helpers speak the chosen language, and that nothing a citizen
// reads contains developer vocabulary. The modules under src/i18n are pure, so
// they are imported and RUN here rather than read as text.
//
// WHAT THEY CANNOT PROVE. That a sentence is good Hindi or Marathi, or how any
// of it looks. A human who reads both languages must review the wording, and a
// browser must show it; neither has been done by these tests.
//
// Read-only: opens source files and imports pure modules. No server, no DB.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const load = (relative) => import(pathToFileURL(path.join(frontend, relative)).href)
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const translate = await load(path.join('i18n', 'translate.js'))
const relative = await load(path.join('i18n', 'relative.js'))
const { default: en } = await load(path.join('i18n', 'messages', 'en.js'))
const { default: hi } = await load(path.join('i18n', 'messages', 'hi.js'))
const { default: mr } = await load(path.join('i18n', 'messages', 'mr.js'))

const DEVANAGARI = /[ऀ-ॿ]/
const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

/** Every source file under src, with comments removed. */
function sourceFiles(dir = frontend, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, found)
    else if (/\.(jsx?|mjs)$/.test(entry.name)) found.push(full)
  }
  return found
}
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

describe('dictionaries: Hindi and Marathi are complete and consistent with English', () => {
  it('HAVE EXACTLY THE SAME KEYS AS ENGLISH', () => {
    const reference = Object.keys(en).sort()
    for (const [name, table] of [['hi', hi], ['mr', mr]]) {
      const keys = Object.keys(table).sort()
      assert.deepEqual(
        reference.filter((key) => !keys.includes(key)),
        [],
        `${name} is missing keys`,
      )
      assert.deepEqual(
        keys.filter((key) => !reference.includes(key)),
        [],
        `${name} has keys English does not`,
      )
    }
  })

  it('USE THE SAME {placeholders} AS ENGLISH, so a value is never dropped or invented', () => {
    for (const [name, table] of [['hi', hi], ['mr', mr]]) {
      for (const key of Object.keys(en)) {
        assert.deepEqual(
          placeholders(table[key]),
          placeholders(en[key]),
          `${name}: ${key} placeholders differ from English`,
        )
      }
    }
  })

  it('every value is a non-empty string', () => {
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      for (const [key, value] of Object.entries(table)) {
        assert.equal(typeof value, 'string', `${name}.${key}`)
        assert.ok(value.trim().length > 0, `${name}.${key} is empty`)
      }
    }
  })

  it('HINDI AND MARATHI ARE REALLY DEVANAGARI, not English under another key', () => {
    // Only a short, explicit list may stay Latin: the language names, a dash,
    // and the English note (shown when the citizen wrote in English).
    const MAY_BE_LATIN = new Set(['lang.en', 'common.none', 'chat.langNote.en'])
    for (const [name, table] of [['hi', hi], ['mr', mr]]) {
      const latinOnly = Object.entries(table)
        .filter(([key, value]) => !DEVANAGARI.test(value) && !MAY_BE_LATIN.has(key))
        .map(([key]) => key)
      assert.deepEqual(latinOnly, [], `${name} has untranslated values`)
    }
  })

  it('the two Devanagari languages do not share one wording by accident', () => {
    // Hindi and Marathi share a script and some words, but a table that is
    // largely identical is a copy rather than a translation.
    const keys = Object.keys(en).filter((key) => !key.startsWith('lang.') && key !== 'common.none')
    const same = keys.filter((key) => hi[key] === mr[key])
    assert.ok(
      same.length / keys.length < 0.12,
      `${same.length} of ${keys.length} values are identical in hi and mr: ${same.slice(0, 8).join(', ')}`,
    )
  })

  it('the language names are written in their own language, never translated', () => {
    for (const table of [en, hi, mr]) {
      assert.equal(table['lang.en'], 'English')
      assert.equal(table['lang.hi'], 'हिंदी')
      assert.equal(table['lang.mr'], 'मराठी')
    }
  })
})

describe('translator behaviour', () => {
  it('returns the wording in the chosen language and fills placeholders', () => {
    assert.equal(translate.translate('en', 'nav.unread', { n: 3 }), '3 unread')
    assert.match(translate.translate('hi', 'nav.unread', { n: 3 }), /3/)
    assert.match(translate.translate('mr', 'nav.unread', { n: 3 }), /3/)
    assert.ok(DEVANAGARI.test(translate.translate('mr', 'nav.home')))
  })

  it('FALLS BACK TO ENGLISH, THEN TO THE KEY ITSELF, never to a blank', () => {
    assert.equal(translate.translate('hi', 'no.such.key'), 'no.such.key')
    assert.equal(translate.translate('xx', 'nav.home'), en['nav.home'])
    assert.equal(translate.translate(undefined, 'nav.home'), en['nav.home'])
  })

  it('leaves an unfilled placeholder visible rather than printing "undefined"', () => {
    assert.equal(translate.translate('en', 'nav.unread', {}), en['nav.unread'])
    assert.ok(!/undefined/.test(translate.translate('en', 'nav.unread', { other: 1 })))
  })

  it('OWN-PROPERTY LOOKUPS ONLY: a prototype name is not a message', () => {
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.equal(translate.translate('en', key), key)
      assert.equal(translate.isKnownKey(key), false)
    }
  })

  it('normalises language codes and maps each to a real <html lang>', () => {
    assert.equal(translate.normalizeLanguage('hi'), 'hi')
    // Exact codes only: the server reports lower-case ones, and anything else
    // is safer as English than guessed at.
    assert.equal(translate.normalizeLanguage('HI'), 'en')
    assert.equal(translate.normalizeLanguage('fr'), 'en')
    assert.equal(translate.normalizeLanguage(null), 'en')
    assert.equal(translate.htmlLangFor('hi'), 'hi')
    assert.equal(translate.htmlLangFor('mr'), 'mr')
    assert.equal(translate.htmlLangFor('zz'), 'en')
    assert.equal(translate.localeFor('mr'), 'mr-IN')
  })

  it('THE CHOICE IS REMEMBERED, and a bad stored value is ignored', () => {
    const memory = new Map()
    const storage = {
      getItem: (key) => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => memory.set(key, String(value)),
    }
    assert.equal(translate.readStoredLanguage(storage), 'en')
    translate.storeLanguage('mr', storage)
    assert.equal(memory.get(translate.LANGUAGE_STORAGE_KEY), 'mr')
    assert.equal(translate.readStoredLanguage(storage), 'mr')
    memory.set(translate.LANGUAGE_STORAGE_KEY, '<script>')
    assert.equal(translate.readStoredLanguage(storage), 'en')
  })

  it('a storage that throws never breaks the page', () => {
    const broken = {
      getItem() {
        throw new Error('blocked')
      },
      setItem() {
        throw new Error('blocked')
      },
    }
    assert.equal(translate.readStoredLanguage(broken), 'en')
    assert.doesNotThrow(() => translate.storeLanguage('hi', broken))
  })
})

describe('dates, relative times and deadlines speak the chosen language', () => {
  const t = (language) => translate.translatorFor(language)
  const NOW = Date.parse('2026-03-10T12:00:00Z')
  const minutesAgo = (n) => new Date(NOW - n * 60000).toISOString()

  it('relative time is worded through the dictionary', () => {
    assert.equal(relative.timeAgoText(minutesAgo(0), t('en'), NOW), 'just now')
    assert.match(relative.timeAgoText(minutesAgo(5), t('en'), NOW), /5 min/)
    assert.match(relative.timeAgoText(minutesAgo(180), t('en'), NOW), /3 h/)
    assert.match(relative.timeAgoText(minutesAgo(60 * 24 * 4), t('en'), NOW), /4 d/)
    for (const language of ['hi', 'mr']) {
      assert.ok(DEVANAGARI.test(relative.timeAgoText(minutesAgo(5), t(language), NOW)))
    }
  })

  it('an invalid or missing date is a dash, never "Invalid Date" or NaN', () => {
    for (const bad of [null, undefined, '', 'not a date']) {
      assert.equal(relative.dateText(bad, 'en'), '—')
      assert.equal(relative.dateTimeText(bad, 'hi'), '—')
      assert.equal(relative.timeAgoText(bad, t('en'), NOW), '—')
    }
  })

  it('a deadline is described from the SERVER’S dueAt, with the right tone', () => {
    const ahead = (hours) => new Date(NOW + hours * 3600000).toISOString()
    assert.equal(relative.slaText(ahead(72), t('en'), NOW).tone, 'ok')
    assert.equal(relative.slaText(ahead(4), t('en'), NOW).tone, 'warning')
    assert.equal(relative.slaText(ahead(-5), t('en'), NOW).tone, 'danger')
    assert.match(relative.slaText(ahead(72), t('en'), NOW).text, /3 d/)
    assert.match(relative.slaText(ahead(-5), t('en'), NOW).text, /over|overdue|past/i)
    assert.equal(relative.slaText(null, t('en'), NOW).text, en['sla.none'])
    assert.ok(DEVANAGARI.test(relative.slaText(ahead(72), t('hi'), NOW).text))
  })

  it('dates use the language’s own locale', () => {
    const hindi = relative.dateText('2026-03-10T12:00:00Z', 'hi')
    assert.ok(hindi.length > 5 && hindi !== '—')
    assert.notEqual(hindi, relative.dateText('2026-03-10T12:00:00Z', 'en'))
  })
})

describe('every key a screen asks for exists', () => {
  const NAMESPACES = [
    'common', 'lang', 'nav', 'title', 'topbar', 'status', 'statusPlain', 'time', 'sla', 'home',
    'chat', 'form', 'kind', 'dept', 'evidence', 'image', 'complaints', 'detail', 'timeline',
    'notif', 'profile', 'auth',
  ]
  const KEY_LITERAL = new RegExp(`'((?:${NAMESPACES.join('|')})(?:\\.[A-Za-z0-9-]+)+)'`, 'g')
  const files = sourceFiles().filter((file) => !file.includes(`${path.sep}messages${path.sep}`))

  it('EVERY LITERAL KEY IN THE SOURCE IS IN THE ENGLISH DICTIONARY', () => {
    const missing = []
    for (const file of files) {
      const code = stripComments(fs.readFileSync(file, 'utf8'))
      for (const match of code.matchAll(KEY_LITERAL)) {
        // 'detail.step.${step}' style keys are checked below; this is only
        // complete literals.
        if (!Object.hasOwn(en, match[1])) {
          missing.push(`${path.relative(frontend, file)}: ${match[1]}`)
        }
      }
    }
    assert.deepEqual(missing, [])
  })

  it('every DYNAMIC key (a template literal) has a real family behind it', () => {
    const missing = []
    for (const file of files) {
      const code = stripComments(fs.readFileSync(file, 'utf8'))
      for (const match of code.matchAll(/`((?:[a-zA-Z]+)(?:\.[a-zA-Z-]+)*\.)\$\{/g)) {
        const prefix = match[1]
        if (!NAMESPACES.includes(prefix.split('.')[0])) continue
        if (!Object.keys(en).some((key) => key.startsWith(prefix))) {
          missing.push(`${path.relative(frontend, file)}: ${prefix}*`)
        }
      }
    }
    assert.deepEqual(missing, [])
  })

  it('the dynamic families are complete for every value they can take', () => {
    const statuses = ['open', 'in-progress', 'resolved', 'escalated']
    for (const status of statuses) {
      assert.ok(en[`status.${status}`], `status.${status}`)
      assert.ok(en[`statusPlain.${status}`], `statusPlain.${status}`)
    }
    for (const step of ['submitted', 'open', 'in-progress', 'resolved']) {
      assert.ok(en[`detail.step.${step}`], `detail.step.${step}`)
      assert.ok(en[`detail.step.${step}.hint`], `detail.step.${step}.hint`)
    }
    for (const kind of ['Infrastructure', 'Water Supply', 'Sanitation', 'Electricity', 'Public Safety']) {
      assert.ok(en[`kind.${kind}`], `kind.${kind}`)
    }
    for (const name of ['register', 'department', 'timeline', 'track', 'unresolved', 'evidence']) {
      assert.ok(en[`chat.q.${name}`], name)
    }
    for (const field of ['description', 'location', 'category', 'title']) {
      assert.ok(en[`chat.field.${field}`], `chat.field.${field}`)
    }
  })

  it('EVERY CITIZEN SCREEN TAKES ITS WORDS FROM THE LANGUAGE CONTEXT', () => {
    const screens = [
      'user/UserLayout.jsx', 'user/UserSidebar.jsx', 'user/UserTopbar.jsx', 'user/MobileTabBar.jsx',
      'user/UserDashboard.jsx', 'user/UserAssistant.jsx', 'user/Chatbot.jsx',
      'user/UserNewComplaint.jsx', 'user/MyComplaints.jsx', 'user/UserComplaintDetail.jsx',
      'user/UserNotifications.jsx', 'user/UserProfile.jsx', 'user/EvidencePicker.jsx',
      'user/EvidenceGallery.jsx', 'pages/auth/Login.jsx', 'pages/auth/Register.jsx',
      'components/LanguageSwitch.jsx',
    ]
    for (const screen of screens) {
      assert.match(read(screen), /useLang\(\)/, `${screen} must use the language context`)
    }
  })
})

describe('<html lang> follows the citizen, and only the citizen', () => {
  it('is applied from the citizen layout and the shared sign-in frame, and from nowhere else', () => {
    const users = sourceFiles()
      .filter((file) => /useDocumentLanguage\(/.test(stripComments(fs.readFileSync(file, 'utf8'))))
      .map((file) => path.relative(frontend, file).split(path.sep).join('/'))
      .filter((file) => file !== 'i18n/useDocumentLanguage.js')
      .sort()
    // AuthShell wraps the role chooser, every role's form and registration.
    assert.deepEqual(users, ['components/AuthShell.jsx', 'user/UserLayout.jsx'])
  })

  it('PUTS ENGLISH BACK WHEN THE CITIZEN LEAVES, so admin and officer pages are unaffected', () => {
    const hook = stripComments(read(path.join('i18n', 'useDocumentLanguage.js')))
    assert.match(hook, /document\.documentElement\.lang = htmlLangFor\(language\)/)
    assert.match(hook, /return \(\) => \{\s*document\.documentElement\.lang = 'en'/)
  })

  it('the provider does not touch the document itself', () => {
    assert.ok(!/documentElement/.test(stripComments(read(path.join('i18n', 'LanguageContext.jsx')))))
  })

  it('the language is global: one provider above the router', () => {
    const app = stripComments(read('App.jsx'))
    assert.ok(app.indexOf('<LanguageProvider>') > -1)
    assert.ok(app.indexOf('<LanguageProvider>') < app.indexOf('<AuthProvider>'))
    assert.ok(app.indexOf('<LanguageProvider>') < app.indexOf('<BrowserRouter>'))
  })

  it('the chat uses the GLOBAL language instead of keeping its own', () => {
    const chatbot = stripComments(read(path.join('user', 'Chatbot.jsx')))
    assert.match(chatbot, /const \{ language, setLanguage, t \} = useLang\(\)/)
    assert.ok(!/useState\('en'\)/.test(chatbot), 'no private language state')
    assert.ok(!/LANGUAGE_OPTIONS|chat-lang-btn/.test(chatbot), 'no second selector in the chat')
  })
})

describe('what a citizen reads contains no developer vocabulary', () => {
  const FORBIDDEN = [
    /webhook/i, /\.env\b/i, /\bn8n\b/i, /langfuse/i, /\bLLM\b/, /\bprompt\b/i, /\btriage\b/i,
    /\bSLA\b/, /\bJSON\b/, /\bAPI\b/, /\btoken\b/i, /\bscrypt\b/i, /live ticket/i, /\bagent(s)?\b/i,
    /Citizen services online/i, /no AI model/i,
  ]

  it('NOT IN ANY LANGUAGE', () => {
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      for (const [key, value] of Object.entries(table)) {
        for (const pattern of FORBIDDEN) {
          assert.ok(!pattern.test(value), `${name}.${key} contains ${pattern}: "${value}"`)
        }
      }
    }
  })

  it('and the screens carry no leftover English sentences outside the dictionary', () => {
    // A rendered JSX text node of three or more English words is a string that
    // skipped the dictionary. Tag text only; code and attributes are separate.
    const offenders = []
    const screens = [
      'user/UserLayout.jsx', 'user/UserSidebar.jsx', 'user/UserTopbar.jsx', 'user/MobileTabBar.jsx',
      'user/UserDashboard.jsx', 'user/UserAssistant.jsx', 'user/Chatbot.jsx',
      'user/UserNewComplaint.jsx', 'user/MyComplaints.jsx', 'user/UserComplaintDetail.jsx',
      'user/UserNotifications.jsx', 'user/UserProfile.jsx', 'user/EvidencePicker.jsx',
      'user/EvidenceGallery.jsx', 'pages/auth/Login.jsx', 'pages/auth/Register.jsx',
      'components/LanguageSwitch.jsx',
    ]
    for (const screen of screens) {
      const code = stripComments(read(screen)).replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
      for (const match of code.matchAll(/>\s*([A-Z][A-Za-z']+(?:\s+[A-Za-z']+){2,}[.!?…]?)\s*</g)) {
        offenders.push(`${screen}: "${match[1]}"`)
      }
    }
    assert.deepEqual(offenders, [])
  })
})
