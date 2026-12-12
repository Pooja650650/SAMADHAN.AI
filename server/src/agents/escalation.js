// Watches SLA clocks. The monitor runs on a timer and the intake pipeline also
// checks each new case immediately, so a critical issue is escalated at once.

export function slaState(grievance, now = Date.now()) {
  const due = new Date(grievance.dueAt).getTime()
  const createdAt = new Date(grievance.createdAt).getTime()
  const totalMs = Math.max(1, due - createdAt)
  const remainingMs = due - now
  const usedPercent = Math.min(100, Math.max(0, ((now - createdAt) / totalMs) * 100))

  return {
    overdue: remainingMs < 0,
    remainingMs,
    remainingHours: Math.round((remainingMs / 3_600_000) * 10) / 10,
    usedPercent: Math.round(usedPercent),
  }
}

export function needsEscalation(grievance, now = Date.now()) {
  if (grievance.status === 'resolved' || grievance.status === 'escalated') return false

  const state = slaState(grievance, now)
  if (state.overdue) return true

  // High-risk cases are escalated slightly before the clock runs out so a
  // human can step in while there is still time to act.
  return state.usedPercent >= 80 && ['critical', 'high'].includes(grievance.priority)
}

export function buildEscalationEvent(grievance, now = Date.now()) {
  const state = slaState(grievance, now)
  const reason = state.overdue
    ? `SLA exceeded by ${Math.abs(state.remainingHours)} hours.`
    : `${state.usedPercent}% of the SLA window is used and this is a ${grievance.priority} priority case.`

  return {
    at: new Date(now).toISOString(),
    actor: 'Escalation Agent',
    action: 'Escalated to ward officer',
    note: `${reason} Human review requested for ${grievance.id}.`,
    type: 'ai',
  }
}
