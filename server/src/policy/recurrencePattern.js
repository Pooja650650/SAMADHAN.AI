// ---------------------------------------------------------------------------
// IS THIS ONE PROBLEM REPORTED MANY TIMES, OR THE SAME PROBLEM COMING BACK?
// (extension 06)
//
// THE BRIEF: "Look for problems that return in the same area after earlier
// repairs. Separate repeated incidents over time from several reports of one
// incident. For example, repeated leaks and road repairs in one locality may
// point to a damaged pipe. Cite the relevant case IDs, dates and locations.
// Explain the uncertainty and propose a preventive inspection for officer
// review."
//
// WHAT WAS ALREADY HERE, AND WHY IT WAS NOT ENOUGH.
//
//   policy/riskModel.js:assessRecurrence already answers "how many complaints
//   of this kind came from this place recently?", and data/riskStats.js backs
//   it with a COUNT(*) over grievance_history. That count is honest about what
//   it is, but it is a count of REPORTS - and the brief's demo check turns
//   entirely on the difference between reports and incidents:
//
//     one burst pipe, noticed by five neighbours in one week  -> 5 reports
//     five separate leaks over two years in the same locality -> 5 reports
//
//   Both reach RECURRENCE_CHRONIC and both are reported HIGH. The first is one
//   incident with good civic engagement; the second is a damaged pipe nobody
//   has replaced. Treating them alike would send an inspector to a street
//   where the problem was fixed last Tuesday, and would say nothing about the
//   street that keeps failing.
//
// WHAT SEPARATES THEM, AND WHY IT IS A FACT RATHER THAN A GUESS.
//
//   grievance_history records resolution_date as well as submission_date. So
//   the dataset can answer a sharper question than "how many": DID THE PROBLEM
//   COME BACK AFTER SOMEBODY FIXED IT? A report filed while the previous one
//   was still open is, on the evidence, the same unresolved problem being
//   reported again. A report filed after the previous one was resolved is the
//   problem RETURNING - which is the brief's own phrase, "problems that return
//   in the same area after earlier repairs".
//
//   That is the whole model. Reports are grouped into EPISODES, and only
//   episodes count toward recurrence.
//
// THE QUIET SEPARATOR: A GAP WITH NO RESOLUTION DATE. Real datasets lose
// resolution dates. Two reports eight months apart with nothing recorded in
// between are not plausibly one continuous incident, so a long enough gap also
// opens a new episode. The threshold is stated, not hidden, and a caller can
// change it. Below it, with no resolution recorded, the reports stay in one
// episode - the conservative reading, because merging is reversible by a human
// looking at the cases and splitting is not.
//
// IT NEVER CLAIMS A CAUSE. "Repeated leaks may point to a damaged pipe" is the
// brief's example of a hypothesis, not a finding, and this module does not
// produce findings. It reports what the record shows - this many episodes,
// these case ids, these dates - and proposes an INSPECTION, which is the
// action that would establish a cause.
//
// Pure. No database, no clock of its own, no model, no network.
// ---------------------------------------------------------------------------

/** What the record shows about a place-and-category pattern. */
export const PATTERN_KINDS = Object.freeze({
  /** Dates or rows missing. The question could not be asked. */
  INSUFFICIENT_DATA: 'INSUFFICIENT_DATA',
  /** Nothing of this kind from this place in the window. */
  NO_HISTORY: 'NO_HISTORY',
  /** Reports that all belong to one unresolved incident. */
  SINGLE_INCIDENT: 'SINGLE_INCIDENT',
  /** Separate incidents, but too few to call a pattern. */
  ISOLATED_INCIDENTS: 'ISOLATED_INCIDENTS',
  /** The problem has come back after being resolved, repeatedly. */
  RECURRING: 'RECURRING',
})

/** Why a kind was reported. A closed vocabulary; these reach a trace. */
export const PATTERN_REASONS = Object.freeze({
  NO_DATES: 'NO_DATES',
  NO_ROWS: 'NO_ROWS',
  ALL_REPORTS_ONE_EPISODE: 'ALL_REPORTS_ONE_EPISODE',
  TOO_FEW_EPISODES: 'TOO_FEW_EPISODES',
  RETURNED_AFTER_REPAIR: 'RETURNED_AFTER_REPAIR',
})

