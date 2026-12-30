import { Router } from 'express'
import { ROLES } from '../auth.js'
import { HttpError } from '../errors.js'
import { resolveTaluka } from '../policy/locationResolver.js'
import {
  assessCaseBreachRisk,
  assessDepartmentDelay,
  assessRecurrence,
  rankBottlenecks,
} from '../policy/riskModel.js'
import {
  PATTERN_KINDS,
  RECURRING_EPISODES,
  assessRecurrencePattern,
} from '../policy/recurrencePattern.js'
import {
  departmentRiskStats,
  historyRecurrence,
  historyRecurrenceRows,
  isHistoryAvailable,
  knownTalukaNames,
  listOpenCasesForRisk,
} from '../repository.js'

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

// ---------------------------------------------------------------------------
// GET /api/insights/hotspots - IS THIS ONE PROBLEM, OR A PROBLEM COMING BACK?
// (extension 06)
//
// WHAT THE EXISTING at-risk ROUTE ALREADY DOES, AND WHERE IT STOPS. It carries
// a `recurrence` block per case, from policy/riskModel.js:assessRecurrence,
// which counts how many complaints of this kind came from this place. That
// count is honest but it counts REPORTS, and the brief's demo check turns on
// the difference between reports and incidents:
//
//   one burst pipe noticed by five neighbours in a week  -> 5 reports
//   five separate leaks over two years in one locality   -> 5 reports
//
// This route answers the sharper question, from the resolution dates the
// history already carries: how many times did the problem COME BACK after
// somebody fixed it? Only that pattern is reported as recurring, and only
// that pattern proposes anything.
//
// IT PROPOSES, IT DOES NOT ACT. A recurring pattern returns a
// PREVENTIVE_INSPECTION proposal carrying requiresOfficerReview: true. No
// task is created, no case is reopened, no department is notified. The brief
// asks to "propose a preventive inspection for officer review" and that is
// exactly as far as this goes.
//
// SCOPED LIKE ITS NEIGHBOURS. An officer sees their own department, an admin
// sees any. A citizen cannot reach this router at all - a map of which
// localities keep failing is not citizen-facing.
//
// NO COMPLAINT TEXT, AND NO CITIZEN. Case ids, dates and a locality name.
// data/riskStats.js:recurrenceEpisodeRows selects four columns and three of
// them are dates, so there is nothing here to strip.
// ---------------------------------------------------------------------------
insightsRouter.get('/hotspots', (req, res) => {
  const scope = scopeFor(req)
  const now = Date.now()

  if (!isHistoryAvailable()) {
    // HONEST EMPTINESS, the same shape /departments uses. Without the
    // official history there is nothing to reason from, and an empty list
    // with no explanation would read as "no hotspots", which is a claim
    // nobody has earned.
    res.json({
      data: [],
      meta: {
        historyAvailable: false,
        note: 'The official grievance history is not loaded, so no recurrence pattern can be assessed.',
      },
    })
    return
  }

  const windowDays = toWindowDays(req.query.windowDays)
  const talukas = knownTalukaNames()

  // THE OPEN CASES THIS CALLER MAY SEE are the starting points. A hotspot is
  // reported only where there is a live case to act on - a locality whose
  // last incident was closed two years ago needs no inspection today.
  const seen = new Set()
  const hotspots = []

  for (const grievance of listOpenCasesForRisk(scope)) {
    const categoryId = grievance.categoryId ?? null
    const place = resolveTaluka(grievance.location ?? '', talukas)
    const locationKey = place.taluka === null ? null : place.taluka.toLowerCase()
    if (categoryId === null || locationKey === null) continue

    // One answer per place-and-category, however many open cases point at it.
    const key = `${categoryId}::${locationKey}`
    if (seen.has(key)) continue
    seen.add(key)

    const history = historyRecurrenceRows({
      categoryId,
      locationKey,
      windowDays,
      now,
      // The case in hand is not evidence that it keeps happening.
      excludeGrievanceId: grievance.id,
    })

    const pattern = assessRecurrencePattern({
      rows: history.rows,
      categoryId,
      locationKey,
      windowDays: history.windowDays,
    })

    // Only patterns worth an officer's attention. SINGLE_INCIDENT is the
    // common case and is deliberately not listed: it is the answer "several
    // people reported one thing", which needs no action.
    if (pattern.kind !== PATTERN_KINDS.RECURRING) continue

    hotspots.push({
      categoryId,
      // No `category` name: listOpenCasesForRisk selects category_id and not
      // the display name, and inventing a field that would always read
      // undefined is worse than leaving the caller to resolve the id.
      departmentId: grievance.departmentId ?? null,
      department: grievance.department,
      location: place.taluka,
      matchedOn: place.matchedOn,
      openCaseId: grievance.id,
      windowDays: history.windowDays,
      since: history.since,
      kind: pattern.kind,
      reason: pattern.reason,
      reports: pattern.reports,
      episodes: pattern.episodes,
      episodeDetail: pattern.episodeDetail,
      grievanceIds: pattern.grievanceIds,
      proposal: pattern.proposal,
      uncertainty: pattern.uncertainty,
    })
  }

  // Worst first: more returns of the same problem is the stronger signal.
  hotspots.sort((a, b) => b.episodes - a.episodes || b.reports - a.reports)

  res.json({
    data: hotspots,
    meta: {
      historyAvailable: true,
      scope,
      windowDays,
      count: hotspots.length,
      recurringAt: RECURRING_EPISODES,
      note:
        'An episode is one incident, however many people reported it. A new episode begins when a ' +
        'problem returns after an earlier one was resolved. These are records, not a diagnosed cause.',
    },
  })
})

