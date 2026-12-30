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

import { resolveCategory, resolveCategoryFromUntrustedText } from '../policy/categoryResolver.js'
import { normaliseConfidence } from '../policy/confidence.js'
import { assessEscalation } from '../policy/escalationClock.js'
import { POLICY_SOURCES, dueAtFor, resolveEffectivePolicy } from '../policy/effectivePolicy.js'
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

  // --- category ------------------------------------------------------------
  //
  // TWO PATHS, AND THE DIFFERENCE IS PROVENANCE, NOT CONVENIENCE.
  //
  // `verifiedCategoryId` is the source categoryResolver.js's own documentation
  // asked for and said did not exist yet: an id the SERVER has already looked
  // up in the official master and confirmed to be a real, single row. It is
  // set in routes/my.js from a list the server itself rendered, and it is
  // never copied out of the request body - the route builds its payload field
  // by field, so a client cannot inject this key.
  //
  // WHY IT WAS NEEDED. The citizen form used to send a broad label such as
  // 'Water Supply'. The V4 master carries THREE rows with that name (C003,
  // C004, C005) with three different required-field sets, so the resolver
  // correctly refused as AMBIGUOUS and the complaint was stored with
  // category_id NULL. No category means no required fields, which means the
  // policy's dynamic questions were never asked. The resolver was right; the
  // input was not specific enough to be answerable.
  //
  // EVERYTHING ELSE IS STILL UNTRUSTED. Free text keeps the conservative
  // keyword tier and nothing more. An absent or unverifiable id falls through
  // to exactly the behaviour that existed before, so nothing that worked
  // without a selection behaves differently.
  const verifiedCategoryId =
    typeof context.verifiedCategoryId === 'string' && context.verifiedCategoryId.trim() !== ''
      ? context.verifiedCategoryId.trim()
      : null

  const category = verifiedCategoryId
    ? resolveCategory({ categoryHint: verifiedCategoryId }, deps, { allowExactMatch: true })
    : resolveCategoryFromUntrustedText(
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
  // --- effective policy: master, overlaid by this place's local rule ------
  //
  // NO LOCAL RULE MEANS NO CHANGE. When nothing matches - which is every case
  // before a policy version is activated, every case whose place did not
  // resolve, and every existing test - `effective` reports the master values
  // and every line below behaves exactly as it did. The override is opt-in by
  // construction, which is what makes this safe to add to a path that already
  // has 4,000 tests standing on it.
  //
  // The caller supplies `localRule`; this module never queries. A rule is
  // honoured only when it names THIS category and THIS taluka - checked again
  // inside resolveEffectivePolicy.
  // THE RULE IS FETCHED THROUGH AN INJECTED ACCESSOR, not pre-fetched by the
  // caller, because the category is resolved HERE - a caller cannot look up a
  // (category_id, taluka) rule before knowing which category the text
  // resolved to. `deps.getLocalRule` keeps this module free of SQL and lets a
  // test inject a stub; a caller that supplies none, or a lookup that throws,
  // simply means "no local rule" and the master applies.
  const localRule = context.localRule ?? readLocalRule(deps, categoryId, context.taluka)

  const effective = resolveEffectivePolicy(
    { categoryId, taluka: context.taluka ?? null, localRule },
    deps,
  )

  // The one value a local rule may change about the clock. Null when the
  // deadline still comes from the master, which keeps resolveSla's answer
  // authoritative in every unchanged case.
  const localSlaDays =
    effective.slaSource === POLICY_SOURCES.LOCAL_RULE ? effective.slaDays : null

  const sla = resolveSla(
    { categoryId, priority: priority.value ?? context.priority, createdAt: context.createdAt },
    deps,
  )

  // G2: ALWAYS ANCHORED TO THE ORIGINAL SUBMISSION. A shorter local deadline
  // moves the due date because the number of DAYS changed, never because the
  // clock restarted - so re-evaluating an old case under a new policy cannot
  // hand it a fresh window it never earned.
  const effectiveDueAt =
    localSlaDays === null ? sla.dueAt : dueAtFor(context.createdAt, localSlaDays)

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
    // THE ALERT CLOCK FOLLOWS THE SAME DEADLINE THE CITIZEN WAS GIVEN.
    //
    // Without this the two would disagree the moment a local rule shortened an
    // SLA: the case would be published as due in 3 days while the escalation
    // clock still measured the master's 5, so the alert would arrive after the
    // deadline it exists to protect. The value comes from the official policy
    // data, never from a caller's request body - resolveSla's trust boundary
    // is intact, because this is the same snapshot it reads.
    { now: options.now, effectiveSlaDays: localSlaDays ?? undefined },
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
    //
    // A LOCAL RULE WINS WHEN ONE APPLIES, and only then. Everything else is
    // the pre-existing behaviour, untouched.
    departmentId:
      effective.departmentSource === POLICY_SOURCES.LOCAL_RULE
        ? effective.departmentId
        : policySource === null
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

    // SLA - the effective deadline, which is the master's unless a local rule
    // replaced the number of days.
    slaDays: localSlaDays ?? sla.slaDays,
    slaHours: localSlaDays === null ? sla.slaHours : localSlaDays * 24,
    dueAt: effectiveDueAt,
    slaSource: sla.source,
    slaAssessable: effectiveDueAt !== null,

    // --- effective policy, for the officer view and the audit trail --------
    //
    // ADDITIVE AND ADVISORY. `requiresHumanReview` above remains the policy
    // gate's own answer; this block reports what the effective policy layer
    // concluded, including G1. Wiring G1 into the gate's value is a separate,
    // explicitly approved step: tests/langfusePhase3e.test.js pins the
    // opposing contract in terms ("identity hiding alone does not demand
    // review"), so flipping it silently here would overwrite a decision
    // somebody made deliberately.
    effectivePolicy: Object.freeze({
      departmentId: effective.departmentId,
      slaDays: effective.slaDays,
      departmentSource: effective.departmentSource,
      slaSource: effective.slaSource,
      localRuleApplied: effective.localRuleApplied,
      localRuleRequiresReview: effective.localRuleRequiresReview,
      policyVersion: effective.policyVersion,
      masterDepartmentId: effective.masterDepartmentId,
      masterSlaDays: effective.masterSlaDays,
      requiresHumanReview: effective.requiresHumanReview,
      reviewReasons: effective.reviewReasons,
      explanation: effective.explanation,
      taluka: effective.taluka,
    }),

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

/**
 * The active policy version's local rule for this category and place, or null.
 *
 * FAIL-SOFT BY DESIGN. No accessor, no category, no taluka, or an accessor
 * that throws all mean the same thing: no local rule, so the master applies.
 * An assessment must never fail because a policy table is absent - a database
 * that predates the policy store, or one where no version has been activated,
 * is a completely normal state.
 */
function readLocalRule(deps, categoryId, taluka) {
  const get = isPlainObject(deps) ? deps.getLocalRule : null
  if (typeof get !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null
  if (typeof taluka !== 'string' || taluka.trim() === '') return null
  try {
    const rule = get(categoryId, taluka)
    return isPlainObject(rule) ? rule : null
  } catch {
    return null
  }
}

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
