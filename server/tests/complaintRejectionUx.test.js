import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import { VALIDITY_REASONS } from '../src/policy/complaintValidity.js'
import { AUTHENTICITY } from '../src/evidence/authenticity.js'

// ---------------------------------------------------------------------------
// WHAT A REFUSED CITIZEN ACTUALLY SEES (objective 6).
//
// THE CLAIMS:
//
//   THEY ARE TOLD WHY, IN THEIR OWN LANGUAGE. The API answers in English
//   because every other refusal in this server does; a code travels with it
//   and the browser words it in Marathi or Hindi.
//
//   THEY DO NOT LOSE WHAT THEY WROTE. A refusal is the moment a citizen most
//   needs their description back.
//
//   THEY ARE NEVER CONGRATULATED FOR A COMPLAINT THAT WAS REFUSED.
//
//   THEY ARE NOT SHOWN THE MACHINERY. No rule name, no score, no threshold.
//
// SOURCE-LEVEL, LIKE THE REST OF THE CITIZEN-SURFACE SUITES IN THIS
// REPOSITORY. There is no DOM test runner here, so what React paints is not
// proved; what is proved is that every refusal has a translated sentence in
// all three dictionaries and that no code path clears the form or sets the
// success state on a failure.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), 'utf8')
const dictionary = (lang) => read('src', 'i18n', 'messages', `${lang}.js`)

const errors = await import(
  pathToFileURL(path.join(repoRoot, 'src', 'user', 'submissionErrors.js')).href
)

const VALIDITY_KEYS = [
  'form.invalid.empty',
  'form.invalid.tooShort',
  'form.invalid.greeting',
  'form.invalid.repeated',
  'form.invalid.noLetters',
  'form.invalid.placeholder',
  'form.invalid.location',
  'form.invalid.generic',
]

const CIVIC_KEYS = [
  'form.invalid.smallTalk',
  'form.invalid.question',
  'form.invalid.mash',
  'form.invalid.filler',
  'form.clarify.needDetail',
  'form.clarify.needProblem',
  'form.clarify.tooBrief',
  'form.clarify.heading',
]

const IMAGE_KEYS = [
  'evidence.auth.accepted',
  'evidence.auth.invalid',
  'evidence.auth.synthetic',
  'evidence.auth.review',
  'evidence.auth.optional',
]

// ===========================================================================
// 1. EVERY REFUSAL HAS WORDS, IN EVERY LANGUAGE
// ===========================================================================

describe('1. the dictionaries', () => {
  for (const lang of ['en', 'hi', 'mr']) {
    it(`${lang} carries every refusal sentence`, () => {
      const source = dictionary(lang)
      for (const key of [...VALIDITY_KEYS, ...CIVIC_KEYS, ...IMAGE_KEYS]) {
        assert.ok(source.includes(`'${key}'`), `${lang} is missing ${key}`)
      }
    })
  }

  it('HINDI AND MARATHI ARE REAL DEVANAGARI, not English copied across', () => {
    for (const lang of ['hi', 'mr']) {
      const lines = dictionary(lang).split('\n')
      for (const key of [...VALIDITY_KEYS, ...CIVIC_KEYS, ...IMAGE_KEYS]) {
        const line = lines.find((l) => l.includes(`'${key}'`))
        assert.ok(/[ऀ-ॿ]/.test(line), `${lang} ${key} is not Devanagari: ${line}`)
      }
    }
  })

  it('MARATHI IS NOT A COPY OF HINDI', () => {
    const hi = dictionary('hi').split('\n')
    const mr = dictionary('mr').split('\n')
    for (const key of [...VALIDITY_KEYS, ...CIVIC_KEYS, ...IMAGE_KEYS]) {
      const a = hi.find((l) => l.includes(`'${key}'`))
      const b = mr.find((l) => l.includes(`'${key}'`))
      assert.notEqual(a, b, `${key} is identical in both languages`)
    }
  })

  it('THE BRIEFING’S OWN MARATHI WORDING IS USED WHERE IT WAS GIVEN', () => {
    const mr = dictionary('mr')
    for (const sentence of [
      'कृपया मूळ कॅमेऱ्यातून काढलेला फोटो अपलोड करा.',
      'फोटोची सत्यता तपासणी आवश्यक आहे.',
      'फोटो अपलोड न करताही तक्रार नोंदवता येते',
    ]) {
      assert.ok(mr.includes(sentence), `missing: ${sentence}`)
    }
  })

  it('NO REFUSAL SENTENCE EXPOSES A NUMBER OR A RULE, in any language', () => {
    for (const lang of ['en', 'hi', 'mr']) {
      const lines = dictionary(lang).split('\n')
      for (const key of [...VALIDITY_KEYS, ...CIVIC_KEYS, ...IMAGE_KEYS]) {
        const line = lines.find((l) => l.includes(`'${key}'`))
        const text = line.slice(line.indexOf(':') + 1)
        assert.ok(!/\d/.test(text), `${lang} ${key} shows a number: ${text}`)
        assert.ok(!/regex|threshold|score|EXIF|sha256/i.test(text), `${lang} ${key}: ${text}`)
      }
    }
  })
})

