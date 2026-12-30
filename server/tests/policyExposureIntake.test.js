import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// PHASE 2 FOUNDATION: P2-1 lookup exposure and P2-2 official taluka at intake.
//
// THE TWO CLAIMS THIS SUITE DEFENDS:
//
//   P2-1  THE FOUR VERSIONED-SNAPSHOT COLUMNS SURVIVE THE LOOKUP LAYER.
//         They were being fetched by `SELECT *` and then silently dropped by
//         normaliseCategory, so nothing in the running system could read a
//         required field, an evidence mode or an escalation window however
//         carefully a snapshot had been validated. They must now arrive - and
//         a database that predates them, or a V1 row that never had them,
//         must still produce null rather than throwing or inventing a default.
//
//   P2-2  A LIVE COMPLAINT RECORDS THE OFFICIAL PLACE IT CAME FROM, OR NOTHING.
//         `broad_location_taluka` was always NULL for live cases. It is now
//         derived at intake from the citizen's own text by matching the
//         official list - and an unknown, ambiguous or missing location stays
//         NULL, because a guessed place would be reported to a supervisor as a
//         local pattern and would later select a local rule meant for
//         somewhere else.
//
// WHAT THIS SUITE DELIBERATELY DOES NOT TEST, BECAUSE IT DOES NOT EXIST YET:
// local-rule overrides, effective policy, dynamic intake questions, evidence
// modes and the escalation ladder. Exposure is not enforcement.
//
// Temporary database only, established before the first DB-dependent import.
// No official dataset file is read and policy_cases.csv is never touched.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'policy-exposure' })
const { db } = await openDatabase()

