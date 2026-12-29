import { computeDueAt, MAX_SLA_DAYS, MIN_SLA_DAYS } from './sla.js'

// ---------------------------------------------------------------------------
// THE EFFECTIVE POLICY FOR ONE COMPLAINT.
//
// WHAT IT ANSWERS. Given an official category and the official place a
// complaint came from, which department owns it, how many days it has, and
// whether a person must look at it. That is the whole of HackFusion extension
// 01's routing question, and until now nothing computed it: the category
// master was read directly and the 160-240 local rules a policy snapshot
// carries were stored and never consulted.
//
// THE RULE, QUOTED FROM THE SUPPLIED README BECAUSE IT IS THE SPECIFICATION:
//
//   "local_rules.csv ... has at most one row per exact (category_id, taluka).
//    A match replaces department and SLA days. ... require_review=True adds
//    review. False cannot remove master protections. No match means master
//    defaults."
//
// TWO FIELDS, AND ONLY TWO. A local rule may replace the DEPARTMENT and the
// SLA DAYS. It may not touch `sensitive`, `identity_hiding` or
// `auto_resolution_allowed`, and this module never reads those from the rule -
// they are taken from the master row and nowhere else, so a hand-edited
// local_rules.csv cannot unlock automation or strip a protection. That is a
// property of the code shape here, not a promise.
//
// REVIEW IS A RATCHET. `require_review` can only ever ADD a demand for human
// review. A rule carrying False is stored faithfully and changes nothing,
// because the master conditions below are evaluated independently of it.
//
// G1, THE APPROVED HUMAN-REVIEW RULE:
//
//   sensitive === true  OR  identity_hiding === true  OR
//   auto_resolution_allowed === false   =>  human review is mandatory.
//
//   It is implemented HERE, in the effective-policy layer, and NOT by
//   rewriting the rule chain in policy/gate.js. The gate's own
//   `requiresHumanReview` formula is a separate, deliberately documented
//   contract - tests/langfusePhase3e.test.js asserts in terms that "identity
//   hiding alone does not demand review" - and changing it is a decision that
//   has to be taken knowingly rather than as a side effect of this module.
//   The divergence is reported rather than silently resolved. Nothing here
//   weakens the gate: this layer can only ever demand review the gate did not.
//
// G2, THE DUE-DATE ANCHOR. A deadline is always counted from the complaint's
// ORIGINAL createdAt, never from the moment a policy was activated or
// re-evaluated. dueAtFor() takes the original timestamp as its only time
// input, and delegates to policy/sla.js so the strict ISO-8601 UTC contract
// and the calendar-day reading live in exactly one place.
//
// UNKNOWN MEANS UNKNOWN. No master row - an unresolved category, or an id the
// loaded master does not carry - yields no department, no SLA and a mandatory
// human review. A local rule is never applied without a master row to apply it
// to: the rule describes an override of something, and overriding nothing is
// not a routing decision.
//
// PURE. No database, no clock, no environment, no I/O. The caller fetches the
// local rule and passes it in, which is what keeps every rule below testable
// without a fixture database.
// ---------------------------------------------------------------------------

/** Where an effective value came from. */
export const POLICY_SOURCES = Object.freeze({
  MASTER: 'MASTER',
  LOCAL_RULE: 'LOCAL_RULE',
})

/** Stable codes for why a person must see a case. Order is report order. */
export const REVIEW_REASONS = Object.freeze({
  UNKNOWN_CATEGORY: 'UNKNOWN_CATEGORY',
  SENSITIVE: 'SENSITIVE',
  IDENTITY_HIDING: 'IDENTITY_HIDING',
  AUTOMATION_NOT_ALLOWED: 'AUTOMATION_NOT_ALLOWED',
  LOCAL_RULE_REQUIRES_REVIEW: 'LOCAL_RULE_REQUIRES_REVIEW',
})

const EMPTY = Object.freeze([])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function usableSlaDays(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_SLA_DAYS &&
    value <= MAX_SLA_DAYS
  )
}

function readText(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/**
 * Read the master policy for a category through the supplied lookups.
 *
 * Returns null for an unknown category, unusable lookups, or a lookups object
 * that throws - every one of which means "no official policy", which is the
 * fail-closed direction for routing exactly as it is for a deadline.
 */
function readMaster(deps, categoryId) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups) || typeof lookups.getPolicyFlags !== 'function') return null
  if (readText(categoryId) === null) return null
  try {
    const flags = lookups.getPolicyFlags(categoryId)
    return isPlainObject(flags) ? flags : null
  } catch {
    return null
  }
}