// ===========================================================================
// 2. THE SERVER'S CODE REACHES THE RIGHT SENTENCE
// ===========================================================================

describe('2. refusal codes map to keys', () => {
  it('EVERY SERVER REASON HAS A KEY, with no gaps', () => {
    for (const reason of Object.values(VALIDITY_REASONS)) {
      const key = errors.validityKeyForCode(`INVALID_COMPLAINT_${reason}`)
      assert.ok(VALIDITY_KEYS.includes(key), `${reason} -> ${key}`)
      assert.notEqual(key, 'form.invalid.generic', `${reason} deserves its own sentence`)
    }
  })

  it('a code from somewhere else is left alone', () => {
    // null means "show the server's own message", which is the right answer
    // for a refusal this build has never heard of.
    for (const code of ['UNKNOWN_CATEGORY_ID', 'EVIDENCE_CAP', '', null, undefined, 42]) {
      assert.equal(errors.validityKeyForCode(code), null, String(code))
    }
  })

  it('an unrecognised validity reason still gets usable words', () => {
    assert.equal(errors.validityKeyForCode('INVALID_COMPLAINT_SOMETHING_NEW'), 'form.invalid.generic')
  })

  it('EVERY IMAGE VERDICT HAS A KEY', () => {
    for (const outcome of Object.values(AUTHENTICITY)) {
      assert.ok(IMAGE_KEYS.includes(errors.imageCheckKey(outcome)), outcome)
    }
  })

  it('AN UNKNOWN IMAGE VERDICT IS NEVER SHOWN AS SUCCESS', () => {
    assert.equal(errors.imageCheckKey('SOMETHING_NEW'), 'evidence.auth.review')
    assert.equal(errors.imageCheckIsProblem('SOMETHING_NEW'), true)
    assert.equal(errors.imageCheckIsProblem('ACCEPTED'), false)
  })

  it('THE BROWSER DOES NOT RE-IMPLEMENT THE RULES', () => {
    // Two answers to "is this a complaint?" would drift apart, and the one the
    // citizen saw would not be the one that was enforced.
    const source = read('src', 'user', 'submissionErrors.js')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    for (const forbidden of ['GREETINGS', 'letterCount', 'MIN_', 'test test', 'asdf']) {
      assert.ok(!code.includes(forbidden), `the browser must not re-implement ${forbidden}`)
    }
    assert.ok(!/^import /m.test(code), 'it translates and nothing else')
  })
})

// ===========================================================================
// 3. THE FORM SURVIVES A REFUSAL
// ===========================================================================

