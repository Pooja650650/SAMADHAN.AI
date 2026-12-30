import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ALLOWED_TRANSITIONS,
  TASK_STATUS,
  blockingReason,
  derivedStatus,
  detectHandoffLoop,
  findCycles,
  grievanceCompletable,
  releasedBy,
  releasedDependants,
  summariseTasks,
  wouldCycle,
} from '../src/policy/taskGraph.js'

// ---------------------------------------------------------------------------
// WHICH TASKS CAN START NOW (extension 03) - the rules, in isolation.
//
// THE WORKED EXAMPLE FROM THE BRIEF, used throughout:
//
//     "a burst pipe damages a road and a streetlight. Water Supply repairs
//      the pipe. Electricity can inspect the light in parallel. Road repairs
//      must wait until the leak is fixed."
//
//     PIPE  (Water, no prerequisite)          -> may start now
//     LIGHT (Electricity, no prerequisite)    -> may start now, in parallel
//     ROAD  (Public Works, depends on PIPE)   -> must wait
//
// Pure: no database, no clock, no request. That is what lets the cycle
// detector be tested against graphs the API would never let anyone build.
// ---------------------------------------------------------------------------

const task = (id, over = {}) => ({
  id,
  grievanceId: 'GRV-1',
  departmentId: 'D001',
  title: id,
  status: TASK_STATUS.READY,
  dependsOnTaskId: null,
  ownerUserId: null,
  required: 1,
  dueAt: null,
  ...over,
})

/** The brief's example, as a graph. */
const burstPipe = () => [
  task('TSK-pipe', { departmentId: 'D002', status: TASK_STATUS.READY }),
  task('TSK-light', { departmentId: 'D005', status: TASK_STATUS.READY }),
  task('TSK-road', {
    departmentId: 'D001',
    status: TASK_STATUS.BLOCKED,
    dependsOnTaskId: 'TSK-pipe',
  }),
]

// ===========================================================================
// 1. Parallel and sequential
// ===========================================================================