/** How far back to look. Clamped; a caller cannot ask for an unbounded scan. */
function toWindowDays(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10)
  if (!Number.isFinite(parsed)) return DEFAULT_HOTSPOT_WINDOW_DAYS
  return Math.min(1095, Math.max(30, parsed))
}

/**
 * Two years, not the ninety days the at-risk clock uses.
 *
 * A recurring problem is defined by repairs that did not hold, and a pipe
 * that fails twice a year produces nothing visible inside a quarter. The
 * shorter window is right for "is this case about to breach"; it is the wrong
 * instrument for "does this street keep failing".
 */
const DEFAULT_HOTSPOT_WINDOW_DAYS = 730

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

  // The official place vocabulary, read once. A live complaint carries free
  // text where the history carries a taluka; policy/locationResolver.js is
  // the only thing that bridges them, and it matches rather than guesses.
  const talukas = isHistoryAvailable() ? knownTalukaNames() : []

  const assessed = []
  for (const grievance of open) {
    const departmentId = grievance.departmentId ?? null
    const department = byDepartment.get(departmentId) ?? { departmentId, level: 'INSUFFICIENT_DATA' }
    const risk = assessCaseBreachRisk(grievance, department, { now })

    // RECURRENCE IS ASKED FOR EVERY CASE, NOT ONLY THE AT-RISK ONES, because a
    // chronic local pattern is a reason to list a case that its own clock has
    // not yet made urgent. The brief names breach AND recurrence as separate
    // grounds, and treating recurrence as a tie-breaker would lose the second.
    const place = resolveTaluka(grievance.location ?? '', talukas)
    const recurrence = assessRecurrence(
      historyRecurrence({
        categoryId: grievance.categoryId,
        // null when the text names no official place, or names two. That is
        // reported as INSUFFICIENT_DATA, never as "no repeats".
        locationKey: place.taluka === null ? null : place.taluka.toLowerCase(),
        windowDays: 90,
        now,
      }),
    )

    const serious = (level) => level === 'HIGH' || level === 'ELEVATED'
    if (!serious(risk.level) && !serious(recurrence.level)) continue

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
      // The OFFICIAL name that was matched, never the citizen's own words -
      // "MG Road, Ward 7" is their address, "Nanded" is a district.
      recurrence: { ...recurrence, matchedOn: place.matchedOn },
    })
  }

  // Worst of the two grounds first, then by how much of the case's own window
  // has gone. A case listed only for recurrence still ranks by its clock.
  const severity = { HIGH: 2, ELEVATED: 1 }
  const worst = (row) =>
    Math.max(severity[row.risk.level] ?? 0, severity[row.recurrence.level] ?? 0)
  assessed.sort(
    (a, b) => worst(b) - worst(a) || (b.risk.elapsedFraction ?? 0) - (a.risk.elapsedFraction ?? 0),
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
