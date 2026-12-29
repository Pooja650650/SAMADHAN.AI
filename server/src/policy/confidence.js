// ---------------------------------------------------------------------------
// Confidence normalisation.
//
// ONE CANONICAL SCALE
//   Internally, confidence is a percentage: 0 means no confidence, 100 means
//   complete confidence. policy/gate.js and policy/audit.js already both work
//   on 0-100, so this module makes that scale explicit and enforces it at the
//   one place where untrusted values enter.
//
// WHY AMBIGUOUS VALUES ARE REJECTED RATHER THAN CONVERTED
//   The official HackFusion problem statement shows `confidence: 0.94` in its
//   mandatory AI_SYSTEM log format, so a model may well emit a 0-1 fraction.
//   But a bare 0.94 cannot be distinguished from a genuine 0.94% on this
//   scale, and 1 is either "1%" (almost no confidence) or "100%" (complete
//   confidence) - opposite extremes. Guessing in the permissive direction
//   could hand an auto-resolution to a model that was not confident at all.
//
//   So anything in (0, 1] is REJECTED, not converted. A rejected value becomes
//   null, which policy/gate.js treats as rule G6 and routes to a human. The
//   integration boundary is responsible for making the model emit 0-100; it
//   must never paper over the difference here.
//
// WHAT THIS MODULE DELIBERATELY DOES NOT DO
//   * No default. A missing or unusable value never becomes 85, or any other
//     number. llm.js line 75 currently does `Number(x) || 85`, which turns 0,
//     null, '' and NaN into exactly the auto-resolution threshold. That is the
//     bug this module exists to make impossible. (llm.js is NOT changed here.)
//   * No floor. llm.js also clamps with Math.max(50, ...), so a genuine 10%
//     is reported as 50%. Here a 10 stays a 10.
//   * No string coercion. gate.js readConfidence and audit.js isConfidence
//     both require a real number; '85' is rejected by both. Accepting it here
//     would make this module the odd one out and would hide an upstream bug.
//   * No threshold comparison. Whether a value is high enough is policy, and
//     policy belongs to gate.js. This module only answers "is this a usable
//     number, and on which scale".
// ---------------------------------------------------------------------------

/** Inclusive bounds of the canonical percentage scale. */
export const MIN_CONFIDENCE = 0
export const MAX_CONFIDENCE = 100

/**
 * Upper bound of the ambiguous band. Values greater than 0 and less than or
 * equal to this could be either a fraction or a very small percentage.
 */
export const AMBIGUOUS_UPPER_BOUND = 1

export const CONFIDENCE_SCALES = Object.freeze({
  /** A usable value on the canonical 0-100 scale. */
  PERCENT: 'PERCENT',
  /** Not usable. `value` is null and the caller must treat it as unknown. */
  REJECTED: 'REJECTED',
})

const REJECTED = Object.freeze({
  value: null,
  scale: CONFIDENCE_SCALES.REJECTED,
  rejected: true,
})

/**
 * Normalise an untrusted confidence value onto the canonical 0-100 scale.
 *
 * Accepted:  a real, finite number that is 0, or greater than 1 and at most 100.
 * Rejected:  everything else, including (0, 1] as ambiguous.
 *
 * Zero is accepted because both candidate scales agree on its meaning: 0 and
 * 0.0 are both "no confidence". It is a usable reading, and the gate will send
 * it to a human on its own merits rather than because it was unparseable.
 *
 * @param {unknown} raw
 * @returns {Readonly<{value: number|null, scale: string, rejected: boolean}>}
 */
export function normaliseConfidence(raw) {
  // Real numbers only. Booleans, strings, null, undefined, objects and arrays
  // are all rejected rather than coerced.
  if (typeof raw !== 'number') return REJECTED

  // Excludes NaN, Infinity and -Infinity.
  if (!Number.isFinite(raw)) return REJECTED

  // Erase the sign of negative zero so the result is always a plain 0.
  const value = raw === 0 ? 0 : raw

  if (value < MIN_CONFIDENCE) return REJECTED
  if (value > MAX_CONFIDENCE) return REJECTED

  // The ambiguous band: 0.94 could be 0.94% or 94%; 1 could be 1% or 100%.
  if (value > 0 && value <= AMBIGUOUS_UPPER_BOUND) return REJECTED

  return Object.freeze({
    value,
    scale: CONFIDENCE_SCALES.PERCENT,
    rejected: false,
  })
}

/** Convenience predicate. True only for a value this module would accept. */
export function isUsableConfidence(raw) {
  return normaliseConfidence(raw).rejected === false
}
