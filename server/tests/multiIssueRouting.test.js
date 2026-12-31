import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractIssueCandidates, dedupeIssueCandidates, issueKeyFor } from '../src/policy/issueExtractor.js'
import { aggregateRouting, selectPrimaryIssue, dedupeResolvedIssues, ROUTING_MODES, ISSUE_REVIEW_STATES } from '../src/policy/issueRouting.js'
import { resolveCategoryFromUntrustedText } from '../src/policy/categoryResolver.js'

const ROWS = [
  { category_id: 'C003', category: 'Water Supply', subcategory: 'Pipeline leakage', responsible_department_id: 'D022', sensitive: false },
  { category_id: 'C002', category: 'Roads and Infrastructure', subcategory: 'Footpath / sidewalk damage', responsible_department_id: 'D001', sensitive: false },
  { category_id: 'C013', category: 'Sanitation and Waste', subcategory: 'Drainage overflow / blockage', responsible_department_id: 'D005', sensitive: false },
  { category_id: 'C005', category: 'Water Supply', subcategory: 'Water quality concern', responsible_department_id: 'D002', sensitive: true },
  { category_id: 'C014', category: 'Sanitation and Waste', subcategory: 'Garbage not collected', responsible_department_id: 'D005', sensitive: false },
]
const lookups = { getAllCategories: () => ROWS, getCategory: (id) => ROWS.find((r) => r.category_id === id) ?? null }

describe('multi-issue extraction (pure)', () => {
  it('extracts multiple independent problems from one complaint', () => {
    const out = extractIssueCandidates({
      description: 'Water pipeline leakage has damaged the road. Dirty drainage water is entering nearby homes.',
    })
    assert.ok(out.issues.length >= 2)
    const joined = out.issues.map((i) => i.text.toLowerCase()).join(' | ')
    assert.match(joined, /pipeline|leak/)
    assert.match(joined, /drainage|road|homes/)
  })

  it('keeps one problem with multiple descriptive phrases conservative', () => {
    const out = extractIssueCandidates({
      description: 'Streetlight near my house is not working and it is very dark at night.',
    })
    // may be 1 or 2 but should not explode; at least contains the issue
    assert.ok(out.issues.length >= 1)
    assert.ok(out.issues.length <= 3)
  })

  it('prevents over-splitting empty/malformed inputs', () => {
    assert.equal(extractIssueCandidates({ description: '' }).issues.length, 0)
    assert.equal(extractIssueCandidates({}).issues.length, 0)
  })

  it('handles Hindi/Marathi separators conservatively', () => {
    const out = extractIssueCandidates({
      description: 'पानी की पाइपलाइन लीक हो रही है और सड़क टूट गई है',
    })
    assert.ok(out.issues.length >= 1)
  })

  it('dedupes identical candidates', () => {
    const issues = [{ text: 'Pipeline leakage', seedKey: issueKeyFor({ text: 'Pipeline leakage' }) }, { text: 'Pipeline leakage', seedKey: issueKeyFor({ text: 'Pipeline leakage' }) }]
    assert.equal(dedupeIssueCandidates(issues).length, 1)
  })

  it('stable key for same content', () => {
    assert.equal(issueKeyFor({ text: 'Pipeline leakage' }), issueKeyFor({ text: ' pipeline   leakage ' }))
  })
})

describe('per-issue resolution using existing resolver (no guessing)', () => {
  it('resolves a clear issue to category/department', () => {
    const r = resolveCategoryFromUntrustedText({ description: 'water pipeline leakage near main road' }, { lookups })
    assert.equal(r.categoryId, 'C003')
  })

  it('ambiguous/unknown text does not guess a category', () => {
    const r = resolveCategoryFromUntrustedText({ description: 'there is a big civic problem' }, { lookups })
    assert.equal(r.categoryId, null)
  })

  it('sensitive category is not selected by weak keyword path when ambiguous/unsafe? (resolver safety)', () => {
    // direct sensitive keyword can still resolve by existing rules only if unambiguous/non-sensitive selection logic allows;
    // but unresolved/uncertain must not guess.
    const r = resolveCategoryFromUntrustedText({ description: 'something bad happened' }, { lookups })
    assert.equal(r.categoryId, null)
  })
})

describe('routing aggregation (pure)', () => {
  it('single confirmed issue => SINGLE', () => {
    const agg = aggregateRouting([{ categoryId: 'C003', departmentId: 'D022', reviewState: ISSUE_REVIEW_STATES.CONFIRMED }])
    assert.equal(agg.routingMode, ROUTING_MODES.SINGLE)
  })

  it('multiple confirmed issues => MULTI', () => {
    const agg = aggregateRouting([
      { categoryId: 'C003', departmentId: 'D022', reviewState: ISSUE_REVIEW_STATES.CONFIRMED },
      { categoryId: 'C002', departmentId: 'D001', reviewState: ISSUE_REVIEW_STATES.CONFIRMED },
    ])
    assert.equal(agg.routingMode, ROUTING_MODES.MULTI)
  })

  it('any needs-review issue makes parent NEEDS_REVIEW', () => {
    const agg = aggregateRouting([
      { categoryId: 'C003', departmentId: 'D022', reviewState: ISSUE_REVIEW_STATES.CONFIRMED },
      { categoryId: null, departmentId: null, reviewState: ISSUE_REVIEW_STATES.NEEDS_REVIEW, ambiguous: true },
    ])
    assert.equal(agg.routingMode, ROUTING_MODES.NEEDS_REVIEW)
    assert.equal(agg.confirmed.length, 1)
    assert.equal(agg.needsReview.length, 1)
  })

  it('same department different categories are not merged', () => {
    const agg = aggregateRouting(dedupeResolvedIssues([
      { issueKey: 'cat:C013|dept:D005|txt:a', categoryId: 'C013', departmentId: 'D005', reviewState: ISSUE_REVIEW_STATES.CONFIRMED, normalizedText: 'a' },
      { issueKey: 'cat:C014|dept:D005|txt:b', categoryId: 'C014', departmentId: 'D005', reviewState: ISSUE_REVIEW_STATES.CONFIRMED, normalizedText: 'b' },
    ]))
    assert.equal(agg.confirmed.length, 2)
  })

  it('duplicate resolved issue is deduped', () => {
    const out = dedupeResolvedIssues([
      { categoryId: 'C003', departmentId: 'D022', normalizedText: 'pipeline leakage', reviewState: ISSUE_REVIEW_STATES.CONFIRMED },
      { categoryId: 'C003', departmentId: 'D022', normalizedText: 'pipeline leakage', reviewState: ISSUE_REVIEW_STATES.CONFIRMED },
    ])
    assert.equal(out.length, 1)
  })

  it('selectPrimaryIssue prefers higher priority then confirmed', () => {
    const primary = selectPrimaryIssue([
      { issueKey: 'a', categoryId: 'C002', departmentId: 'D001', reviewState: ISSUE_REVIEW_STATES.CONFIRMED, priority: 'medium' },
      { issueKey: 'b', categoryId: 'C003', departmentId: 'D022', reviewState: ISSUE_REVIEW_STATES.CONFIRMED, priority: 'high' },
    ])
    assert.equal(primary.issueKey, 'b')
  })
})


