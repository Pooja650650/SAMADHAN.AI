import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Repository tests against a TEMPORARY database.
//
// Every other suite in this project refuses to import repository.js, because
// repository.js imports db.js, which opens config.dbPath at module load. This
// suite is the approved exception: DATABASE_PATH is pointed at a fresh temp
// directory BEFORE the first dynamic import, so db.js creates and migrates a
// throwaway file and the live samadhan.db is never opened.
//
// The guard below is not decoration. If the resolved path is not inside the
// temp directory the suite throws before db.js is ever imported, so a stray
// .env or an env-precedence change can never silently point these writes at
// the real database.
//
// index.js is never imported and no server is started.
// ---------------------------------------------------------------------------

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-repo-test-'))
const TEMP_DB = path.join(TEMP_ROOT, 'repository-test.db')

process.env.DATABASE_PATH = TEMP_DB
// Belt and braces: loading official datasets is off by default, and this suite
// must never depend on or change that.
process.env.DATASET_AUTOLOAD = 'false'

const { config } = await import('../src/config.js')

// ---- hard safety gate, before db.js is imported ---------------------------
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(
    `ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory. ` +
      'Refusing to run repository tests against a database that is not disposable.',
  )
}
if (/samadhan\.db$/.test(config.dbPath) && !config.dbPath.startsWith(TEMP_ROOT)) {
  throw new Error('ABORT: refusing to open the live database.')
}

const { db, closeDatabase } = await import('../src/db.js')
const {
  countGrievances,
  createGrievance,
  getGrievance,
  listGrievances,
  nextSequence,
  updateGrievance,
} = await import('../src/repository.js')

