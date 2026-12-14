import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Direct unit tests for the routing agent.
//
// agents/routing.js is pure: it imports one constant, touches no database, no
// network and no clock except for the event timestamp. No fixture database is
// needed and none is created.
//
// SCOPE NOTE. chooseOfficer() is exported but has no production caller; only
// routeGrievance() is live (pipeline.js:178 and :225). Both are covered, with
// the dead export marked as such so a future reader does not mistake coverage
// for use.
//
// The officer pool is read with OFFICERS_BY_DEPARTMENT[department], an
// unguarded bracket read of the same kind fixed in triage.js. It is NOT
// reachable with a prototype key, because both call sites pass
// triage.department, which is now always a table value or 'Unassigned'. The
// reachability argument is asserted below rather than assumed.
// ---------------------------------------------------------------------------

import { chooseOfficer, routeGrievance } from '../src/agents/routing.js'
import { DEPARTMENT_BY_CATEGORY, OFFICERS_BY_DEPARTMENT } from '../src/constants.js'
import { triageWithRules } from '../src/agents/triage.js'

describe('routing: chooseOfficer (exported, no production caller)', () => {
  it('returns an officer from the requested department pool', () => {
    for (const [department, pool] of Object.entries(OFFICERS_BY_DEPARTMENT)) {
      assert.ok(pool.includes(chooseOfficer(department)), department)
    }
  })

  it('with no workload it deterministically returns the first officer', () => {
    // reduce() seeds with pool[0] and only replaces on a strict <, so an empty
    // workload leaves the seed in place. Pinned because the demo relies on a
    // stable assignment.
    for (const [department, pool] of Object.entries(OFFICERS_BY_DEPARTMENT)) {
      assert.equal(chooseOfficer(department), pool[0], department)
      assert.equal(chooseOfficer(department, {}), pool[0], department)
    }
  })

  it('picks the least loaded officer', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Public Works']
    const workload = { [pool[0]]: 9, [pool[1]]: 2, [pool[2]]: 5 }
    assert.equal(chooseOfficer('Public Works', workload), pool[1])
  })

  it('picks the least loaded officer when the lightest is last', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Public Works']
    const workload = { [pool[0]]: 9, [pool[1]]: 8, [pool[2]]: 1 }
    assert.equal(chooseOfficer('Public Works', workload), pool[2])
  })

  it('breaks a tie in favour of the earlier officer in the pool', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Water Board']
    const workload = { [pool[0]]: 4, [pool[1]]: 4 }
    assert.equal(chooseOfficer('Water Board', workload), pool[0])
  })

  it('treats an officer missing from the workload map as zero load', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Water Board']
    // pool[1] is absent, so it counts as 0 and beats pool[0] at 3.
    assert.equal(chooseOfficer('Water Board', { [pool[0]]: 3 }), pool[1])
  })

  it('ignores workload entries for officers outside the pool', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Water Board']
    assert.equal(chooseOfficer('Water Board', { 'Someone Else': -100 }), pool[0])
  })

  it('falls back to Duty Officer for an unknown department', () => {
    assert.equal(chooseOfficer('Department of Nothing'), 'Duty Officer')
    assert.equal(chooseOfficer('Unassigned'), 'Duty Officer')
    assert.equal(chooseOfficer('Animal Control'), 'Duty Officer')
  })

  it('falls back to Duty Officer for a missing department', () => {
    assert.equal(chooseOfficer(undefined), 'Duty Officer')
    assert.equal(chooseOfficer(null), 'Duty Officer')
    assert.equal(chooseOfficer(''), 'Duty Officer')
  })

  it('does not mutate the workload map it is given', () => {
    const workload = { 'Ravi Kumar': 3, 'Arjun Patil': 1 }
    const snapshot = JSON.stringify(workload)
    chooseOfficer('Public Works', workload)
    assert.equal(JSON.stringify(workload), snapshot)
  })

  it('the empty-pool guard is currently unreachable: every official pool has officers', () => {
    // `!pool || pool.length === 0` has two arms. Only the first is reachable
    // with the shipped directory, because no department maps to an empty
    // array. Asserted so that adding an empty pool is a visible change.
    for (const [department, pool] of Object.entries(OFFICERS_BY_DEPARTMENT)) {
      assert.ok(Array.isArray(pool), department)
      assert.ok(pool.length > 0, `${department} has no officers`)
    }
  })

  it('every department a category maps to has an officer pool', () => {
    // Keeps the two tables consistent: a routed case must never silently land
    // on Duty Officer because the directory is missing a department.
    for (const department of Object.values(DEPARTMENT_BY_CATEGORY)) {
      assert.ok(OFFICERS_BY_DEPARTMENT[department], `${department} has no officer pool`)
    }
  })
})