describe('3. nothing is lost and nothing is faked', () => {
  const form = read('src', 'user', 'UserNewComplaint.jsx')

  it('the refusal is translated before it is shown', () => {
    assert.match(form, /validityKeyForCode\(/)
  })

  it('NOTHING IS CLEARED ON THE FAILURE PATH', () => {
    // The catch block must set an error and nothing else. Clearing the form
    // there would throw away the description at the exact moment the citizen
    // needs it back.
    const start = form.indexOf('} catch (requestError) {')
    assert.ok(start > 0, 'the submit failure path exists')
    const block = form.slice(start, form.indexOf('} finally {', start))
    for (const forbidden of ['setForm(', 'setCategoryId(null)', 'setKind(null)', 'setEvidence(']) {
      assert.ok(!block.includes(forbidden), `the failure path calls ${forbidden}`)
    }
  })

  it('NO SUCCESS STATE IS SET ON A FAILURE', () => {
    const start = form.indexOf('} catch (requestError) {')
    const block = form.slice(start, form.indexOf('} finally {', start))
    assert.ok(!block.includes('setCreated('), 'a refused complaint must not look registered')
  })

  it('A CLARIFICATION IS SHOWN AS A QUESTION, NOT AS AN ERROR', () => {
    // Same words in red beside a cross read as "you did something wrong". The
    // citizen did not; they have not finished yet.
    assert.match(form, /needsMoreDetail\(/, 'the screen distinguishes the two')
    assert.match(form, /form-clarify/, 'and renders them differently')
    assert.match(form, /form\.clarify\.heading/, 'with a heading that asks')
  })

  it('THE CHATBOT NO LONGER SHOWS THE ENGLISH SERVER SENTENCE', () => {
    // It showed `requestError.message` verbatim, so a citizen conversing
    // entirely in Marathi was refused in English by the one screen whose
    // whole premise is that it speaks their language.
    const chat = read('src', 'user', 'Chatbot.jsx')
    assert.match(chat, /validityKeyForCode\(requestError\.code, requestError\.reason\)/)
    // Anchored on the SUBMIT catch specifically - this file has several, and
    // the first one belongs to sending a chat message.
    const start = chat.indexOf('validityKeyForCode(requestError.code')
    const block = chat.slice(start, chat.indexOf('} finally {', start))
    assert.match(block, /t\(key\)/, 'the dictionary is consulted first')
    assert.match(block, /requestError\.message/, 'with the server sentence only as a fallback')
  })

  it('THE VOICE ASSISTANT SPEAKS THE REASON INSTEAD OF SWALLOWING IT', () => {
    // It caught with no binding, so every failure became one generic
    // sentence - and in a voice flow there is no error text to read instead.
    const voice = read('src', 'user', 'VoiceAssistantOverlay.jsx')
    assert.match(voice, /catch \(requestError\)/, 'the error is bound')
    assert.match(voice, /validityKeyForCode\(requestError\?\.code/, 'and translated')
    // Scoped to the SUBMIT path. Other catches in this file handle speech
    // recognition faults, which carry no server code to translate.
    const start = voice.indexOf('catch (requestError)')
    const block = voice.slice(start, voice.indexOf('} finally {', start))
    assert.match(block, /say\(key \? t\(key\)/, 'the translated sentence is spoken')
  })

  it('THE VOICE ASSISTANT KEEPS THE DRAFT AFTER A REFUSAL', () => {
    const voice = read('src', 'user', 'VoiceAssistantOverlay.jsx')
    const start = voice.indexOf('catch (requestError)')
    const block = voice.slice(start, start + 700)
    assert.ok(!block.includes('setDraft('), 'a refusal must not discard what was dictated')
    assert.match(block, /setFlowStep\('confirm_submit'\)/, 'they can simply say more')
  })

  it('a photo the server could not confirm is not shown as plainly attached', () => {
    const picker = read('src', 'user', 'EvidencePicker.jsx')
    assert.match(picker, /noticeKey/, 'the staged item carries the verdict')
    const upload = read('src', 'user', 'evidenceUpload.js')
    assert.match(upload, /imageCheck/, 'the verdict is read from the response')
    assert.match(upload, /evidence\.auth\.synthetic/, 'a refused photo is worded as a photo problem')
  })
})
