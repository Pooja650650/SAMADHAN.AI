import { Router } from 'express'
import { ROLES } from '../auth.js'
import { HttpError } from '../errors.js'
import {
  assessCaseBreachRisk,
  assessDepartmentDelay,
  rankBottlenecks,
} from '../policy/riskModel.js'
import { departmentRiskStats, isHistoryAvailable, listOpenCasesForRisk } from '../repository.js'

// ---------------------------------------------------------------------------
// Supervisor insights (M3-T2).
//
// WHAT THE PROBLEM STATEMENT ASKS FOR, AND WHAT THIS ANSWERS. The brief wants
// the system to be proactive: to analyse historical resolution durations
// against configured SLAs, name the tickets at risk of breaching, and surface
// bottlenecks to department supervisors. These two endpoints are that, read
// from the official Mock Grievance History.
//
// IT IS ARITHMETIC, AND IT SAYS SO. Nothing here is a prediction. Every entry
// carries the evidence that produced it - the sample size, the median, the
// SLA - so a supervisor can disagree with a level and see why it was given.
// policy/riskModel.js refuses to answer at all below a sample floor, and that
// refusal is reported as INSUFFICIENT_DATA rather than being hidden or turned
// into a reassuring LOW.
//
// MOUNTED FOR admin AND officer, then separated per route, as the duplicate
// and proposal queues already are: an admin sees every department, an officer
// sees their own. A citizen cannot reach this router at all - departmental
// performance is not citizen-facing, and an at-risk list is a view of other
// people's open cases.
//
// NO COMPLAINT TEXT LEAVES HERE. The at-risk projection carries the reference
// number, the title, the department and the risk evidence. Not the
// description, not the citizen, not their contact details or location.
// ---------------------------------------------------------------------------

export const insightsRouter = Router()

function isAdmin(req) {
  return req.user?.role === ROLES.ADMIN
}

/** Officers see their own department; an admin sees everything. */
function scopeFor(req) {
  if (isAdmin(req)) return null
  const own = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  if (own === '') throw new HttpError(403, 'Your account is not assigned to a department.')
  return own
}

/**
 * Department bottlenecks, worst first.
 *
 * GET /api/insights/departments
 */
insightsRouter.get('/departments', (req, res) => {
  const scope = scopeFor(req)

  if (!isHistoryAvailable()) {
    // HONEST EMPTINESS. The official history is loaded by an explicit
    // operator step; without it there is nothing to analyse, and an empty
    // ranking would read as "no department has a problem".
    return res.json({
      data: { ranked: [], unknown: [] },
      meta: { historyLoaded: false, scope: scope ?? 'all', count: 0 },
    })
  }

  const stats = departmentRiskStats().filter(
    (entry) => scope === null || entry.departmentId === scope,
  )
  const { ranked, unknown } = rankBottlenecks(stats.map(assessDepartmentDelay))

  res.json({
    data: { ranked, unknown },
    meta: {
      historyLoaded: true,
      scope: scope ?? 'all',
      count: ranked.length + unknown.length,
      // Stated so a reader knows why a department is in `unknown` rather than
      // assuming the analysis failed.
      minSample: ranked[0]?.minSample ?? unknown[0]?.minSample ?? null,
    },
  })
})

/**
 * Open cases likely to miss their deadline, most serious first.
 *
 * GET /api/insights/at-risk
 *
 * "Likely" here means: this case's own clock is running, AND the department
 * that owns it has historically not finished cases like it inside the window.
 * A case that is already overdue is included and reported as such - it is a
 * fact rather than a forecast, and a supervisor needs both in one list.
 */
insightsRouter.get('/at-risk', (req, res) => {
  const scope = scopeFor(req)
  const now = Date.now()

  const byDepartment = new Map()
  if (isHistoryAvailable()) {
    for (const entry of departmentRiskStats()) {
      byDepartment.set(entry.departmentId, assessDepartmentDelay(entry))
    }
  }

  // Scoped in SQL, not after the fact: an officer's query never reads another
  // department's rows at all.
  const open = listOpenCasesForRisk(scope)

  const assessed = []
  for (const grievance of open) {
    const departmentId = grievance.departmentId ?? null
    const department = byDepartment.get(departmentId) ?? { departmentId, level: 'INSUFFICIENT_DATA' }
    const risk = assessCaseBreachRisk(grievance, department, { now })
    if (risk.level !== 'HIGH' && risk.level !== 'ELEVATED') continue

    assessed.push({
      id: grievance.id,
      title: grievance.title,
      department: grievance.department,
      departmentId,
      priority: grievance.priority,
      status: grievance.status,
      createdAt: grievance.createdAt,
      dueAt: grievance.dueAt,
      risk,
    })
  }

  const severity = { HIGH: 2, ELEVATED: 1 }
  assessed.sort(
    (a, b) =>
      (severity[b.risk.level] ?? 0) - (severity[a.risk.level] ?? 0) ||
      (b.risk.elapsedFraction ?? 0) - (a.risk.elapsedFraction ?? 0),
  )

  res.json({
    data: assessed,
    meta: {
      historyLoaded: isHistoryAvailable(),
      scope: scope ?? 'all',
      count: assessed.length,
      openConsidered: open.length,
    },
  })
})