describe('routing: routeGrievance', () => {
  const grievance = (over = {}) => ({
    id: 'GRV-2026-1001',
    department: 'Public Works',
    ...over,
  })

  it('returns the assignment, the agent name and a timeline event', () => {
    const result = routeGrievance(grievance())
    assert.deepEqual(Object.keys(result).sort(), ['assignedAgent', 'assignedTo', 'event'])
    assert.equal(result.assignedAgent, 'Routing Agent')
    assert.equal(result.assignedTo, OFFICERS_BY_DEPARTMENT['Public Works'][0])
  })

  it('the event is a well-formed AI timeline entry', () => {
    const { event } = routeGrievance(grievance())
    assert.deepEqual(Object.keys(event).sort(), ['action', 'actor', 'at', 'note', 'type'])
    assert.equal(event.actor, 'Routing Agent')
    assert.equal(event.type, 'ai')
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(event.action, 'Routed to Public Works')
    assert.match(event.note, /Assigned to .+ based on department, ward, and current workload\./)
  })

  it('the chosen officer appears in the note', () => {
    const { assignedTo, event } = routeGrievance(grievance({ department: 'Water Board' }))
    assert.ok(event.note.includes(assignedTo))
  })

  it('honours the workload map', () => {
    const pool = OFFICERS_BY_DEPARTMENT['Municipal Sanitation']
    const result = routeGrievance(grievance({ department: 'Municipal Sanitation' }), {
      [pool[0]]: 7,
    })
    assert.equal(result.assignedTo, pool[1])
  })

  it('an unknown department still routes, to the Duty Officer', () => {
    const result = routeGrievance(grievance({ department: 'Unassigned' }))
    assert.equal(result.assignedTo, 'Duty Officer')
    assert.equal(result.event.action, 'Routed to Unassigned')
  })

  it('does not mutate the grievance it is given', () => {
    const input = grievance()
    const snapshot = JSON.stringify(input)
    routeGrievance(input, { 'Ravi Kumar': 2 })
    assert.equal(JSON.stringify(input), snapshot)
  })

  it('every value it returns is a bindable primitive', () => {
    // Routing output is written to the grievance row and the timeline, so a
    // function or object here would fail at the SQLite bind.
    const result = routeGrievance(grievance())
    assert.equal(typeof result.assignedTo, 'string')
    assert.equal(typeof result.assignedAgent, 'string')
    for (const value of Object.values(result.event)) {
      assert.equal(typeof value, 'string')
    }
  })

  it('SAFETY: routing never changes status, resolves or closes a case', () => {
    const result = routeGrievance(grievance())
    for (const key of ['status', 'resolved', 'closed', 'decision', 'escalated']) {
      assert.equal(result[key], undefined, `${key} must not appear in a routing result`)
      assert.equal(result.event[key], undefined, `${key} must not appear in a routing event`)
    }
    assert.ok(!/resolv|closed|reject|escalat/i.test(result.event.action))
  })

  it('REACHABILITY: triage never hands routing a non-string department', () => {
    // routing.js reads OFFICERS_BY_DEPARTMENT[department] without an
    // own-property guard. The protection is upstream: both production call
    // sites pass triage.department. This asserts that upstream guarantee
    // directly, for every input shape a citizen can submit.
    const categories = [
      ...Object.keys(DEPARTMENT_BY_CATEGORY),
      'Nonexistent Category',
      'constructor',
      '__proto__',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '',
    ]
    for (const category of categories) {
      const triaged = triageWithRules({
        title: 'Pothole', description: 'deep pothole', location: 'Ward 7', category,
      })
      assert.equal(typeof triaged.department, 'string', `category ${category}`)
      // Either a real pool or the Duty Officer fallback - never a throw.
      const officer = chooseOfficer(triaged.department)
      assert.equal(typeof officer, 'string', `category ${category}`)
    }
  })
})
