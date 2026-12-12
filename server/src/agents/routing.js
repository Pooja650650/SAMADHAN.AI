import { OFFICERS_BY_DEPARTMENT } from '../constants.js'

// Assigns the least-loaded officer in the responsible department. The workload
// map is optional so the function also works in isolation (and in tests).

export function chooseOfficer(department, workload = {}) {
  const pool = OFFICERS_BY_DEPARTMENT[department]
  if (!pool || pool.length === 0) return 'Duty Officer'

  return pool.reduce((best, officer) => {
    const current = workload[officer] ?? 0
    const bestCount = workload[best] ?? 0
    return current < bestCount ? officer : best
  }, pool[0])
}

export function routeGrievance(grievance, workload = {}) {
  const assignedTo = chooseOfficer(grievance.department, workload)

  return {
    assignedTo,
    assignedAgent: 'Routing Agent',
    event: {
      at: new Date().toISOString(),
      actor: 'Routing Agent',
      action: `Routed to ${grievance.department}`,
      note: `Assigned to ${assignedTo} based on department, ward, and current workload.`,
      type: 'ai',
    },
  }
}
