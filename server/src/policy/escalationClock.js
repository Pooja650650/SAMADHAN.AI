// ---------------------------------------------------------------------------
// Dual-clock escalation assessment.
//
// WHY TWO CLOCKS
//   The official category master gives a resolution deadline in sla_days. For
//   every one of the 30 supplied categories that deadline is LONGER than the
//   internal clock the application has always used - C018 child safety is 24
//   official hours against 12 internal hours. Driving escalation from the
//   official deadline alone would therefore make the system LESS protective
//   than it is today.
//
//   The official problem statement also requires alerting "before the delay
//   occurs" and "pre-emptive escalation alerts before breaches materialize",
//   which a single deadline cannot provide. So:
//
//     dueAt      the OFFICIAL, citizen-facing resolution deadline
//                (category master sla_days, via policy/sla.js)
//     escalateAt the INTERNAL, earlier trigger for raising a human alert
//
//   escalateAt = earliest of
//       createdAt + officialWindow x PRE_BREACH_FRACTION
//       createdAt + the existing per-priority hours (SLA_BY_PRIORITY)
//   so a sensitive CRITICAL case still alerts at 12 hours while the deadline
//   published to the citizen stays honestly 24.
//
// WHAT IS OFFICIAL AND WHAT IS OURS
//   OFFICIAL : sla_days per category; "flag cases approaching or exceeding the
//              configured deadline"; alert before the delay occurs.
//   OURS     : the 0.8 pre-breach fraction, the per-priority hours, and the
//              two-level model below. The dataset guide says "approaching or
//              exceeding the CONFIGURED deadline" - no percentage, no
//              schedule and no escalation hierarchy is specified anywhere in
//              the problem statement or the dataset guide. These are
//              ENGINEERING CONFIGURATION, exactly like the 85 confidence
//              threshold and the calendar-day reading of sla_days.
//
// WHAT THIS MODULE NEVER DOES
//   * It never returns a status, and it never asks a caller to change one.
//     The existing sweep overwrites `status` with 'escalated', destroying
//     open/in-progress and making a case unable to escalate again. This module
//     models escalation as its own LEVEL, derived from timestamps, so status
//     is left alone. Whether the runtime stops overwriting status is a
//     separate, still-unresolved decision and is NOT settled here.
//   * It never closes, resolves, rejects or merges anything.
//   * It never decides policy by itself. Whether an escalation may proceed is
//     answered by policy/gate.js, which reads the category master through the
//     supplied lookups. A gate decision other than ALLOW suppresses the
//     escalation.
//
// Pure: no I/O, no database, no environment, no clock of its own - `now` is
// always supplied by the caller.
// ---------------------------------------------------------------------------

import { AGENT_NAMES, SLA_BY_PRIORITY } from '../constants.js'
import { evaluatePolicy } from './gate.js'
import { normalisePriority } from './priority.js'
import { computeDueAt, MAX_SLA_DAYS, MIN_SLA_DAYS, resolveSla } from './sla.js'

const MS_PER_HOUR = 3_600_000

/**
 * ENGINEERING CONFIGURATION, not an official requirement. The fraction of the
 * official SLA window after which a case is considered "approaching" its
 * deadline. 0.8 preserves the behaviour escalation.js has today.
 */
export const DEFAULT_PRE_BREACH_FRACTION = 0.8

export const ESCALATION_LEVELS = Object.freeze({
  /** Inside both clocks, or not assessable. Nothing to do. */
  NONE: 'NONE',
  /** Past the internal trigger but not yet past the official deadline. */
  PRE_BREACH: 'PRE_BREACH',
  /** Past the official deadline. */
  BREACHED: 'BREACHED',
})

/** Statuses that end a case. A finished case is never escalated. */
export const TERMINAL_STATUSES = Object.freeze(['resolved', 'closed'])

const ESCALATION_ACTOR = AGENT_NAMES.escalation

/**
 * Compute both clocks for one grievance.
 *
 * The official deadline comes from policy/sla.js, which reads sla_days through
 * the supplied lookups and accepts only strict ISO-8601 UTC timestamps. A
 * date-only value such as the history file's '2025-07-17' is REJECTED there
 * and therefore yields no clocks here - deliberately, because what time of day
 * a bare date means has not been decided and must not be invented.
 *
 * @param {object} input
 * @param {string} [input.categoryId]
 * @param {string} [input.priority]   application or official casing
 * @param {string} [input.createdAt]  ISO-8601 UTC
 * @param {object} deps
 * @param {object} deps.lookups       from lookupStore.getLookups()
 * @param {object} [options]
 * @param {number} [options.preBreachFraction]
 * @returns {Readonly<object>}
 */
