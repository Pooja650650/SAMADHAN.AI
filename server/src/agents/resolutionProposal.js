// ---------------------------------------------------------------------------
// The Resolution Agent's proposal step (M2-T1).
//
// WHAT THE PROBLEM STATEMENT ASKS FOR, AND WHAT THIS DELIBERATELY WITHHOLDS.
//
// The brief asks for automated resolution. This module is the agent half of
// it: a model drafts a resolution and rates its own draft, and the policy gate
// decides whether that draft may even be SHOWN to an officer. The other half -
// closing the case - is not here and is not anywhere, by decision:
//
//     NO CODE PATH IN THIS SYSTEM CLOSES A CITIZEN'S GRIEVANCE WITHOUT A
//     NAMED, AUTHENTICATED OFFICER ACTING.
//
// A gate decision of ALLOW on this path does not mean "resolved". It means
// "this draft is allowed to reach a human". routes/grievances.js is where an
// officer approves or rejects it, and an approval is an officer's action with
// the officer's identity on it.
//
// THIS MODULE IS PURE, AND THAT IS AN ARCHITECTURAL REQUIREMENT, NOT A STYLE
// CHOICE. tests/testArchitecture.test.js asserts that policy/gate.js,
// agents/triage.js and llm.js never reach db.js. This module sits in the same
// layer: it takes a grievance, an assessment and its dependencies, and returns
// a decision. It holds no database handle, so it CANNOT write a status, and a
// future edit that tried would have to add an import that the architecture
// suite fails on.
//
// ORDER OF OPERATIONS, AND WHY IT IS THIS WAY ROUND.
//
//   1. eligibility, from OFFICIAL POLICY ONLY
//   2. ask the model
//   3. the gate decides
//
// Eligibility runs FIRST so that a sensitive complaint's text is never sent to
// a model at all. The gate would refuse such a case anyway under rule P1, but
// refusing after the disclosure has already happened is not a refusal. This is
// the same "availability before applicability" ordering data/kbRetrieval.js
// applies, for the same reason: the cheaper, safer check belongs in front.
//
// The gate still evaluates every case independently. The eligibility check is
// a privacy pre-filter, NEVER the authority - policy/gate.js is the authority,
// and it re-checks sensitive (P1) and auto-resolution-allowed (P2) itself.
// Two locks, the same as data/rag.js uses for the citizen projection.
//
// WHERE THE CONFIDENCE COMES FROM, AND WHERE IT MUST NOT.
//
// The number weighed by gate rule P4 is the model's confidence IN ITS OWN
// DRAFT, asked for separately by llm.js. It is never the category-match
// confidence: agents/assessment.js marks that one
//
//     categoryMatchConfidence: category.confidence, // provenance only, NOT gate input
//
// and this module keeps that promise. Knowing which department owns a pothole
// is not evidence that a proposed repair plan is right.
//
// EVERY FAILURE BECOMES HUMAN REVIEW. An unreachable model, a timeout, a reply
// that will not parse, a reply with no confidence in it - all of them end at
// the same place a case ended before this module existed: on an officer's
// desk. There is no branch here that produces a proposal the model did not
// make, and none that lets a missing answer count as a sufficient one.
// ---------------------------------------------------------------------------

import { assessGrievance } from './assessment.js'

/**
 * What became of the automated-resolution attempt.
 *
 * A closed vocabulary, for the same reason observability/decisionEvents.js
 * keeps one: these values reach a trace and an audit row, and free text there
 * cannot be aggregated, asserted on, or trusted not to carry case detail.
 */
export const PROPOSAL_OUTCOMES = Object.freeze({
  /** The gate allowed it. A draft is waiting for an officer. Not resolved. */
  OFFERED: 'OFFERED',
  /** Official policy says this category may never be resolved automatically. */
  NOT_ELIGIBLE: 'NOT_ELIGIBLE',
  /** The gate refused outright - a sensitive category, or policy forbids it. */
  BLOCKED: 'BLOCKED',
  /** Considered, and sent to a person instead. The safe default. */
  HUMAN_REVIEW: 'HUMAN_REVIEW',
})

/**
 * Why the outcome was what it was. Also a closed vocabulary.
 *
 * `MODEL_UNAVAILABLE` and `CONFIDENCE_ABSENT` are kept apart on purpose. The
 * first means nothing was asked or nothing came back; the second means a model
 * answered with a draft but would not say how sure it was. Both end in human
 * review, and an operator reading a trace needs to tell a provider outage from
 * a model that is answering badly.
 */