describe('the burst pipe: parallel work and a dependency', () => {
  it('THE PIPE AND THE LIGHT CAN BOTH START NOW', () => {
    const { tasks } = summariseTasks(burstPipe())
    const byId = Object.fromEntries(tasks.map((t) => [t.id, t]))
    assert.equal(byId['TSK-pipe'].canStart, true)
    assert.equal(byId['TSK-light'].canStart, true)
    assert.equal(byId['TSK-pipe'].waitingOn, null)
    assert.equal(byId['TSK-light'].waitingOn, null)
  })

  it('THE ROAD MUST WAIT, and says what for', () => {
    const { tasks } = summariseTasks(burstPipe())
    const road = tasks.find((t) => t.id === 'TSK-road')
    assert.equal(road.canStart, false)
    assert.equal(road.status, TASK_STATUS.BLOCKED)
    assert.equal(road.waitingOn, 'TSK-pipe')
    assert.match(road.blockedReason, /TSK-pipe/)
  })

  it('FINISHING THE PIPE RELEASES THE ROAD - and nothing else', () => {
    const released = releasedDependants(burstPipe(), 'TSK-pipe')
    assert.deepEqual(released, ['TSK-road'])
  })

  it('finishing the LIGHT releases nothing, because nothing waited on it', () => {
    assert.deepEqual(releasedDependants(burstPipe(), 'TSK-light'), [])
  })

  it('TWO TASKS MAY WAIT ON THE SAME PREREQUISITE, and both are released', () => {
    const tasks = [
      ...burstPipe(),
      task('TSK-paint', { status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-pipe' }),
    ]
    assert.deepEqual(releasedDependants(tasks, 'TSK-pipe').sort(), ['TSK-paint', 'TSK-road'])
  })

  it('a task already in progress is NOT re-released', () => {
    const tasks = [
      task('TSK-pipe', { status: TASK_STATUS.DONE }),
      task('TSK-road', { status: TASK_STATUS.IN_PROGRESS, dependsOnTaskId: 'TSK-pipe' }),
    ]
    assert.deepEqual(releasedDependants(tasks, 'TSK-pipe'), [])
  })
})

describe('multi-level chains', () => {
  // A -> B -> C: survey, then dig, then resurface.
  const chain = () => [
    task('TSK-a', { status: TASK_STATUS.READY }),
    task('TSK-b', { status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-a' }),
    task('TSK-c', { status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-b' }),
  ]

  it('only the first link can start', () => {
    const { tasks, counts } = summariseTasks(chain())
    assert.equal(counts.ready, 1)
    assert.equal(counts.blocked, 2)
    assert.equal(tasks.find((t) => t.id === 'TSK-a').canStart, true)
  })

  it('COMPLETING A RELEASES ONLY B - C STAYS BLOCKED', () => {
    assert.deepEqual(releasedDependants(chain(), 'TSK-a'), ['TSK-b'])
    // Nothing waits directly on A except B. C is two levels down and must not
    // jump the queue.
    assert.ok(!releasedDependants(chain(), 'TSK-a').includes('TSK-c'))
  })

  it('C is released only once B itself is done', () => {
    const afterB = [
      task('TSK-a', { status: TASK_STATUS.DONE }),
      task('TSK-b', { status: TASK_STATUS.DONE, dependsOnTaskId: 'TSK-a' }),
      task('TSK-c', { status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-b' }),
    ]
    assert.deepEqual(releasedDependants(afterB, 'TSK-b'), ['TSK-c'])
  })
})

// ===========================================================================
// 2. Cancelled does not release
// ===========================================================================

describe('a cancelled prerequisite does NOT release its dependants', () => {
  it('releasedBy is true only for done', () => {
    assert.equal(releasedBy(TASK_STATUS.DONE), true)
    for (const status of ['blocked', 'ready', 'in_progress', 'cancelled', null, undefined]) {
      assert.equal(releasedBy(status), false, String(status))
    }
  })

  it('road repairs do not begin because the pipe repair was ABANDONED', () => {
    // Resurfacing a road over a leak is the failure this prevents.
    const prerequisite = { id: 'TSK-pipe', status: TASK_STATUS.CANCELLED }
    const road = { id: 'TSK-road', status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-pipe' }
    assert.equal(derivedStatus(road, prerequisite), TASK_STATUS.BLOCKED)
    assert.match(blockingReason(road, prerequisite), /cancelled rather than completed/)
  })
})

describe('derivedStatus', () => {
  it('no prerequisite means ready', () => {
    assert.equal(derivedStatus({ status: TASK_STATUS.BLOCKED, dependsOnTaskId: null }, null), TASK_STATUS.READY)
  })

  it('A MISSING PREREQUISITE FAILS CLOSED - blocked, not ready', () => {
    const orphan = { status: TASK_STATUS.BLOCKED, dependsOnTaskId: 'TSK-gone' }
    assert.equal(derivedStatus(orphan, null), TASK_STATUS.BLOCKED)
    assert.match(blockingReason(orphan, null), /could not be found/)
  })

  it('WORK ALREADY UNDER WAY IS NEVER REWOUND', () => {
    for (const status of [TASK_STATUS.IN_PROGRESS, TASK_STATUS.DONE, TASK_STATUS.CANCELLED]) {
      const t = { status, dependsOnTaskId: 'TSK-x' }
      assert.equal(derivedStatus(t, { status: TASK_STATUS.BLOCKED }), status)
    }
  })
})

// ===========================================================================
// 3. Cycles
// ===========================================================================

describe('dependency cycles are refused', () => {
  it('A TASK CANNOT DEPEND ON ITSELF', () => {
    const { cycle } = wouldCycle([task('TSK-a')], 'TSK-a', 'TSK-a')
    assert.equal(cycle, true)
  })

  it('A -> B -> A IS REFUSED, and the path is reported', () => {
    // B already waits on A. Making A wait on B would close the loop.
    const tasks = [task('TSK-a'), task('TSK-b', { dependsOnTaskId: 'TSK-a' })]
    const { cycle, path } = wouldCycle(tasks, 'TSK-a', 'TSK-b')
    assert.equal(cycle, true)
    assert.deepEqual(path, ['TSK-a', 'TSK-b', 'TSK-a'])
  })

  it('A -> B -> C -> A is refused too', () => {
    const tasks = [
      task('TSK-a'),
      task('TSK-b', { dependsOnTaskId: 'TSK-a' }),
      task('TSK-c', { dependsOnTaskId: 'TSK-b' }),
    ]
    const { cycle, path } = wouldCycle(tasks, 'TSK-a', 'TSK-c')
    assert.equal(cycle, true)
    assert.deepEqual(path, ['TSK-a', 'TSK-c', 'TSK-b', 'TSK-a'])
  })

  it('A LEGITIMATE DEPENDENCY IS ALLOWED', () => {
    const tasks = [task('TSK-pipe'), task('TSK-road')]
    assert.equal(wouldCycle(tasks, 'TSK-road', 'TSK-pipe').cycle, false)
  })

  it('a long legitimate chain is allowed', () => {
    const tasks = [
      task('TSK-a'),
      task('TSK-b', { dependsOnTaskId: 'TSK-a' }),
      task('TSK-c', { dependsOnTaskId: 'TSK-b' }),
      task('TSK-d'),
    ]
    assert.equal(wouldCycle(tasks, 'TSK-d', 'TSK-c').cycle, false)
  })

  it('no prerequisite is never a cycle', () => {
    assert.equal(wouldCycle([task('TSK-a')], 'TSK-a', null).cycle, false)
    assert.equal(wouldCycle([task('TSK-a')], 'TSK-a', '').cycle, false)
  })

  it('ATTACHING TO AN ALREADY-LOOPED CHAIN IS ALSO REFUSED', () => {
    // Data that is already cyclic must not be allowed to swallow a new task.
    const tasks = [
      task('TSK-x', { dependsOnTaskId: 'TSK-y' }),
      task('TSK-y', { dependsOnTaskId: 'TSK-x' }),
      task('TSK-new'),
    ]
    assert.equal(wouldCycle(tasks, 'TSK-new', 'TSK-x').cycle, true)
  })
})

describe('findCycles: flagging loops that already exist', () => {
  it('a clean graph has none', () => {
    assert.deepEqual(findCycles(burstPipe()), [])
  })

  it('FINDS A -> B -> A', () => {
    const tasks = [
      task('TSK-a', { dependsOnTaskId: 'TSK-b' }),
      task('TSK-b', { dependsOnTaskId: 'TSK-a' }),
    ]
    const cycles = findCycles(tasks)
    assert.equal(cycles.length, 1)
    assert.deepEqual([...cycles[0]].sort(), ['TSK-a', 'TSK-b'])
  })

  it('finds a three-task loop, and reports it once', () => {
    const tasks = [
      task('TSK-a', { dependsOnTaskId: 'TSK-c' }),
      task('TSK-b', { dependsOnTaskId: 'TSK-a' }),
      task('TSK-c', { dependsOnTaskId: 'TSK-b' }),
    ]
    const cycles = findCycles(tasks)
    assert.equal(cycles.length, 1, 'one loop, not three rotations of it')
    assert.equal(cycles[0].length, 3)
  })

  it('SURFACES THE LOOP ON EVERY TASK INVOLVED, for an officer screen', () => {
    const tasks = [
      task('TSK-a', { dependsOnTaskId: 'TSK-b', status: TASK_STATUS.BLOCKED }),
      task('TSK-b', { dependsOnTaskId: 'TSK-a', status: TASK_STATUS.BLOCKED }),
      task('TSK-ok'),
    ]
    const { tasks: rows, counts } = summariseTasks(tasks)
    assert.equal(counts.inCycle, 2)
    assert.equal(rows.find((r) => r.id === 'TSK-a').inCycle, true)
    assert.equal(rows.find((r) => r.id === 'TSK-ok').inCycle, false)
  })

  it('does not hang on a self-loop', () => {
    const cycles = findCycles([task('TSK-a', { dependsOnTaskId: 'TSK-a' })])
    assert.equal(cycles.length, 1)
  })
})

// ===========================================================================
// 4. Transitions
// ===========================================================================

describe('the transition table: what a person may ask for', () => {
  it('BLOCKED CANNOT BE MARKED READY BY HAND', () => {
    assert.ok(!ALLOWED_TRANSITIONS[TASK_STATUS.BLOCKED].includes(TASK_STATUS.READY))
  })

  it('BLOCKED CANNOT BE COMPLETED', () => {
    assert.ok(!ALLOWED_TRANSITIONS[TASK_STATUS.BLOCKED].includes(TASK_STATUS.DONE))
  })

  it('blocked work may still be abandoned', () => {
    assert.deepEqual([...ALLOWED_TRANSITIONS[TASK_STATUS.BLOCKED]], [TASK_STATUS.CANCELLED])
  })

  it('ready starts, in-progress finishes', () => {
    assert.ok(ALLOWED_TRANSITIONS[TASK_STATUS.READY].includes(TASK_STATUS.IN_PROGRESS))
    assert.ok(ALLOWED_TRANSITIONS[TASK_STATUS.IN_PROGRESS].includes(TASK_STATUS.DONE))
  })

  it('READY CANNOT JUMP STRAIGHT TO DONE', () => {
    assert.ok(!ALLOWED_TRANSITIONS[TASK_STATUS.READY].includes(TASK_STATUS.DONE))
  })

  it('terminal states are terminal', () => {
    assert.deepEqual([...ALLOWED_TRANSITIONS[TASK_STATUS.DONE]], [])
    assert.deepEqual([...ALLOWED_TRANSITIONS[TASK_STATUS.CANCELLED]], [])
  })
})

// ===========================================================================
// 5. Parent grievance closure
// ===========================================================================

describe('the grievance stays open until required tasks are complete', () => {
  it('REFUSES while a required task is outstanding', () => {
    const { ok, pending } = grievanceCompletable(burstPipe())
    assert.equal(ok, false)
    assert.equal(pending.length, 3)
  })

  it('allows once every required task is done', () => {
    const tasks = burstPipe().map((t) => ({ ...t, status: TASK_STATUS.DONE }))
    assert.equal(grievanceCompletable(tasks).ok, true)
  })

  it('A CANCELLED REQUIRED TASK DOES NOT HOLD THE CASE - a person decided it', () => {
    const tasks = [
      task('TSK-a', { status: TASK_STATUS.DONE }),
      task('TSK-b', { status: TASK_STATUS.CANCELLED }),
    ]
    assert.equal(grievanceCompletable(tasks).ok, true)
  })

  it('AN OPTIONAL TASK NEVER HOLDS THE CASE OPEN', () => {
    const tasks = [
      task('TSK-a', { status: TASK_STATUS.DONE }),
      task('TSK-opt', { status: TASK_STATUS.READY, required: 0 }),
    ]
    assert.equal(grievanceCompletable(tasks).ok, true)
  })

  it('a grievance with NO tasks is completable - nothing that predates this changes', () => {
    assert.equal(grievanceCompletable([]).ok, true)
    assert.equal(grievanceCompletable(undefined).ok, true)
  })

  it('names what is still outstanding, so a refusal can explain itself', () => {
    const { pending } = grievanceCompletable(burstPipe())
    assert.deepEqual(pending.map((p) => p.id).sort(), ['TSK-light', 'TSK-pipe', 'TSK-road'])
    assert.ok(pending.every((p) => typeof p.departmentId === 'string'))
  })
})

// ===========================================================================
// 6. Overdue and unassigned
// ===========================================================================

describe('the officer board', () => {
  const NOW = Date.parse('2026-12-30T12:00:00.000Z')

  it('flags overdue work that is still open', () => {
    const tasks = [
      task('TSK-late', { dueAt: '2026-12-29T00:00:00.000Z' }),
      task('TSK-soon', { dueAt: '2026-12-31T00:00:00.000Z' }),
    ]
    const { tasks: rows, counts } = summariseTasks(tasks, { now: NOW })
    assert.equal(rows.find((r) => r.id === 'TSK-late').overdue, true)
    assert.equal(rows.find((r) => r.id === 'TSK-soon').overdue, false)
    assert.equal(counts.overdue, 1)
  })

  it('A FINISHED TASK IS NEVER OVERDUE', () => {
    const tasks = [task('TSK-done', { status: TASK_STATUS.DONE, dueAt: '2020-01-01T00:00:00.000Z' })]
    assert.equal(summariseTasks(tasks, { now: NOW }).counts.overdue, 0)
  })

  it('counts unassigned open work only', () => {
    const tasks = [
      task('TSK-free'),
      task('TSK-held', { ownerUserId: 'USR-1', status: TASK_STATUS.IN_PROGRESS }),
      task('TSK-shut', { status: TASK_STATUS.DONE }),
    ]
    assert.equal(summariseTasks(tasks, { now: NOW }).counts.unassigned, 1)
  })

  it('a task with no deadline is never overdue', () => {
    assert.equal(summariseTasks([task('TSK-a')], { now: NOW }).counts.overdue, 0)
  })
})

// ===========================================================================
// 7. Hand-off loops
// ===========================================================================

describe('detectHandoffLoop: A -> B -> A without progress', () => {
  const transfer = (from, to) => ({ event: 'TRANSFERRED', fromDepartmentId: from, toDepartmentId: to })

  it('A SINGLE HAND-OFF IS NOT A LOOP', () => {
    assert.equal(detectHandoffLoop([transfer('D002', 'D001')]).looping, false)
  })

  it('DETECTS A -> B -> A', () => {
    const result = detectHandoffLoop([transfer('D002', 'D001'), transfer('D001', 'D002')])
    assert.equal(result.looping, true)
    assert.deepEqual(result.departments, ['D002', 'D001', 'D002'])
    assert.equal(result.transfers, 2)
  })

  it('A -> B -> C -> D IS NOT A LOOP, however many hand-offs', () => {
    const result = detectHandoffLoop([
      transfer('D001', 'D002'),
      transfer('D002', 'D003'),
      transfer('D003', 'D004'),
    ])
    assert.equal(result.looping, false)
  })

  it('REAL WORK CLEARS THE SLATE - a hand-off after progress is not a loop', () => {
    // A task genuinely worked on and then passed back is a hand-off, not
    // departments bouncing it between themselves.
    const result = detectHandoffLoop([
      transfer('D002', 'D001'),
      { event: 'PROGRESSED' },
      transfer('D001', 'D002'),
    ])
    assert.equal(result.looping, false)
  })

  it('a claim also counts as progress', () => {
    const result = detectHandoffLoop([
      transfer('D002', 'D001'),
      { event: 'CLAIMED' },
      transfer('D001', 'D002'),
    ])
    assert.equal(result.looping, false)
  })

  it('detects a three-department round trip', () => {
    const result = detectHandoffLoop([
      transfer('D001', 'D002'),
      transfer('D002', 'D003'),
      transfer('D003', 'D001'),
    ])
    assert.equal(result.looping, true)
  })

  it('CREATED and LOOP_STOPPED events do not confuse it', () => {
    const result = detectHandoffLoop([
      { event: 'CREATED' },
      transfer('D002', 'D001'),
      { event: 'LOOP_STOPPED' },
      transfer('D001', 'D002'),
    ])
    assert.equal(result.looping, true, 'stopping a loop does not count as progress')
  })

  it('tolerates an empty or junk history', () => {
    assert.equal(detectHandoffLoop([]).looping, false)
    assert.equal(detectHandoffLoop(undefined).looping, false)
    assert.equal(detectHandoffLoop([null, {}]).looping, false)
  })
})
