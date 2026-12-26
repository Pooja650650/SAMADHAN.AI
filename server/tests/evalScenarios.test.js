import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEPARTMENT_BY_CATEGORY } from '../src/constants.js'
import {
  EVAL_METADATA,
  EVAL_SEED,
  generateDuplicatePairs,
  generateScenarios,
  makeRandom,
} from '../testing/evalScenarios.js'

// ---------------------------------------------------------------------------
// THE HARNESS TESTING ITSELF.
//
// An evaluation nobody checks is worth less than no evaluation, because it
// produces numbers that look like evidence. These tests establish the three
// properties the reported figures depend on:
//
//   1. REPRODUCIBLE - the same seed yields byte-identical scenarios, so a score
//      quoted in a report can be re-derived by anyone.
//   2. SEPARATE - no generated sentence appears in the 800-row history the
//      system was built against, so "holdout" is a fact rather than a label.
//   3. HONEST GROUND TRUTH - every expectation is a real category with a real
//      department, decided by the template and never by the system under test.
//
// Reads the tracked CSV only. No database, no server, no network.
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

describe('eval harness: reproducibility', () => {
  it('THE SAME SEED PRODUCES IDENTICAL SCENARIOS', () => {
    const a = generateScenarios()
    const b = generateScenarios()
    assert.deepEqual(a, b, 'generation is not deterministic')
    assert.equal(JSON.stringify(a), JSON.stringify(b))
  })

  it('and an explicit seed reproduces the default', () => {
    assert.deepEqual(generateScenarios({ seed: EVAL_SEED }), generateScenarios())
  })

  it('a different seed produces different placements', () => {
    // The sentences come from a fixed template set, so the text repeats; what
    // the seed varies is which locality and taluka each case lands in.
    const a = generateScenarios()
    const b = generateScenarios({ seed: EVAL_SEED + 7 })
    assert.equal(a.length, b.length, 'the set size must not depend on the seed')
    const samePlaces = a.filter((x, i) => x.place === b[i].place).length
    assert.ok(samePlaces < a.length, 'a different seed changed nothing at all')
  })

  it('the PRNG is pure and never consults Math.random', () => {
    const first = makeRandom(1234)
    const second = makeRandom(1234)
    const a = [first(), first(), first(), first(), first()]
    const b = [second(), second(), second(), second(), second()]
    assert.deepEqual(a, b)
    for (const value of a) {
      assert.ok(value >= 0 && value < 1, `out of range: ${value}`)
    }
    // Five draws from one seed must not all be the same number.
    assert.ok(new Set(a).size > 1)
  })

  it('the generator CODE calls no ambient randomness', () => {
    // Comments stripped first: the header legitimately explains why Math.random
    // is avoided, and a prose mention must not fail the check that the CODE
    // does not call it. Date.now() is excluded for the same reason it matters -
    // a clock would make the set unreproducible tomorrow.
    const source = fs.readFileSync(
      path.join(PROJECT_ROOT, 'server', 'testing', 'evalScenarios.js'),
      'utf8',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')
    assert.ok(!/Math\.random/.test(code), 'Math.random would destroy reproducibility')
    assert.ok(!/Date\.now|new Date\(\)/.test(code), 'a clock would make the set unreproducible')
  })
})

describe('eval harness: separation from the history the system was built on', () => {
  const historyCsv = fs.readFileSync(
    path.join(PROJECT_ROOT, 'mock_grievance_history.csv'),
    'utf8',
  )
  const haystack = historyCsv.toLowerCase()

  it('NO GENERATED SENTENCE APPEARS IN mock_grievance_history.csv', () => {
    // This is what makes the word "holdout" true rather than decorative.
    const leaked = []
    for (const scenario of generateScenarios()) {
      // Compare the template body, with the injected place removed, so a shared
      // taluka name cannot produce a false alarm.
      const body = scenario.text.replace(scenario.place, '').trim().toLowerCase()
      if (body.length >= 20 && haystack.includes(body)) leaked.push(scenario.id)
    }
    assert.deepEqual(leaked, [], `generated text found in the history: ${leaked.join(', ')}`)
  })

  it('and no duplicate-pair text is drawn from the history either', () => {
    const leaked = []
    for (const pair of generateDuplicatePairs()) {
      for (const [side, record] of [['a', pair.a], ['b', pair.b]]) {
        const body = record.description.trim().toLowerCase()
        if (haystack.includes(body)) leaked.push(`${pair.id}.${side}`)
      }
    }
    assert.deepEqual(leaked, [])
  })

  it('TALUKA NAMES ARE SHARED ON PURPOSE, and that is recorded', () => {
    // The one deliberate overlap: duplicate detection keys on the taluka, so
    // the harness has to use real ones. Stated here so nobody later reads the
    // overlap as a leak.
    const shared = EVAL_METADATA.talukas.filter((t) => haystack.includes(t.toLowerCase()))
    assert.ok(shared.length > 0, 'the talukas should be real district names')
  })

  it('but the invented localities are NOT in the history', () => {
    const leaked = EVAL_METADATA.localities.filter((l) => haystack.includes(l.toLowerCase()))
    assert.deepEqual(leaked, [], `locality names collide with the dataset: ${leaked.join(', ')}`)
  })
})

describe('eval harness: ground truth is well formed', () => {
  const scenarios = generateScenarios()

  it('every scenario names a category that really exists', () => {
    for (const s of scenarios) {
      assert.ok(
        EVAL_METADATA.categories.includes(s.expectedCategory),
        `${s.id} expects an unknown category: ${s.expectedCategory}`,
      )
    }
  })

  it('and every expected category routes to a real department', () => {
    for (const category of EVAL_METADATA.categories) {
      assert.ok(DEPARTMENT_BY_CATEGORY[category], `${category} has no department`)
    }
  })

  it('every category and every style is represented', () => {
    for (const category of EVAL_METADATA.categories) {
      assert.ok(
        scenarios.some((s) => s.expectedCategory === category),
        `${category} has no cases`,
      )
    }
    for (const style of EVAL_METADATA.styles) {
      assert.ok(scenarios.some((s) => s.style === style), `${style} has no cases`)
    }
  })

  it('THE SET IS BALANCED, so a per-category figure is comparable', () => {
    const counts = new Map()
    for (const s of scenarios) counts.set(s.expectedCategory, (counts.get(s.expectedCategory) ?? 0) + 1)
    const sizes = [...counts.values()]
    assert.equal(new Set(sizes).size, 1, `unbalanced category sizes: ${JSON.stringify([...counts])}`)
  })

  it('ids are unique and the place is actually substituted', () => {
    const ids = scenarios.map((s) => s.id)
    assert.equal(new Set(ids).size, ids.length, 'duplicate scenario ids')
    for (const s of scenarios) {
      assert.ok(!s.text.includes('{place}'), `${s.id} left the template placeholder in`)
      assert.ok(s.text.includes(s.place), `${s.id} does not contain its own place`)
    }
  })

  it('the declared language matches the script for Devanagari cases', () => {
    const devanagari = /[ऀ-ॿ]/
    for (const s of scenarios) {
      if (s.language === 'hi' || s.language === 'mr') {
        assert.ok(devanagari.test(s.text), `${s.id} claims ${s.language} but has no Devanagari`)
      }
    }
  })
})

describe('eval harness: duplicate pairs are a real test, not a rigged one', () => {
  const pairs = generateDuplicatePairs()

  it('it contains both matching and NON-matching pairs', () => {
    // A set of only true duplicates would let a detector that flags everything
    // score 100%. The negative controls are the point.
    assert.ok(pairs.some((p) => p.shouldMatch), 'no positive pairs')
    assert.ok(pairs.some((p) => !p.shouldMatch), 'no negative controls')
  })

  it('every pair carries two distinct texts and a taluka', () => {
    for (const p of pairs) {
      assert.notEqual(p.a.description, p.b.description, `${p.id} compares a text with itself`)
      assert.ok(p.taluka && p.taluka.length > 0, `${p.id} has no location`)
      assert.ok(p.a.title && p.b.title, `${p.id} is missing a title`)
    }
  })

  it('and the negative pairs really are about different things', () => {
    // Guard against a negative control that is secretly a near-duplicate: the
    // two sides must not share most of their vocabulary.
    const words = (text) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? [])
    for (const p of pairs.filter((x) => !x.shouldMatch)) {
      const a = words(p.a.description)
      const b = words(p.b.description)
      const shared = [...a].filter((w) => b.has(w)).length
      const overlap = shared / Math.min(a.size, b.size)
      assert.ok(overlap < 0.5, `${p.id} negative control overlaps ${(overlap * 100).toFixed(0)}%`)
    }
  })

  it('pairs are reproducible from their seed', () => {
    assert.deepEqual(generateDuplicatePairs(), generateDuplicatePairs())
  })
})
