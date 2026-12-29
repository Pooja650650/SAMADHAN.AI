// ---------------------------------------------------------------------------
// Official SLA resolution.
//
// OFFICIAL SOURCE
//   grievance_category_master.csv -> `sla_days`.
//   HackFusion 4.0 Participant Dataset Usage Guide, section 1, describes the
//   category master as the "Category policy source of truth"; section 4.4 adds
//   that retrieved history is "supporting evidence only; do not let a retrieved
//   case override the category policy". mock_grievance_history.sla_days is a
//   denormalised copy and is NOT read here.
//
// OFFICIAL FORMULA
//   Dataset Usage Guide, section 4.7:
//     "Use sla_days and submission_date to calculate a due date. Flag cases
//      approaching or exceeding the configured deadline."
//   That is the whole of it: due_date = submission_date + sla_days.
//
// PROVISIONAL INTERPRETATION — CALENDAR DAYS
//   Neither the official problem statement nor the dataset guide states whether
//   a "day" is a calendar day or a working day. Neither document contains the
//   words calendar, working, business, weekend or holiday. Calendar days are
//   the literal reading and are used here, but this is OUR interpretation and
//   NOT an explicit HackFusion requirement. If the organisers clarify, change
//   HOURS_PER_SLA_DAY and nothing else.
//
// ENGINEERING FALLBACK — NOT AN OFFICIAL RULE
//   No official document says what deadline applies when a category cannot be
//   resolved. When that happens this module reuses the pre-existing
//   SLA_BY_PRIORITY table so behaviour is unchanged for cases that have no
//   category, and labels the result UNOFFICIAL_PRIORITY_FALLBACK.
//
//   The fallback is conservative PER CASE: for all 30 categories in the master,
//   mapping that category's own default_priority onto SLA_BY_PRIORITY gives a
//   value less than or equal to its official sla_days, so a fallback can only
//   ever produce an earlier deadline than the official one for the same case.
//   This is NOT a simple range comparison - the longest fallback (72 h, "low")
//   is longer than the shortest official SLA (24 h, the 1-day categories) - so
//   the property holds case by case, not value by value. A fallback deadline
//   must never be presented to a citizen as official.
//
// ACCEPTED TIMESTAMP FORMAT
//   `createdAt` must be an ISO-8601 UTC string matching
//       YYYY-MM-DDTHH:MM:SS[.mmm]Z
//   which is exactly the contract already enforced for audit records in
//   policy/audit.js. Anything else returns a null deadline.
//
//   This is deliberately strict. new Date() will happily parse '2026/12/13'
//   or 'December 13, 2026', but it resolves those in the HOST time zone, so
//   the same input produced deadlines 13.5 hours apart on different machines.
//   Rejecting them is what makes the result genuinely deterministic rather
//   than only arithmetically so.
//
//   Date-only strings such as '2025-07-17' are REJECTED, because the audit
//   contract rejects them too and this module does not invent a wider one.
//   NOTE for Step 9: mock_grievance_history.submission_date IS date-only, so
//   any caller resolving an SLA for a historical record must normalise it
//   explicitly at the integration boundary and decide, in the open, what time
//   of day a bare date means.
//
// WHAT THIS MODULE DOES NOT DO
//   * It does not decide anything. An unknown category still reaches the policy
//     gate as rule G4c (HUMAN_REVIEW); getting a fallback CLOCK grants no
//     policy permission whatsoever.
//   * It does not escalate. The dual-clock design required by the problem
//     statement ("raise an escalation alert before the delay occurs") is Step 9.
//   * It touches no database, performs no I/O, reads no environment and holds
//     no state. Same input, same output, always.
// ---------------------------------------------------------------------------

import { SLA_BY_PRIORITY } from '../constants.js'

/** Provisional interpretation: one SLA day is one calendar day. */
export const HOURS_PER_SLA_DAY = 24

const MS_PER_HOUR = 3_600_000

// Mirrors ISO_UTC_PATTERN in policy/audit.js line 96. It is duplicated rather
// than imported because audit.js does not export it and Step 8 may not modify
// that file. The two must be kept in step; a test pins them to the same inputs.
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/

/** Bounds for a usable official value. Below 1 or above a year is not a SLA. */
export const MIN_SLA_DAYS = 1
export const MAX_SLA_DAYS = 365

/** Hours used when no category resolves AND the priority is unrecognised. */
export const SYSTEM_DEFAULT_HOURS = 48

/**
 * Where a resolved deadline came from. Only OFFICIAL_CATEGORY is official;
 * the other three are explicitly named unofficial so a caller cannot mistake
 * an engineering fallback for a value from the category master.
 */
export const SLA_SOURCES = Object.freeze({
  OFFICIAL_CATEGORY: 'OFFICIAL_CATEGORY',
  UNOFFICIAL_PRIORITY_FALLBACK: 'UNOFFICIAL_PRIORITY_FALLBACK',
  UNOFFICIAL_INVALID_OFFICIAL_VALUE: 'UNOFFICIAL_INVALID_OFFICIAL_VALUE',
  UNOFFICIAL_SYSTEM_DEFAULT: 'UNOFFICIAL_SYSTEM_DEFAULT',
})

/** Convert official SLA days to hours, or null when the input is unusable. */
export function slaDaysToHours(slaDays) {
  return isUsableSlaDays(slaDays) ? slaDays * HOURS_PER_SLA_DAY : null
}

/**
 * Add a number of hours to an instant, in UTC milliseconds.
 *
 * `createdAt` must match YYYY-MM-DDTHH:MM:SS[.mmm]Z. Because the format is
 * anchored to UTC and the arithmetic is on the epoch value, the result is
 * identical on every machine regardless of host time zone or daylight saving.
 * Any other string — including date-only and any locale format — returns null
 * rather than being parsed in local time.
 *
 * @returns {string|null} canonical ISO-8601 UTC with milliseconds, or null
 */
