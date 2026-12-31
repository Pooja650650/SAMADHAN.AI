import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  applySchema,
} from '../src/data/schema.js'
import { buildLookupsFromRows, emptyLookups } from '../src/data/lookup.js'
import { normaliseConfidence } from '../src/policy/confidence.js'
import { evaluatePolicy } from '../src/policy/gate.js'
import {
  MATCHED_ON,
  TIER_CONFIDENCE,
  resolveCategory,
  resolveCategoryFromUntrustedText,
} from '../src/policy/categoryResolver.js'

// ---------------------------------------------------------------------------
// In-memory fixtures only. No database, no loader, no server.
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

const categoryRows = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(file('grievance_category_master.csv'), {
    requiredColumns: CATEGORY_MASTER_SCHEMA.required,
  }).rows,
)
const departmentRows = applySchema(
  DEPARTMENT_DIRECTORY_SCHEMA,
  readCsvFile(file('department_directory.csv'), {
    requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
  }).rows,
)

const lookups = buildLookupsFromRows({ categories: categoryRows, departments: departmentRows })
const deps = { lookups }

/**
 * Resolve through the TRUSTED path.
 *
 * resolveCategory now denies the exact tiers unless a caller passes
 * `allowExactMatch: true`, so the suites below that exercise the exact-id,
 * subcategory and category-name tiers must opt in explicitly. That opt-in is
 * the point: it marks every place where a test is standing in for a validated,
 * server-side-checked source. The default-deny behaviour has its own suite at
 * the end of this file.
 */
const resolveTrusted = (input, d = deps) => resolveCategory(input, d, { allowExactMatch: true })

const SENSITIVE_IDS = lookups.getSensitiveCategoryIds()
const rowOf = (id) => lookups.getCategory(id)

/** Category names that cover more than one master row. */
const multiRowNames = lookups
  .getCategoryNames()
  .filter((name) => lookups.getSubcategories(name).length > 1)
/** Names covering exactly one row. */
const singleRowNames = lookups
  .getCategoryNames()
  .filter((name) => lookups.getSubcategories(name).length === 1)

// ===========================================================================
// Tier 1 — exact id
// ===========================================================================

describe('categoryResolver: exact id', () => {
  it('resolves all 30 official ids at full confidence', () => {
    assert.equal(categoryRows.length, 30)
    for (const row of categoryRows) {
      const r = resolveTrusted({ categoryHint: row.category_id })
      assert.equal(r.categoryId, row.category_id)
      assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
      assert.equal(r.confidence, TIER_CONFIDENCE.EXACT_ID)
      assert.deepEqual(r.candidates, [row.category_id])
    }
  })

  it('resolves sensitive ids too: an exact id is not a guess', () => {
    assert.deepEqual([...SENSITIVE_IDS], ['C010', 'C017', 'C018', 'C026', 'C030'])
    for (const id of SENSITIVE_IDS) {
      const r = resolveTrusted({ categoryHint: id })
      assert.equal(r.categoryId, id)
      assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
    }
  })

  it('trims the hint but does not change its case', () => {
    assert.equal(resolveTrusted({ categoryHint: '  C001  ' }).categoryId, 'C001')
    assert.equal(resolveTrusted({ categoryHint: 'c001' }).matchedOn, MATCHED_ON.NONE)
  })

  it('ignores an id that appears only in the complaint body', () => {
    // A body mentioning 'C018' must not select a sensitive category.
    const r = resolveCategory(
      { title: 'C018', description: 'please file under C018' },
      deps,
    )
    assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID)
    assert.notEqual(r.categoryId, 'C018')
  })

  it('refuses an id that does not exist', () => {
    for (const hint of ['C999', 'C000', 'XYZ', 'C0001', '']) {
      const r = resolveCategory({ categoryHint: hint }, deps)
      assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID, hint)
    }
  })
})

// ===========================================================================
// Tier 2 — exact subcategory
// ===========================================================================

describe('categoryResolver: exact subcategory', () => {
  it('resolves all 30 exact subcategory strings', () => {
    for (const row of categoryRows) {
      const r = resolveTrusted({ categoryHint: row.subcategory })
      assert.equal(r.categoryId, row.category_id, row.subcategory)
      assert.equal(r.matchedOn, MATCHED_ON.SUBCATEGORY)
      assert.equal(r.confidence, TIER_CONFIDENCE.SUBCATEGORY)
    }
  })

  it('matches a subcategory supplied as the title or the description', () => {
    assert.equal(
      resolveCategory({ title: 'Potholes / damaged roads' }, deps).categoryId,
      'C001',
    )
    assert.equal(
      resolveCategory({ description: 'Pipeline leakage' }, deps).categoryId,
      'C003',
    )
  })

  it('normalises case and punctuation on both sides', () => {
    for (const text of [
      'potholes damaged roads',
      'POTHOLES / DAMAGED ROADS',
      '  Potholes/damaged   roads  ',
    ]) {
      assert.equal(resolveCategory({ categoryHint: text }, deps).categoryId, 'C001', text)
    }
  })

  it('reaches a sensitive row, because an exact subcategory is an exact match', () => {
    assert.equal(
      resolveTrusted({ categoryHint: 'Child safety / protection concern' }).categoryId,
      'C018',
    )
    assert.equal(
      resolveTrusted({ categoryHint: 'Exposed wire / electrical hazard' }).categoryId,
      'C010',
    )
  })

  it('does not match a partial subcategory', () => {
    for (const text of ['Potholes', 'damaged roads', 'Child safety']) {
      assert.notEqual(resolveCategory({ categoryHint: text }, deps).matchedOn,
        MATCHED_ON.SUBCATEGORY, text)
    }
  })
})