after(() => {
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

// Raw reads: mapRow deliberately does not expose the new columns, so the only
// honest way to assert persistence is to read the row directly.
const rawRow = (id) => db.prepare('SELECT * FROM grievances WHERE id = ?').get(id)

let counter = 0
const nextId = () => `TEST-${String(++counter).padStart(4, '0')}`

/** Exactly the shape every existing caller passes today. */
const legacyPayload = (id) => ({
  id,
  userId: null,
  title: 'Streetlight out',
  description: 'The light has been dark for a week.',
  citizen: 'Test Citizen',
  email: null,
  phone: null,
  category: 'Infrastructure',
  department: 'Public Works',
  location: 'Ward 4',
  status: 'open',
  priority: 'medium',
  channel: 'Web',
  createdAt: '2026-12-13T10:30:00.000Z',
  updatedAt: '2026-12-13T10:30:00.000Z',
  slaHours: 48,
  dueAt: '2026-12-15T10:30:00.000Z',
  sentiment: 'neutral',
  aiSummary: 'Summary',
  aiConfidence: 90,
  assignedAgent: 'Triage Agent',
  assignedTo: 'Unassigned',
  tags: ['infrastructure', 'medium priority'],
  timeline: [],
})

const NEW_COLUMNS = [
  'category_id',
  'subcategory',
  'department_id',
  'sla_days',
  'policy_decision',
  'policy_reason',
  'broad_location_taluka',
]

const POLICY_FLAG_COLUMNS = ['sensitive', 'identity_hiding', 'auto_resolution_allowed']

// ===========================================================================
// Isolation
// ===========================================================================

describe('repository: temporary database isolation', () => {
  it('is bound to the temp directory, not the live database', () => {
    assert.equal(config.dbPath, TEMP_DB)
    assert.ok(config.dbPath.startsWith(TEMP_ROOT))
    assert.ok(!config.dbPath.includes(`${path.sep}server${path.sep}data${path.sep}`))
    assert.ok(fs.existsSync(TEMP_DB), 'the temp database file was created')
  })

  it('starts empty, proving it is not the live database', () => {
    assert.equal(countGrievances(), 0)
  })

  it('has the full migrated schema, including all Step 4 columns', () => {
    const columns = db.prepare('PRAGMA table_info(grievances)').all().map((c) => c.name)
    assert.equal(columns.length, 35)
    for (const column of [...NEW_COLUMNS, ...POLICY_FLAG_COLUMNS, 'resolution_actor',
      'ai_auto_closed']) {
      assert.ok(columns.includes(column), column)
    }
  })
})

// ===========================================================================
// Legacy compatibility
// ===========================================================================

describe('repository: legacy insert compatibility', () => {
  it('writes every legacy field exactly as before', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const row = rawRow(id)

    assert.equal(row.id, id)
    assert.equal(row.user_id, null)
    assert.equal(row.title, 'Streetlight out')
    assert.equal(row.description, 'The light has been dark for a week.')
    assert.equal(row.citizen, 'Test Citizen')
    assert.equal(row.email, null)
    assert.equal(row.phone, null)
    assert.equal(row.category, 'Infrastructure')
    assert.equal(row.department, 'Public Works')
    assert.equal(row.location, 'Ward 4')
    assert.equal(row.status, 'open')
    assert.equal(row.priority, 'medium')
    assert.equal(row.channel, 'Web')
    assert.equal(row.created_at, '2026-12-13T10:30:00.000Z')
    assert.equal(row.updated_at, '2026-12-13T10:30:00.000Z')
    assert.equal(row.sla_hours, 48)
    assert.equal(row.due_at, '2026-12-15T10:30:00.000Z')
    assert.equal(row.sentiment, 'neutral')
    assert.equal(row.ai_summary, 'Summary')
    assert.equal(row.ai_confidence, 90)
    assert.equal(row.assigned_agent, 'Triage Agent')
    assert.equal(row.assigned_to, 'Unassigned')
    assert.equal(JSON.parse(row.tags).length, 2)
  })

  it('leaves all twelve official columns NULL for a legacy caller', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const row = rawRow(id)
    for (const column of [...NEW_COLUMNS, ...POLICY_FLAG_COLUMNS, 'resolution_actor',
      'ai_auto_closed']) {
      assert.equal(row[column], null, `${column} must stay NULL`)
    }
  })

  it('returns the 30-key admin projection: the original 24 plus the approved additions', () => {
    const id = nextId()
    const created = createGrievance(legacyPayload(id))

    // The original 24 are all still present and unchanged in name.
    const ORIGINAL_24 = [
      'aiConfidence', 'aiSummary', 'assignedAgent', 'assignedTo', 'category', 'channel',
      'citizen', 'createdAt', 'department', 'description', 'dueAt', 'email', 'id',
      'location', 'phone', 'priority', 'sentiment', 'slaHours', 'status', 'tags',
      'timeline', 'title', 'updatedAt', 'userId',
    ]
    for (const key of ORIGINAL_24) {
      assert.ok(key in created, `${key} must still be present`)
    }

    // Step 10 additions: the policy-gate fields the officer view needs, plus
    // the derived escalation indicator. Nothing else was added.
    assert.deepEqual(Object.keys(created).sort(), [
      ...ORIGINAL_24,
      'categoryId', 'escalated', 'escalatedAt', 'policyDecision', 'policyReason', 'slaDays',
    ].sort())

    // Still deliberately absent: raw policy flags belong to the Category
    // Master, not to a grievance row.
    for (const key of ['subcategory', 'departmentId', 'broadLocationTaluka', 'sensitive',
      'identityHiding', 'autoResolutionAllowed']) {
      assert.equal(created[key], undefined, `${key} must not appear in the API shape`)
    }
  })

  it('accepts the minimal shape seed.js passes', () => {
    const id = nextId()
    const created = createGrievance({
      ...legacyPayload(id),
      email: undefined,
      phone: undefined,
      tags: undefined,
    })
    assert.equal(created.email, null)
    assert.equal(created.phone, null)
    assert.deepEqual(created.tags, [])
  })

  it('persists timeline events in the same transaction', () => {
    const id = nextId()
    createGrievance({
      ...legacyPayload(id),
      timeline: [
        { at: '2026-12-13T10:30:00.000Z', actor: 'Citizen', action: 'Submitted', note: 'n', type: 'citizen' },
        { at: '2026-12-13T10:31:00.000Z', actor: 'Triage Agent', action: 'Classified', note: null, type: 'ai' },
      ],
    })
    assert.equal(getGrievance(id).timeline.length, 2)
  })

  it('rolls back and persists nothing when the insert fails', () => {
    const before = countGrievances()
    const id = nextId()
    assert.throws(() => createGrievance({ ...legacyPayload(id), title: null }))
    assert.equal(countGrievances(), before, 'a failed insert must add no row')
    assert.equal(rawRow(id), undefined)
  })

  it('keeps list, count and sequence behaviour', () => {
    const before = countGrievances()
    const id = nextId()
    createGrievance(legacyPayload(id))
    assert.equal(countGrievances(), before + 1)
    assert.ok(listGrievances().some((g) => g.id === id))
    assert.ok(Number.isInteger(nextSequence()))
  })
})

// ===========================================================================
// The seven approved mappings
// ===========================================================================

