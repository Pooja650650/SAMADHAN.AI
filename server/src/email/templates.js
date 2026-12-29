// ---------------------------------------------------------------------------
// Responsive HTML + plain-text email templates for SAMADHAN.AI.
//
// Privacy rules enforced here:
// - Every dynamic value interpolated into HTML passes through escapeHtml().
// - Officer templates NEVER accept or render citizen name, email, phone or
//   full complaint description. Incident location is optional and supplied
//   only for assessed, non-sensitive, non-identity-hiding cases.
// - Deadlines and remaining/overdue durations are computed ONLY from real
//   ISO timestamps (dueAt). When missing or invalid, nothing is invented.
// ---------------------------------------------------------------------------

/** Escape text for safe inclusion in HTML elements and attributes. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Format an ISO timestamp for readable emails, or return null if invalid.
 * Uses IST (Asia/Kolkata) since SAMADHAN is an Indian civic portal.
 */
export function formatTimestamp(isoString) {
  if (typeof isoString !== 'string' || !isoString.trim()) return null
  const ms = Date.parse(isoString)
  if (!Number.isFinite(ms)) return null
  try {
    return new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Kolkata',
    }).format(new Date(ms)) + ' IST'
  } catch {
    return new Date(ms).toISOString()
  }
}

function formatDurationMs(absMs) {
  const totalMinutes = Math.max(1, Math.round(absMs / 60_000))
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60

  const parts = []
  if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`)
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`)
  if (days === 0 && minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`)
  return parts.join(', ') || '1 minute'
}

/**
 * Compute exact remaining (or overdue) time from a real `dueAt` timestamp.
 * Returns null if `dueAt` is missing or invalid — never invents a deadline.
 *
 * @param {string|null|undefined} dueAt
 * @param {number} [nowMs]
 * @returns {null | { dueAt: string, formattedDueAt: string, remainingMs: number, overdue: boolean, label: string }}
 */
export function formatRemainingTime(dueAt, nowMs = Date.now()) {
  if (typeof dueAt !== 'string' || !dueAt.trim()) return null
  const dueMs = Date.parse(dueAt)
  if (!Number.isFinite(dueMs) || !Number.isFinite(nowMs)) return null

  const remainingMs = dueMs - nowMs
  const overdue = remainingMs <= 0
  const duration = formatDurationMs(Math.abs(remainingMs))
  const label = overdue ? `Overdue by ${duration}` : `${duration} remaining`

  return {
    dueAt,
    formattedDueAt: formatTimestamp(dueAt) ?? dueAt,
    remainingMs,
    overdue,
    label,
  }
}

function priorityLabel(priority) {
  const value = String(priority ?? '').trim().toLowerCase()
  if (value === 'critical') return 'Critical'
  if (value === 'high') return 'High'
  if (value === 'medium') return 'Medium'
  if (value === 'low') return 'Low'
  return 'Not set'
}

/**
 * Render a clean, mobile-friendly card email using inline CSS table layout
 * (supported reliably across Gmail, Outlook and Apple Mail).
 */
function renderEmailLayout({
  preheader,
  badgeText,
  badgeColor = '#1d4ed8',
  badgeBg = '#eff6ff',
  heading,
  greeting,
  intro,
  grievanceId,
  rows = [],
  callout,
  footerNote,
}) {
  const filteredRows = rows.filter((row) => row && row.value !== undefined && row.value !== null && String(row.value).trim() !== '')

  const rowsHtml = filteredRows
    .map(
      (row) => `
        <tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#475569;font-size:13px;font-weight:600;width:36%;vertical-align:top;">
            ${escapeHtml(row.label)}
          </td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:13px;vertical-align:top;word-break:break-word;">
            ${escapeHtml(row.value)}
          </td>
        </tr>`,
    )
    .join('')

  const ticketHtml = grievanceId
    ? `<div style="display:inline-block;margin-top:8px;padding:6px 12px;border-radius:8px;background:#f1f5f9;border:1px solid #cbd5e1;color:#0f172a;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;font-weight:700;">
         Complaint ID: ${escapeHtml(grievanceId)}
       </div>`
    : ''

  const calloutHtml = callout
    ? `<div style="margin-top:18px;padding:12px 14px;border-radius:8px;background:${callout.bg ?? '#f8fafc'};border-left:4px solid ${callout.border ?? '#2563eb'};color:${callout.color ?? '#1e293b'};font-size:13px;line-height:1.55;">
         ${callout.title ? `<div style="font-weight:700;margin-bottom:4px;">${escapeHtml(callout.title)}</div>` : ''}
         <div>${escapeHtml(callout.text)}</div>
       </div>`
    : ''

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(heading)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
    <span style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader || heading)}</span>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 2px 6px rgba(15,23,42,0.06);">
            <tr>
              <td style="background:#0f172a;padding:20px 24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td style="color:#ffffff;font-size:18px;font-weight:800;letter-spacing:0.2px;">
                      SAMADHAN.AI
                    </td>
                    <td align="right" style="color:#94a3b8;font-size:12px;">
                      Citizen Grievance Portal
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:24px;">
                ${badgeText ? `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:${badgeBg};color:${badgeColor};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;">${escapeHtml(badgeText)}</span>` : ''}
                <h1 style="margin:12px 0 6px;font-size:20px;line-height:1.3;color:#0f172a;">${escapeHtml(heading)}</h1>
                ${ticketHtml}
                ${greeting ? `<p style="margin:18px 0 8px;font-size:14px;line-height:1.5;color:#1e293b;">${escapeHtml(greeting)}</p>` : ''}
                <p style="margin:${greeting ? '0' : '16px'} 0 16px;font-size:14px;line-height:1.6;color:#334155;">${escapeHtml(intro)}</p>
                ${filteredRows.length > 0 ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;border-collapse:collapse;">${rowsHtml}</table>` : ''}
                ${calloutHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.5;">
                ${escapeHtml(footerNote || 'This is an automated notification from SAMADHAN.AI. Please do not reply directly to this email.')}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`

  const lines = [
    `SAMADHAN.AI — ${heading}`,
    grievanceId ? `Complaint ID: ${grievanceId}` : null,
    '',
    greeting || null,
    intro,
    '',
    ...filteredRows.map((row) => `${row.label}: ${row.value}`),
    callout ? `\n${callout.title ? `${callout.title}: ` : ''}${callout.text}` : null,
    '',
    footerNote || 'This is an automated notification from SAMADHAN.AI. Please do not reply directly to this email.',
  ].filter((line) => line !== null)

  return { html, text: lines.join('\n') }
}

// ---------------------------------------------------------------------------
// Citizen email templates
// ---------------------------------------------------------------------------

export function citizenSubmittedEmail({
  grievanceId,
  title,
  category,
  department,
  priority,
  dueAt,
  submittedAt,
}) {
  const formattedDue = formatTimestamp(dueAt)
  const formattedSubmitted = formatTimestamp(submittedAt)
  const subject = `[SAMADHAN.AI] Complaint Submitted — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Your complaint ${grievanceId} has been registered.`,
    badgeText: 'Submitted',
    badgeColor: '#1d4ed8',
    badgeBg: '#dbeafe',
    heading: 'Complaint Registered Successfully',
    intro:
      'Thank you for reaching out. Your grievance has been registered in SAMADHAN.AI and routed to the concerned department for review.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Category', value: category },
      { label: 'Department', value: department },
      { label: 'Priority', value: priorityLabel(priority) },
      { label: 'Submitted On', value: formattedSubmitted },
      { label: 'Target Resolution Date', value: formattedDue ?? 'Will be updated after assessment' },
    ],
    callout: {
      title: 'Track Your Complaint',
      text: `Please keep your Complaint ID (${grievanceId}) safe to check status updates in your Citizen Portal.`,
      bg: '#eff6ff',
      border: '#2563eb',
      color: '#1e3a8a',
    },
  })

  return { subject, html, text }
}

export function citizenAcceptedEmail({ grievanceId, title, department, dueAt, note }) {
  const formattedDue = formatTimestamp(dueAt)
  const subject = `[SAMADHAN.AI] Complaint Accepted & In Progress — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Your complaint ${grievanceId} is now being worked on.`,
    badgeText: 'Accepted',
    badgeColor: '#0369a1',
    badgeBg: '#e0f2fe',
    heading: 'Your Complaint Has Been Accepted',
    intro:
      'An officer from the assigned department has accepted your complaint and started working on it.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Current Status', value: 'In progress' },
      { label: 'Department', value: department },
      { label: 'Target Resolution Date', value: formattedDue ?? 'Not yet assigned' },
    ],
    callout: note
      ? {
          title: 'Department Update',
          text: note,
          bg: '#f0f9ff',
          border: '#0284c7',
          color: '#0c4a6e',
        }
      : undefined,
  })

  return { subject, html, text }
}

export function citizenPendingEmail({
  grievanceId,
  title,
  statusLabel = 'Open (Pending)',
  department,
  dueAt,
  note,
  reopened = false,
}) {
  const formattedDue = formatTimestamp(dueAt)
  const remaining = formatRemainingTime(dueAt)
  const subject = reopened
    ? `[SAMADHAN.AI] Complaint Reopened & Pending Review — ${grievanceId}`
    : `[SAMADHAN.AI] Complaint Status Pending — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Status update for complaint ${grievanceId}: ${statusLabel}.`,
    badgeText: reopened ? 'Reopened' : 'Pending',
    badgeColor: '#b45309',
    badgeBg: '#fef3c7',
    heading: reopened ? 'Complaint Reopened for Review' : 'Complaint Pending Action',
    intro: reopened
      ? 'Your complaint has been reopened and placed back in the departmental queue for review.'
      : 'Your complaint is currently pending action with the concerned department.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Current Status', value: statusLabel },
      { label: 'Department', value: department },
      { label: 'Deadline', value: formattedDue ?? 'Not yet assigned' },
      ...(remaining ? [{ label: 'Time Status', value: remaining.label }] : []),
    ],
    callout: note
      ? {
          title: reopened ? 'Reason for Reopening' : 'Latest Update',
          text: note,
          bg: '#fffbeb',
          border: '#d97706',
          color: '#78350f',
        }
      : undefined,
  })

  return { subject, html, text }
}

export function citizenResolvedEmail({ grievanceId, title, department, resolutionNote, resolvedAt }) {
  const formattedResolved = formatTimestamp(resolvedAt)
  const subject = `[SAMADHAN.AI] Complaint Resolved — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Your complaint ${grievanceId} has been resolved.`,
    badgeText: 'Resolved',
    badgeColor: '#15803d',
    badgeBg: '#dcfce7',
    heading: 'Your Complaint Has Been Resolved',
    intro:
      'The assigned department has marked your complaint as resolved. Please review the details below.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Current Status', value: 'Resolved' },
      { label: 'Department', value: department },
      { label: 'Resolved On', value: formattedResolved },
    ],
    callout: {
      title: 'Resolution Details',
      text: resolutionNote || 'Your complaint has been resolved by the responsible department.',
      bg: '#f0fdf4',
      border: '#16a34a',
      color: '#14532d',
    },
    footerNote:
      'If you are not satisfied with this resolution, you can reopen the complaint from your SAMADHAN.AI Citizen Portal.',
  })

  return { subject, html, text }
}

export function citizenRejectedEmail({
  grievanceId,
  title,
  department,
  reason,
  statusLabel = 'Open (Under Review)',
}) {
  const subject = `[SAMADHAN.AI] Update / Rejection Notice — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Update regarding complaint ${grievanceId}.`,
    badgeText: 'Rejected',
    badgeColor: '#b91c1c',
    badgeBg: '#fee2e2',
    heading: 'Proposed Resolution Was Rejected',
    intro:
      'A proposed resolution or closure request for your complaint was rejected during review. Please see the reason below.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Current Status', value: statusLabel },
      { label: 'Department', value: department },
    ],
    callout: {
      title: 'Reason',
      text:
        reason ||
        'The proposed resolution did not meet review requirements and has been sent back for further handling.',
      bg: '#fef2f2',
      border: '#dc2626',
      color: '#7f1d1d',
    },
    footerNote:
      'Your complaint remains visible in your Citizen Portal. This is an automated notification from SAMADHAN.AI.',
  })

  return { subject, html, text }
}

// ---------------------------------------------------------------------------
// Officer email templates (NO citizen PII or complaint description allowed)
// ---------------------------------------------------------------------------

export function officerAssignedEmail({
  grievanceId,
  title,
  category,
  department,
  priority,
  dueAt,
  location,
  reason,
}) {
  const formattedDue = formatTimestamp(dueAt)
  const subject = `[SAMADHAN.AI Officer] New Complaint Assigned — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Complaint ${grievanceId} has been assigned to your department.`,
    badgeText: 'Assigned',
    badgeColor: '#1d4ed8',
    badgeBg: '#dbeafe',
    heading: 'New Complaint Assigned to Your Department',
    intro:
      reason ||
      'A grievance has been routed to your department. Please sign in to the Officer Workspace to review and accept the case.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Category', value: category },
      { label: 'Department', value: department },
      { label: 'Priority', value: priorityLabel(priority) },
      { label: 'Incident Location', value: location },
      { label: 'SLA Deadline', value: formattedDue ?? 'Pending category SLA assessment' },
    ],
    callout: {
      title: 'Privacy Notice',
      text: 'Citizen personal contact details and full complaint narrative are intentionally omitted from email alerts. Use the Officer Workspace for authorised case handling.',
      bg: '#f8fafc',
      border: '#64748b',
      color: '#334155',
    },
  })

  return { subject, html, text }
}

export function officerAcceptancePendingEmail({
  grievanceId,
  title,
  category,
  department,
  priority,
  dueAt,
  location,
  nowMs,
}) {
  const remaining = formatRemainingTime(dueAt, nowMs)
  const subject = `[SAMADHAN.AI Officer] Acceptance Pending — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `Complaint ${grievanceId} is still awaiting acceptance.`,
    badgeText: 'Acceptance Pending',
    badgeColor: '#b45309',
    badgeBg: '#fef3c7',
    heading: 'Complaint Acceptance Pending',
    intro:
      'This complaint is assigned to your department and is still open without acceptance. Please review it in the Officer Workspace.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Category', value: category },
      { label: 'Department', value: department },
      { label: 'Priority', value: priorityLabel(priority) },
      { label: 'Incident Location', value: location },
      { label: 'SLA Deadline', value: remaining?.formattedDueAt ?? 'Not yet assigned' },
      ...(remaining ? [{ label: 'Time Remaining', value: remaining.label }] : []),
    ],
    callout: {
      title: 'Action Required',
      text: 'Please accept the case and move it to In Progress to avoid SLA delays.',
      bg: '#fffbeb',
      border: '#d97706',
      color: '#78350f',
    },
  })

  return { subject, html, text }
}