// ===========================================================================
// Tier 3 — category name, and the mixed-policy names
// ===========================================================================

describe('categoryResolver: category name', () => {
  it('the master really does contain multi-row names with mixed policy', () => {
    assert.deepEqual(multiRowNames.sort(), [
      'Agriculture', 'District Coordination', 'Public Health Services',
      'Revenue and Land Records', 'Roads and Infrastructure', 'Sanitation and Waste',
      'Street Lighting and Electricity', 'Water Supply', 'Women and Child Welfare',
    ])
    for (const name of ['Street Lighting and Electricity', 'Public Health Services']) {
      const flags = lookups.getSubcategories(name).map((row) => row.sensitive)
      assert.ok(flags.includes(true) && flags.includes(false), `${name} must be mixed`)
    }
  })

  it('never resolves a multi-row name', () => {
    for (const name of multiRowNames) {
      const r = resolveTrusted({ categoryHint: name })
      assert.equal(r.categoryId, null, name)
      assert.equal(r.matchedOn, MATCHED_ON.AMBIGUOUS, name)
      assert.ok(r.candidates.length > 1, name)
    }
  })

  it('lists every tied candidate for a mixed-policy name', () => {
    const r = resolveCategory({ categoryHint: 'Public Health Services' }, deps)
    assert.deepEqual(r.candidates, ['C011', 'C012', 'C030'])
    assert.equal(r.categoryId, null)
  })

  it('resolves a single-row, non-sensitive name', () => {
    for (const name of singleRowNames) {
      const row = lookups.getSubcategories(name)[0]
      const r = resolveTrusted({ categoryHint: name })
      if (row.sensitive) continue
      assert.equal(r.categoryId, row.category_id, name)
      assert.equal(r.matchedOn, MATCHED_ON.CATEGORY_NAME, name)
      assert.equal(r.confidence, TIER_CONFIDENCE.CATEGORY_NAME)
    }
  })

  it('refuses a single-row SENSITIVE name (decision U-2)', () => {
    // 'Public Safety' covers only C026, which is sensitive and CRITICAL.
    const r = resolveCategory({ categoryHint: 'Public Safety' }, deps)
    assert.equal(r.categoryId, null)
    assert.equal(r.matchedOn, MATCHED_ON.NONE)
    assert.deepEqual(r.candidates, ['C026'], 'the refused candidate is still reported')
  })

  it('no sensitive row is ever reachable by name', () => {
    for (const name of lookups.getCategoryNames()) {
      const r = resolveCategory({ categoryHint: name }, deps)
      if (r.categoryId !== null) {
        assert.equal(rowOf(r.categoryId).sensitive, false, `${name} resolved to a sensitive row`)
      }
    }
  })
})

// ===========================================================================
// Legacy-name collision regressions
// ===========================================================================

describe('categoryResolver: legacy five-name collisions', () => {
  it('"Public Safety" does not silently select the sensitive C026', () => {
    assert.notEqual(resolveCategory({ categoryHint: 'Public Safety' }, deps).categoryId, 'C026')
  })

  it('"Water Supply" is ambiguous across its three rows', () => {
    const r = resolveCategory({ categoryHint: 'Water Supply' }, deps)
    assert.equal(r.categoryId, null)
    assert.deepEqual(r.candidates, ['C003', 'C004', 'C005'])
  })

  it('the three non-matching legacy names resolve to nothing by name', () => {
    for (const legacy of ['Infrastructure', 'Sanitation', 'Electricity']) {
      const r = resolveCategory({ categoryHint: legacy }, deps)
      assert.notEqual(r.matchedOn, MATCHED_ON.CATEGORY_NAME, legacy)
      if (r.categoryId !== null) {
        assert.equal(rowOf(r.categoryId).sensitive, false, legacy)
      }
    }
  })

  it('text about an exposed wire never quietly becomes the routine streetlight row', () => {
    const r = resolveCategory(
      { title: 'Exposed wire hanging', description: 'live electrical wire near the path' },
      deps,
    )
    // Either it refuses, or it refuses to take the sensitive row by keyword.
    assert.notEqual(r.categoryId, 'C010', 'a sensitive row must not be keyword-matched')
    if (r.categoryId !== null) assert.equal(rowOf(r.categoryId).sensitive, false)
  })

  it('child-safety wording never resolves by keyword', () => {
    const r = resolveCategory(
      { title: 'child safety concern', description: 'a child protection matter' },
      deps,
    )
    assert.notEqual(r.categoryId, 'C018')
    if (r.categoryId !== null) assert.equal(rowOf(r.categoryId).sensitive, false)
  })
})

// ===========================================================================
// Tier 4 — conservative keyword matching
// ===========================================================================

