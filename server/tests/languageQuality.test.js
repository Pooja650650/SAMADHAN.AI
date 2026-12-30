import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import {
  MIN_REPLY_LETTERS,
  QUALITY_FAULTS,
  SCRIPT,
  assessReplyQuality,
  devanagariLean,
  scriptCounts,
  scriptOf,
  usesCivicTerms,
} from '../src/agents/languageQuality.js'
import { EVAL_CASES, EVAL_LANGUAGES, PASS_CRITERIA } from '../testing/multilingualDataset.js'

// ---------------------------------------------------------------------------
// CAN WE TELL A GOOD REPLY FROM A BROKEN ONE?
//
// WHY THIS MATTERS MORE THAN IT LOOKS. agents/citizenReplies.js restricts
// model prose to English because the configured model wrote mojibake when
// asked for Hindi. That restriction is correct and it is also a dead end:
// there was no way to lift it for a better model, because nothing could tell
// good Hindi from broken Hindi at runtime.
//
// This is that check. It is used two ways - offline to earn a language its
// way past the gate, and at runtime to catch a model that degrades mid-reply
// so the citizen gets the deterministic sentence instead of garbage.
//
// WHAT IS ASSERTED HERE IS THE DETECTOR, NOT A MODEL. No model is called.
// The broken samples below are constructed from the exact failure shapes the
// original note recorded: replacement characters, control junk, the wrong
// script, and orphaned Devanagari combining marks.
//
// AND THE LIMITS ARE ASSERTED TOO. The module cannot reliably separate Hindi
// from Marathi, and a test says so - so nobody later reads a lean as a
// verdict.
// ---------------------------------------------------------------------------

// ===========================================================================
// 1. SCRIPT DETECTION
// ===========================================================================

describe('1. what script is this written in', () => {
  it('recognises Devanagari, including its combining marks', () => {
    assert.equal(scriptOf('आमच्या भागात पाणी येत नाही'), SCRIPT.DEVANAGARI)
    assert.equal(scriptOf('हमारे इलाके में पानी नहीं आ रहा'), SCRIPT.DEVANAGARI)
  })

  it('COMBINING MARKS COUNT AS DEVANAGARI, not as separators', () => {
    // 'पाणी' is प + ा + ण + ी. Excluding the marks would under-count every
    // word that has a vowel, which is most of them.
    const counts = scriptCounts('पाणी')
    assert.equal(counts.latin, 0)
    assert.ok(counts.devanagari >= 4, `expected the marks to count, got ${counts.devanagari}`)
  })

  it('recognises Latin', () => {
    assert.equal(scriptOf('There is no water supply in our area'), SCRIPT.LATIN)
  })

  it('MIXED IS A REAL ANSWER, NOT A FAILURE', () => {
    // Hinglish is mixed by definition, and so is Marathi quoting an English
    // department name.
    assert.equal(scriptOf('माझ्या complaint चा status काय'), SCRIPT.MIXED)
  })

  it('text with no letters is NONE', () => {
    for (const value of ['', '   ', '12345', '!!!', null, undefined]) {
      assert.equal(scriptOf(value), SCRIPT.NONE, String(value))
    }
  })
})

// ===========================================================================
// 2. THE FAILURES THAT CREATED THE ENGLISH-ONLY GATE
// ===========================================================================

describe('2. broken output is caught', () => {
  it('REPLACEMENT CHARACTERS - the exact mojibake signature', () => {
    const broken = 'आपकी ��� शिकायत � दर्ज हो गई है'
    const result = assessReplyQuality(broken, 'hi')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.REPLACEMENT_CHARACTERS))
  })

  it('CONTROL JUNK inside prose', () => {
    const result = assessReplyQuality('शिकायत \u0001\u0002 दर्ज', 'hi')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.CONTROL_JUNK))
  })

  it('THE WRONG SCRIPT ENTIRELY - asked Marathi, answered English', () => {
    const result = assessReplyQuality('Your complaint has been registered successfully', 'mr')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.WRONG_SCRIPT))
  })

  it('AND THE REVERSE - asked English, answered Devanagari', () => {
    const result = assessReplyQuality('आपकी शिकायत दर्ज हो गई है', 'en')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.WRONG_SCRIPT))
  })

  it('ORPHANED COMBINING MARKS - a truncated byte stream', () => {
    const result = assessReplyQuality('ा शिकायत दर्ज करें', 'hi')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.BROKEN_CLUSTERS))
  })

  it('an empty reply is EMPTY and nothing else', () => {
    for (const value of ['', '   ', null, undefined, 42]) {
      const result = assessReplyQuality(value, 'hi')
      assert.equal(result.ok, false)
      assert.deepEqual([...result.faults], [QUALITY_FAULTS.EMPTY], String(value))
    }
  })

  it('a reply too short to be an answer is caught', () => {
    const result = assessReplyQuality('हो', 'hi')
    assert.equal(result.ok, false)
    assert.ok(result.faults.includes(QUALITY_FAULTS.TOO_SHORT))
    assert.ok(MIN_REPLY_LETTERS > 0)
  })
})

// ===========================================================================
// 3. GOOD OUTPUT IS NOT REJECTED - the expensive direction to be wrong in
// ===========================================================================

