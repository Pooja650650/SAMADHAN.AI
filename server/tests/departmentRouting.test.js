import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// PHASE 2: a citizen complaint reaches the right OFFICIAL department, and the
// department id survives persistence.
//
// WHY THIS SUITE EXISTS. The resolver and the assessment were each tested in
// isolation, but nothing asserted the whole chain - untrusted citizen text,
// through the category resolver and the policy gate, into the grievances table
// and back out again. That chain is what every department-scoped officer queue
// depends on: they key on grievances.department_id and on nothing else.
//
// THE DEPARTMENT IS NEVER TAKEN FROM THE CITIZEN. It is derived from the
// official Category Master, loaded here from the tracked CSVs. The free-text
// `department` column that agents/triage.js writes is a DISPLAY name from a
// different vocabulary and is deliberately not asserted against department_id.
//
// Same approved harness as pipelineAudit.test.js: createTemporaryDatabase
// points DATABASE_PATH at a fresh temp directory BEFORE the first dynamic
// import, so db.js can never open the live samadhan.db. No server is started.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({
  label: 'department-routing',
  env: { LLM_API_KEY: undefined },
})

const { db } = await openDatabase()
const { runIntake } = await import('../src/agents/pipeline.js')
const { getGrievance } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { readCsvFile } = await import('../src/data/csv.js')
const { CATEGORY_MASTER_SCHEMA, DEPARTMENT_DIRECTORY_SCHEMA, applySchema } = await import(
  '../src/data/schema.js'
)
const { toCitizenGrievance } = await import('../src/citizen.js')

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

// THE REAL OFFICIAL DATASETS, not a fixture. The point of this suite is that
// the shipped Category Master routes real wording to real departments.
const categories = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(file('grievance_category_master.csv'), {
    requiredColumns: CATEGORY_MASTER_SCHEMA.required,
  }).rows,
)
const departments = applySchema(
  DEPARTMENT_DIRECTORY_SCHEMA,
  readCsvFile(file('department_directory.csv'), {
    requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
  }).rows,
)
setLookups(buildLookupsFromRows({ categories, departments }))