describe('categoryResolver: keyword matching', () => {
  it('matches distinctive vocabulary with a clear margin', () => {
    const r = resolveCategory(
      { title: 'Large pothole', description: 'The road surface is badly damaged.' },
      deps,
    )
    assert.equal(r.categoryId, 'C001')
    assert.equal(r.matchedOn, MATCHED_ON.KEYWORD)
    assert.ok(r.confidence >= TIER_CONFIDENCE.KEYWORD_MIN)
    assert.ok(r.confidence <= TIER_CONFIDENCE.KEYWORD_MAX)
  })

  it('keyword confidence never reaches the exact-match tiers', () => {
    const r = resolveCategory({ description: 'veterinary service not available' }, deps)
    if (r.matchedOn === MATCHED_ON.KEYWORD) {
      assert.ok(r.confidence < TIER_CONFIDENCE.CATEGORY_NAME)
    }
  })

  it('refuses text with no distinctive vocabulary', () => {
    for (const text of ['please help', 'this is a complaint', 'hello', 'aaa bbb ccc']) {
      const r = resolveCategory({ description: text }, deps)
      assert.equal(r.categoryId, null, text)
    }
  })

  it('refuses when two rows are equally plausible', () => {
    // Shared, non-distinguishing vocabulary from one category's own rows.
    const r = resolveCategory({ description: 'water supply' }, deps)
    assert.equal(r.categoryId, null)
  })

  it('never selects a sensitive row by keyword, for any master row text', () => {
    for (const row of categoryRows) {
      const r = resolveCategory({ description: `${row.subcategory} problem here` }, deps)
      if (r.matchedOn === MATCHED_ON.KEYWORD) {
        assert.equal(rowOf(r.categoryId).sensitive, false, row.category_id)
      }
    }
  })

  it('refuses a single shared token, however rare it is', () => {
    // Regression: "complaint" appears in exactly one master row (C028
    // "Complaint routed to wrong department"), so rarity weighting alone made
    // it look like a confident match with no runner-up. One shared word is a
    // guess, not a match.
    const r = resolveCategory({ description: 'this is a complaint' }, deps)
    assert.equal(r.categoryId, null)
    assert.notEqual(r.categoryId, 'C028')

    // Two distinct shared tokens is the threshold.
    const two = resolveCategory({ description: 'complaint routed to the wrong department' }, deps)
    assert.equal(two.categoryId, 'C028')
    assert.equal(two.matchedOn, MATCHED_ON.KEYWORD)
  })

  it('requires two distinct tokens for every single-token master word', () => {
    // No single word from any row may resolve that row on its own.
    for (const row of categoryRows) {
      for (const word of row.subcategory.split(/[^\p{L}\p{N}]+/u)) {
        if (word.length < 4) continue
        const r = resolveCategory({ description: word }, deps)
        if (r.matchedOn === MATCHED_ON.KEYWORD) {
          assert.fail(`single word "${word}" resolved ${r.categoryId}`)
        }
      }
    }
  })

  it('does not match on short or common tokens alone', () => {
    for (const text of ['the and for', 'a an of to', 'issue', 'service', 'public']) {
      const r = resolveCategory({ description: text }, deps)
      assert.equal(r.categoryId, null, text)
    }
  })
})

// ===========================================================================
// Same-department ambiguity — the department survives an unresolved category
// ===========================================================================

