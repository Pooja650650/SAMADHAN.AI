// Citizen-safe projections. Internal AI notes, officer assignments, confidence
// scores and internal notes never leave the server through the /api/my routes.

function isPublicTimelineEvent(event) {
  if (!event) return false
  if (event.type === 'citizen') return true
  if (event.actor === 'Citizen') return true
  if (event.actor === 'Officer' && /^Status changed/i.test(event.action)) return true
  return false
}

export function toCitizenTimeline(timeline = []) {
  return timeline.filter(isPublicTimelineEvent).map((event) => ({
    at: event.at,
    actor: event.actor,
    action: event.action,
    note: event.note ?? null,
    type: event.type,
  }))
}

export function toCitizenGrievance(grievance) {
  if (!grievance) return null
  const timeline = toCitizenTimeline(grievance.timeline)

  const officerUpdates = timeline.filter(
    (event) => event.actor === 'Officer' && event.note,
  )
  const latestUpdate = officerUpdates[officerUpdates.length - 1] ?? null
  const resolvedEvent =
    [...timeline]
      .reverse()
      .find((event) => /^Status changed to Resolved/i.test(event.action)) ?? null

  return {
    id: grievance.id,
    title: grievance.title,
    description: grievance.description,
    category: grievance.category,
    department: grievance.department,
    status: grievance.status,
    priority: grievance.priority,
    channel: grievance.channel,
    createdAt: grievance.createdAt,
    updatedAt: grievance.updatedAt,
    dueAt: grievance.dueAt,
    // Derived indicator only. The citizen already receives an escalation
    // notification, so the dashboard must agree with it. No policy field,
    // category id or SLA internal is exposed here.
    escalated: grievance.escalated === true,
    escalatedAt: grievance.escalatedAt ?? null,
    adminResponse: latestUpdate?.note ?? null,
    resolutionDetails:
      grievance.status === 'resolved' ? resolvedEvent?.note ?? latestUpdate?.note ?? null : null,
    timeline,
  }
}

export function toCitizenSummary(grievance) {
  return {
    id: grievance.id,
    title: grievance.title,
    category: grievance.category,
    department: grievance.department,
    status: grievance.status,
    priority: grievance.priority,
    createdAt: grievance.createdAt,
    updatedAt: grievance.updatedAt,
    escalated: grievance.escalated === true,
  }
}

export function ticketFromText(text) {
  const match = String(text ?? '').match(/GRV-\d{4}-\d+/i)
  return match ? match[0].toUpperCase() : null
}
