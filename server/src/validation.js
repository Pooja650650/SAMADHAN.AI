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

export function passwordValidationError(value, label = 'Password') {
  const password = String(value ?? '')
  const unmet = []

  if (password.length < 8) unmet.push('at least 8 characters')
  if (!/[A-Z]/.test(password)) unmet.push('an uppercase letter')
  if (!/[a-z]/.test(password)) unmet.push('a lowercase letter')
  if (!/[0-9]/.test(password)) unmet.push('a number')
  if (!/[^A-Za-z0-9\s]/.test(password)) unmet.push('a special character')

  if (unmet.length === 0) return null
  const requirements =
    unmet.length === 1
      ? unmet[0]
      : `${unmet.slice(0, -1).join(', ')} and ${unmet[unmet.length - 1]}`
  return `${label} must include ${requirements}.`
}