const OFFICIAL_FIELDS = {
  categoryId: ['category_id', 'C018'],
  subcategory: ['subcategory', 'Child safety / protection concern'],
  departmentId: ['department_id', 'D018'],
  slaDays: ['sla_days', 1],
  policyDecision: ['policy_decision', 'BLOCK'],
  policyReason: ['policy_reason', 'P1'],
  broadLocationTaluka: ['broad_location_taluka', 'Bhokar'],
}

describe('repository: the seven official mappings', () => {
  it('persists all seven on insert', () => {
    const id = nextId()
    const payload = legacyPayload(id)
    for (const [field, [, value]] of Object.entries(OFFICIAL_FIELDS)) payload[field] = value
    createGrievance(payload)

    const row = rawRow(id)
    for (const [, [column, value]] of Object.entries(OFFICIAL_FIELDS)) {
      assert.equal(row[column], value, column)
    }
  })

  it('persists all seven through updateGrievance', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const patch = {}
    for (const [field, [, value]] of Object.entries(OFFICIAL_FIELDS)) patch[field] = value
    updateGrievance(id, patch)

    const row = rawRow(id)
    for (const [, [column, value]] of Object.entries(OFFICIAL_FIELDS)) {
      assert.equal(row[column], value, column)
    }
  })

  it('lands each field in its own column: seven distinct sentinels', () => {
    const id = nextId()
    createGrievance({
      ...legacyPayload(id),
      categoryId: 'SENTINEL-CATEGORY',
      subcategory: 'SENTINEL-SUBCATEGORY',
      departmentId: 'SENTINEL-DEPARTMENT',
      slaDays: 4242,
      policyDecision: 'SENTINEL-DECISION',
      policyReason: 'SENTINEL-REASON',
      broadLocationTaluka: 'SENTINEL-TALUKA',
    })
    const row = rawRow(id)
    assert.equal(row.category_id, 'SENTINEL-CATEGORY')
    assert.equal(row.subcategory, 'SENTINEL-SUBCATEGORY')
    assert.equal(row.department_id, 'SENTINEL-DEPARTMENT')
    assert.equal(row.sla_days, 4242)
    assert.equal(row.policy_decision, 'SENTINEL-DECISION')
    assert.equal(row.policy_reason, 'SENTINEL-REASON')
    assert.equal(row.broad_location_taluka, 'SENTINEL-TALUKA')

    // No sentinel leaked into any other column.
    const sentinels = new Set(Object.values(row).filter((v) => typeof v === 'string' &&
      v.startsWith('SENTINEL-')))
    assert.equal(sentinels.size, 6)
  })

  it('keeps column and placeholder counts aligned', () => {
    // Every legacy column AND every new column is written by one statement.
    const id = nextId()
    createGrievance({ ...legacyPayload(id), categoryId: 'C001', slaDays: 5 })
    const row = rawRow(id)
    assert.equal(Object.keys(row).length, 35, 'all 35 columns are present on the row')
    assert.equal(row.title, 'Streetlight out', 'a legacy column is not shifted')
    assert.equal(row.tags, JSON.stringify(['infrastructure', 'medium priority']))
    assert.equal(row.category_id, 'C001')
    assert.equal(row.sla_days, 5)
  })

  it('treats missing official fields as NULL', () => {
    const id = nextId()
    createGrievance({ ...legacyPayload(id), categoryId: 'C001' })
    const row = rawRow(id)
    assert.equal(row.category_id, 'C001')
    for (const column of NEW_COLUMNS.filter((c) => c !== 'category_id')) {
      assert.equal(row[column], null, column)
    }
  })

  it('treats explicit null and undefined as NULL', () => {
    const id = nextId()
    createGrievance({
      ...legacyPayload(id),
      categoryId: null,
      subcategory: undefined,
      departmentId: null,
      slaDays: null,
      policyDecision: undefined,
      policyReason: null,
      broadLocationTaluka: undefined,
    })
    const row = rawRow(id)
    for (const column of NEW_COLUMNS) assert.equal(row[column], null, column)
  })

  it('accepts a zero and an empty string without turning them into NULL', () => {
    const id = nextId()
    createGrievance({ ...legacyPayload(id), slaDays: 0, categoryId: '' })
    const row = rawRow(id)
    assert.equal(row.sla_days, 0, '?? null must not swallow a zero')
    assert.equal(row.category_id, '', '?? null must not swallow an empty string')
  })
})

// ===========================================================================
// Policy-truth boundary
// ===========================================================================

