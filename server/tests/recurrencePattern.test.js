import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  EPISODE_GAP_DAYS,
  PATTERN_KINDS,
  PATTERN_REASONS,
  RECURRING_EPISODES,
  assessRecurrencePattern,
  groupEpisodes,
} from '../src/policy/recurrencePattern.js'

// ---------------------------------------------------------------------------
// EXTENSION 06: SEVERAL REPORTS OF ONE INCIDENT, OR A PROBLEM COMING BACK?
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF:
//
//   "Compare several reports of one leak with separate leaks months apart.
//    Show why only the second pattern suggests a recurring problem."
//
// WHY THE EXISTING COUNT COULD NOT DO THIS. riskModel.js:assessRecurrence
// counts REPORTS, and both halves of that comparison produce the same count.
// This module counts EPISODES, derived from the resolution dates the history
// already carries, and the two halves separate cleanly.
//
// Pure: no database, no real clock. Every date is written out in the test.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))

/** A history row in the shape data/riskStats.js returns. */
const report = (grievanceId, submissionDate, resolutionDate = null) => ({
  grievanceId,
  submissionDate,
  resolutionDate,
})

const assess = (rows, extra = {}, options = {}) =>
  assessRecurrencePattern(
    { rows, categoryId: 'C002', locationKey: 'nanded', windowDays: 730, ...extra },
    options,
  )

// ===========================================================================
// 1. THE DEMO CHECK, BOTH HALVES
// ===========================================================================

describe('1. DEMO CHECK: one leak reported five times', () => {
  // One burst pipe. Five neighbours notice it over nine days. Nobody has
  // fixed it yet, so no resolution date appears on any of them.
  const oneLeak = [
    report('GRV-101', '2026-03-02'),
    report('GRV-102', '2026-03-03'),
    report('GRV-103', '2026-03-05'),
    report('GRV-104', '2026-03-09'),
    report('GRV-105', '2026-03-11'),
  ]

  it('IS ONE INCIDENT, NOT A RECURRING PROBLEM', () => {
    const result = assess(oneLeak)
    assert.equal(result.kind, PATTERN_KINDS.SINGLE_INCIDENT)
    assert.equal(result.reason, PATTERN_REASONS.ALL_REPORTS_ONE_EPISODE)
    assert.equal(result.reports, 5, 'five reports...')
    assert.equal(result.episodes, 1, '...and exactly one incident')
  })

  it('PROPOSES NOTHING, because there is nothing recurring to inspect', () => {
    assert.equal(assess(oneLeak).proposal, null)
  })

  it('says plainly why five reports are not five problems', () => {
    const result = assess(oneLeak)
    assert.match(result.uncertainty, /5 reports/)
    assert.match(result.uncertainty, /single incident/)
  })

  it('EVEN A LARGE NUMBER OF REPORTS STAYS ONE INCIDENT', () => {
    // Civic engagement is not a civic problem. Twenty reports of one open
    // pothole must not outrank three genuine repeats elsewhere.
    const many = Array.from({ length: 20 }, (_, i) =>
      report(`GRV-2${i}`, `2026-03-${String((i % 9) + 1).padStart(2, '0')}`),
    )
    const result = assess(many)
    assert.equal(result.episodes, 1)
    assert.equal(result.kind, PATTERN_KINDS.SINGLE_INCIDENT)
  })
})

describe('2. DEMO CHECK: separate leaks months apart', () => {
  // The same locality. Each leak was repaired, and the next one appeared
  // AFTER that repair - the brief's "problems that return after earlier
  // repairs".
  const separateLeaks = [
    report('GRV-201', '2025-01-10', '2025-01-20'),
    report('GRV-202', '2025-06-14', '2025-06-25'),
    report('GRV-203', '2025-11-02', '2025-11-15'),
  ]

  it('IS A RECURRING PROBLEM', () => {
    const result = assess(separateLeaks)
    assert.equal(result.kind, PATTERN_KINDS.RECURRING)
    assert.equal(result.reason, PATTERN_REASONS.RETURNED_AFTER_REPAIR)
    assert.equal(result.episodes, 3)
    assert.equal(result.reports, 3)
  })

  it('CITES THE CASE IDS, THE DATES AND THE LOCATION', () => {
    const result = assess(separateLeaks)
    assert.deepEqual([...result.grievanceIds], ['GRV-201', 'GRV-202', 'GRV-203'])
    assert.equal(result.locationKey, 'nanded')
    assert.equal(result.categoryId, 'C002')
    assert.equal(result.episodeDetail.length, 3)
    assert.equal(result.episodeDetail[0].firstReportAt.slice(0, 10), '2025-01-10')
    assert.equal(result.episodeDetail[0].resolvedAt.slice(0, 10), '2025-01-20')
    assert.equal(result.episodeDetail[2].firstReportAt.slice(0, 10), '2025-11-02')
  })

  it('PROPOSES A PREVENTIVE INSPECTION, FOR AN OFFICER TO REVIEW', () => {
    const { proposal } = assess(separateLeaks)
    assert.equal(proposal.action, 'PREVENTIVE_INSPECTION')
    assert.equal(proposal.requiresOfficerReview, true, 'it is a proposal, never a decision')
    assert.deepEqual([...proposal.grievanceIds], ['GRV-201', 'GRV-202', 'GRV-203'])
    assert.match(proposal.rationale, /3 separate incidents/)
    assert.match(proposal.rationale, /3 of which were recorded as resolved/)
  })

  it('STATES THE UNCERTAINTY AND NAMES NO CAUSE', () => {
    const result = assess(separateLeaks)
    assert.match(result.uncertainty, /not a diagnosed cause/)
    assert.match(result.uncertainty, /only an inspection can tell/)
    // The brief's own example - "may point to a damaged pipe" - is a
    // hypothesis for a human. Nothing here may assert it.
    const whole = JSON.stringify(result).toLowerCase()
    for (const claim of ['damaged pipe', 'caused by', 'because the', 'root cause is']) {
      assert.ok(!whole.includes(claim), `must not assert "${claim}"`)
    }
  })
})

