import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// EXTENSION 01, END TO END: a live policy activation changes where a real
// complaint goes and how long it has.
//
// THE DEMO CHECK FROM THE PARTICIPANT BRIEF, run as a test:
//
//   "Run one open case, apply an update and show the new department, deadline
//    and question."
//
// and the README's routing rule:
//
//   "A match replaces department and SLA days. ... No match means master
//    defaults."
//
// WHAT IS REAL HERE. A real four-file snapshot is activated through the real
// activation path, a real complaint is filed through the real intake pipeline,
// and the department and deadline written to the database are asserted. No
// stubbed policy, no hand-set category, no pre-seeded taluka.
//
// THE PROPERTY THAT MAKES THIS SAFE TO ADD. With no activated policy version
// - the state of every other suite and of a fresh database - the effective
// policy IS the master policy, so routing is byte-for-byte what it was before
// the engine existed. The first test asserts exactly that.
//
// Temporary database only. policy_cases.csv is never read.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const POLICY_DIR = path.join(REPO_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates')
const HAVE_SNAPSHOTS = fs.existsSync(path.join(POLICY_DIR, 'V2'))
const needsSnapshots = HAVE_SNAPSHOTS ? {} : { skip: 'supplied policy snapshots not extracted' }

const { openDatabase } = await createTemporaryDatabase({ label: 'live-policy-routing' })
const { db } = await openDatabase()

const { runIntake } = await import('../src/agents/pipeline.js')
const { activatePolicyVersion } = await import('../src/data/policyActivation.js')
const { getActiveLocalRule, getActiveVersion } = await import('../src/data/policyStore.js')
const { refreshFromDatabase, resetLookups } = await import('../src/data/lookupStore.js')
const { loadDatasets } = await import('../src/data/loader.js')
const { getActivePolicyLocalRule } = await import('../src/repository.js')

after(() => resetLookups())

// The V1 baseline: the original three CSVs, loaded exactly as the server does.
// This is also what supplies the official taluka vocabulary used at intake.
const v1 = loadDatasets(db, { datasetDir: REPO_ROOT })
const HAVE_V1 = v1.ok && (v1.counts?.history ?? 0) > 0
const needsV1 = HAVE_V1 ? {} : { skip: 'the original three CSVs were not loadable' }
refreshFromDatabase(db)

const row = (id) =>
  db
    .prepare(
      `SELECT department_id, sla_days, due_at, created_at, broad_location_taluka, category_id
       FROM grievances WHERE id = ?`,
    )
    .get(id)

/** A pothole complaint whose text names one official taluka. */
const pothole = (taluka) => ({
  title: 'Pothole on the main road',
  description:
    'A deep pothole has opened on the main road and two-wheelers are swerving around it.',
  citizen: 'Test Citizen',
  location: `Main road, ${taluka}`,
  priority: 'medium',
  channel: 'Web',
})

const daysBetween = (fromIso, toIso) =>
  Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 86_400_000)

// ===========================================================================
// 1. Before any activation: nothing changes
// ===========================================================================

describe('extension 01: with no policy version active, routing is the master policy', needsV1, () => {
  it('a complaint routes by the MASTER and no local rule exists to apply', async () => {
    assert.equal(getActiveVersion(db), null, 'precondition: no version activated')

    const g = await runIntake(pothole('Bhokar'))
    const stored = row(g.id)

    assert.equal(stored.broad_location_taluka, 'Bhokar', 'the place resolved')
    assert.equal(getActivePolicyLocalRule(stored.category_id, 'Bhokar'), null, 'no rule exists yet')
    // V1 C001 is Public Works (D001) at 5 days.
    assert.equal(stored.department_id, 'D001')
    assert.equal(stored.sla_days, 5)
    assert.equal(daysBetween(stored.created_at, stored.due_at), 5)
  })
})

// ===========================================================================
// 2. Activate V2: the master itself moves C001 to Road Inspection at 4 days
// ===========================================================================

