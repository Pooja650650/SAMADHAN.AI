import { config } from '../config.js'
import { STATUS_LABELS } from '../constants.js'
import { getLookups } from '../data/lookupStore.js'
import {
  findUserById,
  getGrievanceCategoryId,
  getGrievanceDepartmentId,
  listOfficersByDepartment,
} from '../repository.js'
import { dispatchEmailInBackground, isEmailActive, sendEmailOnce } from './service.js'
import {
  citizenAcceptedEmail,
  citizenPendingEmail,
  citizenRejectedEmail,
  citizenResolvedEmail,
  citizenSubmittedEmail,
  formatRemainingTime,
  officerAcceptancePendingEmail,
  officerAssignedEmail,
  officerDeadlineReminderEmail,
  officerDepartmentAssignedEmail,
  officerSlaOverdueEmail,
} from './templates.js'

// ---------------------------------------------------------------------------
// High-level email triggers wired to real SAMADHAN.AI database events.
//
// Privacy rules:
// - Citizen emails go strictly to the stored grievance email or owning user.
// - Officer emails NEVER include citizen name, email, phone or description.
// - Incident `location` is shared with officers ONLY when the case is
//   assessed against the official Category Master and marked neither
//   `sensitive` nor `identity_hiding` (matching routes/myDepartment.js).
// ---------------------------------------------------------------------------

function resolveCitizenEmail(grievance) {
  if (!grievance) return null
  if (typeof grievance.email === 'string' && grievance.email.trim()) {
    return grievance.email.trim()
  }
  if (grievance.userId) {
    const user = findUserById(grievance.userId)
    if (user?.email) return String(user.email).trim()
  }
  return null
}

/** Fail-closed check matching routes/myDepartment.js evidenceRelease(). */
function officerSafeLocation(grievance) {
  if (!grievance?.id || !grievance.location) return null
  const categoryId = grievance.categoryId || getGrievanceCategoryId(grievance.id)
  if (typeof categoryId !== 'string' || !categoryId.trim()) return null

  const lookups = getLookups()
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') {
    return null
  }

  let flags
  try {
    flags = lookups.getPolicyFlags(categoryId)
  } catch {
    return null
  }
  if (!flags || typeof flags !== 'object') return null
  if (flags.sensitive !== false || flags.identityHiding !== false) return null
  return String(grievance.location).trim() || null
}

// ---------------------------------------------------------------------------
// Citizen triggers
// ---------------------------------------------------------------------------

export async function emailCitizenSubmitted(grievance) {
  if (!isEmailActive() || !grievance?.id) return null
  const to = resolveCitizenEmail(grievance)
  if (!to) return null

  const { subject, html, text } = citizenSubmittedEmail({
    grievanceId: grievance.id,
    title: grievance.title,
    category: grievance.category,
    department: grievance.department,
    priority: grievance.priority,
    dueAt: grievance.dueAt,
    submittedAt: grievance.createdAt,
  })

  return sendEmailOnce({
    eventKey: `citizen:submitted:${grievance.id}`,
    grievanceId: grievance.id,
    recipientEmail: to,
    recipientRole: 'citizen',
    eventType: 'submitted',
    subject,
    html,
    text,
  })
}

export async function emailCitizenStatusChange(grievance, { status, note, at, reopened = false }) {
  if (!isEmailActive() || !grievance?.id) return null
  const to = resolveCitizenEmail(grievance)
  if (!to) return null

  const timestamp = at || grievance.updatedAt || new Date().toISOString()

  if (status === 'in-progress') {
    const { subject, html, text } = citizenAcceptedEmail({
      grievanceId: grievance.id,
      title: grievance.title,
      department: grievance.department,
      dueAt: grievance.dueAt,
      note,
    })
    return sendEmailOnce({
      eventKey: `citizen:accepted:${grievance.id}:${timestamp}`,
      grievanceId: grievance.id,
      recipientEmail: to,
      recipientRole: 'citizen',
      eventType: 'accepted',
      subject,
      html,
      text,
    })
  }

  if (status === 'resolved') {
    return emailCitizenResolved(grievance, { resolutionNote: note, resolvedAt: timestamp })
  }

  // 'open' (pending / reopened) or 'escalated'
  const statusLabel = reopened
    ? 'Reopened (Pending Review)'
    : STATUS_LABELS[status] ?? 'Pending'
  const { subject, html, text } = citizenPendingEmail({
    grievanceId: grievance.id,
    title: grievance.title,
    statusLabel,
    department: grievance.department,
    dueAt: grievance.dueAt,
    note,
    reopened,
  })

  return sendEmailOnce({
    eventKey: `citizen:pending:${grievance.id}:${timestamp}`,
    grievanceId: grievance.id,
    recipientEmail: to,
    recipientRole: 'citizen',
    eventType: reopened ? 'reopened' : 'pending',
    subject,
    html,
    text,
  })
}