export function officerDeadlineReminderEmail({
  grievanceId,
  title,
  category,
  department,
  priority,
  dueAt,
  remainingLabel,
  location,
}) {
  const formattedDue = formatTimestamp(dueAt)
  const subject = `[SAMADHAN.AI Officer] Deadline Reminder (${remainingLabel}) — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `SLA deadline approaching for ${grievanceId}: ${remainingLabel}.`,
    badgeText: 'Deadline Reminder',
    badgeColor: '#c2410c',
    badgeBg: '#ffedd5',
    heading: 'SLA Deadline Approaching',
    intro:
      'An unresolved complaint assigned to your department is approaching its SLA resolution deadline.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Category', value: category },
      { label: 'Department', value: department },
      { label: 'Priority', value: priorityLabel(priority) },
      { label: 'Incident Location', value: location },
      { label: 'SLA Deadline', value: formattedDue },
      { label: 'Remaining Time', value: remainingLabel },
    ],
    callout: {
      title: 'Action Required',
      text: 'Please prioritise this case in the Officer Workspace to resolve it before the deadline.',
      bg: '#fff7ed',
      border: '#ea580c',
      color: '#7c2d12',
    },
  })

  return { subject, html, text }
}

export function officerSlaOverdueEmail({
  grievanceId,
  title,
  category,
  department,
  priority,
  dueAt,
  overdueLabel,
  location,
}) {
  const formattedDue = formatTimestamp(dueAt)
  const subject = `[SAMADHAN.AI Officer] SLA OVERDUE Alert — ${grievanceId}`

  const { html, text } = renderEmailLayout({
    preheader: `SLA overdue for ${grievanceId}: ${overdueLabel}.`,
    badgeText: 'SLA Overdue',
    badgeColor: '#b91c1c',
    badgeBg: '#fee2e2',
    heading: 'SLA Overdue Alert',
    intro:
      'This complaint has crossed its official SLA resolution deadline and remains unresolved. Immediate departmental attention is required.',
    grievanceId,
    rows: [
      { label: 'Title', value: title },
      { label: 'Category', value: category },
      { label: 'Department', value: department },
      { label: 'Priority', value: priorityLabel(priority) },
      { label: 'Incident Location', value: location },
      { label: 'SLA Deadline', value: formattedDue },
      { label: 'Overdue Status', value: overdueLabel },
    ],
    callout: {
      title: 'Urgent Escalation',
      text: 'Please review this case immediately and submit an appropriate resolution or status update.',
      bg: '#fef2f2',
      border: '#dc2626',
      color: '#7f1d1d',
    },
  })

  return { subject, html, text }
}

export function officerDepartmentAssignedEmail({ departmentName, departmentId, updated = false }) {
  const subject = updated
    ? `[SAMADHAN.AI Officer] Department Assignment Updated`
    : `[SAMADHAN.AI Officer] Department Assigned`

  const { html, text } = renderEmailLayout({
    preheader: `Your officer account is assigned to ${departmentName}.`,
    badgeText: updated ? 'Department Updated' : 'Welcome',
    badgeColor: '#1d4ed8',
    badgeBg: '#dbeafe',
    heading: updated ? 'Your Department Assignment Was Updated' : 'Officer Account Department Assigned',
    intro: updated
      ? 'An administrator has updated the department assigned to your SAMADHAN.AI officer account.'
      : 'An administrator has assigned your SAMADHAN.AI officer account to a department.',
    rows: [
      { label: 'Department', value: departmentName },
      { label: 'Department Code', value: departmentId },
    ],
    callout: {
      title: 'Next Step',
      text: 'Sign in to the Officer Workspace to view complaints routed to your department.',
      bg: '#eff6ff',
      border: '#2563eb',
      color: '#1e3a8a',
    },
  })

  return { subject, html, text }
}
