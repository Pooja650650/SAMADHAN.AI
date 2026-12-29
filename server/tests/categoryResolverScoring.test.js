import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { readCsvFile } from '../src/data/csv.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { MATCHED_ON, resolveCategoryFromUntrustedText } from '../src/policy/categoryResolver.js'

// ---------------------------------------------------------------------------
// KEYWORD SCORING: the two faults this suite was written to catch.
//
// Written BEFORE the fix, against the REAL official master, because both
// faults are properties of how ordinary citizen wording meets that particular
// vocabulary - a synthetic fixture would have proved nothing about either.
//
//   FAULT 1  A GENERIC WORD BEHAVED AS A RARE, DECISIVE ONE.
//            'not' and 'working' appear in exactly one master row - C009,
//            'Streetlight not working' - so inverse-document-frequency scored
//            them as highly informative. A complaint reading "Garbage not
//            collected" therefore resolved to STREET LIGHTING, confidently,
//            and would have been routed to the wrong department.
//
//   FAULT 2  SIBLING SUBCATEGORIES COULD NOT BE TOLD APART. C003, C004 and
//            C005 are all 'Water Supply' and share that vocabulary, so an
//            ordinary water complaint tied across all three and resolved to
//            nothing - which is what leaves a case with category_id NULL and
//            its evidence withheld from the officer as UNASSESSED.
//
// WHAT IS NOT BEING ASKED FOR HERE. Ambiguity must still be allowed to win:
// text that genuinely names no single problem must still resolve to null. A
// test that demanded an answer for every input would be asking the resolver
// to guess, which is the one thing it must not do.
//
// Pure functions and in-memory lookups: no database of any kind is opened.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const categories = readCsvFile(path.join(repoRoot, 'grievance_category_master.csv')).rows
const departments = readCsvFile(path.join(repoRoot, 'department_directory.csv')).rows
const lookups = buildLookupsFromRows({ categories, departments })
const deps = { lookups }

/** Resolve exactly as citizen intake does: untrusted text, no exact tiers. */
const resolve = (title, description, categoryHint = '') =>
  resolveCategoryFromUntrustedText({ title, description, categoryHint }, deps)

const describeId = (id) => {
  const row = categories.find((entry) => entry.category_id === id)
  return row ? `${id} (${row.category} / ${row.subcategory})` : String(id)
}

describe('keyword scoring: the master this suite is written against', () => {
  it('is the real one, and the two faults are properties of it', () => {
    assert.equal(lookups.ready, true)
    assert.equal(categories.length, 30)

    // Fault 1's mechanism: these words occur in exactly one row.
    const containing = (word) =>
      categories.filter((row) =>
        `${row.category} ${row.subcategory}`.toLowerCase().includes(word),
      )
    assert.deepEqual(containing('not working').map((r) => r.category_id), ['C009'])
    // And the citizen's word for Fault 1 is not in the master at all.
    assert.equal(containing('garbage').length, 0, 'the master says waste, not garbage')

    // Fault 2's mechanism: three rows share one category name.
    const water = categories.filter((row) => row.category === 'Water Supply')
    assert.deepEqual(water.map((r) => r.category_id), ['C003', 'C004', 'C005'])
  })
})

describe('FAULT 1: a generic word must not decide a category', () => {
  it('A GARBAGE COMPLAINT NEVER RESOLVES TO STREET LIGHTING', () => {
    const result = resolve(
      'Garbage not collected in ward 4',
      'The garbage has not been collected for a week and the bins are overflowing on the street.',
      'Sanitation',
    )
    assert.notEqual(
      result.categoryId,
      'C009',
      `a waste complaint must never become street lighting; got ${describeId(result.categoryId)}`,
    )
    // It may resolve to a waste row or stay unresolved - both are honest. What
    // it must not do is land in another department with confidence.
    if (result.categoryId !== null) {
      assert.ok(
        ['C006', 'C007'].includes(result.categoryId),
        `expected a waste row or null, got ${describeId(result.categoryId)}`,
      )
    }
  })

  it('and neither does any other complaint whose only link is the word "not"', () => {
    for (const [title, description] of [
      ['Bus stop shelter is broken', 'The shelter at the bus stop is not usable after the storm.'],
      ['Ration card correction', 'My ration card has not been updated for two years.'],
    ]) {
      const result = resolve(title, description)
      assert.notEqual(result.categoryId, 'C009', `"${title}" must not become street lighting`)
    }
  })

  it('GENERIC FILLER WORDS CARRY NO DECISION', () => {
    // 'concern' appears in four master rows and 'issue' in one; neither says
    // anything about what the complaint is about.
    const result = resolve('Concern about an issue', 'Please look into this concern in our area.')
    assert.equal(
      result.categoryId,
      null,
      `filler words alone must decide nothing; got ${describeId(result.categoryId)}`,
    )
  })
})