/**
 * The department a resolved category reports to, from the master row.
 *
 * getPolicyFlags carries the policy flags but not the department, so the row
 * itself is read for that one field. Null when the lookups cannot answer.
 */
function readMasterDepartment(deps, categoryId) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups) || typeof lookups.getCategory !== 'function') return null
  try {
    const row = lookups.getCategory(categoryId)
    return isPlainObject(row) ? readText(row.responsible_department_id) : null
  } catch {
    return null
  }
}

/**
 * Compute the effective policy for one complaint.
 *
 * @param {object} input
 * @param {string|null} [input.categoryId] official category id, e.g. 'C001'
 * @param {string|null} [input.taluka]     OFFICIAL taluka spelling, or null
 * @param {object|null} [input.localRule]  the matching policy_local_rules row,
 *        or null. The caller looks it up; this module never queries.
 *        Expected shape: { category_id, taluka, department_id, sla_days,
 *        require_review, policy_version }
 * @param {object} deps
 * @param {object} deps.lookups  from data/lookupStore.getLookups()
 * @returns {Readonly<object>}
 */
export function resolveEffectivePolicy(input, deps) {
  const context = isPlainObject(input) ? input : {}
  const categoryId = readText(context.categoryId)
  const taluka = readText(context.taluka)
  const master = readMaster(deps, categoryId)

  // ---- no master policy: nothing is effective, and a person must look -----
  if (master === null) {
    return Object.freeze({
      categoryId,
      taluka,
      departmentId: null,
      slaDays: null,
      departmentSource: null,
      slaSource: null,
      localRuleApplied: false,
      localRuleRequiresReview: false,
      policyVersion: null,
      enforceable: false,
      sensitive: null,
      identityHiding: null,
      autoResolutionAllowed: null,
      requiresHumanReview: true,
      reviewReasons: Object.freeze([REVIEW_REASONS.UNKNOWN_CATEGORY]),
      masterDepartmentId: null,
      masterSlaDays: null,
      explanation: Object.freeze([
        'No official category resolved, so no department or deadline is established and a person must review this case.',
      ]),
      warnings: EMPTY,
    })
  }

  const masterDepartmentId = readMasterDepartment(deps, categoryId)
  const masterSlaDays = usableSlaDays(master.slaDays) ? master.slaDays : null

  // ---- the local rule, applied to exactly two fields ----------------------
  //
  // The rule is only honoured when it genuinely describes THIS category and
  // THIS place. A caller that fetched the wrong row - or any row at all for a
  // complaint whose place never resolved - must not silently reroute a case.
  const rule = isPlainObject(context.localRule) ? context.localRule : null
  const ruleMatches =
    rule !== null &&
    taluka !== null &&
    readText(rule.category_id) === categoryId &&
    readText(rule.taluka) === taluka

  const warnings = []
  const explanation = []

  let departmentId = masterDepartmentId
  let departmentSource = masterDepartmentId === null ? null : POLICY_SOURCES.MASTER
  let slaDays = masterSlaDays
  let slaSource = masterSlaDays === null ? null : POLICY_SOURCES.MASTER
  let localRuleApplied = false
  let localRuleRequiresReview = false

  if (ruleMatches) {
    const ruleDepartment = readText(rule.department_id)
    // A NUMBER, OR A STRING OF DIGITS, AND NOTHING ELSE.
    //
    // The value normally arrives from an INTEGER column with a CHECK, so it is
    // already a number; the string form is tolerated because a row read by a
    // different driver can present one. Blanket Number() coercion is refused
    // deliberately: Number(true) is 1, which would silently turn a malformed
    // flag into a one-day deadline. '3.5', '3abc', '' and null all become NaN
    // here and are then rejected by usableSlaDays below.
    const ruleSla =
      typeof rule.sla_days === 'number'
        ? rule.sla_days
        : typeof rule.sla_days === 'string' && /^\d+$/.test(rule.sla_days.trim())
          ? Number(rule.sla_days.trim())
          : Number.NaN

    if (ruleDepartment !== null) {
      departmentId = ruleDepartment
      departmentSource = POLICY_SOURCES.LOCAL_RULE
      localRuleApplied = true
    } else {
      warnings.push(
        'The local rule for this category and taluka names no department, so the master department applies.',
      )
    }

    if (usableSlaDays(ruleSla)) {
      slaDays = ruleSla
      slaSource = POLICY_SOURCES.LOCAL_RULE
      localRuleApplied = true
    } else {
      warnings.push(
        `The local rule for this category and taluka supplied an unusable sla_days value, so the master deadline applies. Expected a whole number between ${MIN_SLA_DAYS} and ${MAX_SLA_DAYS}.`,
      )
    }

    // A RATCHET, NEVER A RELEASE. True adds a review demand; False is stored
    // faithfully and removes nothing, because every master condition below is
    // evaluated independently of this flag.
    localRuleRequiresReview = rule.require_review === true || rule.require_review === 1
  }

  // ---- G1: when a person must see this case ------------------------------
  const reviewReasons = []
  if (master.sensitive === true) reviewReasons.push(REVIEW_REASONS.SENSITIVE)
  if (master.identityHiding === true) reviewReasons.push(REVIEW_REASONS.IDENTITY_HIDING)
  if (master.autoResolutionAllowed !== true) {
    reviewReasons.push(REVIEW_REASONS.AUTOMATION_NOT_ALLOWED)
  }
  if (localRuleRequiresReview) reviewReasons.push(REVIEW_REASONS.LOCAL_RULE_REQUIRES_REVIEW)

  // ---- the explanation an officer reads ----------------------------------
  if (departmentSource === POLICY_SOURCES.LOCAL_RULE) {
    explanation.push(
      `Department ${departmentId} comes from the local rule for ${categoryId} in ${taluka}; the category master would have routed this to ${masterDepartmentId ?? 'no department'}.`,
    )
  } else if (departmentId !== null) {
    explanation.push(
      `Department ${departmentId} comes from the category master for ${categoryId}${taluka === null ? '' : `; no local rule covers ${taluka}`}.`,
    )
  }

  if (slaSource === POLICY_SOURCES.LOCAL_RULE) {
    explanation.push(
      `The deadline of ${slaDays} day(s) comes from the local rule for ${categoryId} in ${taluka}; the category master allows ${masterSlaDays ?? 'no stated number of'} day(s).`,
    )
  } else if (slaDays !== null) {
    explanation.push(`The deadline of ${slaDays} day(s) comes from the category master.`)
  }

  if (reviewReasons.length > 0) {
    explanation.push(`A person must review this case: ${reviewReasons.join(', ')}.`)
  }

  if (slaDays === null) {
    warnings.push(
      'No usable deadline could be established from the category master or a local rule.',
    )
  }

  return Object.freeze({
    categoryId,
    taluka,

    // effective routing - the two fields a local rule may replace
    departmentId,
    slaDays,
    departmentSource,
    slaSource,
    localRuleApplied,
    localRuleRequiresReview,
    policyVersion: readText(master.policyVersion),

    // master safety, never overridable
    enforceable: true,
    sensitive: master.sensitive === true,
    identityHiding: master.identityHiding === true,
    autoResolutionAllowed: master.autoResolutionAllowed === true,

    // G1
    requiresHumanReview: reviewReasons.length > 0,
    reviewReasons: Object.freeze(reviewReasons),

    // provenance for the officer view
    masterDepartmentId,
    masterSlaDays,
    explanation: Object.freeze(explanation),
    warnings: Object.freeze(warnings),
  })
}

/**
 * G2: the deadline for a complaint, anchored to its ORIGINAL submission.
 *
 * `createdAt` is the complaint's own first timestamp and is the only time
 * input. Re-evaluating a case under a new policy therefore moves the deadline
 * only because the number of DAYS changed - never because the clock restarted.
 * The supplied README: "Due date = original submission date + effective SLA in
 * calendar days", and "Preserve the original date, history, reference number
 * and earlier decisions".
 *
 * Delegates to policy/sla.js, so the strict ISO-8601 UTC contract and the
 * calendar-day reading of a day are defined in exactly one place.
 *
 * @param {string} createdAt  ISO-8601 UTC, the ORIGINAL submission instant
 * @param {number|null} slaDays
 * @returns {string|null} ISO-8601 UTC, or null when it cannot be computed
 */
export function dueAtFor(createdAt, slaDays) {
  if (!usableSlaDays(slaDays)) return null
  return computeDueAt(createdAt, slaDays * 24)
}
