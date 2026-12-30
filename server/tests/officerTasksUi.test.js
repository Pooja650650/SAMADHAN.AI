import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// THE OFFICER'S VIEW OF LINKED TASKS (extension 03, frontend).
//
// TWO KINDS OF CHECK, KEPT APART, as citizenPortalUx.test.js and
// officerUi.test.js already do:
//
//   * The pure helper (src/officer/taskLogic.js) is IMPORTED AND RUN.
//   * The screens are STATIC SOURCE ASSERTIONS. This repository has no
//     frontend test runner and adding one would be a new dependency. They
//     prove the source cannot do a given wrong thing. They do NOT prove what
//     React paints, how it looks, keyboard order, or behaviour on a real
//     phone. Those need a browser and a person, and have not been done.
//
// THE CLAIM THAT MATTERS MOST:
//
//     THE BROWSER NEVER AUTHORISES ANYTHING.
//
// Buttons are hidden or disabled as a courtesy; every handler still treats a
// 403 or 409 from the server as the real answer. A screen that decided for
// itself would be one deploy away from disagreeing with the server.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

/** Source with comments stripped - the hardcoding checks run on this. */
const code = (relative) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')

const {
  TASK_FILTERS,
  allowedTransitions,
  applyFilter,
  canChangeStatus,
  canClaim,
  canTransfer,
  isMine,
  isSettled,
  outstandingText,
  refusalText,
  shouldReload,
  statusLabel,
  summarise,
  waitingText,
} = await import(pathToFileURL(path.join(frontend, 'officer', 'taskLogic.js')).href)

const OFFICER = { id: 'USR-1', departmentId: 'D002' }
const OTHER = { id: 'USR-2', departmentId: 'D001' }

const task = (over = {}) => ({
  id: 'TSK-1',
  grievanceId: 'GRV-1',
  departmentId: 'D002',
  title: 'Repair the pipe',
  status: 'ready',
  ownerUserId: null,
  dependsOnTaskId: null,
  waitingOn: null,
  blockedReason: null,
  required: true,
  dueAt: null,
  overdue: false,
  unassigned: true,
  inCycle: false,
  ...over,
})

// ===========================================================================
// 1. Which buttons are worth offering
// ===========================================================================

describe('canClaim: ready, unclaimed, and yours', () => {
  it('offers the claim on a ready unclaimed task in your department', () => {
    assert.equal(canClaim(task(), OFFICER), true)
  })

  it('NEVER OFFERS IT ON ANOTHER DEPARTMENT’S TASK', () => {
    assert.equal(canClaim(task({ departmentId: 'D001' }), OFFICER), false)
  })

  it('NEVER OFFERS IT ON A BLOCKED TASK', () => {
    assert.equal(canClaim(task({ status: 'blocked' }), OFFICER), false)
  })

  it('never offers it on an already-claimed task', () => {
    assert.equal(canClaim(task({ ownerUserId: 'USR-9' }), OFFICER), false)
  })

  it('never offers it on finished work', () => {
    assert.equal(canClaim(task({ status: 'done' }), OFFICER), false)
    assert.equal(canClaim(task({ status: 'cancelled' }), OFFICER), false)
  })

  it('tolerates a missing officer or task', () => {
    assert.equal(canClaim(null, OFFICER), false)
    assert.equal(canClaim(task(), null), false)
  })
})

describe('canChangeStatus: only the officer who claimed it', () => {
  const mine = task({ ownerUserId: OFFICER.id, status: 'in_progress' })

  it('offers status buttons to the claimer', () => {
    assert.equal(canChangeStatus(mine, OFFICER), true)
  })

  it('NEVER OFFERS THEM TO A COLLEAGUE', () => {
    assert.equal(canChangeStatus(mine, { id: 'USR-9', departmentId: 'D002' }), false)
  })

  it('NEVER OFFERS THEM ON AN UNCLAIMED TASK', () => {
    assert.equal(canChangeStatus(task({ ownerUserId: null }), OFFICER), false)
  })

  it('never offers them on settled work', () => {
    assert.equal(canChangeStatus(task({ ownerUserId: OFFICER.id, status: 'done' }), OFFICER), false)
  })
})

