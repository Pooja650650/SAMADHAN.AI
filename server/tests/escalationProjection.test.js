import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Derived escalation indicator, against a TEMPORARY database.
//
// Same approved harness as repository.test.js: DATABASE_PATH is set before the
// first dynamic import, with a hard guard that aborts if the resolved path is
// not inside the temp directory. index.js is never imported, no server starts.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-escproj-'))
const TEMP_DB = path.join(TEMP_ROOT, 'escalation-projection.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { addTimelineEvent, createGrievance, getGrievance, listGrievances, updateGrievance } =
  await import('../src/repository.js')
const { toCitizenGrievance, toCitizenSummary } = await import('../src/citizen.js')
const { AGENT_NAMES } = await import('../src/constants.js')

after(() => {
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

let counter = 0
const nextId = () => `GRV-ESC-${String(++counter).padStart(4, '0')}`
const AT = '2026-12-13T10:30:00.000Z'

const makeGrievance = (overrides = {}) => {
  const id = overrides.id ?? nextId()
  createGrievance({
    id,
    userId: null,
    title: 'Case',
    description: 'Description',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: AT,
    updatedAt: AT,
    slaHours: 48,
    dueAt: '2026-12-15T10:30:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
    ...overrides,
  })
  return id
}

const escalationEvent = (at) => ({
  at,
  actor: AGENT_NAMES.escalation,
  action: 'Escalated to ward officer',
  note: 'n',
  type: 'ai',
})

const rawStatus = (id) => db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status

// ===========================================================================
// The three escalation sources
// ===========================================================================

describe('escalationProjection: all three sources are visible', () => {
  it('new automatic escalation: status unchanged, Escalation Agent event', () => {
    const id = makeGrievance({ status: 'open' })
    addTimelineEvent(id, escalationEvent('2026-12-15T00:00:00.000Z'))

    const g = getGrievance(id)
    assert.equal(g.escalated, true)
    assert.equal(g.escalatedAt, '2026-12-15T00:00:00.000Z')
    assert.equal(g.status, 'open', 'status must NOT be rewritten')
    assert.equal(rawStatus(id), 'open')
  })

  it('legacy automatic escalation: status escalated AND an agent event', () => {
    const id = makeGrievance({ status: 'escalated' })
    addTimelineEvent(id, escalationEvent('2026-12-14T00:00:00.000Z'))

    const g = getGrievance(id)
    assert.equal(g.escalated, true)
    assert.equal(g.escalatedAt, '2026-12-14T00:00:00.000Z')
    assert.equal(g.status, 'escalated', 'the legacy status is preserved, not reset')
  })

  it('manual officer escalation: status escalated, Officer event, no timestamp', () => {
    const id = makeGrievance({ status: 'escalated' })
    addTimelineEvent(id, {
      at: '2026-12-14T09:00:00.000Z',
      actor: 'Officer',
      action: 'Status changed to Escalated',
      note: 'manual',
      type: 'human',
    })

    const g = getGrievance(id)
    assert.equal(g.escalated, true, 'a manual escalation must still show')
    assert.equal(g.escalatedAt, null, 'no Escalation Agent event, so no guessed timestamp')
  })

  it('a case that was never escalated reports false', () => {
    const id = makeGrievance()
    const g = getGrievance(id)
    assert.equal(g.escalated, false)
    assert.equal(g.escalatedAt, null)
  })

  it('ignores timeline events from other actors', () => {
    const id = makeGrievance()
    addTimelineEvent(id, { at: AT, actor: 'Triage Agent', action: 'Classified', note: null, type: 'ai' })
    addTimelineEvent(id, { at: AT, actor: 'Citizen', action: 'Submitted', note: null, type: 'citizen' })
    addTimelineEvent(id, { at: AT, actor: 'Routing Agent', action: 'Routed', note: null, type: 'ai' })

    const g = getGrievance(id)
    assert.equal(g.escalated, false)
    assert.equal(g.escalatedAt, null)
  })

  it('escalatedAt is the latest escalation, in timeline order', () => {
    const id = makeGrievance()
    addTimelineEvent(id, escalationEvent('2026-12-14T00:00:00.000Z'))
    addTimelineEvent(id, escalationEvent('2026-12-18T00:00:00.000Z'))
    addTimelineEvent(id, escalationEvent('2026-12-16T00:00:00.000Z'))

    // selectTimeline orders by (at ASC, id ASC), so the newest instant wins.
    assert.equal(getGrievance(id).escalatedAt, '2026-12-18T00:00:00.000Z')
  })
})

// ===========================================================================
// Status preservation
// ===========================================================================

describe('escalationProjection: status is never written', () => {
  it('deriving the flag changes no stored status', () => {
    const ids = [
      makeGrievance({ status: 'open' }),
      makeGrievance({ status: 'in-progress' }),
      makeGrievance({ status: 'resolved' }),
      makeGrievance({ status: 'escalated' }),
    ]
    const before = ids.map(rawStatus)
    for (const id of ids) addTimelineEvent(id, escalationEvent('2026-12-20T00:00:00.000Z'))
    for (const id of ids) getGrievance(id)
    listGrievances()

    assert.deepEqual(ids.map(rawStatus), before)
  })

  it('an in-progress case keeps its status while showing as escalated', () => {
    const id = makeGrievance({ status: 'in-progress' })
    addTimelineEvent(id, escalationEvent('2026-12-20T00:00:00.000Z'))
    const g = getGrievance(id)
    assert.equal(g.status, 'in-progress')
    assert.equal(g.escalated, true)
  })
})

// ===========================================================================
// Both read paths
// ===========================================================================

describe('escalationProjection: available on every read path', () => {
  it('listGrievances derives it too', () => {
    const id = makeGrievance()
    addTimelineEvent(id, escalationEvent('2026-12-20T00:00:00.000Z'))
    const found = listGrievances().find((g) => g.id === id)
    assert.equal(found.escalated, true)
    assert.equal(found.escalatedAt, '2026-12-20T00:00:00.000Z')
  })

  it('every listed grievance carries both keys', () => {
    for (const g of listGrievances()) {
      assert.equal(typeof g.escalated, 'boolean', g.id)
      assert.ok(g.escalatedAt === null || typeof g.escalatedAt === 'string', g.id)
    }
  })
})

// ===========================================================================
// Citizen projections
// ===========================================================================

describe('escalationProjection: citizen projections', () => {
  it('the citizen detail shows the flag but no internal policy field', () => {
    const id = makeGrievance()
    addTimelineEvent(id, escalationEvent('2026-12-20T00:00:00.000Z'))
    const projected = toCitizenGrievance(getGrievance(id))

    assert.equal(projected.escalated, true)
    assert.equal(projected.escalatedAt, '2026-12-20T00:00:00.000Z')
    for (const key of ['categoryId', 'slaDays', 'policyDecision', 'policyReason',
      'assignedTo', 'assignedAgent', 'aiConfidence', 'email', 'phone', 'citizen']) {
      assert.equal(projected[key], undefined, `${key} must not reach a citizen`)
    }
  })

  it('the citizen summary carries the flag only', () => {
    const id = makeGrievance()
    addTimelineEvent(id, escalationEvent('2026-12-20T00:00:00.000Z'))
    const summary = toCitizenSummary(getGrievance(id))
    assert.equal(summary.escalated, true)
    assert.deepEqual(Object.keys(summary).sort(), [
      'category', 'createdAt', 'department', 'escalated', 'id', 'priority', 'status',
      'title', 'updatedAt',
    ])
  })

  it('a non-escalated case reports false, not undefined', () => {
    const id = makeGrievance()
    const projected = toCitizenGrievance(getGrievance(id))
    assert.equal(projected.escalated, false)
    assert.equal(projected.escalatedAt, null)
    assert.equal(toCitizenSummary(getGrievance(id)).escalated, false)
  })
})

// ===========================================================================
// Admin policy fields
// ===========================================================================

describe('escalationProjection: admin policy fields', () => {
  it('exposes the policy-gate fields, null until the assessment runs', () => {
    const id = makeGrievance()
    const g = getGrievance(id)
    for (const key of ['categoryId', 'slaDays', 'policyDecision', 'policyReason']) {
      assert.ok(key in g, `${key} must be present`)
      assert.equal(g[key], null, `${key} is null before assessment, never invented`)
    }
  })

  it('reports the stored policy decision once written', () => {
    const id = makeGrievance()
    updateGrievance(id, {
      categoryId: 'C018',
      slaDays: 1,
      policyDecision: 'BLOCK',
      policyReason: 'P1',
    })
    const g = getGrievance(id)
    assert.equal(g.categoryId, 'C018')
    assert.equal(g.slaDays, 1)
    assert.equal(g.policyDecision, 'BLOCK')
    assert.equal(g.policyReason, 'P1')
  })

  it('still hides the raw policy flags', () => {
    const id = makeGrievance()
    const g = getGrievance(id)
    for (const key of ['sensitive', 'identityHiding', 'autoResolutionAllowed',
      'subcategory', 'departmentId', 'broadLocationTaluka']) {
      assert.equal(g[key], undefined, `${key} must stay out of the API shape`)
    }
  })
})