/**
 * Episodes needed before the record is called a recurring problem.
 *
 * THREE, NOT TWO. Two incidents in one place can be coincidence - a locality
 * large enough to produce one pothole a year produces two in some years. The
 * same threshold policy/riskModel.js uses for RECURRENCE_ELEVATED, kept
 * deliberately equal: this module changes WHAT is counted, not how much of it
 * is considered a lot.
 */
export const RECURRING_EPISODES = 3

/**
 * How long a silence, with no resolution recorded, starts a new episode.
 *
 * Thirty days. Short enough that two reports seasons apart are never called
 * one incident; long enough that a backlog of a few weeks on a single open
 * complaint does not fragment into several.
 */
export const EPISODE_GAP_DAYS = 30

const MS_PER_DAY = 86_400_000

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Strict instant reading. Anything Date.parse rejects becomes null. */
function instant(value) {
  if (value === undefined || value === null || value === '') return null
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * One history row, reduced to the four facts this module reasons about.
 *
 * NO COMPLAINT TEXT. The caller hands over whole rows; everything but the id,
 * the two dates and the place is dropped here, so citizen prose cannot reach
 * a trace, a proposal or an officer's screen through this path.
 */
function readReport(row) {
  if (!isPlainObject(row)) return null
  const submittedAt = instant(row.submissionDate ?? row.submission_date)
  if (submittedAt === null) return null // a report with no date cannot be placed
  return {
    grievanceId:
      typeof row.grievanceId === 'string'
        ? row.grievanceId
        : typeof row.grievance_id === 'string'
          ? row.grievance_id
          : null,
    submittedAt,
    resolvedAt: instant(row.resolutionDate ?? row.resolution_date),
    locationKey:
      typeof row.locationKey === 'string'
        ? row.locationKey
        : typeof row.location_key === 'string'
          ? row.location_key
          : null,
  }
}

/**
 * Group reports into episodes, oldest first.
 *
 * A report opens a NEW episode when either:
 *
 *   the running episode has a resolution date and this report came after it -
 *   the problem was fixed and is back, which is the brief's "returns after
 *   earlier repairs"; or
 *
 *   nothing was ever resolved and the silence since the last report exceeds
 *   the gap - two reports that far apart are not one continuous incident.
 *
 * Otherwise it joins the running episode: the same problem, reported again.
 *
 * AN EPISODE'S RESOLUTION IS ITS LATEST, not its first. A case reopened and
 * resolved twice is still resolved at the later date, and using the earlier
 * one would split one episode in two.
 */
export function groupEpisodes(rows, options = {}) {
  const gapDays = Number.isInteger(options.gapDays) && options.gapDays > 0
    ? options.gapDays
    : EPISODE_GAP_DAYS
  const gapMs = gapDays * MS_PER_DAY

  const reports = (Array.isArray(rows) ? rows : [])
    .map(readReport)
    .filter((report) => report !== null)
    .sort((a, b) => a.submittedAt - b.submittedAt)

  const episodes = []
  for (const report of reports) {
    const running = episodes[episodes.length - 1]

    let opensNew = running === undefined
    if (running !== undefined) {
      if (running.resolvedAt !== null && report.submittedAt > running.resolvedAt) {
        opensNew = true // fixed, and back again
      } else if (running.resolvedAt === null && report.submittedAt - running.lastReportAt > gapMs) {
        opensNew = true // a long silence with nothing recorded in between
      }
    }

    if (opensNew) {
      episodes.push({
        grievanceIds: [report.grievanceId].filter((id) => id !== null),
        reports: 1,
        firstReportAt: report.submittedAt,
        lastReportAt: report.submittedAt,
        resolvedAt: report.resolvedAt,
      })
      continue
    }

    if (report.grievanceId !== null) running.grievanceIds.push(report.grievanceId)
    running.reports += 1
    running.lastReportAt = report.submittedAt
    // The LATEST resolution governs. See the note above.
    if (report.resolvedAt !== null) {
      running.resolvedAt =
        running.resolvedAt === null ? report.resolvedAt : Math.max(running.resolvedAt, report.resolvedAt)
    }
  }

  return Object.freeze(
    episodes.map((episode) =>
      Object.freeze({
        grievanceIds: Object.freeze(episode.grievanceIds),
        reports: episode.reports,
        firstReportAt: new Date(episode.firstReportAt).toISOString(),
        lastReportAt: new Date(episode.lastReportAt).toISOString(),
        resolvedAt: episode.resolvedAt === null ? null : new Date(episode.resolvedAt).toISOString(),
      }),
    ),
  )
}

/**
 * What the record shows about this place and category.
 *
 * @param {object} input
 * @param {Array}  input.rows            history rows, any order
 * @param {string} [input.categoryId]
 * @param {string} [input.locationKey]
 * @param {number} [input.windowDays]
 * @param {object} [options]
 * @param {number} [options.gapDays]
 * @param {number} [options.recurringAt]
 * @returns {Readonly<object>}
 */
export function assessRecurrencePattern(input = {}, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const recurringAt =
    Number.isInteger(options.recurringAt) && options.recurringAt > 1
      ? options.recurringAt
      : RECURRING_EPISODES

  const rows = Array.isArray(context.rows) ? context.rows : null
  const episodes = rows === null ? Object.freeze([]) : groupEpisodes(rows, options)
  const reports = episodes.reduce((total, episode) => total + episode.reports, 0)

  const base = {
    categoryId: typeof context.categoryId === 'string' ? context.categoryId : null,
    locationKey: typeof context.locationKey === 'string' ? context.locationKey : null,
    windowDays: Number.isInteger(context.windowDays) ? context.windowDays : null,
    reports,
    episodes: episodes.length,
    episodeDetail: episodes,
    recurringAt,
    // Every case id behind the finding, so an officer can read the cases
    // themselves rather than trust this summary. The brief asks for exactly
    // this: "Cite the relevant case IDs, dates and locations."
    grievanceIds: Object.freeze(episodes.flatMap((episode) => [...episode.grievanceIds])),
    kind: PATTERN_KINDS.INSUFFICIENT_DATA,
    reason: PATTERN_REASONS.NO_DATES,
    // NEVER A CAUSE, AND NEVER A CERTAINTY. Filled in below for the one kind
    // that warrants an officer's time.
    proposal: null,
    uncertainty: null,
  }

  // THE QUESTION WAS NEVER ASKED. No rows supplied at all, or none of them
  // carried a usable submission date. That is not "no repeats here", which is
  // a much more reassuring claim than the evidence supports.
  if (rows === null || (rows.length > 0 && episodes.length === 0)) {
    return Object.freeze({
      ...base,
      uncertainty: 'No usable dates were found, so no pattern could be assessed.',
    })
  }

  if (episodes.length === 0) {
    return Object.freeze({
      ...base,
      kind: PATTERN_KINDS.NO_HISTORY,
      reason: PATTERN_REASONS.NO_ROWS,
    })
  }

  // ONE EPISODE, HOWEVER MANY REPORTS. This is the half of the demo check that
  // must NOT read as a recurring problem: one incident that several people
  // reported, or one that is still open.
  if (episodes.length === 1) {
    return Object.freeze({
      ...base,
      kind: PATTERN_KINDS.SINGLE_INCIDENT,
      reason: PATTERN_REASONS.ALL_REPORTS_ONE_EPISODE,
      uncertainty:
        reports > 1
          ? `${reports} reports describe what the dates show as a single incident, not a repeating problem.`
          : 'A single report. There is nothing here to call a pattern.',
    })
  }

  if (episodes.length < recurringAt) {
    return Object.freeze({
      ...base,
      kind: PATTERN_KINDS.ISOLATED_INCIDENTS,
      reason: PATTERN_REASONS.TOO_FEW_EPISODES,
      uncertainty: `${episodes.length} separate incidents is below the threshold of ${recurringAt} used to call something recurring.`,
    })
  }

  // RECURRING, AND THE ONLY KIND THAT PROPOSES ANYTHING.
  const repaired = episodes.filter((episode) => episode.resolvedAt !== null).length
  return Object.freeze({
    ...base,
    kind: PATTERN_KINDS.RECURRING,
    reason: PATTERN_REASONS.RETURNED_AFTER_REPAIR,
    proposal: Object.freeze({
      action: 'PREVENTIVE_INSPECTION',
      // A PROPOSAL, NOT A DECISION. Nothing downstream may act on this
      // without an officer, which is the brief's "propose a preventive
      // inspection for officer review".
      requiresOfficerReview: true,
      grievanceIds: base.grievanceIds,
      locationKey: base.locationKey,
      categoryId: base.categoryId,
      rationale:
        `${episodes.length} separate incidents of this kind have been reported from this location` +
        `${repaired > 0 ? `, ${repaired} of which were recorded as resolved before the next one appeared` : ''}.`,
    }),
    uncertainty:
      'This describes what the records show, not a diagnosed cause. Repeated incidents in one place ' +
      'can share an underlying cause or can be unrelated, and only an inspection can tell the difference.',
  })
}