export const PROPOSAL_REASONS = Object.freeze({
  POLICY_FORBIDS_AUTO_RESOLUTION: 'POLICY_FORBIDS_AUTO_RESOLUTION',
  SENSITIVE_CATEGORY: 'SENSITIVE_CATEGORY',
  POLICY_NOT_ENFORCEABLE: 'POLICY_NOT_ENFORCEABLE',
  MODEL_DISABLED: 'MODEL_DISABLED',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  MODEL_OUTPUT_INVALID: 'MODEL_OUTPUT_INVALID',
  CONFIDENCE_ABSENT: 'CONFIDENCE_ABSENT',
  CONFIDENCE_BELOW_THRESHOLD: 'CONFIDENCE_BELOW_THRESHOLD',
  GATE_BLOCKED: 'GATE_BLOCKED',
  GATE_ALLOWED: 'GATE_ALLOWED',
})

/** The action name the gate and the audit log both use for this path. */
export const AUTO_RESOLVE_ACTION = 'AUTO_RESOLVE'

const EMPTY_RESULT = {
  outcome: PROPOSAL_OUTCOMES.NOT_ELIGIBLE,
  reason: PROPOSAL_REASONS.POLICY_NOT_ENFORCEABLE,
  proposedText: null,
  confidence: null,
  model: null,
  telemetry: null,
  gate: null,
}

const result = (over) => Object.freeze({ ...EMPTY_RESULT, ...over })

/**
 * Decide whether official policy permits even ASKING about this case.
 *
 * Reads the official Category Master through the same lookups the assessment
 * used. It never reads a flag off the grievance row or a request body: those
 * are citizen-supplied or stale, and a policy flag that an input can set is
 * not a policy flag.
 *
 * @returns {{eligible: boolean, reason: string|null}}
 */
export function checkEligibility(assessment, deps) {
  // D1, the same rule the duplicate observer and the SLA clock apply: when
  // policy was not genuinely enforceable the system does not know this
  // complaint's official category, so it cannot know what policy permits.
  if (assessment?.enforceable !== true) {
    return { eligible: false, reason: PROPOSAL_REASONS.POLICY_NOT_ENFORCEABLE }
  }

  const categoryId = assessment.categoryId
  if (typeof categoryId !== 'string' || categoryId === '') {
    return { eligible: false, reason: PROPOSAL_REASONS.POLICY_NOT_ENFORCEABLE }
  }

  const flags = readPolicyFlags(deps, categoryId)
  if (flags === null) {
    return { eligible: false, reason: PROPOSAL_REASONS.POLICY_NOT_ENFORCEABLE }
  }

  // STRICT BOOLEANS, like policy/gate.js. A string 'true' from an unconverted
  // CSV means the flags cannot be trusted, and an untrusted flag is not a
  // permission.
  if (flags.sensitive !== false) {
    return { eligible: false, reason: PROPOSAL_REASONS.SENSITIVE_CATEGORY }
  }
  if (flags.autoResolutionAllowed !== true) {
    return { eligible: false, reason: PROPOSAL_REASONS.POLICY_FORBIDS_AUTO_RESOLUTION }
  }

  return { eligible: true, reason: null }
}

/**
 * Draft a resolution for an officer, if policy and the gate both permit it.
 *
 * @param {object} grievance   the stored case; only non-identifying fields are read
 * @param {object} assessment  the CLASSIFY assessment that already ran
 * @param {object} deps        { lookups } - the same dependencies the assessment used
 * @param {object} [options]
 * @param {Function} [options.propose]  seam for tests; defaults to the real
 *        llm.js bridge, which is imported lazily so this module stays pure for
 *        callers that inject their own.
 * @param {string|number} [options.now]
 * @returns {Promise<Readonly<object>>} never throws, never null
 */
