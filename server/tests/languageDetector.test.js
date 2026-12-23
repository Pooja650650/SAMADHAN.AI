import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DETECTION_SOURCES,
  LANGUAGES,
  MIN_ROMANISED_MARKERS,
  chooseReplyLanguage,
  detectLanguage,
} from '../src/policy/languageDetector.js'

// ---------------------------------------------------------------------------
// M3-T3: which language did the citizen actually write in?
//
// PURE SUITE - no database, no network.
//
// The hard part of this module is not recognising Devanagari; it is knowing
// when the evidence does NOT separate Hindi from Marathi and saying so. Most
// of what follows tests that refusal, and the one-directional override rule
// that keeps a deliberate choice from being quietly replaced.
// ---------------------------------------------------------------------------

describe('M3-T3: script is the easy part, and it is asserted confidently', () => {
  it('plain English is English', () => {
    const r = detectLanguage('The road outside my house is damaged.')
    assert.equal(r.language, 'en')
    assert.equal(r.script, 'LATIN')
    assert.equal(r.confident, true)
    assert.equal(r.source, DETECTION_SOURCES.LATIN_ONLY)
  })

  it('Devanagari is never reported as English', () => {
    for (const text of ['खड्डा', 'रस्ता', 'पाणी नाही', 'सड़क टूटी है']) {
      assert.notEqual(detectLanguage(text).language, 'en', text)
      assert.equal(detectLanguage(text).script, 'DEVANAGARI', text)
    }
  })

  it('empty or non-string input is NO_TEXT, not English', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
      const r = detectLanguage(bad)
      assert.equal(r.language, null)
      assert.equal(r.source, DETECTION_SOURCES.NO_TEXT)
    }
  })
})

describe('M3-T3: Hindi and Marathi are separated only on evidence', () => {
  it('Marathi markers resolve to Marathi', () => {
    const r = detectLanguage('रस्त्यावर मोठा खड्डा आहे, कृपया दुरुस्त करा.')
    assert.equal(r.language, 'mr')
    assert.equal(r.confident, true)
    assert.ok(r.markers.includes('आहे'), 'and reports what it matched on')
  })

  it('Hindi markers resolve to Hindi', () => {
    const r = detectLanguage('मेरे घर के पास सड़क टूटी हुई है, पानी नहीं आ रहा।')
    assert.equal(r.language, 'hi')
    assert.equal(r.confident, true)
    assert.ok(r.markers.includes('है'))
  })

  it('THE REFUSAL: Devanagari with no distinguishing marker names no language', () => {
    // 'खड्डा' (pothole) is written the same way in both. Picking one would be
    // a coin toss recorded as a detection.
    const r = detectLanguage('खड्डा')
    assert.equal(r.language, null, 'no language is claimed')
    assert.equal(r.script, 'DEVANAGARI', 'but the script is still known')
    assert.equal(r.confident, false)
    assert.equal(r.source, DETECTION_SOURCES.DEVANAGARI_AMBIGUOUS)
  })

  it('an equal number of markers from both is also a refusal', () => {
    // One marker each: the text does not lean either way.
    const r = detectLanguage('आहे है')
    assert.equal(r.language, null)
    assert.equal(r.source, DETECTION_SOURCES.DEVANAGARI_AMBIGUOUS)
    assert.ok(r.markers.length >= 2, 'and both are reported as evidence')
  })
})

describe('M3-T3: romanised text needs more evidence, not less', () => {
  it('two or more markers claim Hindi', () => {
    const r = detectLanguage('paani nahi aa raha hai kripya dekhiye')
    assert.equal(r.language, 'hi')
    assert.equal(r.script, 'LATIN')
    assert.equal(r.source, DETECTION_SOURCES.ROMANISED_MARKERS)
    assert.ok(r.markers.length >= MIN_ROMANISED_MARKERS)
  })

  it('A SINGLE MARKER IS NOT ENOUGH, so English stays English', () => {
    const r = detectLanguage('the mera road is broken')
    assert.equal(r.language, 'en', 'one stray word must not flip the language')
  })

  it('romanised detection is explicitly NOT called certain', () => {
    const r = detectLanguage('paani nahi aa raha hai kripya dekhiye')
    assert.equal(r.confident, false, 'a small word list is a heuristic, and says so')
  })

  it('a marker inside a longer word is not a marker', () => {
    // 'pani' sits inside 'panic'; 'mera' inside 'merara' is not a word here.
    assert.equal(detectLanguage('do not panic about the paniced road').language, 'en')
  })
})

describe('M3-T3: choosing the reply language', () => {
  const detect = (text) => detectLanguage(text)

  it('THE FAILURE THIS EXISTS TO FIX: Marathi typed into an English default', () => {
    const c = chooseReplyLanguage(detect('खड्डा आहे कृपया दुरुस्त करा'), 'en')
    assert.equal(c.language, 'mr')
    assert.equal(c.overrodeSelection, true)
    assert.equal(c.selected, 'en', 'and what they had selected is still reported')
  })

  it('a wrong non-English selection is corrected too', () => {
    const c = chooseReplyLanguage(detect('सड़क टूटी हुई है, पानी नहीं'), 'mr')
    assert.equal(c.language, 'hi')
    assert.equal(c.overrodeSelection, true)
  })

  it('A SELECTION IS NEVER OVERRIDDEN WITH ENGLISH', () => {
    // They chose Marathi and typed an English sentence. English words in the
    // box are not a retraction of which language they want to read.
    const c = chooseReplyLanguage(detect('the road is broken'), 'mr')
    assert.equal(c.language, 'mr')
    assert.equal(c.overrodeSelection, false)
  })

  it('an unconfident detection never overrides anything', () => {
    for (const [text, selected] of [
      ['खड्डा', 'en'],
      ['paani nahi aa raha', 'en'],
    ]) {
      const c = chooseReplyLanguage(detect(text), selected)
      assert.equal(c.language, selected, text)
      assert.equal(c.overrodeSelection, false)
    }
  })

  it('an unrecognised selection falls back to English rather than throwing', () => {
    for (const bad of ['fr', '', null, undefined, 7]) {
      const c = chooseReplyLanguage(detect('the road is broken'), bad)
      assert.ok(LANGUAGES.includes(c.language))
      assert.equal(c.language, 'en')
    }
  })

  it('a missing detection is handled, not assumed', () => {
    const c = chooseReplyLanguage(null, 'hi')
    assert.equal(c.language, 'hi')
    assert.equal(c.overrodeSelection, false)
    assert.equal(c.source, DETECTION_SOURCES.NO_TEXT)
  })

  it('results are frozen', () => {
    const r = detectLanguage('खड्डा आहे')
    assert.ok(Object.isFrozen(r))
    assert.ok(Object.isFrozen(r.markers))
    assert.ok(Object.isFrozen(chooseReplyLanguage(r, 'en')))
  })
})
