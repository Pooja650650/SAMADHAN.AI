// ---------------------------------------------------------------------------
// Pipeline assessment orchestrator.
//
// Runs the approved policy modules in order and returns ONE frozen assessment.
// It decides nothing itself: category resolution, confidence normalisation,
// SLA resolution, the policy gate and the escalation clock each own their own
// rule, and this module only sequences them and reports what they said.
//
// AN ASSESSMENT IS NOT AN ACTION
//   The result says what MAY happen, never what DID. The caller performs the
//   action and records it. `enforceable` is the single flag that says whether
//   category-dependent policy was actually evaluated against trusted official
//   data; when it is false the result is advisory only.
//
// OBSERVE-ONLY (decision D1)
//   When the official lookups are missing, empty, malformed or throw, no
//   category resolves, no policy flags exist, and the gate returns G4c -
//   HUMAN_REVIEW. This module then reports enforceable: false and
//   observeOnly: true. It does NOT invent a policy default, does not claim a
//   successful evaluation, and callers must not escalate or notify on it.
//
// CATEGORY PROVENANCE (decision: Option D)
//   Nothing validates the category a citizen submits, so all complaint text is
//   untrusted and only the conservative keyword tier may run. Exact id, exact
//   subcategory and exact category-name matching are unreachable from here.
//
// Pure: no database, no I/O, no environment, no clock of its own.
// ---------------------------------------------------------------------------

import { resolveCategoryFromUntrustedText } from '../policy/categoryResolver.js'
import { normaliseConfidence } from '../policy/confidence.js'
import { assessEscalation } from '../policy/escalationClock.js'
import { evaluatePolicy } from '../policy/gate.js'
import { normalisePriority } from '../policy/priority.js'
import { resolveSla } from '../policy/sla.js'

/** Actions this orchestrator can assess. Mirrors the gate's vocabulary. */
export const ASSESSABLE_ACTIONS = Object.freeze(['CLASSIFY', 'ROUTE', 'AUTO_RESOLVE'])

/**
 * Assess one grievance against official policy.# 
 *
 * @param {object} input
 * @param {string} [input.title]        untrusted citizen text
 * @param {string} [input.description]  untrusted citizen text
 * @param {string} [input.category]     untrusted citizen text, NOT a trusted id
 * @param {string} [input.priority]
 * @param {string} [input.createdAt]    strict ISO-8601 UTC
 * @param {number} [input.aiConfidence] internal 0-100 classification confidence
 * @param {string} [input.status]
 * @param {Array}  [input.timeline]
 * @param {string} [input.requestedAction] default CLASSIFY
 * @param {object} deps
 * @param {object} deps.lookups         from lookupStore.getLookups()
 * @param {object} [options]
 * @param {string|number} [options.now]
 * @returns {Readonly<object>}
 */