// No real person's details. Every value here is invented and the e-mail domain
// is .invalid, which can never resolve.
const base = (overrides = {}) => ({
  title: 'Complaint',
  description: '',
  citizen: 'Test Citizen',
  email: 'test.citizen@example.invalid',
  phone: '+91 00000 00000',
  location: 'Ward 1, Nanded',
  category: 'Infrastructure',
  channel: 'Web',
  ...overrides,
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** Read the COLUMN, not the projection: getGrievance() does not expose it. */
const columnsOf = (id) =>
  db.prepare('SELECT category_id, department_id, policy_decision, policy_reason FROM grievances WHERE id = ?').get(id)

async function submit(title, description) {
  const created = await runIntake(base({ title, description }))
  await settle()
  return created
}

describe('PHASE 2: an official department is resolved and persisted', () => {
  it('ROADS: a pothole complaint is persisted as D001', async () => {
    const created = await submit(
      'Pothole on our road',
      'There is a deep pothole on the road and the infrastructure is damaged.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, 'C001')
    assert.equal(row.department_id, 'D001')
  })

  it('WATER SUPPLY: an irregular-supply complaint is persisted as D002', async () => {
    const created = await submit(
      'No water',
      'Water supply is irregular and the pressure is very low.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, 'C004')
    assert.equal(row.department_id, 'D002')
  })

  it('SANITATION: a missed-collection complaint is persisted as D003', async () => {
    const created = await submit(
      'Waste not collected',
      'Our waste collection was missed again this week.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, 'C006')
    assert.equal(row.department_id, 'D003')
  })

  it('THE DEPARTMENT SURVIVES RETRIEVAL, not just the write', async () => {
    const created = await submit(
      'Pipeline leak',
      'There is a pipeline leakage on our street.',
    )
    // Written...
    assert.equal(columnsOf(created.id).department_id, 'D002')
    // ...and still there on a fresh read through the repository.
    const reread = getGrievance(created.id)
    assert.equal(reread.id, created.id)
    assert.equal(reread.categoryId, 'C003')
    assert.equal(columnsOf(created.id).department_id, 'D002')
  })
})

describe('PHASE 2: ambiguity and sensitivity are not forced into a department', () => {
  it('CROSS-DEPARTMENT AMBIGUITY stays unresolved and goes to human review', async () => {
    // C017 is D017 and C018 is D018. Guessing between them would be a routing
    // error that no officer could detect, so nothing is routed at all.
    const created = await submit(
      'Welfare concern',
      'A woman safety and child protection welfare concern.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, null, 'no category is invented')
    assert.equal(row.department_id, null, 'and no department is guessed')
    assert.equal(row.policy_decision, 'HUMAN_REVIEW')
    assert.equal(row.policy_reason, 'G4c')
  })

  it('A SENSITIVE CATEGORY IS STILL NEVER RESOLVED BY THE WEAKEST TIER', async () => {
    // C010 would win this outright, and it is sensitive, so the keyword tier
    // refuses it entirely - no category, and therefore no department either.
    const created = await submit(
      'Electrical hazard',
      'An exposed wire is a serious electrical hazard here.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, null)
    assert.equal(row.department_id, null)
    assert.equal(row.policy_decision, 'HUMAN_REVIEW')
    assert.equal(row.policy_reason, 'G4c')
  })

  it('A SAME-DEPARTMENT TIE ROUTES, BUT STILL RESOLVES NO CATEGORY', async () => {
    // C006 and C007 are both D003. The subcategory is undetermined; the
    // department never was - so the case reaches D003 and still needs a human.
    const created = await submit(
      'Sanitation problem',
      'Garbage and waste are not being collected in our sanitation ward.',
    )
    const row = columnsOf(created.id)
    assert.equal(row.category_id, null)
    assert.equal(row.department_id, 'D003')
    assert.equal(row.policy_reason, 'G4c', 'routing it did not make it enforceable')
  })
})

describe('PHASE 2: the two department fields are not interchangeable', () => {
  it('the display name and the official id come from different vocabularies', async () => {
    const created = await submit(
      'Pothole again',
      'There is a deep pothole on the road and the infrastructure is damaged.',
    )
    const stored = getGrievance(created.id)
    // The display name is whatever agents/triage.js chose; the official id is
    // D001. Asserting only that they are SEPARATE values - the display name is
    // never parsed as an id anywhere, and must not start being.
    assert.equal(columnsOf(created.id).department_id, 'D001')
    assert.equal(typeof stored.department, 'string')
    assert.notEqual(stored.department, 'D001', 'the display column is a name, not an id')
  })

  it('NO POLICY INTERNALS REACH THE CITIZEN with the department', async () => {
    const created = await submit(
      'No water again',
      'Water supply is irregular and the pressure is very low.',
    )
    const view = toCitizenGrievance(getGrievance(created.id))
    for (const field of ['categoryId', 'departmentId', 'policyDecision', 'policyReason', 'slaDays']) {
      assert.ok(!Object.hasOwn(view, field), `${field} must not reach the citizen`)
    }
  })
})

describe('PHASE 2: legacy rows are left alone', () => {
  it('a row with no assessment keeps department_id NULL', () => {
    // Nothing in this change back-fills history. An unassessed row is honestly
    // unrouted, and the officer queues exclude it by design.
    db.prepare(
      `INSERT INTO grievances
         (id, title, description, citizen, category, department, location, status,
          priority, channel, created_at, updated_at, sla_hours, due_at, tags)
       VALUES ('GRV-LEGACY-1','Legacy','Old row','Someone','Infrastructure','Public Works',
               'Ward 9','open','medium','Web','2026-01-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z',72,'2026-01-04T00:00:00.000Z','[]')`,
    ).run()
    const row = columnsOf('GRV-LEGACY-1')
    assert.equal(row.department_id, null)
    assert.equal(row.category_id, null)
  })
})

process.on('exit', () => resetLookups())
