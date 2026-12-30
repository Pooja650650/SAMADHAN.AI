import { sendEmailOnce } from './service.js'

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function layout({ heading, intro, details }) {
  const safeHeading = escapeHtml(heading)
  const safeIntro = escapeHtml(intro)
  const safeDetails = escapeHtml(details)
  return `
    <div style="font-family:Arial,sans-serif;max-width:620px;color:#1f2937">
      <h2 style="color:#173b63">${safeHeading}</h2>
      <p>${safeIntro}</p>
      <p style="background:#f3f6fa;padding:12px;border-radius:8px">${safeDetails}</p>
      <p style="color:#64748b;font-size:13px">SAMADHAN.AI Grievance Redressal Portal</p>
    </div>`
}

function fire(event) {
  void sendEmailOnce(event).then((result) => {
    if (result.sent) console.log(`[email] sent ${event.eventKey}`)
    else if (result.failed) console.warn(`[email] failed ${event.eventKey}: ${result.errorCode}`)
  })
}

export function emailComplaintSubmitted({ grievance, recipientEmail }) {
  const subject = `Complaint registered: ${grievance.id}`
  fire({
    eventKey: `submitted:${grievance.id}`,
    recipientEmail,
    subject,
    html: layout({
      heading: 'Complaint registered',
      intro: `Your complaint ${grievance.id} has been registered.`,
      details: `Department: ${grievance.department ?? 'Pending routing'}\nDeadline: ${grievance.dueAt ?? 'Not available'}`,
    }),
    text: `Complaint registered\n${grievance.id}\nDepartment: ${grievance.department ?? 'Pending routing'}\nDeadline: ${grievance.dueAt ?? 'Not available'}`,
  })
}

export function emailComplaintAssigned({ grievance, officerEmail, officerId }) {
  const subject = `Complaint assigned: ${grievance.id}`
  fire({
    eventKey: `assigned:${grievance.id}:${officerId ?? officerEmail}`,
    recipientEmail: officerEmail,
    subject,
    html: layout({
      heading: 'Complaint assigned to your department',
      intro: `${grievance.id} has been assigned to your department.`,
      details: `Category: ${grievance.category ?? 'Not available'}\nPriority: ${grievance.priority ?? 'Not available'}\nDue: ${grievance.dueAt ?? 'Not available'}`,
    }),
    text: `Complaint assigned\n${grievance.id}\nCategory: ${grievance.category ?? 'Not available'}\nPriority: ${grievance.priority ?? 'Not available'}\nDue: ${grievance.dueAt ?? 'Not available'}`,
  })
}

export function emailComplaintAccepted({
  grievance,
  recipientEmail,
  officerName = 'The department officer',
  departmentName = grievance.department ?? 'Your department',
}) {
  const subject = `Complaint accepted: ${grievance.id}`
  fire({
    eventKey: `accepted:${grievance.id}:${grievance.updatedAt ?? ''}`,
    recipientEmail,
    subject,
    html: layout({
      heading: 'Complaint accepted',
      intro: `Your complaint ${grievance.id} has been accepted by ${departmentName}.`,
      details: `Officer: ${officerName}\nDepartment: ${departmentName}\nExpected resolution deadline: ${grievance.dueAt ?? 'Not available'}`,
    }),
    text: `Complaint accepted\n${grievance.id}\nOfficer: ${officerName}\nDepartment: ${departmentName}\nExpected resolution deadline: ${grievance.dueAt ?? 'Not available'}`,
  })
}

export function emailComplaintRejected({ grievance, recipientEmail, reason }) {
  const subject = `Complaint rejected: ${grievance.id}`
  fire({
    eventKey: `rejected:${grievance.id}:${grievance.updatedAt ?? ''}`,
    recipientEmail,
    subject,
    html: layout({
      heading: 'Complaint rejected',
      intro: `Your complaint ${grievance.id} was rejected by the assigned department.`,
      details: `Reason: ${reason}`,
    }),
    text: `Complaint rejected\n${grievance.id}\nReason: ${reason}`,
  })
}

export function emailComplaintProgress({ grievance, recipientEmail, status, note }) {
  const subject = `Complaint update: ${grievance.id}`
  fire({
    eventKey: `progress:${grievance.id}:${status}:${grievance.updatedAt ?? ''}`,
    recipientEmail,
    subject,
    html: layout({
      heading: 'Complaint progress update',
      intro: `Your complaint ${grievance.id} has been updated.`,
      details: `Status: ${status}\nUpdate: ${note || 'The department added a progress update.'}`,
    }),
    text: `Complaint update\n${grievance.id}\nStatus: ${status}\nUpdate: ${note || 'The department added a progress update.'}`,
  })
}

export function emailComplaintResolved({ grievance, recipientEmail }) {
  const subject = `Complaint resolved: ${grievance.id}`
  fire({
    eventKey: `resolved:${grievance.id}:${grievance.updatedAt ?? ''}`,
    recipientEmail,
    subject,
    html: layout({
      heading: 'Complaint resolved',
      intro: `Your complaint ${grievance.id} has been resolved.`,
      details: 'Please sign in to SAMADHAN.AI to view the department response and complaint timeline.',
    }),
    text: `Complaint resolved\n${grievance.id}\nSign in to SAMADHAN.AI to view the department response.`,
  })
}

export async function emailDueSoon({ grievance, officerEmail }) {
  const due = new Date(grievance.dueAt).toISOString()
  return sendEmailOnce({
    eventKey: `due-soon:${grievance.id}:${due}`,
    recipientEmail: officerEmail,
    subject: `Complaint due within 24 hours: ${grievance.id}`,
    html: layout({
      heading: 'Complaint due within 24 hours',
      intro: `${grievance.id} is due within 24 hours.`,
      details: `Due: ${due}\nDepartment: ${grievance.department ?? 'Not available'}\nPriority: ${grievance.priority ?? 'Not available'}`,
    }),
    text: `Complaint due within 24 hours\n${grievance.id}\nDue: ${due}\nDepartment: ${grievance.department ?? 'Not available'}\nPriority: ${grievance.priority ?? 'Not available'}`,
  })
}
