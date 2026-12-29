// ---------------------------------------------------------------------------
// Priority normalisation.
//
// THE PROBLEM THIS SOLVES
//   The official category master stores default_priority in UPPERCASE
//   (CRITICAL, HIGH, MEDIUM, LOW - verified, exactly four distinct values).
//   The application stores priority in lowercase: constants.js PRIORITY_VALUES
//   is ['critical','high','medium','low'] and SLA_BY_PRIORITY is keyed the same
//   way.
//
//   Passing an official value straight into the application's tables therefore
//   misses: SLA_BY_PRIORITY['CRITICAL'] is undefined, which falls through to
//   the 48-hour system default instead of 12 hours - a four times laxer clock
//   for the most urgent class of case. This module is the explicit boundary
//   conversion that prevents that, reported as finding H-2 in the Step 8
//   review.
//
// WHAT IT DELIBERATELY DOES NOT DO
//   * No guessing. An unrecognised value returns null with recognised:false.
//     It never falls back to 'medium' or to any other value, because a wrong
//     priority silently changes both routing urgency and the escalation clock.
//   * No defaulting. Absent is not the same as medium; the caller must decide.
//   * It does not read, import or mutate SLA_BY_PRIORITY. Mapping a priority to
//     a number of hours is the caller's business (Step 9D), not this module's.
//
// This module is pure: no I/O, no clock, no environment, no state.
// ---------------------------------------------------------------------------

/**
 * The canonical application priorities, lowest urgency last.
 * Declared here rather than imported so this module stays dependency-free and
 * cannot be affected by a future edit to constants.js.
 */
export const PRIORITIES = Object.freeze(['critical', 'high', 'medium', 'low'])

const ALLOWED = new Set(PRIORITIES)

const UNRECOGNISED = Object.freeze({ value: null, recognised: false })

/**
 * Normalise a priority from either the official master (uppercase) or the
 * application (lowercase) onto the canonical lowercase form.
 *
 * Accepts any case and surrounding whitespace. Everything else is refused.
 *
 * @param {unknown} raw
 * @returns {Readonly<{value: string|null, recognised: boolean}>}
 */
export function normalisePriority(raw) {
  if (typeof raw !== 'string') return UNRECOGNISED

  const candidate = raw.trim().toLowerCase()
  // Set membership, not property access: an object-literal map would resolve
  // 'constructor' and 'toString' to functions.
  if (!ALLOWED.has(candidate)) return UNRECOGNISED

  return Object.freeze({ value: candidate, recognised: true })
}

/** Convenience predicate. True only for a value normalisePriority accepts. */
export function isKnownPriority(raw) {
  return normalisePriority(raw).recognised
}