export function assessGrievance(input, deps, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const lookupsReady = isLookupsReady(deps)

  const requestedAction = ASSESSABLE_ACTIONS.includes(context.requestedAction)
    ? context.requestedAction
    : 'CLASSIFY'

  // --- category, from untrusted text only ---------------------------------
  const category = resolveCategoryFromUntrustedText(
    {
      title: context.title,
      description: context.description,
      categoryHint: context.category,
    },
    deps,
  )
  const categoryId = category.categoryId

  // --- priority -----------------------------------------------------------
  const priority = normalisePriority(context.priority)

  // --- classification confidence (0-100 internally) -----------------------
  const confidence = normaliseConfidence(context.aiConfidence)

  // --- official policy flags, read internally, never from the caller ------
  const policySource = readPolicyFlags(deps, categoryId)

  // --- the gate -----------------------------------------------------------
  const gate = evaluatePolicy(
    {
      actor: 'AI_SYSTEM',
      requestedAction,
      categoryId: categoryId ?? undefined,
      policySource,
      confidence: confidence.value ?? undefined,
    },
    {},
  )

  // --- official SLA -------------------------------------------------------
  const sla = resolveSla(
    { categoryId, priority: priority.value ?? context.priority, createdAt: context.createdAt },
    deps,
  )

  // --- escalation ---------------------------------------------------------
  const escalation = assessEscalation(
    {
      categoryId,
      priority: priority.value ?? context.priority,
      createdAt: context.createdAt,
      status: context.status,
      timeline: context.timeline,
    },
    deps,
    { now: options.now },
  )

  // Category-dependent policy was genuinely evaluated only when trusted
  // lookups were available AND a category actually resolved against them.
  const enforceable = lookupsReady && categoryId !== null && policySource !== null

  return Object.freeze({
    // provenance
    observeOnly: !enforceable,
    enforceable,
    lookupsReady,

    // category
    categoryId,
    categoryMatchedOn: category.matchedOn,
    categoryMatchConfidence: category.confidence, // provenance only, NOT gate input
    categoryCandidates: category.candidates,
    // NO SUBCATEGORY IS EVER INVENTED. When the category is unresolved the
    // subcategory is genuinely unknown, and it stays null.
    subcategory: policySource === null ? null : readSubcategory(deps, categoryId),

    // A RESOLVED CATEGORY NAMES ITS OWN DEPARTMENT, exactly as before.
    //
    // When it did NOT resolve, the resolver may still have established the
    // department: an ambiguity between sibling rows of one category - "Water
    // Supply / low pressure" against "/ contamination" - leaves the SUBCATEGORY
    // undetermined while every candidate reports to the same department. The
    // complaint used to lose that department too, which left it matching no
    // department-scoped officer queue at all.
    //
    // This changes visibility, never authority. `enforceable` below still
    // requires a resolved categoryId, the gate still sees an unknown category,
    // and G4c still sends the case to a human.
    departmentId:
      policySource === null
        ? (category.departmentId ?? null)
        : readDepartmentId(deps, categoryId),

    // priority and confidence
    priority: priority.value,
    priorityRecognised: priority.recognised,
    confidence: confidence.value, // 0-100; serialised to 0-1 only in the audit
    confidenceRejected: confidence.rejected,

    // policy
    requestedAction,
    decision: gate.decision,
    ruleId: gate.ruleId,
    requiresHumanReview: gate.requiresHumanReview,
    anonymiseIdentity: gate.anonymiseIdentity,

    // SLA
    slaDays: sla.slaDays,
    slaHours: sla.slaHours,
    dueAt: sla.dueAt,
    slaSource: sla.source,
    slaAssessable: sla.dueAt !== null,

    // escalation
    escalationLevel: escalation.level,
    escalateAt: escalation.escalateAt,
    // An escalation may only be acted on when policy was genuinely enforceable
    // (D1) and the clocks were assessable (D5).
    shouldEscalate: escalation.shouldEscalate && enforceable && escalation.dueAt !== null,
    escalationReason: escalation.reason,
    previousEscalations: escalation.previousEscalations,

    warnings: Object.freeze(
      [sla.warning, escalation.warning].filter((value) => typeof value === 'string'),
    ),
  })
}

/**
 * The audit context for an assessment.
 *
 * Only allowlisted, non-personal fields are carried. policy/audit.js drops
 * anything else, and confidence stays on the internal 0-100 scale here - the
 * conversion to 0-1 happens in data/auditLog.js.
 */
export function toAuditContext(
  assessment,
  { at, agent = null, model = null, recordId = null, traceId = null },
) {
  return {
    actor: 'AI_SYSTEM',
    at,
    action: assessment.requestedAction,
    decision: assessment.decision,
    ruleId: assessment.ruleId,
    requiresHumanReview: assessment.requiresHumanReview,
    anonymiseIdentity: assessment.anonymiseIdentity,
    agent,
    model,
    confidence: assessment.confidence,
    categoryId: assessment.categoryId,
    recordId,
    // Correlates this audit row with the external trace for the same
    // execution. Optional, and validated by policy/audit.js like every other
    // field: an unusable value is dropped there rather than stored. The audit
    // record remains the system of record; the trace is supporting evidence.
    traceId,
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function readLookups(deps) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  return isPlainObject(lookups) ? lookups : null
}

function isLookupsReady(deps) {
  const lookups = readLookups(deps)
  if (lookups === null) return false
  if (typeof lookups.getPolicyFlags !== 'function') return false
  return lookups.ready === true
}

function readPolicyFlags(deps, categoryId) {
  const lookups = readLookups(deps)
  if (lookups === null || typeof lookups.getPolicyFlags !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null
  try {
    const flags = lookups.getPolicyFlags(categoryId)
    return isPlainObject(flags) ? flags : null
  } catch {
    return null
  }
}

function readCategoryRow(deps, categoryId) {
  const lookups = readLookups(deps)
  if (lookups === null || typeof lookups.getCategory !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null
  try {
    const row = lookups.getCategory(categoryId)
    return isPlainObject(row) ? row : null
  } catch {
    return null
  }
}

function readSubcategory(deps, categoryId) {
  const row = readCategoryRow(deps, categoryId)
  return row && typeof row.subcategory === 'string' ? row.subcategory : null
}

function readDepartmentId(deps, categoryId) {
  const row = readCategoryRow(deps, categoryId)
  return row && typeof row.responsible_department_id === 'string'
    ? row.responsible_department_id
    : null
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