const { buildLookups, buildLookupsFromRows } = await import('../src/data/lookup.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups, getLookups } = await import('../src/data/lookupStore.js')
const { resolveTaluka } = await import('../src/policy/locationResolver.js')
const { knownTalukaNames } = await import('../src/repository.js')
const { createMasterRouters } = await import('../src/routes/master.js')
const { requireAuth, hashPassword, createSessionForUser } = await import('../src/auth.js')
const { createUser } = await import('../src/repository.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')

after(() => {
  resetLookups()
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The sixteen official talukas, exactly as the dataset spells them. */
const OFFICIAL_TALUKAS = Object.freeze([
  'Ardhapur', 'Bhokar', 'Biloli', 'Degloor', 'Dharmabad', 'Hadgaon',
  'Himayatnagar', 'Kandhar', 'Kinwat', 'Loha', 'Mahur', 'Mudkhed',
  'Mukhed', 'Naigaon', 'Nanded', 'Umri',
])

const category = (id, name, subcategory, over = {}) => ({
  category_id: id,
  category: name,
  subcategory,
  responsible_department_id: 'D01',
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'MEDIUM',
  ...over,
})

// Five rows with distinct vocabulary: the keyword tier weights a token by
// log(rowCount / documentFrequency), so a one-row master can resolve nothing.
const CATEGORY_ROWS = [
  category('C001', 'Road', 'Pothole', {
    required_fields: 'landmark|access_blocked',
    evidence_mode: 'before_after',
    escalation_hours: '12|6',
    policy_version: 'V4',
  }),
  category('C002', 'Water', 'Pipeline'),
  category('C003', 'Sanitation', 'Garbage'),
  category('C004', 'Electricity', 'Streetlamp'),
  category('C005', 'Safety', 'Stray'),
]
const DEPARTMENTS = [{ department_id: 'D01', department_name: 'Public Works' }]

const LOOKUPS = buildLookupsFromRows({ categories: CATEGORY_ROWS, departments: DEPARTMENTS })
setLookups(LOOKUPS)

const now = new Date().toISOString()
let historySeq = 0
/** One synthetic history row, which is where the official taluka list comes from. */
function seedHistory(taluka, locality = 'Somewhere') {
  historySeq += 1
  db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, broad_location_taluka,
        broad_location_locality, source_file, loaded_at)
     VALUES (?, ?, 'C001', ?, ?, 'synthetic-test', ?)`,
  ).run(`HIST-${historySeq}`, 'A synthetic row used only for its place name.', taluka, locality, now)
}

const storedTaluka = (id) =>
  db.prepare('SELECT broad_location_taluka AS t FROM grievances WHERE id = ?').get(id).t

const storedLocation = (id) =>
  db.prepare('SELECT location AS l FROM grievances WHERE id = ?').get(id).l

// ===========================================================================
// P2-1 - the lookup layer
// ===========================================================================

describe('P2-1: the four versioned-snapshot columns survive normalisation', () => {
  it('a POPULATED row carries all four through, exactly as stored', () => {
    const row = LOOKUPS.getCategory('C001')
    assert.equal(row.required_fields, 'landmark|access_blocked')
    assert.equal(row.evidence_mode, 'before_after')
    assert.equal(row.escalation_hours, '12|6')
    assert.equal(row.policy_version, 'V4')
  })

  it('a row that DEFINES NONE of them reports null, never a default', () => {
    const row = LOOKUPS.getCategory('C002')
    assert.equal(row.required_fields, null)
    assert.equal(row.evidence_mode, null)
    assert.equal(row.escalation_hours, null)
    assert.equal(row.policy_version, null)
  })

  it('getPolicyFlags exposes them, with requiredFields PARSED to an array', () => {
    const flags = LOOKUPS.getPolicyFlags('C001')
    assert.deepEqual([...flags.requiredFields], ['landmark', 'access_blocked'])
    assert.equal(flags.evidenceMode, 'before_after')
    assert.equal(flags.escalationHours, '12|6')
    assert.equal(flags.policyVersion, 'V4')
  })

  it('requiredFields is ALWAYS an array - empty, never null', () => {
    const flags = LOOKUPS.getPolicyFlags('C002')
    assert.ok(Array.isArray(flags.requiredFields))
    assert.deepEqual([...flags.requiredFields], [])
    assert.equal(flags.evidenceMode, null)
  })

  it('requiredFields parsing trims and drops empty segments', () => {
    const rows = [
      category('X01', 'A', 'a', { required_fields: ' landmark | access_blocked ' }),
      category('X02', 'B', 'b', { required_fields: 'landmark||' }),
      category('X03', 'C', 'c', { required_fields: '' }),
    ]
    const l = buildLookupsFromRows({ categories: rows, departments: DEPARTMENTS })
    assert.deepEqual([...l.getPolicyFlags('X01').requiredFields], ['landmark', 'access_blocked'])
    assert.deepEqual([...l.getPolicyFlags('X02').requiredFields], ['landmark'])
    assert.deepEqual([...l.getPolicyFlags('X03').requiredFields], [])
  })

  it('THE SIX ORIGINAL getPolicyFlags KEYS ARE UNCHANGED', () => {
    // The contract every policy module depends on. Widening this object must
    // never rename, retype or drop what was already there.
    const flags = LOOKUPS.getPolicyFlags('C001')
    assert.equal(flags.categoryId, 'C001')
    assert.equal(flags.sensitive, false)
    assert.equal(flags.identityHiding, false)
    assert.equal(flags.autoResolutionAllowed, true)
    assert.equal(flags.slaDays, 5)
    assert.equal(flags.defaultPriority, 'MEDIUM')
    for (const key of [
      'categoryId', 'sensitive', 'identityHiding',
      'autoResolutionAllowed', 'slaDays', 'defaultPriority',
    ]) {
      assert.ok(Object.hasOwn(flags, key), `${key} must still be present`)
    }
  })

  it('an unknown category still returns NULL, not a permissive object', () => {
    assert.equal(LOOKUPS.getPolicyFlags('NOPE'), null)
    assert.equal(LOOKUPS.getCategory('NOPE'), null)
  })

  it('the result stays frozen', () => {
    const flags = LOOKUPS.getPolicyFlags('C001')
    assert.ok(Object.isFrozen(flags))
    assert.ok(Object.isFrozen(flags.requiredFields))
    assert.throws(() => {
      'use strict'
      flags.evidenceMode = 'officer_note'
    })
  })

  it('SAFETY FLAGS ARE STILL COERCED THE CAUTIOUS WAY', () => {
    // The new columns are passed through verbatim; the safety flags must NOT
    // be, and widening the row must not have disturbed them.
    const l = buildLookupsFromRows({
      categories: [category('S01', 'S', 's', {
        sensitive: 'nonsense', identity_hiding: undefined, auto_resolution_allowed: 'rubbish',
      })],
      departments: DEPARTMENTS,
    })
    const flags = l.getPolicyFlags('S01')
    assert.equal(flags.sensitive, true, 'unreadable -> assume sensitive')
    assert.equal(flags.identityHiding, true, 'unreadable -> assume hidden')
    assert.equal(flags.autoResolutionAllowed, false, 'unreadable -> never automate')
  })
})

describe('P2-1: a database that predates the columns still works', () => {
  it('buildLookups on a LEGACY-SHAPED category_master yields null, not a throw', () => {
    // A schema-3 database has no required_fields/evidence_mode/
    // escalation_hours/policy_version columns at all, so `SELECT *` returns
    // rows without those keys. This is the shape normaliseCategory must
    // tolerate, reproduced exactly rather than simulated with nulls.
    const legacy = new (db.constructor)(':memory:')
    legacy.exec(`
      CREATE TABLE category_master (
        category_id TEXT PRIMARY KEY, category TEXT, subcategory TEXT,
        responsible_department_id TEXT, responsible_department TEXT,
        default_assignee TEXT, sla_days INTEGER, sensitive INTEGER,
        identity_hiding INTEGER, default_priority TEXT,
        auto_resolution_allowed INTEGER, policy_note TEXT,
        source_file TEXT, loaded_at TEXT
      );
      CREATE TABLE department_directory (
        department_id TEXT PRIMARY KEY, department_name TEXT,
        source_file TEXT, loaded_at TEXT
      );
      CREATE TABLE grievance_history (grievance_id TEXT PRIMARY KEY);
      INSERT INTO category_master VALUES
        ('C001','Road','Pothole','D01','Public Works','Duty',5,0,0,'MEDIUM',1,NULL,'legacy.csv','${now}');
      INSERT INTO department_directory VALUES ('D01','Public Works','legacy.csv','${now}');
    `)

    const l = buildLookups(legacy)
    assert.equal(l.ready, true)
    const row = l.getCategory('C001')
    assert.equal(row.required_fields, null)
    assert.equal(row.evidence_mode, null)
    assert.equal(row.escalation_hours, null)
    assert.equal(row.policy_version, null)
    const flags = l.getPolicyFlags('C001')
    assert.deepEqual([...flags.requiredFields], [])
    assert.equal(flags.policyVersion, null)
    // And the original six still read correctly off a legacy row.
    assert.equal(flags.sensitive, false)
    assert.equal(flags.slaDays, 5)
    legacy.close()
  })

  it('buildLookups on the CURRENT schema carries a populated row through', () => {
    db.prepare(
      `INSERT INTO category_master
         (category_id, category, subcategory, responsible_department_id, sla_days,
          sensitive, identity_hiding, default_priority, auto_resolution_allowed,
          source_file, loaded_at, required_fields, evidence_mode, escalation_hours, policy_version)
       VALUES ('C900','Road','Pothole','D01',3,0,0,'HIGH',1,'t.csv',?,'landmark','officer_note','48|24','V3')`,
    ).run(now)
    db.prepare(
      `INSERT INTO department_directory (department_id, department_name, source_file, loaded_at, policy_version)
       VALUES ('D01','Public Works','t.csv',?, 'V3')`,
    ).run(now)

    const l = buildLookups(db)
    const flags = l.getPolicyFlags('C900')
    assert.deepEqual([...flags.requiredFields], ['landmark'])
    assert.equal(flags.evidenceMode, 'officer_note')
    assert.equal(flags.escalationHours, '48|24')
    assert.equal(flags.policyVersion, 'V3')

    db.exec(`DELETE FROM category_master WHERE category_id = 'C900'`)
    db.exec(`DELETE FROM department_directory WHERE department_id = 'D01'`)
  })
})

// ===========================================================================
// P2-1 - the category API
// ===========================================================================

describe('P2-1: /api/categories exposes policy fields by role', () => {
  const masters = createMasterRouters({ db, getLookups })

  function makeApp() {
    const app = express()
    app.use(express.json({ limit: '1mb' }))
    app.use(securityHeaders)
    app.use('/api/categories', requireAuth, masters.categoriesRouter)
    app.use((error, req, res, _next) => {
      res.status(error instanceof HttpError ? error.status : 500).json({ error: error.message })
    })
    return app
  }

  const openServers = new Set()
  async function withServer(fn) {
    const server = makeApp().listen(0, '127.0.0.1')
    openServers.add(server)
    try {
      await new Promise((resolve) => server.once('listening', resolve))
      return await fn(`http://127.0.0.1:${server.address().port}`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
      openServers.delete(server)
    }
  }
  after(async () => {
    for (const server of openServers) await new Promise((resolve) => server.close(resolve))
  })

  let seq = 0
  function account(role) {
    seq += 1
    const user = createUser({
      id: `USR-exp-${role}-${seq}`,
      name: `${role} ${seq}`,
      email: `exposure.${role}.${seq}@example.invalid`,
      phone: null,
      passwordHash: hashPassword('a-long-enough-password'),
      role,
      departmentId: null,
      createdAt: now,
      updatedAt: now,
    })
    return createSessionForUser(user.id)
  }

  const get = (base, token) =>
    fetch(`${base}/api/categories`, { headers: { Authorization: `Bearer ${token}` } })

  it('AN ADMIN SEES ALL FOUR', async () => {
    const token = account('admin')
    await withServer(async (base) => {
      const body = await (await get(base, token)).json()
      const row = body.data.find((entry) => entry.categoryId === 'C001')
      assert.deepEqual(row.requiredFields, ['landmark', 'access_blocked'])
      assert.equal(row.evidenceMode, 'before_after')
      assert.equal(row.escalationHours, '12|6')
      assert.equal(row.policyVersion, 'V4')
    })
  })

  it('A CITIZEN SEES ONLY THE QUESTIONS THEY WILL BE ASKED', async () => {
    const token = account('citizen')
    await withServer(async (base) => {
      const response = await get(base, token)
      const text = await response.text()
      const body = JSON.parse(text)
      const row = body.data.find((entry) => entry.categoryId === 'C001')

      assert.deepEqual(row.requiredFields, ['landmark', 'access_blocked'])
      // Officer accountability and internal provenance stay internal.
      assert.equal(row.evidenceMode, undefined)
      assert.equal(row.escalationHours, undefined)
      assert.equal(row.policyVersion, undefined)
      for (const leaked of ['evidenceMode', 'escalationHours', 'policyVersion']) {
        assert.equal(text.includes(leaked), false, `citizen response leaked ${leaked}`)
      }
    })
  })

  it('the pre-existing citizen privacy rule still holds', async () => {
    const token = account('citizen')
    await withServer(async (base) => {
      const text = await (await get(base, token)).text()
      for (const field of [
        'default_assignee', 'defaultAssignee', 'policy_note', 'policyNote',
        'auto_resolution_allowed', 'autoResolutionAllowed',
        'identity_hiding', 'identityHiding',
      ]) {
        assert.equal(text.includes(field), false, `citizen response leaked ${field}`)
      }
    })
  })

  it('a category with no versioned policy reports an empty question list', async () => {
    const token = account('citizen')
    await withServer(async (base) => {
      const body = await (await get(base, token)).json()
      const row = body.data.find((entry) => entry.categoryId === 'C002')
      assert.deepEqual(row.requiredFields, [])
    })
  })
})

