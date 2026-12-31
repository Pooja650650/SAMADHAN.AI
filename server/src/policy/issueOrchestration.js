// ---------------------------------------------------------------------------
// CONSERVATIVE MULTI-ISSUE EXTRACTION AND ROUTING DECISION (pure).
//
// Takes ONE complaint and the SAME official lookups/policy gate the existing
// single-issue pipeline uses. It never invents a category, department, SLA or
// policy decision:
//   - candidate segments come from deterministic text splitting;
//   - each segment is judged by assessGrievance() against the official master;
//   - anything ambiguous, sensitive, policy-invalid, unverifiable or unresolved
//     goes to human review (NEEDS_REVIEW) and produces NO actionable tasks;
//   - mixed complaints keep every detected issue and block unsafe auto-dispatch
//     while any blocking issue awaits a human decision;
//   - no LLM output is trusted as authority here.
// ---------------------------------------------------------------------------

import { assessGrievance } from '../agents/assessment.js'
import { dedupeIssueCandidates, extractIssueCandidates, issueKeyFor } from './issueExtractor.js'
import { aggregateRouting, dedupeResolvedIssues, selectPrimaryIssue } from './issueRouting.js'

function readPolicyFlags(lookups, categoryId) {
  if (!categoryId || typeof lookups?.getPolicyFlags !== 'function') return null
  try {
    return lookups.getPolicyFlags(categoryId)
  } catch {
    return null
  }
}

/** Resolve one candidate issue through the existing official policy gate. */
export function resolveIssueSegment(candidate, context, deps = {}) {
  const lookups = deps.lookups ?? null
  const assessment = assessGrievance(
    {
      title: candidate.text,
      description: candidate.text,
      // Untrusted free text only; no category hint is invented for a segment.
      category: null,
      verifiedCategoryId: null,
      priority: context.priority ?? null,
      createdAt: context.createdAt,
      status: context.status ?? 'open',
      timeline: [],
      requestedAction: 'CLASSIFY',
      taluka: context.taluka ?? null,
    },
    {
      lookups,
      getLocalRule: deps.getLocalRule,
    },
    { now: deps.now },
  )

  const flags = readPolicyFlags(lookups, assessment.categoryId)
  // Conservative blocking conditions: no resolved category or department,
  // policy gate requiring human review, sensitive/identity-hiding master flags,
  // local rule review requirement, lookups not enforceable, or an uncertain cut.
  const blockingReasons = []
  if (candidate.uncertain) blockingReasons.push('UNCERTAIN_SEGMENTATION')
  if (!assessment.enforceable) blockingReasons.push('POLICY_NOT_ENFORCEABLE')
  if (!assessment.categoryId) blockingReasons.push('CATEGORY_UNRESOLVED')
  if (!assessment.departmentId) blockingReasons.push('DEPARTMENT_UNRESOLVED')
  if (assessment.requiresHumanReview) blockingReasons.push('POLICY_REQUIRES_HUMAN_REVIEW')
  if (assessment.decision !== 'ALLOW' && assessment.decision !== 'AUTO_RESOLVE') {
    blockingReasons.push(`POLICY_DECISION:${assessment.decision}`)
  }
  if (flags?.sensitive === true) blockingReasons.push('SENSITIVE_CATEGORY')
  if (flags?.identity_hiding === true) blockingReasons.push('IDENTITY_HIDING_CATEGORY')
  if (assessment.effectivePolicy?.localRuleRequiresReview === true) {
    blockingReasons.push('LOCAL_RULE_REQUIRES_REVIEW')
  }

  const needsReview = blockingReasons.length > 0
  const categoryId = needsReview && !assessment.categoryId ? null : assessment.categoryId
  const departmentId = needsReview && !assessment.departmentId ? null : assessment.departmentId
  const key = issueKeyFor({ categoryId, departmentId, text: candidate.text })

  return {
    issueKey: key,
    source: 'AI_DETECTED',
    reviewState: needsReview ? 'NEEDS_REVIEW' : 'CONFIRMED',
    status: needsReview ? 'pending_review' : 'ready',
    issueText: candidate.text,
    normalizedText: candidate.normalized,
    categoryId,
    subcategory: assessment.subcategory ?? null,
    departmentId,
    priority: assessment.priority ?? context.priority ?? null,
    slaDays: needsReview ? null : assessment.slaDays,
    dueAt: needsReview ? null : assessment.dueAt,
    policySource: needsReview ? null : assessment.slaSource,
    policyVersion: needsReview ? null : (assessment.effectivePolicy?.policyVersion ?? null),
    policyFlagsJson: flags ? JSON.stringify(flags) : null,
    confidence: assessment.categoryMatchConfidence ?? null,
    sensitive: flags?.sensitive === true,
    ambiguous: needsReview && (!assessment.categoryId || !assessment.departmentId),
    resolutionReason: needsReview ? blockingReasons.join('|') : 'RESOLVED_BY_OFFICIAL_MASTER',
  }
}