export function computeDueAt(createdAt, hours) {
  if (typeof createdAt !== 'string') return null
  if (!Number.isFinite(hours)) return null
  if (!ISO_UTC_PATTERN.test(createdAt)) return null

  // Round-tripping the normalised form is what rejects impossible calendar
  // dates such as 2026-02-30, whether the engine returns an invalid date or
  // silently rolls it over. Same technique as audit.js normaliseTimestamp.
  const normalised = createdAt.includes('.') ? createdAt : createdAt.replace('Z', '.000Z')
  const started = new Date(normalised)
  const startedAt = started.getTime()
  if (!Number.isFinite(startedAt)) return null
  if (started.toISOString() !== normalised) return null

  // Check the instant BEFORE formatting: toISOString() throws a RangeError on
  // a date pushed outside the representable range by an enormous offset.
  const due = new Date(startedAt + hours * MS_PER_HOUR)
  if (!Number.isFinite(due.getTime())) return null
  return due.toISOString()
}

/**
 * Resolve the SLA that applies to one grievance.
 *
 * TRUST BOUNDARY. The official value is read HERE, from the lookups passed in
 * `deps`, which must come from lookupStore.getLookups(). This function accepts
 * no slaDays, slaHours, dueAt or policy-source parameter, so a request body, an
 * LLM response or a webhook payload has no field through which to inject a
 * deadline. Any such key in `input` is ignored by construction.
 *
 * @param {object} input
 * @param {string} [input.categoryId]  official category id, e.g. 'C018'
 * @param {string} [input.priority]    existing lowercase priority, fallback only
 * @param {string} [input.createdAt]   submission instant, ISO-8601
 * @param {object} deps
 * @param {object} deps.lookups        from lookupStore.getLookups()
 * @returns {Readonly<{slaDays: number|null, slaHours: number|null,
 *                     dueAt: string|null, source: string, warning: string|null}>}
 */
export function resolveSla(input, deps) {
  const context = isPlainObject(input) ? input : {}
  const flags = readPolicyFlags(deps, context.categoryId)

  let slaDays = null
  let slaHours = null
  let source
  // Failures accumulate: an unusable official value and an unusable timestamp
  // are independent problems and a caller must be told about both.
  const warnings = []

  if (flags === null) {
    // No category policy at all. Not an error: most legacy and unclassified
    // grievances land here, and they are already routed to a human by the
    // policy gate independently of this clock.
    ;({ slaHours, source } = priorityFallback(context.priority))
  } else if (isUsableSlaDays(flags.slaDays)) {
    slaDays = flags.slaDays
    slaHours = slaDays * HOURS_PER_SLA_DAY
    source = SLA_SOURCES.OFFICIAL_CATEGORY
  } else {
    // The category resolved but its SLA is unusable. Never invent a number;
    // fall back and say so loudly.
    ;({ slaHours } = priorityFallback(context.priority))
    source = SLA_SOURCES.UNOFFICIAL_INVALID_OFFICIAL_VALUE
    warnings.push(
      `The category master supplied an unusable sla_days value. A deadline was ` +
        `derived from priority instead and is NOT official. Expected an integer ` +
        `between ${MIN_SLA_DAYS} and ${MAX_SLA_DAYS}.`,
    )
  }

  const dueAt = computeDueAt(context.createdAt, slaHours)
  if (dueAt === null) {
    warnings.push(
      'No due date could be calculated because the submission timestamp was ' +
        'missing or not an ISO-8601 UTC instant (YYYY-MM-DDTHH:MM:SS[.mmm]Z). ' +
        'The caller must not treat this case as having a deadline.',
    )
  }

  // Still exactly five keys: multiple failures are joined into one string.
  const warning = warnings.length > 0 ? warnings.join(' ') : null

  return Object.freeze({ slaDays, slaHours, dueAt, source, warning })
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Read official policy flags through the supplied lookups.
 *
 * Returns null for an unknown category, unusable lookups, or a lookups object
 * that throws — every one of which means "no official policy is available",
 * which is the fail-closed direction for a deadline.
 */
function readPolicyFlags(deps, categoryId) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups) || typeof lookups.getPolicyFlags !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null

  let flags
  try {
    flags = lookups.getPolicyFlags(categoryId)
  } catch {
    return null
  }
  return isPlainObject(flags) ? flags : null
}

/**
 * The pre-existing priority clock, preserved exactly.
 *
 * SLA_BY_PRIORITY is keyed by the lowercase priorities the application already
 * uses ('critical', 'high', 'medium', 'low'). Lookup is deliberately NOT
 * case-normalised, because the official default_priority values are uppercase
 * and silently mapping them here would quietly change an existing deadline.
 * An uppercase value therefore falls through to the system default, exactly as
 * it does today.
 *
 * Object.hasOwn is used rather than a bare index so that inherited names such
 * as 'constructor' or 'toString' cannot resolve to a function instead of a
 * number. The four real priorities behave identically either way.
 */
function priorityFallback(priority) {
  if (typeof priority === 'string' && Object.hasOwn(SLA_BY_PRIORITY, priority)) {
    const hours = SLA_BY_PRIORITY[priority]
    if (Number.isFinite(hours)) {
      return { slaHours: hours, source: SLA_SOURCES.UNOFFICIAL_PRIORITY_FALLBACK }
    }
  }
  return {
    slaHours: SYSTEM_DEFAULT_HOURS,
    source: SLA_SOURCES.UNOFFICIAL_SYSTEM_DEFAULT,
  }
}

function isUsableSlaDays(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_SLA_DAYS &&
    value <= MAX_SLA_DAYS
  )
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
