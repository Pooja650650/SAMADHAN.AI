import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MIN_NAME_LENGTH, resolveTaluka } from '../src/policy/locationResolver.js'

// ---------------------------------------------------------------------------
// M3-T2: free text to an official place, or to nothing.
//
// PURE SUITE. No database, no clock.
//
// This module exists to let recurrence ask "how often has this kind of
// complaint come from this place", and every test here is really about the
// cost of answering that question wrongly: a complaint counted against a place
// it never came from is then reported to a supervisor as a local pattern.
//
// So the behaviour under test is almost entirely REFUSAL - of near-misses, of
// substrings, of ambiguity, and of an empty official vocabulary.
// ---------------------------------------------------------------------------

const NAMES = ['Nanded', 'Bhokar', 'Loha', 'Mudkhed', 'Nanded Waghala']

describe('M3-T2: an official name present as a whole word resolves', () => {
  it('finds the place named in ordinary citizen text', () => {
    const r = resolveTaluka('House 14, Sector 7, Nanded', NAMES)
    assert.equal(r.taluka, 'Nanded')
    assert.equal(r.matchedOn, 'OFFICIAL_NAME')
  })

  it('is case-insensitive in both directions', () => {
    assert.equal(resolveTaluka('near the clinic, BHOKAR', NAMES).taluka, 'Bhokar')
    assert.equal(resolveTaluka('bhokar road', NAMES).taluka, 'Bhokar')
  })

  it('RETURNS THE OFFICIAL SPELLING, never the citizen’s', () => {
    // The whole point: what goes on to be used as a key must come from the
    // dataset, not from whatever casing a citizen typed.
    assert.equal(resolveTaluka('LOHA ward 3', NAMES).taluka, 'Loha')
  })

  it('tolerates surrounding punctuation, which is what an address is made of', () => {
    for (const text of ['Ward 7, Nanded.', '(Nanded)', 'Nanded - near the gate', 'x/Nanded/y']) {
      assert.equal(resolveTaluka(text, NAMES).taluka, 'Nanded', text)
    }
  })
})

describe('M3-T2: it matches, it does not guess', () => {
  it('a misspelling resolves to NOTHING', () => {
    // 'Nanded-' is NOT here on purpose: a hyphen is a word boundary, so that
    // text really does name Nanded and the punctuation test below asserts so.
    // A misspelling is a different letter, not different punctuation.
    for (const text of ['Nandd', 'Nandedd ward', 'Bhokhar', 'Loja', 'Nan ded']) {
      const r = resolveTaluka(text, NAMES)
      assert.equal(r.taluka, null, text)
    }
  })

  it('A NAME INSIDE A LONGER WORD IS NOT A MATCH', () => {
    // 'Loha' sits inside 'Lohagarh'. Counting that would attribute a complaint
    // to a place it did not come from.
    assert.equal(resolveTaluka('Lohagarh colony', NAMES).taluka, null)
    assert.equal(resolveTaluka('XNandedX', NAMES).taluka, null)
  })

  it('text naming no official place resolves to nothing, reported as NO_MATCH', () => {
    const r = resolveTaluka('behind the big tree near the old well', NAMES)
    assert.equal(r.taluka, null)
    assert.equal(r.matchedOn, 'NO_MATCH')
  })

  it('empty or absent text is reported as NO_TEXT, distinctly', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}]) {
      const r = resolveTaluka(bad, NAMES)
      assert.equal(r.taluka, null)
      assert.equal(r.matchedOn, 'NO_TEXT')
    }
  })

  it('an empty official vocabulary matches nothing and says why', () => {
    const r = resolveTaluka('Nanded', [])
    assert.equal(r.taluka, null)
    assert.equal(r.matchedOn, 'NO_OFFICIAL_NAMES')
  })
})

describe('M3-T2: ambiguity resolves to nothing, never to the first guess', () => {
  it('two different places named means the text identifies neither', () => {
    const r = resolveTaluka('between Bhokar and Loha', NAMES)
    assert.equal(r.taluka, null)
    assert.equal(r.matchedOn, 'AMBIGUOUS')
    assert.deepEqual(r.candidates, ['Bhokar', 'Loha'], 'and both are reported')
  })

  it('THE LONGER OFFICIAL NAME WINS when one contains the other', () => {
    // 'Nanded' is inside 'Nanded Waghala'. Text naming the second is one
    // place named precisely, not two places.
    const r = resolveTaluka('Ward 4, Nanded Waghala', NAMES)
    assert.equal(r.taluka, 'Nanded Waghala')
    assert.equal(r.matchedOn, 'OFFICIAL_NAME')
  })

  it('the same place named twice is still one place', () => {
    assert.equal(resolveTaluka('Nanded, near Nanded bus stand', NAMES).taluka, 'Nanded')
  })
})

describe('M3-T2: guards', () => {
  it('names shorter than the floor are ignored, however they appear', () => {
    // A two-letter "name" would fire inside ordinary words constantly.
    const r = resolveTaluka('the quick brown fox', ['ox', 'he', 'Nanded'])
    assert.equal(r.taluka, null)
    assert.ok(MIN_NAME_LENGTH >= 3)
  })

  it('an official name is matched as DATA, never compiled as a pattern', () => {
    // A dataset entry containing regular-expression metacharacters must not
    // be able to match anything other than itself.
    const hostile = ['.*', 'a|b', '(?:x)', 'Nanded']
    assert.equal(resolveTaluka('anything at all here', hostile).taluka, null)
    assert.equal(resolveTaluka('Ward 2, Nanded', hostile).taluka, 'Nanded')
  })

  it('a very long text is bounded rather than scanned without limit', () => {
    const padded = `${'x '.repeat(5000)}Nanded`
    // The name is beyond the scan bound, so it is honestly not found rather
    // than found at unbounded cost.
    assert.equal(resolveTaluka(padded, NAMES).taluka, null)
    assert.equal(resolveTaluka(`Nanded ${'x '.repeat(5000)}`, NAMES).taluka, 'Nanded')
  })

  it('every result is frozen', () => {
    const r = resolveTaluka('Nanded', NAMES)
    assert.ok(Object.isFrozen(r))
    assert.ok(Object.isFrozen(r.candidates))
  })
})
