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
import { MATCHED_ON, TIER_CONFIDENCE, resolveCategory } from '../src/policy/categoryResolver.js'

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
      const r = resolveCategory({ categoryHint: row.category_id }, deps)
      assert.equal(r.categoryId, row.category_id)
      assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
      assert.equal(r.confidence, TIER_CONFIDENCE.EXACT_ID)
      assert.deepEqual(r.candidates, [row.category_id])
    }
  })

  it('resolves sensitive ids too: an exact id is not a guess', () => {
    assert.deepEqual([...SENSITIVE_IDS], ['C010', 'C017', 'C018', 'C026', 'C030'])
    for (const id of SENSITIVE_IDS) {
      const r = resolveCategory({ categoryHint: id }, deps)
      assert.equal(r.categoryId, id)
      assert.equal(r.matchedOn, MATCHED_ON.EXACT_ID)
    }
  })

  it('trims the hint but does not change its case', () => {
    assert.equal(resolveCategory({ categoryHint: '  C001  ' }, deps).categoryId, 'C001')
    assert.equal(resolveCategory({ categoryHint: 'c001' }, deps).matchedOn, MATCHED_ON.NONE)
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
      const r = resolveCategory({ categoryHint: row.subcategory }, deps)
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
      resolveCategory({ categoryHint: 'Child safety / protection concern' }, deps).categoryId,
      'C018',
    )
    assert.equal(
      resolveCategory({ categoryHint: 'Exposed wire / electrical hazard' }, deps).categoryId,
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
      const r = resolveCategory({ categoryHint: name }, deps)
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
      const r = resolveCategory({ categoryHint: name }, deps)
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

  it('results and candidate arrays are frozen, with exactly four keys', () => {
    for (const r of results) {
      assert.equal(Object.isFrozen(r), true)
      assert.equal(Object.isFrozen(r.candidates), true)
      assert.deepEqual(Object.keys(r).sort(), [
        'candidates', 'categoryId', 'confidence', 'matchedOn',
      ])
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
    const r = resolveCategory({ categoryHint: 'C018' }, deps)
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
    const r = resolveCategory({ categoryHint: 'C001' }, deps)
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
      const viaResolver = resolveCategory({ categoryHint: row.category_id }, deps).categoryId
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