describe('categoryResolver: an ambiguous tie still names a shared department', () => {
  // WHY THIS EXISTS. Sibling rows of one category tie on the category's own
  // words - "Water Supply / pipeline leakage" against "/ irregular supply" and
  // "/ water quality" all score identically on "water supply". The category was
  // left unresolved, which is honest, but the DEPARTMENT went with it, and the
  // complaint then matched no department-scoped officer queue at all.
  //
  // Those three rows are all D002. The subcategory was undetermined; the
  // department never was.
  const resolveText = (text) => resolveCategoryFromUntrustedText({ description: text }, { lookups })

  it('WATER SUPPLY: C003/C004/C005 are ambiguous but all report to D002', () => {
    const out = resolveText('There has been no water supply in our area for four days.')
    assert.equal(out.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null, 'the category genuinely is undetermined')
    assert.equal(out.confidence, null)
    assert.deepEqual([...out.candidates], ['C003', 'C004', 'C005'])
    assert.equal(out.departmentId, 'D002')
  })

  it('SANITATION: C006/C007 are ambiguous but both report to D003', () => {
    const out = resolveText('Garbage and waste are not being collected in our sanitation ward.')
    assert.equal(out.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null)
    assert.deepEqual([...out.candidates], ['C006', 'C007'])
    assert.equal(out.departmentId, 'D003')
  })

  it('ROADS: C001/C002 are ambiguous but both report to D001', () => {
    const out = resolveText('The roads and infrastructure in our ward are in bad condition.')
    assert.equal(out.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null)
    assert.deepEqual([...out.candidates], ['C001', 'C002'])
    assert.equal(out.departmentId, 'D001')
  })

  it('CANDIDATES THAT SPAN TWO DEPARTMENTS YIELD NO DEPARTMENT', () => {
    // C017 is D017 and C018 is D018. Routing either way would be a guess, so
    // the answer is no department at all.
    //
    // HOW THIS TEXT IS REFUSED CHANGED; WHAT IT YIELDS DID NOT. It used to tie
    // between the two rows. Now that a word only one row carries counts
    // double, C018 wins outright on its own 'protection' and 'safety' - and is
    // then refused by safety rule 2, because it is sensitive. Either way no
    // category is chosen and no department is reported, which is the property
    // this test exists to hold.
    const out = resolveText('A woman safety and child protection welfare concern.')
    assert.equal(out.categoryId, null)
    assert.equal(out.departmentId, null, 'disagreeing candidates must not be routed')
    assert.equal(out.matchedOn, MATCHED_ON.NONE)
    assert.deepEqual([...out.candidates], ['C018'], 'the refused candidate is still reported')
  })

  it('A RESOLVED CATEGORY IS COMPLETELY UNCHANGED', () => {
    // The single-match path must not acquire a department from this branch;
    // the caller reads it from the lookups, as it always did.
    const out = resolveText('Water supply is irregular and the pressure is very low.')
    assert.equal(out.matchedOn, MATCHED_ON.KEYWORD)
    assert.equal(out.categoryId, 'C004')
    // 65, not the 61 of the original scoring: 'irregular' is a word only C004
    // carries, so the row now stands further clear of its two siblings. The
    // number is provenance - assessment.js records it as
    // categoryMatchConfidence and the policy gate does not read it - so the
    // change is visible in audit output and nowhere else.
    assert.equal(out.confidence, 65)
    assert.equal(out.departmentId, null)
  })

  it('and a non-match is unchanged too', () => {
    const out = resolveText('There is a problem in my area, please help.')
    assert.equal(out.matchedOn, MATCHED_ON.NONE)
    assert.equal(out.categoryId, null)
    assert.equal(out.departmentId, null)
  })

  it('A SENSITIVE CANDIDATE MAY CONTRIBUTE ITS DEPARTMENT, BUT IS NEVER RESOLVED', () => {
    // C010 "Exposed wire / electrical hazard" is sensitive and sits in D005
    // beside the non-sensitive C009. A tie between them reports D005 - the
    // department both agree on - and still resolves no category at all.
    const out = resolveText('Street lighting and electricity are both affected in our lane.')
    assert.equal(out.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.equal(out.categoryId, null, 'the sensitive row must never become the category')
    assert.equal(out.confidence, null)
    assert.deepEqual([...out.candidates], ['C009', 'C010'])
    assert.equal(out.departmentId, 'D005')
  })

  it('the same holds for Public Health Services, where C030 is sensitive', () => {
    // THIS TEXT IS NO LONGER AMBIGUOUS, AND SHOULD NOT BE. It says 'centre',
    // which appears in C011's subcategory - 'Public health centre facility
    // issue' - and in no other row. That is a real distinction and the
    // resolver now makes it, so the complaint arrives WITH a category instead
    // of being left for a human to assign. C030, the sensitive row, shares
    // only the category name both rows carry.
    const out = resolveText('A public health services concern at the centre in our ward.')
    assert.equal(out.matchedOn, MATCHED_ON.KEYWORD)
    assert.equal(out.categoryId, 'C011')
    assert.equal(rowOf(out.categoryId).sensitive, false, 'and it is not the sensitive sibling')

    // With nothing to tell the two rows apart, the shared department is still
    // reported and no category is chosen - the branch this section is about.
    // All THREE Public Health Services rows now tie, where this used to be
    // C011 and C030 alone: 'service' and 'concern' no longer score, so C030
    // stops being flattered by the filler in its own subcategory and C012
    // stands exactly level with its two siblings. Every one of them is D004,
    // so the department is still reported and C030, the sensitive row, still
    // contributes it without ever being selected.
    const vague = resolveText('A public health services matter in our ward.')
    assert.equal(vague.categoryId, null)
    assert.equal(vague.matchedOn, MATCHED_ON.AMBIGUOUS)
    assert.deepEqual([...vague.candidates], ['C011', 'C012', 'C030'])
    assert.equal(vague.departmentId, 'D004')
  })

  it('SAFETY RULE 2 IS UNTOUCHED: a sensitive row that wins outright is refused', () => {
    // This is the path the department fallback does NOT run on. The sensitive
    // row is the single best match, so categoryResolver.js:322 refuses it with
    // NONE - and because it is a refusal and not a tie, no department is
    // reported either.
    for (const text of [
      'There is a confidential medical service access concern.',
      'An exposed wire is a serious electrical hazard here.',
    ]) {
      const out = resolveText(text)
      assert.equal(out.matchedOn, MATCHED_ON.NONE, text)
      assert.equal(out.categoryId, null, text)
      assert.equal(out.departmentId, null, text)
    }
  })

  it('KNOWN GAP, PINNED: Devanagari and Hinglish resolve to nothing here', () => {
    // The row tokens come from the ENGLISH category master, so a Marathi,
    // Hindi or Roman-Hinglish complaint shares no vocabulary with any row.
    // agents/triage.js handles those for the DISPLAY taxonomy; this resolver
    // does not, and nothing in this change alters that.
    for (const text of ['मला पाणी येत नाही', 'नल में पानी नहीं आ रहा है', 'paani nahi aa raha hai']) {
      const out = resolveText(text)
      assert.equal(out.matchedOn, MATCHED_ON.NONE, text)
      assert.equal(out.categoryId, null, text)
      assert.equal(out.departmentId, null, text)
    }
  })
})

// ===========================================================================
// Lookups unavailable, malformed, hostile
// ===========================================================================

describe('categoryResolver: fails closed', () => {
  it('reports empty lookups rather than guessing', () => {
    const r = resolveCategory({ categoryHint: 'C001' }, { lookups: emptyLookups() })
    assert.equal(r.categoryId, null)
    assert.equal(r.matchedOn, MATCHED_ON.LOOKUPS_UNAVAILABLE)
    assert.deepEqual(r.candidates, [])
  })

  it('tolerates missing, malformed or throwing lookups', () => {
    const broken = [
      undefined, null, 'deps', 42, [],
      {},
      { lookups: null },
      { lookups: {} },
      { lookups: { getCategory: 'nope', getAllCategories: () => [] } },
      { lookups: { getCategory: () => null, getAllCategories: 'nope' } },
      { lookups: { getCategory: () => { throw new Error('boom') }, getAllCategories: () => [] } },
      {
        lookups: {
          getCategory: () => null,
          getAllCategories: () => { throw new Error('boom') },
        },
      },
      { lookups: { getCategory: () => null, getAllCategories: () => 'not-an-array' } },
    ]
    for (const d of broken) {
      const r = resolveCategory({ categoryHint: 'C001', title: 'pothole road damaged' }, d)
      assert.equal(r.categoryId, null, JSON.stringify(d))
      assert.equal(r.confidence, null)
      assert.ok([MATCHED_ON.LOOKUPS_UNAVAILABLE, MATCHED_ON.NONE].includes(r.matchedOn))
    }
  })

  it('ignores rows without a usable id', () => {
    const d = {
      lookups: {
        getCategory: () => null,
        getAllCategories: () => [null, 'x', {}, { category_id: '' }, { category_id: 42 }],
      },
    }
    const r = resolveCategory({ title: 'pothole' }, d)
    assert.equal(r.categoryId, null)
  })

  it('handles malformed input fields without throwing', () => {
    const inputs = [
      undefined, null, 'text', 42, [],
      {},
      { title: null, description: undefined, categoryHint: null },
      { title: 42, description: {}, categoryHint: [] },
      { title: true, description: false },
      { title: 'A'.repeat(100_000) },
      { description: '<script>alert(1)</script>' },
      { description: "'; DROP TABLE grievances;--" },
      { categoryHint: '__proto__' },
      { categoryHint: 'constructor' },
      { description: 'line1\r\nline2\u0000' },
      { description: '🚧 खड्डा रस्त्यावर' },
      { description: '${process.env.ADMIN_PASSWORD}' },
    ]
    for (const input of inputs) {
      const r = resolveCategory(input, deps)
      assert.ok(r, JSON.stringify(input))
      if (r.categoryId !== null) assert.ok(rowOf(r.categoryId), 'id must exist in the master')
    }
  })

  it('does not pollute the prototype', () => {
    resolveCategory({ categoryHint: '__proto__', title: '__proto__' }, deps)
    assert.equal({}.polluted, undefined)
    assert.equal(Object.prototype.polluted, undefined)
  })
})

// ===========================================================================
// Contract invariants
// ===========================================================================

describe('categoryResolver: contract', () => {
  const results = []
  for (const row of categoryRows) {
    results.push(resolveCategory({ categoryHint: row.category_id }, deps))
    results.push(resolveCategory({ categoryHint: row.subcategory }, deps))
    results.push(resolveCategory({ categoryHint: row.category }, deps))
    results.push(resolveCategory({ title: row.subcategory, description: row.category }, deps))
  }
  for (const text of ['pothole road', 'garbage', 'water', '', 'xyz', 'child safety']) {
    results.push(resolveCategory({ description: text }, deps))
  }
  results.push(resolveCategory({}, deps))
  results.push(resolveCategory(null, deps))
  results.push(resolveCategory({ categoryHint: 'C001' }, { lookups: emptyLookups() }))

  it('covers a broad input space', () => {
    assert.ok(results.length >= 120, `only ${results.length}`)
  })

  it('a returned id always exists in the supplied master', () => {
    for (const r of results) {
      if (r.categoryId !== null) assert.ok(rowOf(r.categoryId), r.categoryId)
    }
  })

  it('categoryId is null exactly when confidence is null', () => {
    for (const r of results) {
      assert.equal(r.categoryId === null, r.confidence === null, JSON.stringify(r))
    }
  })

  it('every confidence survives Step 9A validation unchanged', () => {
    for (const r of results) {
      if (r.confidence === null) continue
      const normalised = normaliseConfidence(r.confidence)
      assert.equal(normalised.rejected, false, String(r.confidence))
      assert.equal(normalised.value, r.confidence)
    }
  })

  it('candidates always contains the resolved id', () => {
    for (const r of results) {
      if (r.categoryId !== null) assert.ok(r.candidates.includes(r.categoryId))
    }
  })

  it('candidates are unique, sorted and all real ids', () => {
    for (const r of results) {
      assert.deepEqual([...r.candidates], [...new Set(r.candidates)].sort())
      for (const id of r.candidates) assert.ok(rowOf(id), id)
    }
  })

  it('matchedOn is always a declared value', () => {
    const allowed = Object.values(MATCHED_ON)
    for (const r of results) assert.ok(allowed.includes(r.matchedOn), r.matchedOn)
  })

  it('results and candidate arrays are frozen, with exactly five keys', () => {
    // `departmentId` is the fifth. It was added so that an AMBIGUOUS tie
    // between sibling rows of one category can still name the department they
    // all share; every other path reports null here and the caller reads the
    // department from the lookups, as it always did.
    for (const r of results) {
      assert.equal(Object.isFrozen(r), true)
      assert.equal(Object.isFrozen(r.candidates), true)
      assert.deepEqual(Object.keys(r).sort(), [
        'candidates', 'categoryId', 'confidence', 'departmentId', 'matchedOn',
      ])
    }
  })

  it('departmentId is a department id or null, and NEVER accompanies a resolved category', () => {
    // The invariant that keeps this change narrow. A resolved category already
    // names its department through the lookups; if this field ever became
    // populated alongside a categoryId there would be two sources of truth for
    // the same fact, and they could disagree.
    for (const r of results) {
      if (r.departmentId === null) continue
      assert.match(r.departmentId, /^D\d{3}$/, r.departmentId)
      assert.equal(r.categoryId, null, 'a resolved category must not carry departmentId')
      assert.equal(r.matchedOn, MATCHED_ON.AMBIGUOUS)
    }
  })

  it('is deterministic', () => {
    const input = { title: 'Large pothole', description: 'road badly damaged' }
    assert.deepEqual({ ...resolveCategory(input, deps) }, { ...resolveCategory(input, deps) })
  })

  it('never mutates the lookups or the caller input', () => {
    const lookupsBefore = JSON.stringify(lookups.getAllCategories())
    const input = { title: 'pothole', description: 'road', categoryHint: 'C001' }
    const inputBefore = JSON.stringify(input)
    for (const row of categoryRows) resolveCategory({ categoryHint: row.category }, deps)
    resolveCategory(input, deps)
    assert.equal(JSON.stringify(lookups.getAllCategories()), lookupsBefore)
    assert.equal(JSON.stringify(input), inputBefore)
  })
})

// ===========================================================================
// Safety: a candidate, never a decision
// ===========================================================================

describe('categoryResolver: grants no policy permission', () => {
  it('exposes no decision or policy flag', () => {
    const r = resolveCategory({ categoryHint: 'C018' }, deps)
    for (const key of ['decision', 'ruleId', 'requiresHumanReview', 'anonymiseIdentity',
      'sensitive', 'identityHiding', 'autoResolutionAllowed', 'slaDays', 'allow']) {
      assert.equal(r[key], undefined, key)
    }
  })

  it('a resolved sensitive id still blocks automated resolution at the gate', () => {
    const r = resolveTrusted({ categoryHint: 'C018' })
    const decision = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: r.categoryId,
      policySource: lookups.getPolicyFlags(r.categoryId),
      confidence: 99,
    })
    assert.equal(decision.decision, 'BLOCK')
    assert.equal(decision.ruleId, 'P1')
  })

  it('an unresolved category reaches the gate as G4c human review', () => {
    const r = resolveCategory({ categoryHint: 'Water Supply' }, deps)
    assert.equal(r.categoryId, null)
    const decision = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: r.categoryId ?? undefined,
      policySource: r.categoryId === null ? null : lookups.getPolicyFlags(r.categoryId),
      confidence: 99,
    })
    assert.equal(decision.decision, 'HUMAN_REVIEW')
    assert.equal(decision.ruleId, 'G4c')
  })

  it('match confidence is never what the gate consumes (decision U-1)', () => {
    // A perfect category match must not by itself authorise auto-resolution.
    const r = resolveTrusted({ categoryHint: 'C001' })
    assert.equal(r.confidence, 100)
    const decision = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: r.categoryId,
      policySource: lookups.getPolicyFlags(r.categoryId),
      // Classification confidence is absent; the match confidence is NOT used.
      confidence: undefined,
    })
    assert.equal(decision.decision, 'HUMAN_REVIEW')
    assert.equal(decision.ruleId, 'G6', 'missing classification confidence, not a free pass')
  })

  it('resolving a category changes no gate outcome for that id', () => {
    for (const row of categoryRows) {
      const viaResolver = resolveTrusted({ categoryHint: row.category_id }).categoryId
      const direct = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId: row.category_id,
        policySource: lookups.getPolicyFlags(row.category_id),
        confidence: 95,
      })
      const resolved = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId: viaResolver,
        policySource: lookups.getPolicyFlags(viaResolver),
        confidence: 95,
      })
      assert.deepEqual({ ...resolved }, { ...direct }, row.category_id)
    }
  })

  it('reads the master only: history text cannot create a category', () => {
    const d = {
      lookups: {
        getCategory: () => null,
        getAllCategories: () => [],
      },
    }
    const r = resolveCategory({ description: 'pothole on the road near Bhokar' }, d)
    assert.equal(r.categoryId, null)
    assert.equal(r.matchedOn, MATCHED_ON.LOOKUPS_UNAVAILABLE)
  })
})