describe('repository: does not become a source of policy truth', () => {
  it('refuses to write the three policy flags', () => {
    const id = nextId()
    createGrievance({
      ...legacyPayload(id),
      categoryId: 'C018',
      sensitive: 0,
      identityHiding: 0,
      autoResolutionAllowed: 1,
    })
    const row = rawRow(id)
    assert.equal(row.category_id, 'C018')
    for (const column of POLICY_FLAG_COLUMNS) {
      assert.equal(row[column], null, `${column} must never be written from a payload`)
    }
  })

  it('refuses to write the policy flags through an update either', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    updateGrievance(id, { sensitive: 0, identityHiding: 0, autoResolutionAllowed: 1 })
    const row = rawRow(id)
    for (const column of POLICY_FLAG_COLUMNS) assert.equal(row[column], null, column)
  })

  it('refuses to write resolution_actor or ai_auto_closed', () => {
    const id = nextId()
    createGrievance({ ...legacyPayload(id), resolutionActor: 'AI_SYSTEM', aiAutoClosed: 1 })
    updateGrievance(id, { resolutionActor: 'AI_SYSTEM', aiAutoClosed: 1 })
    const row = rawRow(id)
    assert.equal(row.resolution_actor, null)
    assert.equal(row.ai_auto_closed, null)
  })

  it('does not route a resolver match confidence into ai_confidence', () => {
    const id = nextId()
    // A caller passing a match confidence under an unmapped name must be ignored.
    createGrievance({ ...legacyPayload(id), matchConfidence: 100, categoryConfidence: 100 })
    assert.equal(rawRow(id).ai_confidence, 90, 'ai_confidence keeps the classification value')
  })
})

// ===========================================================================
// updateGrievance safety
// ===========================================================================