describe('canTransfer', () => {
  it('any officer of the holding department may transfer', () => {
    assert.equal(canTransfer(task(), OFFICER), true)
    assert.equal(canTransfer(task({ ownerUserId: 'USR-9' }), OFFICER), true)
  })

  it('another department may not', () => {
    assert.equal(canTransfer(task(), OTHER), false)
  })

  it('settled work cannot move', () => {
    assert.equal(canTransfer(task({ status: 'done' }), OFFICER), false)
  })
})

describe('allowedTransitions mirrors the server table exactly', () => {
  it('BLOCKED OFFERS ONLY CANCEL - never ready, never done', () => {
    assert.deepEqual([...allowedTransitions('blocked')], ['cancelled'])
  })

  it('ready starts, in-progress finishes', () => {
    assert.deepEqual([...allowedTransitions('ready')], ['in_progress', 'cancelled'])
    assert.deepEqual([...allowedTransitions('in_progress')], ['done', 'cancelled'])
  })

  it('terminal states offer nothing', () => {
    assert.deepEqual([...allowedTransitions('done')], [])
    assert.deepEqual([...allowedTransitions('cancelled')], [])
  })

  it('an unknown status offers nothing rather than guessing', () => {
    assert.deepEqual([...allowedTransitions('invented')], [])
  })
})

// ===========================================================================
// 2. Counts and filters
// ===========================================================================

describe('summarise: the counts the header shows', () => {
  const board = [
    task({ id: 'TSK-a', status: 'ready' }),
    task({ id: 'TSK-b', status: 'in_progress', ownerUserId: OFFICER.id }),
    task({ id: 'TSK-c', status: 'blocked', waitingOn: 'TSK-a' }),
    task({ id: 'TSK-d', status: 'ready', overdue: true }),
    task({ id: 'TSK-e', status: 'done', ownerUserId: OFFICER.id }),
    task({ id: 'TSK-f', status: 'cancelled' }),
  ]

  it('counts every category from the rows themselves', () => {
    const counts = summarise(board, OFFICER)
    assert.equal(counts.total, 6)
    assert.equal(counts.unassigned, 3, 'ready, blocked and overdue, none claimed')
    assert.equal(counts.mine, 1, 'finished work is not outstanding work')
    assert.equal(counts.blocked, 1)
    assert.equal(counts.overdue, 1)
    assert.equal(counts.completed, 1)
    assert.equal(counts.cancelled, 1)
  })

  it('A FINISHED TASK IS NEITHER UNASSIGNED NOR MINE', () => {
    const counts = summarise([task({ status: 'done' })], OFFICER)
    assert.equal(counts.unassigned, 0)
    assert.equal(counts.mine, 0)
  })

  it('tolerates junk', () => {
    assert.equal(summarise(undefined, OFFICER).total, 0)
    assert.equal(summarise([], null).total, 0)
  })
})

describe('applyFilter', () => {
  const board = [
    task({ id: 'TSK-a', status: 'ready' }),
    task({ id: 'TSK-b', status: 'blocked' }),
    task({ id: 'TSK-c', status: 'in_progress', ownerUserId: OFFICER.id }),
    task({ id: 'TSK-d', status: 'done' }),
    task({ id: 'TSK-e', status: 'ready', overdue: true }),
  ]

  it('each filter selects what its label promises', () => {
    assert.equal(applyFilter(board, 'all', OFFICER).length, 5)
    assert.deepEqual(applyFilter(board, 'unassigned', OFFICER).map((t) => t.id), ['TSK-a', 'TSK-b', 'TSK-e'])
    assert.deepEqual(applyFilter(board, 'mine', OFFICER).map((t) => t.id), ['TSK-c'])
    assert.deepEqual(applyFilter(board, 'blocked', OFFICER).map((t) => t.id), ['TSK-b'])
    assert.deepEqual(applyFilter(board, 'overdue', OFFICER).map((t) => t.id), ['TSK-e'])
    assert.deepEqual(applyFilter(board, 'completed', OFFICER).map((t) => t.id), ['TSK-d'])
  })

  it('an unknown filter shows everything rather than nothing', () => {
    assert.equal(applyFilter(board, 'nonsense', OFFICER).length, 5)
  })

  it('every filter in the set has a label', () => {
    for (const [key, filter] of Object.entries(TASK_FILTERS)) {
      assert.equal(typeof filter.label, 'string', key)
      assert.equal(typeof filter.match, 'function', key)
    }
  })
})

