import { Router } from 'express'
import { slaState } from '../agents/escalation.js'
import { PRIORITY_VALUES, STATUS_VALUES } from '../constants.js'
import { countOfficerApprovedResolutions, listGrievances } from '../repository.js'

export const analyticsRouter = Router()

function countBy(grievances, key, values) {
  return Object.fromEntries(
    values.map((value) => [value, grievances.filter((item) => item[key] === value).length]),
  )
}

// Live aggregates computed from the database. The frontend keeps richer
// historical charts as demo data, but these numbers always reflect real cases.
analyticsRouter.get('/summary', (req, res) => {
  const grievances = listGrievances()
  const resolved = grievances.filter((item) => item.status === 'resolved')
  const active = grievances.filter((item) => item.status !== 'resolved')

  const resolutionHours = resolved.map(
    (item) =>
      (new Date(item.updatedAt).getTime() - new Date(item.createdAt).getTime()) / 3_600_000,
  )
  const avgResolutionHours = resolutionHours.length
    ? Math.round((resolutionHours.reduce((sum, value) => sum + value, 0) / resolutionHours.length) * 10) / 10
    : 0

  // COUNTED FROM THE APPROVAL, NOT FROM WHO THE CASE WAS ROUTED TO.
  //
  // This read `item.assignedAgent === 'Resolution Agent'` and the dashboard
  // labelled the result "each one approved by an officer". assignedAgent is
  // set at intake and records routing, not a decision - so on a database where
  // no officer had approved anything the admin screen still reported three
  // cases closed that way. The claim was not supported by the data behind it.
  //
  // The repository now counts the officer approval events themselves.
  const autoResolved = countOfficerApprovedResolutions()

  // AVERAGED OVER THE CASES THAT ACTUALLY HAVE A CONFIDENCE, AND NO OTHERS.
  //
  // This used to read `sum + (item.aiConfidence ?? 0)` over EVERY grievance,
  // which counted "nothing measured how sure the system was" as "the system
  // was 0% sure" and divided by the full population. Now that the rule engine
  // reports no confidence rather than a fabricated one, that would have shown
  // an admin a collapsing average and invited exactly the wrong conclusion.
  //
  // A case with no confidence is not a low-confidence case. It is excluded,
  // and when none of them has one the answer is null - "not available" - never
  // a zero that reads like a measurement.
  const confidences = grievances
    .map((item) => item.aiConfidence)
    .filter((value) => typeof value === 'number' && Number.isFinite(value))

  res.json({
    data: {
      total: grievances.length,
      active: active.length,
      resolved: resolved.length,
      overdue: active.filter((item) => slaState(item).overdue).length,
      // Derived, not status-based: the sweep no longer overwrites status, so
      // counting 'escalated' statuses would silently report zero.
      escalated: grievances.filter((item) => item.escalated).length,
      autoResolved,
      avgResolutionHours,
      avgAiConfidence: confidences.length
        ? Math.round(confidences.reduce((sum, value) => sum + value, 0) / confidences.length)
        : null,
      byStatus: countBy(grievances, 'status', STATUS_VALUES),
      byPriority: countBy(grievances, 'priority', PRIORITY_VALUES),
    },
  })
})