/**
 * Build the full routing decision for one complaint.
 *
 * @returns {Readonly<object>} {issues, routingMode, primaryIssue, needsReview,
 *                              dispatchable, dispatchTasks}
 */
export function planIssueRouting(complaint = {}, deps = {}) {
  const candidates = extractIssueCandidates({
    title: complaint.title,
    description: complaint.description,
  })
  const context = {
    priority: complaint.priority ?? null,
    createdAt: complaint.createdAt ?? new Date().toISOString(),
    status: complaint.status ?? 'open',
    taluka: complaint.taluka ?? null,
  }
  // Deduped BEFORE resolution, not only after it. extractIssueCandidates
  // already drops a segment whose normalised text it has seen, so on today's
  // input this changes nothing - but resolution is the expensive half, and a
  // caller that assembles candidates some other way should not pay for the
  // same sentence twice or have it resolved into two identical issues.
  const resolved = dedupeIssueCandidates(candidates.issues).map((candidate) =>
    resolveIssueSegment(candidate, context, deps),
  )
  const issues = dedupeResolvedIssues(resolved)
  const agg = aggregateRouting(issues)
  const primaryIssue = selectPrimaryIssue(issues)
  const needsReview = agg.needsReview

  // Conservative dispatch: only when there are multiple CONFIRMED issues, no
  // issue is blocked on human review, and every issue has an official
  // category+department+SLA. Otherwise the parent stays blocked for review.
  const safeToDispatch =
    agg.confirmed.length > 1 &&
    needsReview.length === 0 &&
    issues.every(
      (issue) =>
        issue.reviewState === 'CONFIRMED' &&
        issue.categoryId &&
        issue.departmentId &&
        issue.slaDays !== null &&
        issue.dueAt,
    )

  // Deterministic task proposals: one task per confirmed issue, ordered by
  // issueKey. The task graph is never invented; dependencies remain manual.
  const dispatchTasks = safeToDispatch
    ? [...agg.confirmed]
        .sort((a, b) => String(a.issueKey).localeCompare(String(b.issueKey)))
        .map((issue) => ({
          issueKey: issue.issueKey,
          departmentId: issue.departmentId,
          title: issue.issueText.slice(0, 160),
          dueAt: issue.dueAt,
          slaDays: issue.slaDays,
          required: true,
          status: 'ready',
        }))
    : []

  return Object.freeze({
    issues: Object.freeze(issues),
    routingMode: agg.routingMode,
    primaryIssue: primaryIssue ?? null,
    needsReview: Object.freeze(needsReview),
    confirmed: agg.confirmed,
    counts: agg.counts,
    dispatchable: safeToDispatch,
    dispatchTasks: Object.freeze(dispatchTasks),
    extraction: Object.freeze({ uncertain: candidates.uncertain, reason: candidates.reason }),
  })
}
