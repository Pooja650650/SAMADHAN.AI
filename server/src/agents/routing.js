import { OFFICERS_BY_DEPARTMENT } from '../constants.js'

// Assigns the least-loaded officer in the responsible department. The workload
// map is optional so the function also works in isolation (and in tests).

// Own-property lookup only. A plain OFFICERS_BY_DEPARTMENT[department] read
// also reaches INHERITED members of Object.prototype, so a department of
// 'constructor' or '__proto__' returned a FUNCTION rather than an officer
// pool. That value is truthy and has a `length`, so it passed the guard below
// and then threw `TypeError: pool.reduce is not a function` - a 500 instead of
// the intended Duty Officer fallback. Verified before the fix.
//
// No request can currently supply a department: both intake payloads whitelist
// their fields and no route writes one, so this was unreachable in practice.
// It is hardened anyway, for the same reason the identical read was hardened
// in triage.js, llm.js, chat.js, resolution.js and repository.js - an
// allowlist that answers for keys nobody added is not an allowlist.
//
// Array.isArray, not truthiness: it is the check that actually describes what
// the code needs next. The fallback is unchanged.
export function chooseOfficer(department, workload = {}) {
  const pool = Object.hasOwn(OFFICERS_BY_DEPARTMENT, department)
    ? OFFICERS_BY_DEPARTMENT[department]
    : undefined
  if (!Array.isArray(pool) || pool.length === 0) return 'Duty Officer'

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