// ===========================================================================
// 3. Explanations
// ===========================================================================

describe('waitingText: the server’s sentence wins', () => {
  it('uses blockedReason when the server supplied one', () => {
    const text = waitingText(task({ status: 'blocked', blockedReason: 'Waiting on TSK-pipe (ready).' }))
    assert.equal(text, 'Waiting on TSK-pipe (ready).')
  })

  it('falls back to the dependency id only when there is no sentence', () => {
    assert.equal(waitingText(task({ status: 'blocked', waitingOn: 'TSK-pipe' })), 'Waiting on TSK-pipe.')
  })

  it('says nothing for a task that is not blocked', () => {
    assert.equal(waitingText(task()), null)
    assert.equal(waitingText(null), null)
  })
})

describe('outstandingText: why the complaint cannot close', () => {
  it('names the single outstanding task', () => {
    const text = outstandingText([{ id: 'TSK-1', departmentId: 'D002' }])
    assert.match(text, /cannot be closed/)
    assert.match(text, /TSK-1 \(D002\)/)
  })

  it('counts and names several', () => {
    const text = outstandingText([
      { id: 'TSK-1', departmentId: 'D002' },
      { id: 'TSK-2', departmentId: 'D001' },
    ])
    assert.match(text, /2 required tasks/)
    assert.match(text, /TSK-1/)
    assert.match(text, /TSK-2/)
  })

  it('SAYS NOTHING when nothing is outstanding', () => {
    assert.equal(outstandingText([]), null)
    assert.equal(outstandingText(undefined), null)
  })
})

describe('refusalText and shouldReload', () => {
  it('PREFERS THE SERVER’S OWN MESSAGE', () => {
    assert.equal(
      refusalText({ message: 'Another officer claimed this task first.', code: 'ALREADY_CLAIMED' }),
      'Another officer claimed this task first.',
    )
  })

  it('falls back to a code only when there is no message', () => {
    assert.match(refusalText({ code: 'NOT_TASK_OWNER' }), /claimed this task/)
  })

  it('never shows an empty error', () => {
    assert.ok(refusalText({}).length > 0)
    assert.ok(refusalText(undefined).length > 0)
  })

  it('A 409 OR 403 TRIGGERS A RELOAD - the task moved underneath the officer', () => {
    assert.equal(shouldReload({ status: 409 }), true)
    assert.equal(shouldReload({ status: 403 }), true)
    assert.equal(shouldReload({ status: 500 }), false)
    assert.equal(shouldReload({ status: 0 }), false)
  })
})

describe('statusLabel', () => {
  it('turns API values into words', () => {
    assert.equal(statusLabel('in_progress'), 'In progress')
    assert.equal(statusLabel('done'), 'Completed')
    assert.equal(statusLabel('blocked'), 'Blocked')
  })

  it('passes an unknown status through rather than hiding it', () => {
    assert.equal(statusLabel('invented'), 'invented')
  })
})

describe('isMine / isSettled', () => {
  it('isMine needs both ids', () => {
    assert.equal(isMine(task({ ownerUserId: 'USR-1' }), OFFICER), true)
    assert.equal(isMine(task({ ownerUserId: null }), OFFICER), false)
    assert.equal(isMine(task({ ownerUserId: 'USR-1' }), null), false)
  })

  it('isSettled covers both terminal states', () => {
    assert.equal(isSettled(task({ status: 'done' })), true)
    assert.equal(isSettled(task({ status: 'cancelled' })), true)
    assert.equal(isSettled(task({ status: 'blocked' })), false)
  })
})

// ===========================================================================
// 4. Static source assertions
// ===========================================================================

