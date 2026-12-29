// ---------------------------------------------------------------------------
// Auto-resolution confidence threshold.
//
// IMPORTANT: 85 is an ENGINEERING choice, not official HackFusion policy. The
// problem statement does not name a number. It is configurable through
// POLICY_AUTO_RESOLUTION_THRESHOLD so it can be tuned without a code change.
//
// The threshold is NECESSARY but never SUFFICIENT for automated resolution.
// Rules P1 (sensitive category) and P2 (auto_resolution_allowed = false) are
// evaluated BEFORE the threshold, so no configured value — not even the
// minimum of 1 — can auto-resolve a sensitive or non-auto-resolvable category.
//
// The valid range is 1..100. Zero is deliberately rejected: a threshold of 0
// would mean "any confidence at all is enough", which is never a deliberate
// operational choice and is far more likely to be a typo or an unset variable
// coerced to a number.
//
// Parsing never yields NaN, Infinity, a negative, a zero or a value above 100.
// Every rejection falls back to the default and is reported through `source`
// and `warning` so it can be logged once at boot instead of failing silently.
// ---------------------------------------------------------------------------

export const DEFAULT_THRESHOLD = 85
export const MIN_THRESHOLD = 1
export const MAX_THRESHOLD = 100

export const THRESHOLD_ENV_VAR = 'POLICY_AUTO_RESOLUTION_THRESHOLD'

// Deliberately stricter than Number(). This rejects '0x55' (= 85), '1e2'
// (= 100), '+90', 'Infinity' and '' — all of which Number() would happily
// accept or coerce. A threshold is a plain decimal number or it is a mistake.
const DECIMAL = /^-?\d+(\.\d+)?$/

/** True only for a finite number inside the inclusive 1..100 range. */
export function isValidThreshold(value) {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_THRESHOLD &&
    value <= MAX_THRESHOLD
  )
}

/**
 * Parse a configured threshold.
 *
 * Accepts a string (as it arrives from the environment), a number, or
 * null/undefined for "not configured".
 *
 * @returns {{ value: number, source: string, warning: string|null }}
 *   source is 'default' | 'env' | 'invalid-env-using-default'
 */
export function parseThreshold(raw) {
  if (raw === undefined || raw === null) {
    return { value: DEFAULT_THRESHOLD, source: 'default', warning: null }
  }

  if (typeof raw === 'number') {
    return isValidThreshold(raw) ? accept(raw) : reject()
  }

  if (typeof raw !== 'string') return reject()

  const trimmed = raw.trim()
  if (trimmed === '') {
    return { value: DEFAULT_THRESHOLD, source: 'default', warning: null }
  }
  if (!DECIMAL.test(trimmed)) return reject()

  const value = Number(trimmed)
  return isValidThreshold(value) ? accept(value) : reject()
}

function accept(value) {
  return { value, source: 'env', warning: null }
}

function reject() {
  return {
    value: DEFAULT_THRESHOLD,
    source: 'invalid-env-using-default',
    // The offending value is deliberately NOT echoed. Configuration text ends
    // up in logs, and logs are read by people.
    warning:
      `${THRESHOLD_ENV_VAR} must be a decimal number between ${MIN_THRESHOLD} and ` +
      `${MAX_THRESHOLD}. The supplied value was rejected; using the default of ` +
      `${DEFAULT_THRESHOLD}.`,
  }
}