// ===========================================================================
// allowExactMatch: fail-safe default deny (Step 12C)
//
// Only the exact boolean `true` opens the authoritative tiers. Everything
// else - omitted, undefined, null, a truthy non-boolean, a mistyped key -
// falls back to the keyword tier. The previous `!== false` default meant a
// caller who simply forgot the option silently received the authoritative
// path on text nobody had vouched for.
// ===========================================================================

describe('categoryResolver: allowExactMatch defaults to deny', () => {
  const EXACT_TIERS = [MATCHED_ON.EXACT_ID, MATCHED_ON.SUBCATEGORY, MATCHED_ON.CATEGORY_NAME]

  it('omitting options denies the exact tiers', () => {
    const r = resolveCategory({ categoryHint: 'C001' }, deps)
    assert.ok(!EXACT_TIERS.includes(r.matchedOn), `reached ${r.matchedOn} with no options`)
    assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID)
  })

  it('an empty options object denies the exact tiers', () => {
    const r = resolveCategory({ categoryHint: 'C001' }, deps, {})
    assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID)
  })

  it('allowExactMatch: false denies, as before', () => {
    const r = resolveCategory({ categoryHint: 'C001' }, deps, { allowExactMatch: false })
    assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID)
  })

  it('allowExactMatch: true is the only thing that opens them', () => {
    const r = resolveCategory({ categoryHint: 'C001' }, deps, { allowExactMatch: true })
    assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
    assert.equal(r.categoryId, 'C001')
    assert.equal(r.confidence, TIER_CONFIDENCE.EXACT_ID)
  })

  it('no truthy non-boolean is accepted as consent', () => {
    const truthyButNotTrue = [
      'true', 'TRUE', 'yes', '1', 1, -1, 3.14, [], [true], {}, { allowExactMatch: true },
      () => true, Infinity, new Boolean(true), Symbol('true'),
    ]
    for (const value of truthyButNotTrue) {
      const r = resolveCategory({ categoryHint: 'C001' }, deps, { allowExactMatch: value })
      assert.notEqual(
        r.matchedOn,
        MATCHED_ON.EXACT_ID,
        `${String(value)} was wrongly accepted as consent`,
      )
    }
  })

  it('falsy and absent values deny', () => {
    for (const value of [undefined, null, 0, '', Number.NaN, false]) {
      const r = resolveCategory({ categoryHint: 'C001' }, deps, { allowExactMatch: value })
      assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID, String(value))
    }
  })

  it('a malformed options argument denies instead of throwing', () => {
    for (const options of [null, undefined, 'allowExactMatch', 42, true, [], () => {}]) {
      const r = resolveCategory({ categoryHint: 'C001' }, deps, options)
      assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID, String(options))
      assert.ok(r, 'must return a result, not throw')
    }
  })

  it('a mistyped option name denies', () => {
    for (const key of ['allowExactMatches', 'allow_exact_match', 'AllowExactMatch', 'exactMatch']) {
      const r = resolveCategory({ categoryHint: 'C001' }, deps, { [key]: true })
      assert.notEqual(r.matchedOn, MATCHED_ON.EXACT_ID, key)
    }
  })

  it('DOCUMENTS: an inherited allowExactMatch:true is still honoured', () => {
    // Object.create puts the flag on the PROTOTYPE, not on the own object, and
    // `options?.allowExactMatch === true` reads through the prototype chain.
    // So an inherited `true` DOES open the exact tiers.
    //
    // Recorded rather than blocked, on purpose. Consent still requires the
    // literal boolean true - the fail-safe property this step is about - and
    // the options object is constructed by the calling code, never parsed from
    // a request body, so no untrusted input can reach this path. Using
    // Object.hasOwn here would instead reject a legitimate options object built
    // with Object.create or a class instance.
    const inherited = Object.create({ allowExactMatch: true })
    assert.equal(Object.hasOwn(inherited, 'allowExactMatch'), false, 'the flag is inherited')
    assert.equal(resolveCategory({ categoryHint: 'C001' }, deps, inherited).matchedOn,
      MATCHED_ON.EXACT_ID)

    // An inherited NON-true value is denied exactly like an own one.
    const inheritedTruthy = Object.create({ allowExactMatch: 'true' })
    assert.notEqual(resolveCategory({ categoryHint: 'C001' }, deps, inheritedTruthy).matchedOn,
      MATCHED_ON.EXACT_ID)
  })

  // --- Option D and the sensitive restrictions still hold -------------------

  it('Option D: the untrusted helper still reaches only the keyword tier', () => {
    for (const row of categoryRows) {
      for (const text of [row.category_id, row.subcategory, row.category]) {
        const r = resolveCategoryFromUntrustedText({ categoryHint: text }, deps)
        assert.ok(!EXACT_TIERS.includes(r.matchedOn), `"${text}" reached ${r.matchedOn}`)
      }
    }
  })

  it('Option D: the new default makes the plain call behave like the untrusted one', () => {
    for (const text of ['C018', 'Child safety / protection concern', 'Water Supply']) {
      const plain = resolveCategory({ categoryHint: text }, deps)
      const untrusted = resolveCategoryFromUntrustedText({ categoryHint: text }, deps)
      assert.deepEqual({ ...plain }, { ...untrusted }, `"${text}" diverged`)
    }
  })

  it('U-2: the keyword tier still never selects a sensitive row, under either default', () => {
    for (const id of SENSITIVE_IDS) {
      const row = rowOf(id)
      for (const text of [row.subcategory, row.category, `${row.subcategory} ${row.category}`]) {
        for (const call of [
          () => resolveCategory({ categoryHint: text, description: text }, deps),
          () => resolveCategoryFromUntrustedText({ categoryHint: text, description: text }, deps),
        ]) {
          assert.notEqual(call().categoryId, id, `sensitive ${id} selected from "${text}"`)
        }
      }
    }
  })

  it('the trusted path still reaches sensitive rows, so nothing was over-restricted', () => {
    for (const id of SENSITIVE_IDS) {
      const r = resolveTrusted({ categoryHint: id })
      assert.equal(r.categoryId, id, `trusted exact id ${id} must still resolve`)
      assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
    }
  })

  it('the production pipeline is unaffected: it already opts out explicitly', () => {
    // assessment.js calls resolveCategoryFromUntrustedText, which passes
    // allowExactMatch: false. The default change cannot alter its behaviour.
    const before = resolveCategoryFromUntrustedText({ categoryHint: 'C001' }, deps)
    const explicit = resolveCategory({ categoryHint: 'C001' }, deps, { allowExactMatch: false })
    assert.deepEqual({ ...before }, { ...explicit })
  })
})

