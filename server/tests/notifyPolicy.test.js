import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3D — the NOTIFY policy gate, OBSERVE ONLY.
//
// The single most important property asserted here: a notification is created
// under EVERY gate outcome. The gate records; it never intercepts.
//
// Temporary database only, guarded before the first DB-dependent import.
// index.js is never imported and no server is started. Lookups are SYNTHETIC
// rows built in memory - no official dataset file is read and nothing is
// loaded into any database - which also lets the sensitive and
// identity_hiding flags be set exactly where a test needs them.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-notify-'))
const TEMP_DB = path.join(TEMP_ROOT, 'notify-policy.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { createGrievance, listNotifications, unreadNotificationCount } = await import(
  '../src/repository.js'
)
const { NOTIFY_PROVENANCE, evaluateNotifyPolicy, notifyWithPolicy } = await import(
  '../src/notifyPolicy.js'
)
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { evaluatePolicy } = await import('../src/policy/gate.js')

after(() => {
  resetLookups()
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// ---- synthetic lookups ----------------------------------------------------

const category = (id, over = {}) => ({
  category_id: id,
  category: `Category ${id}`,
  subcategory: 'General',
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  ...over,
})

const LOOKUPS = buildLookupsFromRows({
  categories: [
    category('C001'),
    category('C018', { sensitive: true, auto_resolution_allowed: false }),
    category('C020', { identity_hiding: true }),
  ],
  departments: [{ department_id: 'D01', department_name: 'Public Works' }],
})

const withLookups = (fn) => {
  setLookups(LOOKUPS)
  try {
    return fn()
  } finally {
    resetLookups()
  }
}

// ---- fixtures -------------------------------------------------------------

const NOW = '2026-12-14T10:00:00.000Z'
db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES ('notify-user','U','notify@example.invalid','x','citizen',?,?)`,
).run(NOW, NOW)

let counter = 0
function makeGrievance(categoryId = null) {
  const id = `GRV-NTF-${String(++counter).padStart(4, '0')}`
  createGrievance({
    id,
    userId: 'notify-user',
    title: 'Streetlight is out',
    description: 'Dark at night.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-16T10:00:00.000Z',
    sentiment: 'neutral',
    aiSummary: 's',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
    categoryId,
  })
  return id
}

const notification = (grievanceId) => ({
  userId: 'notify-user',
  grievanceId,
  title: 'Complaint registered',
  message: `Your complaint ${grievanceId} has been registered.`,
  type: 'submitted',
  createdAt: NOW,
})

const auditFor = (grievanceId) =>
  db.prepare("SELECT * FROM audit_log WHERE grievance_id=? AND action='NOTIFY'").all(grievanceId)

const notificationsFor = (grievanceId) =>
  db.prepare('SELECT * FROM notifications WHERE grievance_id=?').all(grievanceId)

// ===========================================================================
// The gate contract (pure)
// ===========================================================================

describe('notifyPolicy: gate contract', () => {
  const base = {
    actor: 'AI_SYSTEM',
    requestedAction: 'NOTIFY',
    categoryId: 'C001',
    policySource: LOOKUPS.getPolicyFlags('C001'),
  }

  it('G5a: recipientVerified must be the boolean true, nothing else', () => {
    for (const value of [1, 'true', 'yes', {}, [], 'TRUE', undefined, null, false]) {
      const result = evaluatePolicy({
        ...base,
        recipientVerified: value,
        recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
      })
      assert.equal(result.ruleId, 'G5a', `${JSON.stringify(value)} must not count as verified`)
      assert.equal(result.decision, 'HUMAN_REVIEW')
    }
  })

  it('G5b: an untrusted provenance is refused', () => {
    for (const source of ['REQUEST_BODY', 'CITIZEN_SUPPLIED', 'LLM', 'WEBHOOK', 'server_session', '', null]) {
      const result = evaluatePolicy({
        ...base,
        recipientVerified: true,
        recipientVerificationSource: source,
      })
      assert.equal(result.ruleId, 'G5b', `${String(source)} must not be trusted`)
      assert.equal(result.decision, 'HUMAN_REVIEW')
    }
  })

  it('both approved provenance labels are accepted', () => {
    for (const source of [NOTIFY_PROVENANCE.SESSION, NOTIFY_PROVENANCE.DIRECTORY]) {
      const result = evaluatePolicy({ ...base, recipientVerified: true, recipientVerificationSource: source })
      assert.equal(result.decision, 'ALLOW')
      assert.equal(result.ruleId, 'G8')
    }
  })

  it('A1: a CITIZEN may never request NOTIFY', () => {
    const result = evaluatePolicy({
      ...base,
      actor: 'CITIZEN',
      recipientVerified: true,
      recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
    })
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'A1')
    assert.equal(result.requiresHumanReview, true)
  })

  it('G4c: an unknown category is reached BEFORE G5', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'NOTIFY',
      categoryId: 'C999',
      policySource: null,
      recipientVerified: true,
      recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
    })
    assert.equal(result.ruleId, 'G4c', 'category policy precedes recipient verification')
    assert.equal(result.decision, 'HUMAN_REVIEW')
  })

  it('a sensitive known category may ALLOW while still requiring human review', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'NOTIFY',
      categoryId: 'C018',
      policySource: LOOKUPS.getPolicyFlags('C018'),
      recipientVerified: true,
      recipientVerificationSource: NOTIFY_PROVENANCE.DIRECTORY,
    })
    assert.equal(result.decision, 'ALLOW', 'NOTIFY is not blocked for a sensitive category')
    assert.equal(result.requiresHumanReview, true, 'but it still reaches a person')
  })

  it('identity hiding is reported independently of the decision', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'NOTIFY',
      categoryId: 'C020',
      policySource: LOOKUPS.getPolicyFlags('C020'),
      recipientVerified: true,
      recipientVerificationSource: NOTIFY_PROVENANCE.DIRECTORY,
    })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.anonymiseIdentity, true)
  })
})

// ===========================================================================
// D1 — skip entirely when policy cannot be applied
// ===========================================================================

describe('notifyPolicy: D1 skip when lookups are unavailable', () => {
  it('returns null with no lookups at all', () => {
    assert.equal(
      evaluateNotifyPolicy({
        actor: 'AI_SYSTEM',
        categoryId: 'C001',
        recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
        lookups: null,
      }),
      null,
    )
  })

  it('returns null when the lookups are not ready', () => {
    const empty = buildLookupsFromRows({})
    assert.equal(empty.ready, false)
    assert.equal(
      evaluateNotifyPolicy({
        actor: 'AI_SYSTEM',
        categoryId: 'C001',
        recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
        lookups: empty,
      }),
      null,
    )
  })

  it('returns null when the grievance has no resolved category', () => {
    for (const categoryId of [null, undefined, '', 0]) {
      assert.equal(
        evaluateNotifyPolicy({
          actor: 'AI_SYSTEM',
          categoryId,
          recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
          lookups: LOOKUPS,
        }),
        null,
        String(categoryId),
      )
    }
  })

  it('returns null when the id does not resolve to policy flags', () => {
    assert.equal(
      evaluateNotifyPolicy({
        actor: 'AI_SYSTEM',
        categoryId: 'C999',
        recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
        lookups: LOOKUPS,
      }),
      null,
      'an unresolvable id is unavailable policy, not a G4c verdict to record',
    )
  })

  it('a throwing lookup is treated as unavailable, never as an error', () => {
    const hostile = { ready: true, getPolicyFlags() { throw new Error('boom') } }
    assert.doesNotThrow(() =>
      evaluateNotifyPolicy({
        actor: 'AI_SYSTEM',
        categoryId: 'C001',
        recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
        lookups: hostile,
      }),
    )
  })

  it('evaluates normally once lookups ARE available', () => {
    const result = evaluateNotifyPolicy({
      actor: 'AI_SYSTEM',
      categoryId: 'C001',
      recipientVerificationSource: NOTIFY_PROVENANCE.SESSION,
      lookups: LOOKUPS,
    })
    assert.equal(result.decision, 'ALLOW')
  })
})

// ===========================================================================
// THE CENTRAL GUARANTEE — notifications are never suppressed
// ===========================================================================

describe('notifyPolicy: the notification is always created', () => {
  it('ALLOW: created, and the decision is recorded', () => {
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    assert.equal(notificationsFor(id).length, 1)
    assert.equal(auditFor(id).length, 1)
    assert.equal(auditFor(id)[0].decision, 'ALLOW')
  })

  it('HUMAN_REVIEW (sensitive): still created', () => {
    const id = makeGrievance('C018')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.DIRECTORY, categoryId: 'C018', grievanceId: id,
    }))
    assert.equal(notificationsFor(id).length, 1, 'a sensitive case still notifies its owner')
    assert.equal(auditFor(id)[0].requires_human_review, 1)
  })

  it('BLOCK (citizen actor): the notification is STILL created', () => {
    // The decisive anti-suppression case. Even a BLOCK verdict only produces
    // evidence - the citizen is not silenced by it.
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'CITIZEN', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    assert.equal(notificationsFor(id).length, 1, 'BLOCK must never suppress a notification')
    assert.equal(auditFor(id)[0].decision, 'BLOCK')
    assert.equal(auditFor(id)[0].rule_id, 'A1')
  })

  it('skipped evaluation: created, with no audit row at all', () => {
    const id = makeGrievance(null)
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: null, grievanceId: id,
    }))
    assert.equal(notificationsFor(id).length, 1)
    assert.equal(auditFor(id).length, 0, 'no decision is invented, so no review demand is created')
  })

  it('no lookups configured at all: created, with no audit row', () => {
    const id = makeGrievance('C001')
    resetLookups()
    notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    })
    assert.equal(notificationsFor(id).length, 1)
    assert.equal(auditFor(id).length, 0)
  })

  it('returns the notification id, preserving the createNotification contract', () => {
    const id = makeGrievance('C001')
    const result = withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    assert.equal(typeof result, 'number')
    assert.equal(result, notificationsFor(id)[0].id)
  })

  it('content, recipient and timestamp are untouched by the gate', () => {
    const id = makeGrievance('C018')
    const payload = notification(id)
    withLookups(() => notifyWithPolicy(payload, {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.DIRECTORY, categoryId: 'C018', grievanceId: id,
    }))
    const [row] = notificationsFor(id)
    assert.equal(row.user_id, payload.userId)
    assert.equal(row.title, payload.title)
    assert.equal(row.message, payload.message)
    assert.equal(row.type, payload.type)
    assert.equal(row.created_at, payload.createdAt)
    assert.equal(row.read_at, null)
  })

  it('the unread count and citizen read path are unchanged', () => {
    const before = unreadNotificationCount('notify-user')
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    assert.equal(unreadNotificationCount('notify-user'), before + 1)
    // listNotifications maps to the camelCase citizen projection.
    assert.ok(listNotifications('notify-user', 100).some((item) => item.grievanceId === id))
  })

  it('an audit failure still leaves the notification in place', () => {
    // Observation is best-effort by design. A grievanceId too long for the
    // audit identifier pattern makes the audit record invalid.
    const id = makeGrievance('C001')
    const payload = { ...notification(id), grievanceId: 'x'.repeat(200) }
    withLookups(() =>
      assert.doesNotThrow(() =>
        notifyWithPolicy(payload, {
          actor: 'AI_SYSTEM',
          provenance: NOTIFY_PROVENANCE.SESSION,
          categoryId: 'C001',
          grievanceId: 'x'.repeat(200),
        }),
      ),
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE grievance_id=?').get('x'.repeat(200)).n,
      1,
      'the citizen keeps the message even when the evidence cannot be written',
    )
  })
})

// ===========================================================================
// Provenance and audit content
// ===========================================================================

describe('notifyPolicy: audit content', () => {
  it('records SERVER_SESSION provenance and the asserted flag', () => {
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    const [row] = auditFor(id)
    assert.equal(row.recipient_verification_source, 'SERVER_SESSION')
    assert.equal(row.recipient_verified_asserted, 1)
    assert.equal(row.action, 'NOTIFY')
    assert.equal(row.category_id, 'C001')
    assert.equal(row.record_id, id)
  })

  it('records SERVER_RECIPIENT_DIRECTORY provenance', () => {
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'HUMAN_OFFICER', provenance: NOTIFY_PROVENANCE.DIRECTORY, categoryId: 'C001', grievanceId: id,
    }))
    const [row] = auditFor(id)
    assert.equal(row.recipient_verification_source, 'SERVER_RECIPIENT_DIRECTORY')
    assert.equal(row.actor, 'HUMAN_OFFICER')
  })

  it('invents no agent, model or confidence', () => {
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    const [row] = auditFor(id)
    assert.equal(row.agent, null)
    assert.equal(row.model, null)
    assert.equal(row.confidence, null)
    assert.equal(row.trace_id, null)
  })

  it('exactly one audit row per notification', () => {
    const id = makeGrievance('C001')
    withLookups(() => {
      notifyWithPolicy(notification(id), {
        actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
      })
      notifyWithPolicy(notification(id), {
        actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
      })
    })
    assert.equal(notificationsFor(id).length, 2)
    assert.equal(auditFor(id).length, 2)
  })

  it('leaks no complainant identity or message text into the audit log', () => {
    const serialised = JSON.stringify(db.prepare("SELECT * FROM audit_log WHERE action='NOTIFY'").all())
    for (const probe of ['Test Citizen', 'notify@example.invalid', 'Ward 1', 'Streetlight', 'has been registered']) {
      assert.ok(!serialised.includes(probe), `leaked: ${probe}`)
    }
  })
})

// ===========================================================================
// The Needs Attention queue
// ===========================================================================

describe('notifyPolicy: review-demand flow', () => {
  it('a non-ALLOW NOTIFY reaches the Needs Attention queue', async () => {
    const { listReviewQueue } = await import('../src/repository.js')
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'CITIZEN', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    const entry = listReviewQueue().find((item) => item.id === id)
    assert.ok(entry, 'a BLOCK decision is a review demand')
    assert.equal(entry.review.pending, true)
    assert.equal(entry.review.action, 'NOTIFY')
    assert.equal(entry.status, 'open', 'the grievance status is untouched')
  })

  it('a skipped evaluation creates NO queue entry', async () => {
    const { listReviewQueue } = await import('../src/repository.js')
    const id = makeGrievance(null)
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: null, grievanceId: id,
    }))
    assert.equal(
      listReviewQueue().find((item) => item.id === id),
      undefined,
      'unavailable lookups must not flood the queue',
    )
  })

  it('an ALLOW on a non-sensitive category creates no queue entry', async () => {
    const { listReviewQueue } = await import('../src/repository.js')
    const id = makeGrievance('C001')
    withLookups(() => notifyWithPolicy(notification(id), {
      actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION, categoryId: 'C001', grievanceId: id,
    }))
    assert.equal(listReviewQueue().find((item) => item.id === id), undefined)
  })
})
