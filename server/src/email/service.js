import nodemailer from 'nodemailer'
import { config } from '../config.js'
import { requireDatabase } from '../db.js'

// ---------------------------------------------------------------------------
// Nodemailer SMTP email service with SQLite-backed deduplication.
//
// - Lazily creates `email_notifications` via CREATE TABLE IF NOT EXISTS so
//   SCHEMA_VERSION (4) and existing schema migration tests remain untouched.
// - Never throws into HTTP route handlers: SMTP outages log a short code only
//   (never credentials, message bodies, or citizen PII) and record 'failed'.
// - Deduplicates atomically with INSERT OR IGNORE on `event_key` so repeated
//   SLA sweeps or retried requests cannot send duplicate emails.
// ---------------------------------------------------------------------------

let customTransporter = null
let cachedTransporter = null
let cachedConfigKey = null
let tableInitializedForDb = null

function ensureEmailTable() {
  const db = requireDatabase()
  if (tableInitializedForDb === db) return db

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_notifications (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key       TEXT NOT NULL UNIQUE,
      grievance_id    TEXT,
      recipient_email TEXT NOT NULL,
      recipient_role  TEXT NOT NULL,
      event_type      TEXT NOT NULL,
      status          TEXT NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 1,
      message_id      TEXT,
      error_code      TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_notifications_grievance
      ON email_notifications (grievance_id);
  `)

  tableInitializedForDb = db
  return db
}

/** True when real SMTP settings are complete and enabled. */
export function isSmtpConfigured() {
  const smtp = config.smtp
  if (!smtp?.enabled) return false
  if (!smtp.host) return false
  // If a username is supplied, a password must also be present.
  if (smtp.user && !smtp.pass) return false
  return true
}

/** True when either real SMTP or an injected test transporter is available. */
export function isEmailActive() {
  return customTransporter !== null || isSmtpConfigured()
}

/** Inject a mock/custom Nodemailer transporter (used by automated tests). */
export function setTransporter(transporter) {
  customTransporter = transporter ?? null
}

/** Restore default SMTP transporter selection. */
export function resetTransporter() {
  customTransporter = null
  cachedTransporter = null
  cachedConfigKey = null
}

function getTransporter() {
  if (customTransporter) return customTransporter
  if (!isSmtpConfigured()) return null

  const smtp = config.smtp
  const key = `${smtp.host}:${smtp.port}:${smtp.secure}:${smtp.user}:${smtp.timeoutMs}`
  if (cachedTransporter && cachedConfigKey === key) return cachedTransporter

  const transportOptions = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    connectionTimeout: smtp.timeoutMs,
    greetingTimeout: smtp.timeoutMs,
    socketTimeout: smtp.timeoutMs,
  }

  if (smtp.user) {
    transportOptions.auth = {
      user: smtp.user,
      pass: smtp.pass,
    }
  }

  cachedTransporter = nodemailer.createTransport(transportOptions)
  cachedConfigKey = key
  return cachedTransporter
}

function resolveFromAddress() {
  if (config.smtp.from) return config.smtp.from
  if (config.smtp.user) return `SAMADHAN.AI <${config.smtp.user}>`
  return 'SAMADHAN.AI <no-reply@samadhan.gov.in>'
}

function isValidRecipient(email) {
  if (typeof email !== 'string') return false
  const trimmed = email.trim()
  return trimmed.length >= 5 && trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)
}

function safeErrorCode(error) {
  if (!error) return 'SEND_FAILED'
  if (typeof error.code === 'string' && error.code.trim()) {
    return error.code.trim().slice(0, 64)
  }
  if (typeof error.responseCode === 'number') {
    return `SMTP_${error.responseCode}`
  }
  if (typeof error.name === 'string' && error.name.trim()) {
    return error.name.trim().slice(0, 64)
  }
  return 'SEND_FAILED'
}

/**
 * Send an email at most once per `eventKey`. Never throws.
 *
 * Returns:
 * - `{ sent: true, messageId }` when delivered
 * - `{ sent: false, duplicate: true }` when `eventKey` was already claimed
 * - `{ sent: false, skipped: true, reason }` when SMTP is disabled or recipient invalid
 * - `{ sent: false, failed: true, errorCode }` when delivery failed safely
 */
export async function sendEmailOnce({
  eventKey,
  grievanceId = null,
  recipientEmail,
  recipientRole,
  eventType,
  subject,
  html,
  text,
}) {
  const normalizedEmail = String(recipientEmail ?? '').trim().toLowerCase()
  if (!isValidRecipient(normalizedEmail)) {
    return { sent: false, skipped: true, reason: 'INVALID_RECIPIENT' }
  }

  const transporter = getTransporter()
  if (!transporter) {
    return { sent: false, skipped: true, reason: 'SMTP_NOT_CONFIGURED' }
  }

  let db
  try {
    db = ensureEmailTable()
  } catch (error) {
    console.warn(`[email] database unavailable for deduplication: ${safeErrorCode(error)}`)
    return { sent: false, failed: true, errorCode: 'DB_UNAVAILABLE' }
  }

  const now = new Date().toISOString()
  let inserted
  try {
    const claim = db
      .prepare(
        `INSERT OR IGNORE INTO email_notifications
           (event_key, grievance_id, recipient_email, recipient_role, event_type, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
      )
      .run(
        String(eventKey),
        grievanceId ?? null,
        normalizedEmail,
        String(recipientRole ?? 'unknown'),
        String(eventType ?? 'notification'),
        now,
        now,
      )
    inserted = Number(claim.changes ?? 0) > 0
  } catch (error) {
    console.warn(`[email] deduplication claim failed: ${safeErrorCode(error)}`)
    return { sent: false, failed: true, errorCode: 'DEDUP_CLAIM_FAILED' }
  }

  if (!inserted) {
    return { sent: false, duplicate: true }
  }

  try {
    const info = await transporter.sendMail({
      from: resolveFromAddress(),
      to: normalizedEmail,
      subject,
      html,
      text,
    })

    const finishedAt = new Date().toISOString()
    db.prepare(
      `UPDATE email_notifications
          SET status = 'sent',
              message_id = ?,
              error_code = NULL,
              updated_at = ?
        WHERE event_key = ?`,
    ).run(info?.messageId ? String(info.messageId).slice(0, 200) : null, finishedAt, String(eventKey))

    return { sent: true, messageId: info?.messageId ?? null }
  } catch (error) {
    const errorCode = safeErrorCode(error)
    const finishedAt = new Date().toISOString()
    try {
      db.prepare(
        `UPDATE email_notifications
            SET status = 'failed',
                error_code = ?,
                updated_at = ?
          WHERE event_key = ?`,
      ).run(errorCode, finishedAt, String(eventKey))
    } catch {
      // Never propagate logging errors.
    }
    console.warn(`[email] delivery failed (${eventType}): ${errorCode}`)
    return { sent: false, failed: true, errorCode }
  }
}

/** Read recorded email delivery entries for diagnostics and tests. */
export function getEmailNotificationLog(grievanceId) {
  const db = ensureEmailTable()
  if (grievanceId) {
    return db
      .prepare('SELECT * FROM email_notifications WHERE grievance_id = ? ORDER BY id ASC')
      .all(grievanceId)
  }
  return db.prepare('SELECT * FROM email_notifications ORDER BY id ASC').all()
}

/** Fire-and-forget wrapper so API routes never wait on or break from SMTP. */
export function dispatchEmailInBackground(promise) {
  Promise.resolve(promise).catch((error) => {
    console.warn(`[email] background dispatch error: ${safeErrorCode(error)}`)
  })
}