describe('extension 01: activating V2 changes the department and the deadline', needsSnapshots, () => {
  it('V2 activates and the lookups are rebuilt from committed rows', () => {
    const result = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })
    assert.equal(result.ok, true, JSON.stringify(result.errors?.slice(0, 3)))
    refreshFromDatabase(db)
    assert.equal(getActiveVersion(db).version, 'V2')
  })

  it('NANDED HAS NO LOCAL RULE FOR C001, so the V2 master applies', async () => {
    // The brief's own example: "the district gives the job to Road Inspection,
    // shortens the deadline to four days".
    assert.equal(getActiveLocalRule(db, 'C001', 'Nanded'), null, 'V2 has no C001/Nanded rule')

    const g = await runIntake(pothole('Nanded'))
    const stored = row(g.id)

    assert.equal(stored.category_id, 'C001')
    assert.equal(stored.broad_location_taluka, 'Nanded')
    assert.equal(stored.department_id, 'D021', 'Road Inspection Cell')
    assert.equal(stored.sla_days, 4)
    assert.equal(daysBetween(stored.created_at, stored.due_at), 4)
  })

  it('BHOKAR HAS A LOCAL RULE, and it overrides the master', async () => {
    // V2 local_rules: C001 / Bhokar -> D001 at 3 days, while the V2 master
    // says D021 at 4. The local rule must win.
    const rule = getActiveLocalRule(db, 'C001', 'Bhokar')
    assert.ok(rule, 'V2 carries a C001/Bhokar rule')
    assert.equal(rule.department_id, 'D001')
    assert.equal(rule.sla_days, 3)

    const g = await runIntake(pothole('Bhokar'))
    const stored = row(g.id)

    assert.equal(stored.department_id, 'D001', 'the local rule replaced the department')
    assert.equal(stored.sla_days, 3, 'the local rule replaced the deadline')
    assert.equal(daysBetween(stored.created_at, stored.due_at), 3)
  })

  it('AN UNRESOLVED PLACE CANNOT PICK UP A LOCAL RULE', async () => {
    // No official taluka in the text, so no (category_id, taluka) key exists
    // and the master must apply - never the rule for somewhere else.
    const g = await runIntake({
      ...pothole('Bhokar'),
      location: 'Somewhere nobody can name',
    })
    const stored = row(g.id)
    assert.equal(stored.broad_location_taluka, null)
    assert.equal(stored.department_id, 'D021', 'the V2 master, not the Bhokar rule')
    assert.equal(stored.sla_days, 4)
  })
})

// ===========================================================================
// 3. The deadline is anchored to the ORIGINAL submission (G2)
// ===========================================================================

describe('extension 01: the deadline is always measured from the original date', needsSnapshots, () => {
  it('due_at - created_at equals the effective SLA, not time since activation', async () => {
    const g = await runIntake(pothole('Bhokar'))
    const stored = row(g.id)
    // Three days from when the CITIZEN filed, which is the only anchor.
    assert.equal(daysBetween(stored.created_at, stored.due_at), 3)
    assert.ok(new Date(stored.due_at) > new Date(stored.created_at))
  })
})

// ===========================================================================
// 4. V3 replaces V2 and the rules change with it
// ===========================================================================

describe('extension 01: a later version replaces the earlier rules', needsSnapshots, () => {
  it('V3 activates and C001/Bhokar is no longer the V2 rule', () => {
    const result = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V3' })
    assert.equal(result.ok, true)
    refreshFromDatabase(db)
    assert.equal(getActiveVersion(db).version, 'V3')

    // V3 moves its C001 local rules to a different set of talukas, so the
    // active rule for Bhokar is whatever V3 says - V2's is superseded.
    const v2Rule = db
      .prepare(
        `SELECT department_id FROM policy_local_rules
         WHERE policy_version = 'V2' AND category_id = 'C001' AND taluka = 'Bhokar'`,
      )
      .get()
    assert.ok(v2Rule, 'V2 rules are kept for the version log')
    assert.equal(
      getActiveLocalRule(db, 'C001', 'Bhokar'),
      null,
      'but V2 rules are no longer ACTIVE',
    )
  })

  it('a complaint now follows the V3 master', async () => {
    const g = await runIntake(pothole('Bhokar'))
    const stored = row(g.id)
    // V3 master C001: D021 at 2 days.
    assert.equal(stored.department_id, 'D021')
    assert.equal(stored.sla_days, 2)
    assert.equal(daysBetween(stored.created_at, stored.due_at), 2)
  })

  it('A V3 LOCAL RULE APPLIES WHERE V3 DEFINES ONE', async () => {
    const rule = getActiveLocalRule(db, 'C001', 'Ardhapur')
    assert.ok(rule, 'V3 carries a C001/Ardhapur rule')

    const g = await runIntake(pothole('Ardhapur'))
    const stored = row(g.id)
    assert.equal(stored.department_id, rule.department_id)
    assert.equal(stored.sla_days, rule.sla_days)
  })
})

// ===========================================================================
// 5. A refused activation changes no routing at all
// ===========================================================================

describe('extension 01: a refused update leaves routing untouched', needsSnapshots, () => {
  it('an unknown version is refused and V3 still routes complaints', async () => {
    const before = getActiveVersion(db).version
    const refused = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V97' })
    assert.equal(refused.ok, false)
    assert.equal(getActiveVersion(db).version, before, 'the active version did not move')

    const g = await runIntake(pothole('Bhokar'))
    const stored = row(g.id)
    assert.equal(stored.department_id, 'D021', 'still the V3 master')
    assert.equal(stored.sla_days, 2)
  })
})