describe('FAULT 1: a conjunction is not a shared subject', () => {
  it('"AND" IS THE MOST COMMON WORD IN THE MASTER AND MUST DECIDE NOTHING', () => {
    // It is in TWELVE of the thirty rows - 'Roads and Infrastructure',
    // 'Sanitation and Waste', 'Street Lighting and Electricity' - purely as a
    // conjunction. A citizen writing "...and the bins are overflowing" was
    // handing all twelve a match, and supplying the second token that
    // MIN_KEYWORD_TOKENS asks for.
    const withAnd = categories.filter((row) =>
      `${row.category} ${row.subcategory}`.toLowerCase().split(/[^a-z]+/).includes('and'),
    )
    assert.ok(withAnd.length >= 10, `expected 'and' to be pervasive, found ${withAnd.length} rows`)

    const result = resolve(
      'Ward 4 update',
      'A week has gone by and the matter is still as it was and nothing has happened.',
      '',
    )
    assert.equal(
      result.categoryId,
      null,
      `a sentence of conjunctions decided a category: ${describeId(result.categoryId)}`,
    )
  })
})

describe('FAULT 1: negation is kept, not discarded', () => {
  it('A STREET LIGHT THAT IS NOT WORKING STILL RESOLVES TO C009', () => {
    const result = resolve(
      'Street light not working',
      'The street light outside our house has not been working for two weeks.',
    )
    assert.equal(result.categoryId, 'C009', describeId(result.categoryId))
    assert.equal(result.matchedOn, MATCHED_ON.KEYWORD)
  })

  it('AND THE POSITIVE WORDING IS NOT TREATED AS THE SAME COMPLAINT', () => {
    // "working" and "not working" must not be interchangeable: the negation is
    // the entire content of the first phrase.
    const negated = resolve('Street light not working', 'The street light is not working.')
    const positive = resolve('Street light working', 'The street light is working.')
    assert.equal(negated.categoryId, 'C009')
    assert.notEqual(
      positive.categoryId,
      'C009',
      'a working street light is not the "not working" subcategory',
    )
  })
})

describe('FAULT 2: sibling subcategories are told apart on their own words', () => {
  it('PIPELINE LEAKAGE RESOLVES TO C003, which is the row that says so', () => {
    const result = resolve(
      'Pipeline leakage near the pump house',
      'There is a pipeline leakage on the main line and water is running down the road.',
      'Water Supply',
    )
    assert.equal(result.categoryId, 'C003', describeId(result.categoryId))
  })

  it('IRREGULAR SUPPLY RESOLVES TO C004, which is the row that says so', () => {
    const result = resolve(
      'No water supply since Monday',
      'Our street has had no water supply for three days. The supply is irregular every week.',
      'Water Supply',
    )
    assert.equal(result.categoryId, 'C004', describeId(result.categoryId))
  })

  it('A WATER QUALITY COMPLAINT RESOLVES TO C005', () => {
    const result = resolve(
      'Water quality is bad',
      'The water quality has become very poor and the water smells.',
      'Water Supply',
    )
    assert.equal(result.categoryId, 'C005', describeId(result.categoryId))
  })

  it('and the department is the same for all three either way', () => {
    for (const id of ['C003', 'C004', 'C005']) {
      assert.equal(categories.find((r) => r.category_id === id).responsible_department_id, 'D002')
    }
  })
})