export async function emailCitizenResolved(grievance, { resolutionNote, resolvedAt }) {
  if (!isEmailActive() || !grievance?.id) return null
  const to = resolveCitizenEmail(grievance)
  if (!to) return null

  const timestamp = resolvedAt || grievance.updatedAt || new Date().toISOString()
  const { subject, html, text } = citizenResolvedEmail({
    grievanceId: grievance.id,
    title: grievance.title,
    department: grievance.department,
    resolutionNote,
    resolvedAt: timestamp,
  })

  return sendEmailOnce({
    eventKey: `citizen:resolved:${grievance.id}:${timestamp}`,
    grievanceId: grievance.id,
    recipientEmail: to,
    recipientRole: 'citizen',
    eventType: 'resolved',
    subject,
    html,
    text,
  })
}

export async function emailCitizenRejected(grievance, { reason, decidedAt }) {
  if (!isEmailActive() || !grievance?.id) return null
  const to = resolveCitizenEmail(grievance)
  if (!to) return null

  const timestamp = decidedAt || new Date().toISOString()
  const { subject, html, text } = citizenRejectedEmail({
    grievanceId: grievance.id,
    title: grievance.title,
    department: grievance.department,
    reason,
    statusLabel: STATUS_LABELS[grievance.status] ?? 'Open (Under Review)',
  })

  return sendEmailOnce({
    eventKey: `citizen:rejected:${grievance.id}:${timestamp}`,
    grievanceId: grievance.id,
    recipientEmail: to,
    recipientRole: 'citizen',
    eventType: 'rejected',
    subject,
    html,
    text,
  })
}

// ---------------------------------------------------------------------------
// Officer triggers (privacy-safe)
// ---------------------------------------------------------------------------

export async function emailOfficersAssigned(grievance, { departmentId, reason, excludeEmail } = {}) {
  if (!isEmailActive() || !grievance?.id) return []
  const deptId = departmentId || getGrievanceDepartmentId(grievance.id)
  if (!deptId) return []

  const officers = listOfficersByDepartment(deptId)
  if (officers.length === 0) return []

  const location = officerSafeLocation(grievance)
  const { subject, html, text } = officerAssignedEmail({
    grievanceId: grievance.id,
    title: grievance.title,
    category: grievance.category,
    department: grievance.department,
    priority: grievance.priority,
    dueAt: grievance.dueAt,
    location,
    reason,
  })

  const excluded = typeof excludeEmail === 'string' ? excludeEmail.trim().toLowerCase() : null
  const results = []
  for (const officer of officers) {
    const email = String(officer.email ?? '').trim().toLowerCase()
    if (!email || email === excluded) continue
    results.push(
      await sendEmailOnce({
        eventKey: `officer:assigned:${grievance.id}:${deptId}:${email}`,
        grievanceId: grievance.id,
        recipientEmail: email,
        recipientRole: 'officer',
        eventType: 'assigned',
        subject,
        html,
        text,
      }),
    )
  }
  return results
}

export async function emailOfficerDepartmentAssigned({
  userId,
  email,
  departmentId,
  departmentName,
  updated = false,
  at,
}) {
  if (!isEmailActive() || !email || !departmentId) return null
  const normalizedEmail = String(email).trim().toLowerCase()
  const timestamp = at || new Date().toISOString()

  const { subject, html, text } = officerDepartmentAssignedEmail({
    departmentName: departmentName || departmentId,
    departmentId,
    updated,
  })

  return sendEmailOnce({
    eventKey: `officer:dept_assigned:${userId}:${departmentId}:${normalizedEmail}:${timestamp}`,
    grievanceId: null,
    recipientEmail: normalizedEmail,
    recipientRole: 'officer',
    eventType: updated ? 'department_updated' : 'department_assigned',
    subject,
    html,
    text,
  })
}