describe('3. the two patterns side by side', () => {
  it('SAME REPORT COUNT, DIFFERENT ANSWER - which is the whole point', () => {
    const threeReportsOneLeak = [
      report('GRV-301', '2026-03-02'),
      report('GRV-302', '2026-03-04'),
      report('GRV-303', '2026-03-06'),
    ]
    const threeSeparateLeaks = [
      report('GRV-401', '2025-01-10', '2025-01-20'),
      report('GRV-402', '2025-06-14', '2025-06-25'),
      report('GRV-403', '2025-11-02', '2025-11-15'),
    ]

    const one = assess(threeReportsOneLeak)
    const many = assess(threeSeparateLeaks)

    assert.equal(one.reports, many.reports, 'the old count cannot tell these apart')
    assert.notEqual(one.episodes, many.episodes, 'the episode count can')
    assert.equal(one.kind, PATTERN_KINDS.SINGLE_INCIDENT)
    assert.equal(many.kind, PATTERN_KINDS.RECURRING)
    assert.equal(one.proposal, null)
    assert.ok(many.proposal)
  })
})

// ===========================================================================
// 4. HOW EPISODES ARE SEPARATED
// ===========================================================================

describe('4. what opens a new episode', () => {
  it('A REPORT AFTER A RESOLUTION DOES', () => {
    const episodes = groupEpisodes([
      report('A', '2026-01-01', '2026-01-10'),
      report('B', '2026-01-12'),
    ])
    assert.equal(episodes.length, 2)
  })

  it('A REPORT BEFORE THE RESOLUTION DOES NOT - the problem was still open', () => {
    const episodes = groupEpisodes([
      report('A', '2026-01-01', '2026-01-10'),
      report('B', '2026-01-05'),
    ])
    assert.equal(episodes.length, 1)
    assert.equal(episodes[0].reports, 2)
    assert.deepEqual([...episodes[0].grievanceIds], ['A', 'B'])
  })

  it('A LONG SILENCE WITH NOTHING RESOLVED DOES', () => {
    // Datasets lose resolution dates. Two reports eight months apart are not
    // plausibly one continuous incident, recorded repair or not.
    const episodes = groupEpisodes([report('A', '2025-01-01'), report('B', '2025-09-01')])
    assert.equal(episodes.length, 2)
  })

  it('A SHORT GAP WITH NOTHING RESOLVED DOES NOT - merging is the safe reading', () => {
    const episodes = groupEpisodes([report('A', '2026-01-01'), report('B', '2026-01-20')])
    assert.equal(episodes.length, 1, `inside the ${EPISODE_GAP_DAYS}-day gap`)
  })

  it('the gap is a stated threshold a caller can change', () => {
    const rows = [report('A', '2026-01-01'), report('B', '2026-02-20')]
    assert.equal(groupEpisodes(rows).length, 2)
    assert.equal(groupEpisodes(rows, { gapDays: 365 }).length, 1)
  })

  it('AN EPISODE IS RESOLVED AT ITS LATEST RESOLUTION, not its first', () => {
    // A case reopened and resolved again is still one episode.
    const episodes = groupEpisodes([
      report('A', '2026-01-01', '2026-01-05'),
      report('B', '2026-01-03', '2026-01-20'),
    ])
    assert.equal(episodes.length, 1)
    assert.equal(episodes[0].resolvedAt.slice(0, 10), '2026-01-20')
  })

  it('ORDER OF ARRIVAL NEVER CHANGES THE ANSWER', () => {
    const rows = [
      report('C', '2025-11-02', '2025-11-15'),
      report('A', '2025-01-10', '2025-01-20'),
      report('B', '2025-06-14', '2025-06-25'),
    ]
    const episodes = groupEpisodes(rows)
    assert.equal(episodes.length, 3)
    assert.deepEqual(
      episodes.map((episode) => episode.grievanceIds[0]),
      ['A', 'B', 'C'],
      'always oldest first',
    )
  })
})

// ===========================================================================
// 5. THE THRESHOLD, AND REFUSING TO ANSWER
// ===========================================================================