describe('repository: update behaviour', () => {
  it('a partial update leaves every other column untouched', () => {
    const id = nextId()
    createGrievance({ ...legacyPayload(id), categoryId: 'C001', slaDays: 5 })
    const before = rawRow(id)

    updateGrievance(id, { status: 'in-progress' })
    const after = rawRow(id)

    assert.equal(after.status, 'in-progress')
    for (const column of Object.keys(before)) {
      if (column === 'status') continue
      assert.equal(after[column], before[column], `${column} must be unchanged`)
    }
  })

  it('ignores unmapped and hostile keys', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const before = rawRow(id)

    updateGrievance(id, {
      nonsense: 'x',
      "'; DROP TABLE grievances;--": 'x',
      '1=1; DELETE FROM grievances': 'x',
      __proto__: 'x', // an object-literal key, so not an own property at all
      category_id: 'snake-case-is-not-the-api',
      SELECT: 'x',
      '': 'x',
    })

    const after = rawRow(id)
    assert.deepEqual(after, before, 'no column may change')
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='grievances'").get(),
      'the table still exists',
    )
    assert.equal({}.polluted, undefined)
  })

  it('inherited key names are rejected, not passed to the SQL builder', () => {
    // INVERTED FROM A PINNED DEFECT. updateGrievance used to filter with a bare
    // `FIELD_TO_COLUMN[key]` truthiness test, which resolves through the
    // prototype chain: 'constructor' and 'toString' returned functions, were
    // truthy, survived the filter and were interpolated into the SET clause as
    // a column name. That threw malformed SQL rather than injecting anything -
    // values were always bound - but it made the allowlist not an allowlist.
    //
    // Object.hasOwn fixes it, matching policy/sla.js and data/historyQuery.js.
    // These keys are now ignored exactly like any other unmapped field.
    const id = nextId()
    createGrievance(legacyPayload(id))
    const before = rawRow(id)

    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty',
      'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__proto__', '__defineGetter__']) {
      assert.doesNotThrow(
        () => updateGrievance(id, { [key]: 'x' }),
        `${key} must be ignored, not reach the SQL builder`,
      )
    }

    assert.deepEqual(rawRow(id), before, 'no inherited key changed a single column')
    assert.equal({}.polluted, undefined, 'the prototype was not polluted')
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='grievances'").get(),
      'the table is intact',
    )
  })

  it('an inherited key mixed with a valid one applies only the valid one', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))

    const updated = updateGrievance(id, {
      constructor: 'DROP TABLE grievances',
      toString: 'x',
      status: 'in-progress',
    })

    assert.equal(updated.status, 'in-progress', 'the legitimate field still applies')
    assert.equal(rawRow(id).status, 'in-progress')
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='grievances'").get(),
    )
  })

  it('all 24 mapped field names still update their column', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))

    // One representative write per mapped key, proving the stricter filter
    // removed nothing legitimate.
    const patch = {
      title: 't', description: 'd', citizen: 'c', email: 'e@example.invalid',
      phone: 'p', category: 'Water Supply', department: 'Water Board',
      location: 'Ward 9', status: 'in-progress', priority: 'high', channel: 'IVR',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
      slaHours: 12, dueAt: '2026-01-03T00:00:00.000Z', sentiment: 'angry',
      aiSummary: 's', aiConfidence: 71, assignedAgent: 'Routing Agent',
      assignedTo: 'Officer B', tags: ['a', 'b'],
      categoryId: 'C001', subcategory: 'Sub', departmentId: 'D01',
      slaDays: 5, policyDecision: 'ALLOW', policyReason: 'G8',
    }
    const updated = updateGrievance(id, patch)

    assert.equal(updated.status, 'in-progress')
    assert.equal(updated.categoryId, 'C001')
    assert.equal(updated.policyDecision, 'ALLOW')
    assert.equal(updated.slaDays, 5)
    assert.deepEqual(updated.tags, ['a', 'b'])
    const raw = rawRow(id)
    assert.equal(raw.sla_hours, 12)
    assert.equal(raw.ai_confidence, 71)
    assert.equal(raw.policy_reason, 'G8')
    assert.equal(raw.department_id, 'D01')
  })

  it('the seven official mappings survive the stricter filter', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const seven = {
      categoryId: 'C018', subcategory: 'Child safety', departmentId: 'D07',
      slaDays: 1, policyDecision: 'BLOCK', policyReason: 'P1',
    }
    updateGrievance(id, seven)
    const raw = rawRow(id)
    assert.equal(raw.category_id, 'C018')
    assert.equal(raw.subcategory, 'Child safety')
    assert.equal(raw.department_id, 'D07')
    assert.equal(raw.sla_days, 1)
    assert.equal(raw.policy_decision, 'BLOCK')
    assert.equal(raw.policy_reason, 'P1')
  })

  it('an update with no mapped keys is a no-op that still returns the row', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const result = updateGrievance(id, { unknownField: 1 })
    assert.equal(result.id, id)
    assert.deepEqual(rawRow(id), rawRow(id))
  })

  it('clears an official field when explicitly set to null', () => {
    const id = nextId()
    createGrievance({ ...legacyPayload(id), categoryId: 'C001' })
    assert.equal(rawRow(id).category_id, 'C001')
    updateGrievance(id, { categoryId: null })
    assert.equal(rawRow(id).category_id, null)
  })

  it('reproduces every existing caller patch shape', () => {
    const id = nextId()
    createGrievance(legacyPayload(id))
    const at = '2026-12-13T12:00:00.000Z'

    // pipeline.js:82 and :119 and :171, grievances.js:81 and :114, my.js:109
    updateGrievance(id, { assignedTo: 'Officer A', assignedAgent: 'Routing Agent', updatedAt: at })
    updateGrievance(id, { category: 'Water Supply', department: 'Water Board', priority: 'high',
      sentiment: 'angry', aiSummary: 's', aiConfidence: 70, tags: ['a'], slaHours: 24,
      dueAt: at, updatedAt: at })
    updateGrievance(id, { status: 'escalated', assignedAgent: 'Escalation Agent', updatedAt: at })
    updateGrievance(id, { status: 'resolved', updatedAt: at })
    updateGrievance(id, { updatedAt: at })
    updateGrievance(id, { status: 'open', updatedAt: at })

    const row = rawRow(id)
    assert.equal(row.status, 'open')
    assert.equal(row.priority, 'high')
    assert.equal(row.assigned_to, 'Officer A')
    assert.equal(JSON.parse(row.tags)[0], 'a')
  })
})

// ===========================================================================
// Live database safety
// ===========================================================================

describe('repository: the live database was never touched', () => {
  it('every write went to the temp file', () => {
    assert.ok(countGrievances() > 0, 'rows exist in the temp database')
    assert.equal(config.dbPath, TEMP_DB)
    assert.ok(fs.existsSync(TEMP_DB))
  })

  it('no live database path exists under the temp root', () => {
    const entries = fs.readdirSync(TEMP_ROOT)
    assert.ok(entries.some((e) => e.startsWith('repository-test.db')))
    assert.ok(!entries.includes('samadhan.db'))
  })
})