/**
 * Evaluate one unresolved grievance for officer SLA alerts during a sweep:
 * - Acceptance pending (still `open` after SMTP_ACCEPTANCE_PENDING_MINUTES)
 * - Deadline reminder (real `dueAt` approaching with exact remaining time)
 * - SLA overdue (real `dueAt` already passed)
 *
 * Returns an array of send results. Never invents deadlines.
 */
export async function emailOfficersDeadlineAlerts(grievance, { nowMs = Date.now() } = {}) {
  if (!isEmailActive() || !grievance?.id) return []
  if (grievance.status === 'resolved') return []

  const deptId = getGrievanceDepartmentId(grievance.id)
  if (!deptId) return []

  const officers = listOfficersByDepartment(deptId)
  if (officers.length === 0) return []

  const location = officerSafeLocation(grievance)
  const results = []

  // 1. Acceptance pending (still open past threshold since creation)
  if (grievance.status === 'open') {
    const createdMs = Date.parse(grievance.createdAt ?? '')
    const pendingThresholdMs = config.smtp.acceptancePendingMinutes * 60_000
    if (Number.isFinite(createdMs) && nowMs - createdMs >= pendingThresholdMs) {
      const { subject, html, text } = officerAcceptancePendingEmail({
        grievanceId: grievance.id,
        title: grievance.title,
        category: grievance.category,
        department: grievance.department,
        priority: grievance.priority,
        dueAt: grievance.dueAt,
        location,
        nowMs,
      })

      for (const officer of officers) {
        const email = String(officer.email ?? '').trim().toLowerCase()
        if (!email) continue
        results.push(
          await sendEmailOnce({
            eventKey: `officer:acceptance_pending:${grievance.id}:${deptId}:${email}`,
            grievanceId: grievance.id,
            recipientEmail: email,
            recipientRole: 'officer',
            eventType: 'acceptance_pending',
            subject,
            html,
            text,
          }),
        )
      }
    }
  }

  // 2. Real SLA deadline alerts (reminder OR overdue) — skip if dueAt is missing/invalid.
  const remaining = formatRemainingTime(grievance.dueAt, nowMs)
  if (!remaining) return results

  if (remaining.overdue) {
    const { subject, html, text } = officerSlaOverdueEmail({
      grievanceId: grievance.id,
      title: grievance.title,
      category: grievance.category,
      department: grievance.department,
      priority: grievance.priority,
      dueAt: remaining.dueAt,
      overdueLabel: remaining.label,
      location,
    })

    for (const officer of officers) {
      const email = String(officer.email ?? '').trim().toLowerCase()
      if (!email) continue
      results.push(
        await sendEmailOnce({
          eventKey: `officer:overdue:${grievance.id}:${remaining.dueAt}:${email}`,
          grievanceId: grievance.id,
          recipientEmail: email,
          recipientRole: 'officer',
          eventType: 'sla_overdue',
          subject,
          html,
          text,
        }),
      )
    }
    return results
  }

  // Approaching deadline: within configured SMTP_REMINDER_HOURS OR final 25% of SLA window.
  const configuredWindowMs = config.smtp.reminderHours * 3_600_000
  const createdMs = Date.parse(grievance.createdAt ?? '')
  const dueMs = Date.parse(remaining.dueAt)
  const totalWindowMs =
    Number.isFinite(createdMs) && Number.isFinite(dueMs) && dueMs > createdMs
      ? dueMs - createdMs
      : 0
  const reminderWindowMs =
    totalWindowMs > 0
      ? Math.min(configuredWindowMs, Math.max(totalWindowMs * 0.25, 3_600_000))
      : configuredWindowMs

  if (remaining.remainingMs <= reminderWindowMs) {
    const { subject, html, text } = officerDeadlineReminderEmail({
      grievanceId: grievance.id,
      title: grievance.title,
      category: grievance.category,
      department: grievance.department,
      priority: grievance.priority,
      dueAt: remaining.dueAt,
      remainingLabel: remaining.label,
      location,
    })

    for (const officer of officers) {
      const email = String(officer.email ?? '').trim().toLowerCase()
      if (!email) continue
      results.push(
        await sendEmailOnce({
          eventKey: `officer:reminder:${grievance.id}:${remaining.dueAt}:${email}`,
          grievanceId: grievance.id,
          recipientEmail: email,
          recipientRole: 'officer',
          eventType: 'deadline_reminder',
          subject,
          html,
          text,
        }),
      )
    }
  }

  return results
}

export { dispatchEmailInBackground }