describe('5. too few, and not assessable', () => {
  it('TWO SEPARATE INCIDENTS IS NOT YET A PATTERN', () => {
    const result = assess([
      report('A', '2025-01-10', '2025-01-20'),
      report('B', '2025-06-14', '2025-06-25'),
    ])
    assert.equal(result.kind, PATTERN_KINDS.ISOLATED_INCIDENTS)
    assert.equal(result.reason, PATTERN_REASONS.TOO_FEW_EPISODES)
    assert.equal(result.proposal, null, 'and proposes nothing')
    assert.match(result.uncertainty, new RegExp(`threshold of ${RECURRING_EPISODES}`))
  })

  it('the threshold is three, matching the existing recurrence model', () => {
    assert.equal(RECURRING_EPISODES, 3)
  })

  it('NO ROWS MEANS NO HISTORY, which is a real answer', () => {
    const result = assess([])
    assert.equal(result.kind, PATTERN_KINDS.NO_HISTORY)
    assert.equal(result.reason, PATTERN_REASONS.NO_ROWS)
    assert.equal(result.episodes, 0)
  })

  it('NO ROWS SUPPLIED AT ALL MEANS THE QUESTION WAS NEVER ASKED', () => {
    // Deliberately a different answer from "no history". One says the records
    // are clean; the other says nobody looked. Reporting the second as the
    // first is the reassuring lie this codebase keeps refusing to tell.
    for (const rows of [undefined, null, 'nonsense', 42]) {
      const result = assessRecurrencePattern({ rows })
      assert.equal(result.kind, PATTERN_KINDS.INSUFFICIENT_DATA, String(rows))
      assert.equal(result.reason, PATTERN_REASONS.NO_DATES)
      assert.equal(result.proposal, null)
    }
  })

  it('ROWS WITH NO USABLE DATES ARE INSUFFICIENT, NOT EMPTY', () => {
    const result = assess([
      { grievanceId: 'A', submissionDate: null },
      { grievanceId: 'B', submissionDate: 'sometime last year' },
    ])
    assert.equal(result.kind, PATTERN_KINDS.INSUFFICIENT_DATA)
    assert.match(result.uncertainty, /No usable dates/)
  })

  it('a row without a date is dropped, and the rest still answer', () => {
    const episodes = groupEpisodes([
      report('A', '2025-01-10', '2025-01-20'),
      { grievanceId: 'B', submissionDate: null },
      report('C', '2025-06-14', '2025-06-25'),
    ])
    assert.equal(episodes.length, 2)
  })
})

// ===========================================================================
// 6. WHAT IT REFUSES TO CARRY
// ===========================================================================

describe('6. no citizen text ever leaves this module', () => {
  it('DROPS EVERYTHING EXCEPT IDS, DATES AND PLACE', () => {
    const result = assess([
      {
        grievanceId: 'GRV-501',
        submissionDate: '2025-01-10',
        resolutionDate: '2025-01-20',
        complaintText: 'Water is leaking outside Mrs Kulkarni house, phone 9999999999',
        citizenFeedback: 'very bad service',
        resolutionText: 'pipe replaced by R. Sharma',
      },
      report('GRV-502', '2025-06-14', '2025-06-25'),
      report('GRV-503', '2025-11-02', '2025-11-15'),
    ])

    const whole = JSON.stringify(result)
    for (const leak of ['Kulkarni', '9999999999', 'very bad service', 'R. Sharma', 'leaking']) {
      assert.ok(!whole.includes(leak), `the result carried "${leak}"`)
    }
    // And it still produced the finding.
    assert.equal(result.kind, PATTERN_KINDS.RECURRING)
  })
})

// ===========================================================================
// 7. THE MODULE'S OWN DISCIPLINE
// ===========================================================================

describe('7. purity', () => {
  it('reads no database, no clock of its own, no model', () => {
    const source = fs.readFileSync(
      path.join(here, '..', 'src', 'policy', 'recurrencePattern.js'),
      'utf8',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'it must import nothing')
    for (const forbidden of ['fetch(', 'db.', 'prepare(', 'llm', 'require(', 'Date.now(']) {
      assert.ok(!code.includes(forbidden), `must not use ${forbidden}`)
    }
  })

  it('DOES NOT TOUCH THE EXISTING RECURRENCE MODEL', () => {
    // assessRecurrence and its thresholds are pinned by riskModel.test.js and
    // are read by the escalation sweep. This module is additive: it answers a
    // sharper question beside them, and changes nothing they promise.
    // Comments are stripped first: this file DISCUSSES the existing model at
    // length, which is the point of the header. What must be absent is any
    // import of it or call into it.
    const source = fs.readFileSync(
      path.join(here, '..', 'src', 'policy', 'recurrencePattern.js'),
      'utf8',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!code.includes('riskModel.js'), 'no import of the existing model')
    assert.ok(!code.includes('assessRecurrence('), 'and no call into it')
  })

  it('returns frozen results a caller cannot quietly edit', () => {
    const result = assess([report('A', '2025-01-10', '2025-01-20')])
    assert.ok(Object.isFrozen(result))
    assert.ok(Object.isFrozen(result.episodeDetail))
    assert.ok(Object.isFrozen(result.grievanceIds))
  })
})