// ===========================================================================
// P2-2 - the matcher's semantics, against the real official vocabulary
// ===========================================================================

describe('P2-2: official taluka matching never guesses', () => {
  const resolve = (text) => resolveTaluka(text, OFFICIAL_TALUKAS)

  it('an EXACT name resolves to the official spelling', () => {
    assert.equal(resolve('Bhokar').taluka, 'Bhokar')
    assert.equal(resolve('Nanded').taluka, 'Nanded')
  })

  it('CASE AND SURROUNDING TEXT do not prevent a match', () => {
    assert.equal(resolve('bhokar').taluka, 'Bhokar')
    assert.equal(resolve('BHOKAR').taluka, 'Bhokar')
    assert.equal(resolve('  near the bus stop,   bhokar  ').taluka, 'Bhokar')
    assert.equal(resolve('Ward 7, Nanded.').taluka, 'Nanded')
  })

  it('the OFFICIAL spelling is returned, never the citizen their own casing', () => {
    const r = resolve('complaint from mukhed area')
    assert.equal(r.taluka, 'Mukhed')
  })

  it('AMBIGUOUS text naming two places resolves to NOTHING', () => {
    const r = resolve('between Bhokar and Nanded')
    assert.equal(r.taluka, null)
    assert.equal(r.matchedOn, 'AMBIGUOUS')
    assert.deepEqual([...r.candidates], ['Bhokar', 'Nanded'])
  })

  it('an UNKNOWN place resolves to NOTHING', () => {
    assert.equal(resolve('Springfield').taluka, null)
    assert.equal(resolve('Nandd').taluka, null, 'a near miss is not a match')
  })

  it('a name embedded INSIDE another word is not a match', () => {
    assert.equal(resolve('Lohagarh industrial estate').taluka, null)
  })

  it('MISSING or empty text resolves to NOTHING', () => {
    assert.equal(resolve('').taluka, null)
    assert.equal(resolve('   ').taluka, null)
    assert.equal(resolve(null).taluka, null)
    assert.equal(resolve(undefined).taluka, null)
  })

  it('NO OFFICIAL LIST means no match, never a guess', () => {
    assert.equal(resolveTaluka('Bhokar', []).taluka, null)
    assert.equal(resolveTaluka('Bhokar', []).matchedOn, 'NO_OFFICIAL_NAMES')
  })
})