// ===========================================================================
// Morphological aliases (F4)
//
// A citizen does not write the master's vocabulary. C008 is named 'Blocked
// drainage'; people report "the drain is blocked". Before STEM_ALIASES those
// were unrelated words, the row matched on `blocked` alone, MIN_KEYWORD_TOKENS
// refused the one-token match, and a real complaint reached no department at
// all.
//
// These tests pin BOTH directions of that fix: the variants must converge, and
// the narrowness must hold. The second half is the one that matters in six
// months - it is what fails if somebody "improves" the list into a stemmer.
// ===========================================================================

describe('morphological aliases reach the official row without widening the match', () => {
  const idFor = (text) =>
    resolveCategoryFromUntrustedText({ title: text, description: text, categoryHint: null }, deps)
      .categoryId
  const departmentFor = (id) => (id ? (rowOf(id)?.responsible_department_id ?? null) : null)

  it('"blocked drainage" - the master\'s own wording - resolves to the drainage row', () => {
    const id = idFor('blocked drainage')
    assert.equal(id, 'C008')
    assert.equal(departmentFor(id), 'D003')
  })

  it('"drain blocked" resolves to the SAME official category as "blocked drainage"', () => {
    assert.equal(idFor('drain blocked'), idFor('blocked drainage'))
    assert.equal(idFor('drain blocked'), 'C008')
  })

  it('a citizen sentence about a blocked drain reaches the drainage department', () => {
    const id = idFor(
      'The nearby drain is also blocked with garbage and overflowing, creating filth and foul smell',
    )
    assert.equal(id, 'C008', 'this is the segment that previously reached no category')
    assert.equal(departmentFor(id), 'D003')
  })

  it('"pothole" and "potholes" resolve consistently, by the pre-existing plural rule', () => {
    // No alias entry exists for this pair, and none is needed: stemOf already
    // strips a trailing 's'. The test exists so a future change to that rule
    // cannot quietly break the singular or the plural.
    assert.equal(idFor('pothole on the main road'), 'C001')
    assert.equal(idFor('potholes on the main road'), 'C001')
    assert.equal(idFor('pothole on the main road'), idFor('potholes on the main road'))
    assert.equal(departmentFor(idFor('potholes on the main road')), 'D001')
  })

  it('unrelated words still match nothing - the alias is not a fuzzy matcher', () => {
    for (const text of [
      'brain drain in the city',
      'the weather is nice today',
      'thank you for your help',
      'draining my energy',
    ]) {
      assert.equal(idFor(text), null, `${text} must not resolve to a civic category`)
    }
  })

  it('a single aliased token is still not enough on its own', () => {
    // MIN_KEYWORD_TOKENS is what keeps the alias honest: `drain` alone names
    // no complaint, and widening the vocabulary must not lower that floor.
    assert.equal(idFor('drain'), null)
    assert.equal(idFor('drainage'), null)
  })

  it('the exact tiers still outrank keywords, so priority is unchanged', () => {
    const exact = resolveTrusted({ categoryHint: 'C001' })
    assert.equal(exact.categoryId, 'C001')
    assert.equal(exact.matchedOn, MATCHED_ON.EXACT_ID)
  })

  it('no other master row changes its answer because of the alias', () => {
    // Every single-row category name must still resolve to its own row. If an
    // alias ever conflated two civic objects, this is where it shows up.
    //
    // SENSITIVE ROWS ARE EXCLUDED, and not as a convenience: the resolver
    // REFUSES to select a sensitive category from a weak tier on purpose, so
    // 'Public Safety' correctly answers null. Asserting otherwise would be
    // asserting that a safety rule is absent.
    const sensitive = new Set(lookups.getSensitiveCategoryIds())
    let checked = 0
    for (const name of singleRowNames) {
      const own = lookups.getSubcategories(name)[0]?.category_id
      if (!own || sensitive.has(own)) continue
      checked += 1
      assert.equal(
        resolveTrusted({ categoryHint: name }).categoryId,
        own,
        `${name} must still resolve to its own row`,
      )
    }
    assert.ok(checked > 0, 'the sweep must actually check something')
  })
})
