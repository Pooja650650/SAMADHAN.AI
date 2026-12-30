import { emailDueSoon } from './triggers.js'
import {
  findUserById,
  listOfficerIdsByDepartment,
  listOpenCasesForRisk,
} from '../repository.js'

export async function runDueSoonEmailSweep(now = new Date()) {
  const nowMs = now.getTime()
  const cutoffMs = nowMs + 24 * 60 * 60 * 1000
  const cases = listOpenCasesForRisk(null, 500)
  const jobs = []

  for (const grievance of cases) {
    const dueMs = new Date(grievance.dueAt).getTime()
    if (!Number.isFinite(dueMs) || dueMs <= nowMs || dueMs > cutoffMs) continue
    const officerIds = listOfficerIdsByDepartment(grievance.departmentId)
    for (const officerId of officerIds) {
      const officer = findUserById(officerId)
      if (officer?.email) {
        jobs.push(emailDueSoon({ grievance, officerEmail: officer.email }))
      }
    }
  }

  await Promise.all(jobs)
  return jobs.length
}