export async function proposeResolution(grievance, assessment, deps, options = {}) {
  const eligibility = checkEligibility(assessment, deps)
  if (!eligibility.eligible) {
    // NOTHING LEFT THIS FUNCTION. No model was called, so no complaint text
    // was disclosed to a provider for a case policy would not have permitted
    // anyway.
    return result({
      outcome: PROPOSAL_OUTCOMES.NOT_ELIGIBLE,
      reason: eligibility.reason,
    })
  }

  // --- ask the model ------------------------------------------------------
  const propose = typeof options.propose === 'function' ? options.propose : await realPropose()

  let drafted = null
  try {
    drafted = await propose({
      title: grievance?.title,
      description: grievance?.description,
      // OFFICIAL values, resolved by the assessment - not the citizen's words.
      category: readCategoryName(deps, assessment.categoryId),
      department: readDepartmentName(deps, assessment.departmentId),
      slaDays: assessment.slaDays,
    })
  } catch {
    // The bridge already swallows its own failures; this is for a programming
    // error in an injected seam. Either way the answer is the same.
    drafted = null
  }

  const proposedText =
    typeof drafted?.proposedText === 'string' && drafted.proposedText.trim() !== ''
      ? drafted.proposedText.trim()
      : null

  // The confidence that goes to the gate. NOT defaulted, NOT floored, NOT
  // capped: llm.js already put it through policy/confidence.js, and anything
  // unusable arrived here as null and stays null.
  const confidence = typeof drafted?.confidence === 'number' ? drafted.confidence : null

  // --- the gate decides ---------------------------------------------------
  //
  // Run for EVERY eligible case, including the ones where no draft came back.
  // A case that was considered for automated resolution and refused is a fact
  // worth recording: it is what rule G6 exists to produce, and a trace that
  // showed nothing could not tell "we never asked" from "we asked and the
  // answer was no".
  const gate = assessGrievance(
    {
      title: grievance?.title,
      description: grievance?.description,
      category: grievance?.category,
      priority: grievance?.priority,
      createdAt: grievance?.createdAt,
      status: grievance?.status,
      timeline: grievance?.timeline,
      requestedAction: AUTO_RESOLVE_ACTION,
      aiConfidence: confidence ?? undefined,
    },
    deps,
    { now: options.now },
  )

  const gateView = Object.freeze({
    decision: gate.decision,
    ruleId: gate.ruleId,
    requiresHumanReview: gate.requiresHumanReview,
    anonymiseIdentity: gate.anonymiseIdentity,
    requestedAction: gate.requestedAction,
    categoryId: gate.categoryId,
    confidence: gate.confidence,
  })

  const model = typeof drafted?.telemetry?.model === 'string' ? drafted.telemetry.model : null
  const common = {
    confidence,
    model,
    telemetry: drafted?.telemetry ?? null,
    gate: gateView,
  }

  // --- what the decision means -------------------------------------------
  if (gate.decision === 'BLOCK') {
    // P1 or P2. The pre-filter should have caught both, so reaching here means
    // the two locks disagree - and the gate wins, every time.
    return result({
      ...common,
      outcome: PROPOSAL_OUTCOMES.BLOCKED,
      reason: PROPOSAL_REASONS.GATE_BLOCKED,
      proposedText: null,
    })
  }

  if (gate.decision !== 'ALLOW') {
    return result({
      ...common,
      outcome: PROPOSAL_OUTCOMES.HUMAN_REVIEW,
      reason: reasonForReview(drafted, proposedText, confidence, gate.ruleId),
      // A draft that the gate would not clear is NOT offered. Withholding it
      // is the difference between "a human decides" and "a human rubber-stamps
      // something the system already surfaced as acceptable".
      proposedText: null,
    })
  }

  // ALLOW, but there is nothing to show. The gate cleared the case on a
  // confidence the model gave for a draft that did not survive validation.
  if (proposedText === null) {
    return result({
      ...common,
      outcome: PROPOSAL_OUTCOMES.HUMAN_REVIEW,
      reason: PROPOSAL_REASONS.MODEL_OUTPUT_INVALID,
      proposedText: null,
    })
  }

  // ALLOW, with a draft. An officer may now see it. THE CASE IS NOT RESOLVED.
  return result({
    ...common,
    outcome: PROPOSAL_OUTCOMES.OFFERED,
    reason: PROPOSAL_REASONS.GATE_ALLOWED,
    proposedText,
  })
}

/** Which of the several ways "a person should look at this" happened. */
function reasonForReview(drafted, proposedText, confidence, ruleId) {
  if (drafted === null) return PROPOSAL_REASONS.MODEL_UNAVAILABLE
  if (proposedText === null) return PROPOSAL_REASONS.MODEL_OUTPUT_INVALID
  if (confidence === null) return PROPOSAL_REASONS.CONFIDENCE_ABSENT
  if (ruleId === 'P4') return PROPOSAL_REASONS.CONFIDENCE_BELOW_THRESHOLD
  return PROPOSAL_REASONS.CONFIDENCE_ABSENT
}

/**
 * The real bridge, imported only when no seam was injected.
 *
 * A static import would make every consumer of this module load llm.js and
 * config.js, which the pure-module suites deliberately avoid.
 */
async function realPropose() {
  const { proposeResolutionWithLlm } = await import('../llm.js')
  return proposeResolutionWithLlm
}

function readPolicyFlags(deps, categoryId) {
  const lookups = deps?.lookups
  if (!lookups || typeof lookups.getPolicyFlags !== 'function') return null
  try {
    const flags = lookups.getPolicyFlags(categoryId)
    return flags && typeof flags === 'object' && !Array.isArray(flags) ? flags : null
  } catch {
    return null
  }
}

function readCategoryName(deps, categoryId) {
  const lookups = deps?.lookups
  if (!lookups || typeof lookups.getCategory !== 'function') return null
  try {
    const row = lookups.getCategory(categoryId)
    return row && typeof row.category === 'string' ? row.category : null
  } catch {
    return null
  }
}

function readDepartmentName(deps, departmentId) {
  const lookups = deps?.lookups
  if (!lookups || typeof lookups.getDepartment !== 'function') return null
  if (typeof departmentId !== 'string' || departmentId === '') return null
  try {
    const row = lookups.getDepartment(departmentId)
    return row && typeof row.department_name === 'string' ? row.department_name : null
  } catch {
    return null
  }
}