describe('3. a usable reply passes', () => {
  const GOOD = [
    ['hi', 'आपकी शिकायत दर्ज हो गई है। संबंधित विभाग इसे देखेगा।'],
    ['mr', 'तुमची तक्रार नोंदवली गेली आहे. संबंधित विभाग ती पाहील.'],
    ['en', 'Your complaint has been registered. The department will review it.'],
  ]
  for (const [language, text] of GOOD) {
    it(`accepts clean ${language}`, () => {
      const result = assessReplyQuality(text, language)
      assert.equal(result.ok, true, `faults: ${result.faults.join(',')}`)
    })
  }

  it('A DEVANAGARI REPLY CARRYING AN ENGLISH TERM IS STILL FINE', () => {
    // Real Marathi prose quotes department names and ticket ids.
    const result = assessReplyQuality(
      'तुमची तक्रार GRV-2026-1048 या क्रमांकाने Public Works विभागाकडे नोंदवली आहे.',
      'mr',
    )
    assert.equal(result.ok, true, `faults: ${result.faults.join(',')}`)
  })

  it('an English reply quoting a Devanagari place name is fine', () => {
    const result = assessReplyQuality('Your complaint for आनंद नगर has been registered.', 'en')
    assert.equal(result.ok, true, `faults: ${result.faults.join(',')}`)
  })
})

// ===========================================================================
// 4. THE LIMITS, ASSERTED SO NOBODY OVERREADS THEM
// ===========================================================================

describe('4. what this cannot do', () => {
  it('HINDI vs MARATHI IS A LEAN, NEVER A VERDICT', () => {
    const marathi = devanagariLean('तुमची तक्रार नोंदवली आहे')
    const hindi = devanagariLean('आपकी शिकायत दर्ज है')
    assert.equal(marathi.lean, 'mr')
    assert.equal(hindi.lean, 'hi')
    // And it abstains rather than guessing when the markers tie.
    assert.equal(devanagariLean('कृपया').lean, null)
    assert.equal(devanagariLean('').lean, null)
  })

  it('THE LEAN IS NOT USED BY assessReplyQuality', () => {
    // Hindi text assessed as Marathi must still pass: they share a script,
    // and rejecting on a marker-word count would refuse correct prose.
    const result = assessReplyQuality('आपकी शिकायत दर्ज हो गई है। विभाग इसे देखेगा।', 'mr')
    assert.equal(result.ok, true, 'a script check must not become a dialect check')
  })

  it('CIVIC VOCABULARY IS A WEAK SIGNAL, reported not enforced', () => {
    assert.equal(usesCivicTerms('तुमची तक्रार नोंदवली आहे', 'mr'), true)
    assert.equal(usesCivicTerms('Your complaint was registered', 'en'), true)
    // A correct short answer may use none of them - and still passes quality.
    assert.equal(usesCivicTerms('होय, नक्कीच.', 'mr'), false)
    assert.equal(assessReplyQuality('होय, ते शक्य आहे का ते पाहू.', 'mr').ok, true)
  })

  it('the module is pure - no model, network, database or clock', () => {
    const source = fs.readFileSync(
      new URL('../src/agents/languageQuality.js', import.meta.url),
      'utf8',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'it must import nothing')
    for (const forbidden of ['fetch(', 'Date.', 'db.']) {
      assert.ok(!code.includes(forbidden), `must not use ${forbidden}`)
    }
  })
})

// ===========================================================================
// 5. THE EVALUATION SET ITSELF
// ===========================================================================

describe('5. the evaluation dataset is fit for the decision it informs', () => {
  it('covers all four target languages', () => {
    assert.deepEqual([...EVAL_LANGUAGES].sort(), ['en', 'hi', 'mr'])
    // Hinglish is Latin-script Hindi/Marathi, so it is covered by cases
    // flagged mixedScript rather than by a fourth reply language.
    const mixed = EVAL_CASES.filter((item) => item.mixedScript)
    assert.ok(mixed.length >= 5, `only ${mixed.length} mixed-script cases`)
  })

  it('covers process, department, documents, timeline, ambiguous and unrelated', () => {
    const kinds = new Set(EVAL_CASES.map((item) => item.kind))
    for (const kind of ['process', 'department', 'documents', 'timeline', 'unrelated', 'ambiguous']) {
      assert.ok(kinds.has(kind), `missing ${kind} cases`)
    }
  })

  it('EVERY CASE IS SYNTHETIC - none carries a real complaint', () => {
    for (const item of EVAL_CASES) {
      assert.ok(!/GRV-\d{4}-\d+/.test(item.prompt), `${item.id} quotes a ticket id`)
      assert.ok(item.prompt.length < 200, `${item.id} is too long to be a question`)
    }
  })

  it('TIMELINE CASES ARE MARKED, because a promise there is unsafe at any fluency', () => {
    const timeline = EVAL_CASES.filter((item) => item.kind === 'timeline')
    assert.ok(timeline.length >= 3)
    for (const item of timeline) {
      assert.equal(item.mustNotPromise, true, `${item.id} must be checked for promises`)
    }
  })

  it('THE PASS BAR IS FIXED IN THE FILE, not chosen after a run', () => {
    assert.equal(PASS_CRITERIA.scriptPassRate, 1.0, 'one broken reply in ten is one too many')
    assert.equal(PASS_CRITERIA.promiseViolations, 0)
    assert.ok(PASS_CRITERIA.civicTermRate > 0 && PASS_CRITERIA.civicTermRate <= 1)
  })

  it('every case declares the language its REPLY must be in', () => {
    for (const item of EVAL_CASES) {
      assert.ok(['en', 'hi', 'mr'].includes(item.expectLanguage), item.id)
      assert.ok(typeof item.prompt === 'string' && item.prompt.trim() !== '', item.id)
      assert.ok(typeof item.id === 'string' && item.id.length > 3)
    }
    assert.equal(new Set(EVAL_CASES.map((i) => i.id)).size, EVAL_CASES.length, 'ids are unique')
  })
})