export function computeClocks(input, deps, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const fraction = readFraction(options.preBreachFraction)

  // The official clock. resolveSla owns the trust boundary: it reads sla_days
  // from deps.lookups and ignores any SLA the caller tries to supply.
  const sla = resolveSla(
    {
      categoryId: context.categoryId,
      priority: context.priority,
      createdAt: context.createdAt,
    },
    deps,
  )

  // THE EFFECTIVE DEADLINE, WHEN A LOCAL POLICY RULE REPLACED THE MASTER'S.
  //
  // OPT-IN AND SERVER-SIDE. `effectiveSlaDays` is supplied only by
  // policy/effectivePolicy.js through agents/assessment.js, and it comes from
  // the same official snapshot resolveSla reads - a local_rules row of the
  // ACTIVE policy version. It is never taken from a request body, so the
  // trust boundary resolveSla documents is unchanged: a caller still cannot
  // inject a deadline, because a caller never reaches this option.
  //
  // Absent or unusable, every line below behaves exactly as before - which is
  // what every existing caller and test does.
  const override = usableSlaDays(options.effectiveSlaDays) ? options.effectiveSlaDays : null
  const effectiveDueAt =
    override === null ? sla.dueAt : computeDueAt(context.createdAt, override * 24)
  const effectiveSlaDays = override ?? sla.slaDays
  const effectiveSlaHours = override === null ? sla.slaHours : override * 24

  if (effectiveDueAt === null) {
    return Object.freeze({
      dueAt: null,
      escalateAt: null,
      slaDays: sla.slaDays,
      slaHours: sla.slaHours,
      slaSource: sla.source,
      preBreachFraction: fraction,
      warning: sla.warning,
    })
  }

  const createdMs = new Date(context.createdAt).getTime()
  const dueMs = new Date(effectiveDueAt).getTime()

  // Internal trigger 1: a fraction of the official window.
  const candidates = [createdMs + (dueMs - createdMs) * fraction]

  // Internal trigger 2: the pre-existing per-priority clock. normalisePriority
  // is what makes an official uppercase CRITICAL reach the 12-hour entry
  // instead of silently missing the table and defaulting to 48.
  const priority = normalisePriority(context.priority)
  if (priority.recognised) {
    const hours = SLA_BY_PRIORITY[priority.value]
    if (Number.isFinite(hours)) candidates.push(createdMs + hours * MS_PER_HOUR)
  }

  // Earliest wins: escalate on whichever clock expires first.
  const escalateMs = Math.min(...candidates)

  return Object.freeze({
    dueAt: effectiveDueAt,
    escalateAt: new Date(escalateMs).toISOString(),
    slaDays: effectiveSlaDays,
    slaHours: effectiveSlaHours,
    slaSource: sla.source,
    preBreachFraction: fraction,
    warning: sla.warning,
  })
}

/** A usable official deadline: a whole number of days inside the bounds. */
function usableSlaDays(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_SLA_DAYS &&
    value <= MAX_SLA_DAYS
  )
}

/**
 * Decide whether a grievance needs escalating right now.
 *
 * IDEMPOTENCY. Prior escalations are read from the grievance's own timeline,
 * and each LEVEL may fire at most once. A case that was alerted before its
 * deadline can still escalate again when it actually breaches - the current
 * sweep cannot, because it marks status 'escalated' and then skips anything
 * already in that status.
 *
 * STATUS. Not read except to skip finished cases, and never returned. The
 * result carries preserveStatus: true to make that explicit to a caller.
 *
 * @param {object} input
 * @param {string} [input.categoryId]
 * @param {string} [input.priority]
 * @param {string} [input.createdAt]
 * @param {string} [input.status]
 * @param {Array}  [input.timeline]   events as stored: { at, actor, ... }
 * @param {object} deps
 * @param {object} deps.lookups
 * @param {object} [options]
 * @param {string|number} [options.now]
 * @param {number} [options.preBreachFraction]
 * @returns {Readonly<object>}
 */