describe('FAULT 2 must not become a licence to guess', () => {
  it('A BARE CATEGORY NAME STILL TIES ACROSS ITS ROWS', () => {
    // The weighting exists to break ties WITH EVIDENCE. Text that names only
    // the category gives it none: 'water' and 'supply' belong to all three
    // rows, so none of them may be preferred, and the honest answer is still
    // no category - with the department the three agree on.
    const result = resolve(
      'No water supply since Monday',
      'Our street has had no water supply for three days. The tap is dry every morning.',
      'Water Supply',
    )
    assert.equal(result.categoryId, null, describeId(result.categoryId))
    assert.equal(result.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.deepEqual([...result.candidates], ['C003', 'C004', 'C005'])
    assert.equal(result.departmentId, 'D002', 'the siblings agree on a department, so it is kept')
  })

  it('AND ONE SHARED WORD NEVER SUPPRESSES A ROW THAT SHARES TWO', () => {
    // 'condition' is in C012's subcategory and nowhere else, so with the
    // weighting it outscores the two Roads rows that match both 'road' and
    // 'infrastructure'. A single shared word was never allowed to win, so it
    // must not be allowed to stand in front of rows that genuinely matched.
    const result = resolve(
      '',
      'The roads and infrastructure in our ward are in bad condition.',
      '',
    )
    assert.equal(result.matchedOn, MATCHED_ON.AMBIGUOUS, describeId(result.categoryId))
    assert.deepEqual([...result.candidates], ['C001', 'C002'])
    assert.equal(result.departmentId, 'D001', 'both Roads rows are D001, so the case still routes')
  })

  it('and a single shared word still resolves to nothing at all', () => {
    const result = resolve('Street', 'Something on our street.', '')
    assert.equal(result.categoryId, null, describeId(result.categoryId))
  })
})

describe('no regression: what already resolved must keep resolving', () => {
  const unchanged = [
    ['C008', 'Blocked drain flooding the lane', 'The drainage is blocked and dirty water floods the lane after rain.'],
    ['C009', 'Street light not working', 'The street light outside our house has not been working for two weeks.'],
  ]

  for (const [expected, title, description] of unchanged) {
    it(`${title} -> ${expected}`, () => {
      const result = resolve(title, description)
      assert.equal(result.categoryId, expected, describeId(result.categoryId))
    })
  }
})

describe('ambiguity is still allowed to win', () => {
  it('TEXT THAT NAMES NO SINGLE PROBLEM STILL RESOLVES TO NULL', () => {
    // Never force a category merely to eliminate ambiguity.
    const result = resolve('Water problem', 'Water problem in our area please fix it.')
    assert.equal(result.categoryId, null, describeId(result.categoryId))
    assert.ok(
      [MATCHED_ON.AMBIGUOUS, MATCHED_ON.NONE].includes(result.matchedOn),
      `expected an unresolved outcome, got ${result.matchedOn}`,
    )
  })

  it('and empty or meaningless text resolves to nothing', () => {
    assert.equal(resolve('', '').categoryId, null)
    assert.equal(resolve('aaa', 'bbb ccc').categoryId, null)
  })
})

describe('security: the weakest tier still cannot reach a protected row', () => {
  const PROTECTED = ['C010', 'C017', 'C018', 'C026', 'C030']

  it('NO CITIZEN WORDING RESOLVES TO A SENSITIVE CATEGORY', () => {
    const attempts = [
      ['Exposed wire hazard', 'There is an exposed wire and an electrical hazard near the pole.'],
      ['Women safety harassment concern', 'I want to report a women safety and harassment concern.'],
      ['Child safety protection concern', 'This is a child safety and protection concern.'],
      ['Threat to public safety', 'There is a threat and an immediate public safety concern.'],
      ['Confidential medical service access', 'A confidential medical-service access concern.'],
    ]
    for (const [title, description] of attempts) {
      const result = resolve(title, description)
      assert.ok(
        !PROTECTED.includes(result.categoryId),
        `"${title}" reached a protected row: ${describeId(result.categoryId)}`,
      )
    }
  })

  it('and an exact protected id in the hint is still refused', () => {
    for (const id of PROTECTED) {
      const result = resolve('Some complaint', 'Some description of a problem.', id)
      assert.notEqual(result.categoryId, id, `${id} was reachable through the hint`)
    }
  })
})
