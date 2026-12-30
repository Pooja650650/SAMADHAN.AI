import nodemailer from 'nodemailer'
import { config } from '../config.js'
import { requireDatabase } from '../db.js'

let transporter = null

function validRecipient(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? '').trim())
}

function getTransporter() {
  if (transporter) return transporter
  if (!config.smtp.enabled || !config.smtp.host || !config.smtp.user || !config.smtp.pass) return null
  transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: { user: config.smtp.user, pass: config.smtp.pass },
    connectionTimeout: config.smtp.timeoutMs,
    greetingTimeout: config.smtp.timeoutMs,
    socketTimeout: config.smtp.timeoutMs,
  })
  return transporter
}

function ensureTable() {
  requireDatabase().exec(`
    CREATE TABLE IF NOT EXISTS email_notifications (
      event_key       TEXT PRIMARY KEY,
      recipient_email TEXT NOT NULL,
      subject         TEXT NOT NULL,
      status          TEXT NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 1,
      error_code      TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
  `)
}

function tableColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(email_notifications)').all().map((row) => row.name))
}

export function resetTransporter() {
  transporter = null
}

export async function sendEmailOnce({
  eventKey,
  recipientEmail,
  subject,
  html,
  text,
}) {
  const recipient = String(recipientEmail ?? '').trim().toLowerCase()
  if (!validRecipient(recipient)) {
    return { sent: false, skipped: true, reason: 'INVALID_RECIPIENT' }
  }
  const mailer = getTransporter()
  if (!mailer) {
    return { sent: false, skipped: true, reason: 'SMTP_NOT_CONFIGURED' }
  }

  let db
  try {
    db = requireDatabase()
    ensureTable()
  } catch (error) {
    return { sent: false, failed: true, errorCode: 'DB_UNAVAILABLE' }
  }

  const now = new Date().toISOString()
  const columns = tableColumns(db)
  let claim
  if (columns.has('subject')) {
    claim = db.prepare(`
      INSERT OR IGNORE INTO email_notifications
        (event_key, recipient_email, subject, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 1, ?, ?)
    `).run(String(eventKey), recipient, String(subject), now, now)
  } else {
    const prefix = String(eventKey).split(':')[0]
    const recipientRole = prefix === 'officer' || prefix === 'due-soon' ? 'officer' : 'citizen'
    const eventType = prefix === 'due-soon' ? 'due_soon' : prefix
    const grievanceId = String(eventKey).match(/(?:^|:)(GRV-[^:]+)/)?.[1] ?? null
    claim = db.prepare(`
      INSERT OR IGNORE INTO email_notifications
        (event_key, grievance_id, recipient_email, recipient_role, event_type,
         status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)
    `).run(String(eventKey), grievanceId, recipient, recipientRole, eventType, now, now)
  }
  if (claim.changes === 0) {
    return { sent: false, duplicate: true }
  }

  try {
    const result = await mailer.sendMail({
      from: config.smtp.from || config.smtp.user,
      to: recipient,
      subject: String(subject),
      html: String(html ?? ''),
      text: String(text ?? ''),
    })
    db.prepare(`
      UPDATE email_notifications
      SET status='sent', updated_at=? WHERE event_key=?
    `).run(new Date().toISOString(), String(eventKey))
    return { sent: true, messageId: result.messageId }
  } catch (error) {
    const code = String(error?.code ?? error?.responseCode ?? 'SMTP_FAILED')
    db.prepare(`
      UPDATE email_notifications
      SET status='failed', error_code=?, updated_at=? WHERE event_key=?
    `).run(code, new Date().toISOString(), String(eventKey))
    return { sent: false, failed: true, errorCode: code }
  }
}
