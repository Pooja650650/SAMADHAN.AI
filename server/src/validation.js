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