// ===========================================================================
// P2-2 - persistence through a real intake
// ===========================================================================

describe('P2-2: intake records the official place, or nothing', () => {
  it('WITH NO HISTORY LOADED the intake still succeeds and stores NULL', async () => {
    // Runs FIRST, while grievance_history is still empty: the official list is
    // unavailable, so nothing can resolve - and a citizen must not lose a
    // complaint because a reference table has not been loaded.
    assert.deepEqual(knownTalukaNames(), [], 'precondition: no history yet')
    const g = await runIntake({
      title: 'Pothole near the market',
      description: 'A deep pothole has opened on the road near the market in Bhokar.',
      citizen: 'Test Citizen',
      location: 'Main road, Bhokar',
      priority: 'medium',
      channel: 'Web',
    })
    assert.ok(g.id.startsWith('GRV-'))
    assert.equal(storedTaluka(g.id), null)
    assert.equal(storedLocation(g.id), 'Main road, Bhokar')
  })

  it('AN EXACT OFFICIAL PLACE in the citizen text is stored', async () => {
    for (const taluka of OFFICIAL_TALUKAS) seedHistory(taluka)
    assert.equal(knownTalukaNames().length, 16, 'the official list is now available')

    const g = await runIntake({
      title: 'Pothole near the market',
      description: 'A deep pothole has opened on the road near the market.',
      citizen: 'Test Citizen',
      location: 'Main road, Bhokar',
      priority: 'medium',
      channel: 'Web',
    })
    assert.equal(storedTaluka(g.id), 'Bhokar')
  })

  it('THE CITIZEN FREE TEXT IS PRESERVED EXACTLY', async () => {
    const written = 'Plot 14, near the old well, bhokar'
    const g = await runIntake({
      title: 'Garbage not collected',
      description: 'Garbage has not been collected from our lane for a week.',
      citizen: 'Test Citizen',
      location: written,
      priority: 'medium',
      channel: 'Web',
    })
    assert.equal(storedLocation(g.id), written, 'their words are not replaced')
    assert.equal(storedTaluka(g.id), 'Bhokar', 'the official spelling is recorded separately')
  })

  it('AN UNKNOWN place stays NULL', async () => {
    const g = await runIntake({
      title: 'Streetlamp out',
      description: 'The streetlamp outside has not worked for three nights.',
      citizen: 'Test Citizen',
      location: 'Springfield, somewhere else entirely',
      priority: 'medium',
      channel: 'Web',
    })
    assert.equal(storedTaluka(g.id), null)
  })

  it('AN AMBIGUOUS location stays NULL rather than picking one', async () => {
    const g = await runIntake({
      title: 'Pipeline leak',
      description: 'Water is leaking from the pipeline along the road.',
      citizen: 'Test Citizen',
      location: 'On the road between Bhokar and Nanded',
      priority: 'medium',
      channel: 'Web',
    })
    assert.equal(storedTaluka(g.id), null)
  })

  it('A MISSING location stays NULL', async () => {
    const g = await runIntake({
      title: 'Stray dogs',
      description: 'Stray dogs are gathering near the school gate every evening.',
      citizen: 'Test Citizen',
      location: '',
      priority: 'medium',
      channel: 'Web',
    })
    assert.equal(storedTaluka(g.id), null)
  })

  it('A CLIENT-SUPPLIED TALUKA IS IGNORED', async () => {
    // The server decides this column. A caller that puts one in the payload -
    // today none does, because both intake routes build theirs from named
    // fields - must not be able to write it.
    const g = await runIntake({
      title: 'Pothole again',
      description: 'Another pothole has opened on the same stretch of road.',
      citizen: 'Test Citizen',
      location: 'Main road, Bhokar',
      priority: 'medium',
      channel: 'Web',
      broadLocationTaluka: 'Nanded',
    })
    assert.equal(storedTaluka(g.id), 'Bhokar', 'the matched value wins, not the supplied one')
  })

  it('A FABRICATED taluka with an unresolvable location is refused outright', async () => {
    const g = await runIntake({
      title: 'Broken bench',
      description: 'The bench in the public park is broken and unsafe to sit on.',
      citizen: 'Test Citizen',
      location: 'Springfield',
      priority: 'medium',
      channel: 'Web',
      broadLocationTaluka: 'Nanded',
    })
    assert.equal(storedTaluka(g.id), null, 'an unmatched location stores nothing at all')
  })

  it('HISTORICAL ROWS ARE NOT TOUCHED', () => {
    // Intake writes `grievances`. The history corpus is reference data and
    // must come through an intake completely unchanged.
    const rows = db.prepare('SELECT COUNT(*) AS c FROM grievance_history').get().c
    assert.equal(rows, 16, 'the seeded history is intact')
    const sample = db
      .prepare(`SELECT broad_location_taluka AS t FROM grievance_history WHERE grievance_id = 'HIST-1'`)
      .get()
    assert.equal(sample.t, 'Ardhapur')
  })
})
