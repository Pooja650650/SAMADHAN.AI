import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseCsv } from '../src/data/csv.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { planIssueRouting } from '../src/policy/issueOrchestration.js'

// ---------------------------------------------------------------------------
// Conservative multi-issue routing against the ACTUAL official V4 master.
// No hardcoded sample category/department rules; every resolution comes from
// the real category master and the existing policy gate.
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const V4 = path.join(ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates', 'V4')
const categories = parseCsv(fs.readFileSync(path.join(V4, 'grievance_category_master.csv'), 'utf8'), {
  source: 'V4',
}).rows
const departments = parseCsv(fs.readFileSync(path.join(V4, 'department_directory.csv'), 'utf8'), {
  source: 'V4',
}).rows
const lookups = buildLookupsFromRows({
  categories,
  departments,
  loadedAt: '2026-01-01T00:00:00.000Z',
})
const deps = { lookups, now: '2026-12-30T00:00:00.000Z' }
const complaint = (over = {}) => ({
  priority: 'high',
  createdAt: '2026-12-30T00:00:00.000Z',
  status: 'open',
  ...over,
})

describe('deterministic-first conservative issue orchestration', () => {
  it('resolves two clear issues to their real departments and proposes independent tasks', () => {
    const plan = planIssueRouting(
      complaint({
        description:
          'Potholes damaged roads on the main street. Water pipeline leakage near the market.',
      }),
      deps,
    )
    assert.equal(plan.routingMode, 'MULTI')
    assert.equal(plan.dispatchable, true)
    assert.equal(plan.issues.length, 2)
    assert.equal(plan.needsReview.length, 0)
    assert.deepEqual(
      plan.dispatchTasks.map((t) => t.departmentId).sort(),
      ['D021', 'D022'],
    )
    assert.equal(plan.dispatchTasks.length, 2)
    const byDept = new Map(plan.issues.map((i) => [i.departmentId, i]))
    assert.equal(byDept.get('D021').categoryId, 'C001')
    assert.equal(byDept.get('D022').categoryId, 'C003')
    assert.ok(plan.primaryIssue, 'a parent primary issue is always selected')
  })

  it('blocks auto-dispatch when any detected issue is unresolved', () => {
    const plan = planIssueRouting(
      complaint({
        description:
          'Potholes damaged roads on the main street. Water pipeline leakage near the market. ' +
          'There is also some other civic trouble near my home.',
      }),
      deps,
    )
    assert.equal(plan.routingMode, 'NEEDS_REVIEW')
    assert.equal(plan.dispatchable, false)
    assert.deepEqual(plan.dispatchTasks, [])
    assert.ok(plan.issues.some((i) => i.categoryId === null && i.departmentId === null))
    assert.ok(plan.issues.some((i) => i.reviewState === 'CONFIRMED'))
    assert.match(plan.needsReview[0].resolutionReason, /CATEGORY_UNRESOLVED/)
  })

  it('never guesses category or department for an unknown complaint', () => {
    const plan = planIssueRouting(complaint({ description: 'There is some civic trouble near my home.' }), deps)
    assert.equal(plan.routingMode, 'NEEDS_REVIEW')
    assert.equal(plan.dispatchable, false)
    for (const issue of plan.issues) {
      assert.equal(issue.categoryId, null)
      assert.equal(issue.departmentId, null)
      assert.equal(issue.reviewState, 'NEEDS_REVIEW')
      assert.equal(issue.dueAt, null)
    }
  })

  it('is deterministic for the same input and does not depend on LLM output', () => {
    const input = complaint({
      description:
        'Potholes damaged roads on the main street. Water pipeline leakage near the market.',
    })
    const a = planIssueRouting(input, deps)
    const b = planIssueRouting(input, deps)
    assert.deepEqual(a.issues, b.issues)
    assert.deepEqual(a.dispatchTasks, b.dispatchTasks)
    assert.equal(a.routingMode, b.routingMode)
  })

  it('fails closed when official lookups are unavailable', () => {
    const plan = planIssueRouting(
      complaint({
        description:
          'Potholes damaged roads on the main street. Water pipeline leakage near the market.',
      }),
      { lookups: null, now: deps.now },
    )
    assert.equal(plan.routingMode, 'NEEDS_REVIEW')
    assert.equal(plan.dispatchable, false)
    assert.deepEqual(plan.dispatchTasks, [])
  })

  it('blocks an issue whose official master flags it sensitive', () => {
    const sensitiveRow = categories.find((r) => String(r.sensitive) === 'True')
    assert.ok(sensitiveRow, 'the official master has at least one sensitive row')
    const phrase = `${sensitiveRow.category} ${sensitiveRow.subcategory} reported near Ward 8`
    const plan = planIssueRouting(complaint({ description: phrase }), deps)
    assert.equal(plan.routingMode, 'NEEDS_REVIEW')
    assert.equal(plan.dispatchable, false)
    assert.ok(plan.issues.every((i) => i.reviewState === 'NEEDS_REVIEW'))
  })
})
