// ---------------------------------------------------------------------------
// Multi-issue routing aggregation (pure).
//
// Decides routing_mode and primary issue selection. Never guesses category or
// department; it only aggregates already-resolved issue records.
// ---------------------------------------------------------------------------

export const ROUTING_MODES = Object.freeze({
  SINGLE: 'SINGLE',
  MULTI: 'MULTI',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
})

export const ISSUE_REVIEW_STATES = Object.freeze({
  CONFIRMED: 'CONFIRMED',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
  REJECTED: 'REJECTED',
})

const PRIORITY_RANK = new Map([
  ['critical', 4],
  ['high', 3],
  ['medium', 2],
  ['low', 1],
])

function isActionable(issue) {
  return issue?.reviewState === ISSUE_REVIEW_STATES.CONFIRMED && !!issue?.categoryId && !!issue?.departmentId && !issue?.ambiguous
}

export function normalizeIssueRecord(issue = {}) {
  const categoryId = typeof issue.categoryId === 'string' && issue.categoryId.trim() ? issue.categoryId.trim() : null
  const departmentId = typeof issue.departmentId === 'string' && issue.departmentId.trim() ? issue.departmentId.trim() : null
  const reviewState = Object.values(ISSUE_REVIEW_STATES).includes(issue.reviewState)
    ? issue.reviewState
    : (categoryId && departmentId && !issue.ambiguous ? ISSUE_REVIEW_STATES.CONFIRMED : ISSUE_REVIEW_STATES.NEEDS_REVIEW)
  return {
    ...issue,
    categoryId,
    departmentId,
    reviewState,
    ambiguous: issue.ambiguous === true,
    sensitive: issue.sensitive === true,
    priority: typeof issue.priority === 'string' ? issue.priority.toLowerCase() : null,
  }
}

export function aggregateRouting(issuesInput = []) {
  const issues = (Array.isArray(issuesInput) ? issuesInput : []).map(normalizeIssueRecord)
  const confirmed = issues.filter(isActionable)
  const needsReview = issues.filter((i) => i.reviewState === ISSUE_REVIEW_STATES.NEEDS_REVIEW)
  const rejected = issues.filter((i) => i.reviewState === ISSUE_REVIEW_STATES.REJECTED)
  // Conservative: any blocking review means parent needs review.
  let routingMode = ROUTING_MODES.SINGLE
  if (needsReview.length > 0) routingMode = ROUTING_MODES.NEEDS_REVIEW
  else if (confirmed.length > 1) routingMode = ROUTING_MODES.MULTI
  else routingMode = ROUTING_MODES.SINGLE

  return Object.freeze({
    routingMode,
    issues: Object.freeze(issues),
    confirmed: Object.freeze(confirmed),
    needsReview: Object.freeze(needsReview),
    rejected: Object.freeze(rejected),
    counts: Object.freeze({ total: issues.length, confirmed: confirmed.length, needsReview: needsReview.length, rejected: rejected.length }),
  })
}

export function selectPrimaryIssue(issuesInput = []) {
  const issues = (Array.isArray(issuesInput) ? issuesInput : []).map(normalizeIssueRecord)
  const actionable = issues.filter(isActionable)
  const pool = actionable.length > 0 ? actionable : issues
  if (pool.length === 0) return null
  const ranked = [...pool].sort((a, b) => {
    const pr = (PRIORITY_RANK.get(b.priority) ?? 0) - (PRIORITY_RANK.get(a.priority) ?? 0)
    if (pr !== 0) return pr
    const ar = Number(isActionable(b)) - Number(isActionable(a))
    if (ar !== 0) return ar
    return String(a.issueKey ?? a.id ?? '').localeCompare(String(b.issueKey ?? b.id ?? ''))
  })
  return ranked[0] ?? null
}

export function groupIssuesByDepartment(issuesInput = []) {
  const map = new Map()
  for (const issue of (Array.isArray(issuesInput) ? issuesInput : []).map(normalizeIssueRecord)) {
    const dept = issue.departmentId || 'UNASSIGNED'
    if (!map.has(dept)) map.set(dept, [])
    map.get(dept).push(issue)
  }
  return map
}

export function dedupeResolvedIssues(issuesInput = []) {
  const out = []
  const seen = new Set()
  for (const issue of (Array.isArray(issuesInput) ? issuesInput : []).map(normalizeIssueRecord)) {
    const key = issue.issueKey || (issue.categoryId && issue.departmentId
      ? ('cat:' + issue.categoryId + '|dept:' + issue.departmentId + '|txt:' + (issue.normalizedText ?? ''))
      : ('unresolved|' + (issue.normalizedText ?? issue.text ?? '')))
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...issue, issueKey: key })
  }
  return out
}