export function assessEscalation(input, deps, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const clocks = computeClocks(context, deps, options)
  const nowMs = readNow(options.now)

  const base = {
    level: ESCALATION_LEVELS.NONE,
    shouldEscalate: false,
    dueAt: clocks.dueAt,
    escalateAt: clocks.escalateAt,
    slaSource: clocks.slaSource,
    preBreachFraction: clocks.preBreachFraction,
    previousEscalations: Object.freeze([]),
    policyDecision: null,
    policyRuleId: null,
    requiresHumanReview: false,
    anonymiseIdentity: false,
    // This module never changes a grievance's status, and never asks a caller
    // to. Escalation is tracked as a level, not by overwriting status.
    preserveStatus: true,
    reason: null,
    warning: clocks.warning,
  }

  // No clocks: an unusable timestamp, or an SLA that could not be resolved.
  if (clocks.dueAt === null || clocks.escalateAt === null) {
    return freezeResult({ ...base, reason: 'NOT_ASSESSABLE' })
  }

  // A finished case is never escalated.
  if (isTerminalStatus(context.status)) {
    return freezeResult({ ...base, reason: 'TERMINAL_STATUS' })
  }

  if (!Number.isFinite(nowMs)) {
    return freezeResult({ ...base, reason: 'INVALID_NOW' })
  }

  const dueMs = new Date(clocks.dueAt).getTime()
  const escalateMs = new Date(clocks.escalateAt).getTime()

  const level =
    nowMs >= dueMs
      ? ESCALATION_LEVELS.BREACHED
      : nowMs >= escalateMs
        ? ESCALATION_LEVELS.PRE_BREACH
        : ESCALATION_LEVELS.NONE

  // Which levels have already fired, derived from the timeline by comparing
  // each prior escalation's timestamp against the official deadline.
  const previous = readPreviousEscalations(context.timeline, dueMs)

  if (level === ESCALATION_LEVELS.NONE) {
    return freezeResult({ ...base, previousEscalations: previous, reason: 'WITHIN_CLOCKS' })
  }

  if (previous.includes(level)) {
    return freezeResult({
      ...base,
      level,
      previousEscalations: previous,
      reason: 'ALREADY_ESCALATED',
    })
  }

  // The gate is the authority on whether escalating may proceed. It reads the
  // category master through the supplied lookups; no policy is decided here.
  const policySource = readPolicyFlags(deps, context.categoryId)
  const decision = evaluatePolicy(
    {
      actor: 'AI_SYSTEM',
      requestedAction: 'ESCALATE',
      categoryId: context.categoryId,
      policySource,
    },
    {},
  )

  const allowed = decision.decision === 'ALLOW'

  return freezeResult({
    ...base,
    level,
    shouldEscalate: allowed,
    previousEscalations: previous,
    policyDecision: decision.decision,
    policyRuleId: decision.ruleId,
    // Escalation exists to reach a person, so review is always required; the
    // gate says the same for every ESCALATE, sensitive or not.
    requiresHumanReview: decision.requiresHumanReview,
    anonymiseIdentity: decision.anonymiseIdentity,
    reason: allowed ? level : 'BLOCKED_BY_POLICY',
  })
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Levels already escalated, derived from the timeline.
 *
 * An escalation recorded at or after the official deadline was a BREACHED
 * escalation; anything earlier was a PRE_BREACH one. Deriving the level from
 * the timestamp avoids parsing note text, which is free-form.
 */
function readPreviousEscalations(timeline, dueMs) {
  if (!Array.isArray(timeline)) return Object.freeze([])

  const levels = new Set()
  for (const event of timeline) {
    if (!isPlainObject(event)) continue
    if (event.actor !== ESCALATION_ACTOR) continue
    const at = typeof event.at === 'string' ? new Date(event.at).getTime() : Number.NaN
    if (!Number.isFinite(at)) continue
    levels.add(at >= dueMs ? ESCALATION_LEVELS.BREACHED : ESCALATION_LEVELS.PRE_BREACH)
  }
  return Object.freeze([...levels].sort())
}

function readPolicyFlags(deps, categoryId) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups) || typeof lookups.getPolicyFlags !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null
  try {
    return lookups.getPolicyFlags(categoryId)
  } catch {
    return null
  }
}

function isTerminalStatus(status) {
  return typeof status === 'string' && TERMINAL_STATUSES.includes(status.toLowerCase())
}

/**
 * The fraction must be strictly between 0 and 1.
 *
 * 1 is rejected, not clamped. At exactly 1 the internal trigger would land on
 * the official deadline itself, escalateAt === dueAt, so PRE_BREACH would
 * become unreachable and the dual clock would silently collapse into a single
 * one - defeating the requirement to alert before the delay occurs. Rejecting
 * it applies the documented default instead of quietly disabling early
 * warning. 0 is rejected for the mirror reason: it would fire at creation.
 */
function readFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PRE_BREACH_FRACTION
  if (value <= 0 || value >= 1) return DEFAULT_PRE_BREACH_FRACTION
  return value
}

function readNow(now) {
  if (now === undefined || now === null) return Number.NaN
  if (typeof now === 'number') return Number.isFinite(now) ? now : Number.NaN
  if (typeof now === 'string') {
    const parsed = new Date(now).getTime()
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }
  return Number.NaN
}

function freezeResult(result) {
  return Object.freeze({ ...result, previousEscalations: Object.freeze(result.previousEscalations) })
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