describe('the board screen', () => {
  const body = read('officer/OfficerTasks.jsx')

  it('reads the real endpoints and nothing else', () => {
    assert.ok(body.includes('api.listDepartmentTasks()'))
    assert.ok(body.includes('api.claimDepartmentTask('))
    assert.ok(body.includes('api.setDepartmentTaskStatus('))
    assert.ok(body.includes('api.transferDepartmentTask('))
  })

  it('HARDCODES NO TASK, DEPARTMENT OR COUNT', () => {
    const source = code('officer/OfficerTasks.jsx')
    for (const invented of ['D001', 'D002', 'TSK-', 'Repair the pipe', 'Water Supply']) {
      assert.ok(!source.includes(invented), `must not hardcode ${invented}`)
    }
  })

  it('has loading, empty, error and retry states', () => {
    assert.ok(body.includes('SkeletonRows'), 'loading')
    assert.ok(body.includes('EmptyState'), 'empty')
    assert.ok(body.includes("role=\"alert\""), 'error')
    assert.ok(body.includes('Try again'), 'retry')
    assert.ok(body.includes('onClick={load}'), 'retry re-reads')
  })

  it('PREVENTS DOUBLE SUBMISSION', () => {
    assert.ok(body.includes('if (busyId) return'), 'a second click while one is in flight does nothing')
    assert.ok(body.includes('disabled={busy || anyBusy}'), 'buttons disable during any action')
  })

  it('RELOADS AFTER A 409 OR 403 rather than leaving a stale row', () => {
    assert.ok(body.includes('if (shouldReload(requestError)) await load()'))
  })

  it('DOES NOT CLEAR THE BOARD when a refresh fails', () => {
    const loadFn = body.slice(body.indexOf('const load = useCallback'), body.indexOf('useEffect'))
    assert.ok(!loadFn.includes('setTasks([])'), 'the last good board stays on screen')
  })

  it('shows all five required counts', () => {
    for (const label of ['Unassigned', 'Mine', 'Blocked', 'Overdue', 'Completed']) {
      assert.ok(body.includes(`label="${label}"`), label)
    }
  })

  it('EXPOSES NO OWNER FIELD a user could edit', () => {
    // An owner appears only by that officer claiming the task.
    assert.ok(!/ownerUserId=\{/.test(body), 'owner is never bound to an input')
    assert.ok(!body.includes('setOwner'), 'there is no owner setter')
  })
})

describe('the case-drawer panel', () => {
  const body = read('officer/OfficerTaskPanel.jsx')

  it('reads the scoped per-grievance endpoint', () => {
    assert.ok(body.includes('api.listDepartmentGrievanceTasks(grievanceId)'))
  })

  it('SAYS WHY THE COMPLAINT CANNOT CLOSE', () => {
    assert.ok(body.includes('outstandingText(payload?.pending)'))
    assert.ok(body.includes('can be closed'))
  })

  it('shows department, status, owner, due date and blocked reason', () => {
    assert.ok(body.includes('task.departmentId'))
    assert.ok(body.includes('statusLabel(task.status)'))
    assert.ok(body.includes('task.ownerUserId'))
    assert.ok(body.includes('task.dueAt'))
    assert.ok(body.includes('waitingText(task)'))
  })

  it('has its own loading and error states, so a task fault never hides the case', () => {
    assert.ok(body.includes("state === 'loading'"))
    assert.ok(body.includes("state === 'error'"))
    assert.ok(body.includes('Try again'))
  })

  it('OFFERS NO TRANSFER HERE - a reason needs room to be written', () => {
    assert.ok(!body.includes('transferDepartmentTask'))
  })

  it('matches the existing panel contract: announce re-reads, in the effect', () => {
    // The same shape DuplicatePanel and ProposalPanel use: load() depends on
    // the id, and the effect depends on the drawer's counter.
    assert.ok(body.includes('}, [grievanceId])'))
    assert.ok(body.includes('}, [load, announce])'))
  })

  it('READS THE ENVELOPE BY NAME, never `result?.data`', () => {
    // apiEnvelopeContract.test.js bans that variable name because it is how a
    // double-unwrap bug reads.
    assert.ok(body.includes('envelope?.data'))
    assert.ok(!body.includes('result?.data'))
  })
})

describe('the transfer form', () => {
  const body = read('officer/OfficerTasks.jsx')

  it('REQUIRES A REASON BEFORE SENDING', () => {
    assert.ok(body.includes('if (!reason.trim())'))
    assert.ok(body.includes('Please say why this task is moving.'))
  })

  it('NEVER DISCARDS WHAT WAS TYPED when the transfer is refused', () => {
    const submit = body.slice(body.indexOf('function submitTransfer'), body.indexOf('return (\n    <div className="task-detail"'))
    assert.ok(!submit.includes('setReason(\'\')'), 'the reason survives a refusal')
    assert.ok(!submit.includes('setDepartment(\'\')'), 'the destination survives too')
  })

  it('sends the reason under the key the route requires', () => {
    assert.ok(body.includes('api.transferDepartmentTask(task.id, { departmentId, note })'))
  })
})

describe('routing and navigation', () => {
  it('the task page is inside the officer subtree', () => {
    const app = read('App.jsx')
    const officerBlock = app.slice(app.indexOf('<Route path="officer"'), app.indexOf('<Route path="admin"'))
    assert.ok(officerBlock.includes('<Route path="tasks" element={<OfficerTasks />} />'))
  })

  it('the navigation links to it', () => {
    const nav = read('officer/OfficerNav.jsx')
    assert.ok(nav.includes("to: '/officer/tasks'"))
    assert.ok(nav.includes("label: 'Department tasks'"))
  })

  it('THERE IS NO ADMIN OR CITIZEN TASK ROUTE', () => {
    const app = read('App.jsx')
    const adminBlock = app.slice(app.indexOf('<Route path="admin"'))
    assert.ok(!adminBlock.includes('OfficerTasks'), 'no admin task screen')
    const citizenBlock = app.slice(app.indexOf('<Route path="app"'), app.indexOf('<Route path="officer"'))
    assert.ok(!citizenBlock.includes('Task'), 'no citizen task screen')
  })
})

describe('the API client', () => {
  const body = read('api/client.js')

  it('exposes exactly the endpoints the server defines', () => {
    for (const name of [
      'listDepartmentTasks',
      'getDepartmentTask',
      'claimDepartmentTask',
      'setDepartmentTaskStatus',
      'transferDepartmentTask',
      'listDepartmentGrievanceTasks',
      'getGrievanceTasks',
    ]) {
      assert.ok(body.includes(`${name}:`), name)
    }
  })

  it('ENCODES EVERY ID into the path', () => {
    const region = body.slice(body.indexOf('listDepartmentTasks:'), body.indexOf('getGrievanceTasks:'))
    const calls = region.match(/\$\{[^}]+\}/g) ?? []
    for (const call of calls) {
      assert.ok(call.includes('encodeURIComponent'), `unencoded interpolation: ${call}`)
    }
  })

  it('CARRIES NO OWNER FIELD on any task call', () => {
    const region = body.slice(body.indexOf('listDepartmentTasks:'), body.indexOf('getGrievanceTasks:'))
    assert.ok(!region.includes('ownerUserId'), 'a caller cannot nominate an owner')
  })
})

describe('the browser authorises nothing', () => {
  it('no task screen decides a role or a department for itself', () => {
    for (const relative of ['officer/OfficerTasks.jsx', 'officer/OfficerTaskPanel.jsx']) {
      const source = code(relative)
      assert.ok(!source.includes("role === 'admin'"), `${relative} must not branch on role`)
      assert.ok(!source.includes('requireRole'), `${relative} must not imitate a guard`)
    }
  })

  it('every action handler has a catch that surfaces the server’s refusal', () => {
    for (const relative of ['officer/OfficerTasks.jsx', 'officer/OfficerTaskPanel.jsx']) {
      const body = read(relative)
      assert.ok(body.includes('refusalText(requestError)'), `${relative} shows the server's reason`)
    }
  })

  it('taskLogic.js is pure: no fetch, no storage, no React', () => {
    const body = read('officer/taskLogic.js')
    for (const token of ['fetch(', 'localStorage', 'sessionStorage', 'useState', 'import ']) {
      assert.ok(!body.includes(token), `taskLogic.js must not use ${token}`)
    }
  })
})
