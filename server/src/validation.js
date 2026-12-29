import { HttpError } from './errors.js'

export const MAX_TEXT = 4000

export function clean(value, max = MAX_TEXT) {
  return String(value ?? '').trim().slice(0, max)
}

export function requireFields(body, fields) {
  const missing = fields.filter((field) => !clean(body?.[field]))
  if (missing.length > 0) {
    throw new HttpError(400, `Missing required fields: ${missing.join(', ')}`)
  }
}

export function normalizeEmail(value) {
  return clean(value, 160).toLowerCase()
}

export function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/**
 * Text for a parameterised equality filter.
 *
 * Unknown values are kept, not dropped. Dropping them would remove the filter
 * and return every row. A value that is not a real status simply matches
 * nothing, and it is still bound — it is never concatenated into SQL.
 */
export function boundFilter(value, max = 40) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().slice(0, max)
  return text === '' ? undefined : text
}

/** Free-text search, trimmed and capped. Not SQL; callers still bind it. */
export function boundedQuery(value, max = 120) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().slice(0, max)
  return text === '' ? undefined : text
}
