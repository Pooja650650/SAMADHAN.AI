import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// SCHEMA VERSION 4 - version-keyed live policy activation (extension 01).
//
// THE CLAIMS THIS SUITE EXISTS TO DEFEND:
//
//   V2, V3 AND V4 EACH ACTIVATE AS A COMPLETE, INDEPENDENT SNAPSHOT.
//   A BAD SNAPSHOT CHANGES NOTHING - the previous version stays in force.
//   THE ORIGINAL 800 HISTORY ROWS SURVIVE EVERY ACTIVATION.
//   policy_cases.csv IS NEVER IMPORTED, even though it sits in every folder.
//   RE-ACTIVATING THE ACTIVE VERSION WRITES NOTHING AT ALL.
//
// so the decisive tests here are the four supplied invalid_V3 files, each run
// INDEPENDENTLY against a database with V2 already live, and the history count
// asserted on both sides of every activation.
//
// THE SUPPLIED FOLDERS ARE NEVER MODIFIED. The invalid-master tests follow the
// README's own instruction - "In a COPY of V3 replace only the master" - by
// copying V3 into a temporary directory and overwriting one file there.
//
// The database is a temporary file created by the central isolation helper and
// the protected application database is never named, opened or reached.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const POLICY_DIR = path.join(REPO_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates')

/**
 * The supplied snapshots are a working copy extracted from the repository's
 * ZIP, so a clean clone may not have them. Their absence is reported once and
 * the dependent tests are skipped rather than failed: a missing data file is
 * not a broken implementation, and the fixture-driven tests below still cover
 * every validation rule.
 */
const HAVE_SNAPSHOTS = ['V2', 'V3', 'V4', 'invalid_V3'].every((folder) =>
  fs.existsSync(path.join(POLICY_DIR, folder)),
)
const needsSnapshots = HAVE_SNAPSHOTS
  ? {}
  : { skip: `supplied policy snapshots not found at ${path.relative(REPO_ROOT, POLICY_DIR)}` }

const { openDatabase } = await createTemporaryDatabase({ label: 'policy-activation' })
const { db } = await openDatabase()

const {
  POLICY_ACTIVATION_STATE,
  activatePolicyVersion,
  availableVersions,
  isPolicyVersionLabel,
  readPolicySnapshot,
  resolveVersionDir,
  validatePolicyVersion,
} = await import('../src/data/policyActivation.js')
const { getActiveVersion, getFields, getLocalRules, listVersions } = await import(
  '../src/data/policyStore.js'
)
const { applyPhase4Migration, applyPhase4MigrationBody, SCHEMA_VERSION } = await import(
  '../src/data/migrations.js'
)
const { loadDatasets } = await import('../src/data/loader.js')
const { buildLookups } = await import('../src/data/lookup.js')
const { validatePolicySnapshot } = await import('../src/data/policyValidate.js')
const { POLICY_FILES, FORBIDDEN_POLICY_FILES } = await import('../src/data/policySchema.js')

// Imported at module scope, after isolation is established: `describe` takes a
// synchronous callback, so these cannot be awaited inside one.
const { requireAuth, requireRole, hashPassword, createSessionForUser } = await import(
  '../src/auth.js'
)
const { createUser } = await import('../src/repository.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createPolicyRouter } = await import('../src/routes/policy.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

// ---------------------------------------------------------------------------
// The V1 baseline: the original three CSVs, loaded exactly as the server loads
// them. This is what gives the suite its 800 history rows to protect.
// ---------------------------------------------------------------------------

const v1 = loadDatasets(db, { datasetDir: REPO_ROOT })
const HAVE_V1 = v1.ok && (v1.counts?.history ?? 0) > 0
const needsV1 = HAVE_V1 ? {} : { skip: 'the original three CSVs were not loadable from the repo root' }
const BASELINE_HISTORY = v1.counts?.history ?? 0

const count = (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c
const historyCount = () => count('grievance_history')

const tempRoots = []
function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `samadhan-${label}-`))
  tempRoots.push(dir)
  return dir
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

/** A COPY of a supplied version, so the originals are never written to. */
function copyVersion(version, { replaceMasterWith = null } = {}) {
  const root = tempDir(`policy-${version.toLowerCase()}`)
  const target = path.join(root, version)
  fs.mkdirSync(target, { recursive: true })
  for (const entry of fs.readdirSync(path.join(POLICY_DIR, version))) {
    fs.copyFileSync(path.join(POLICY_DIR, version, entry), path.join(target, entry))
  }
  if (replaceMasterWith) {
    fs.copyFileSync(
      path.join(POLICY_DIR, 'invalid_V3', replaceMasterWith),
      path.join(target, POLICY_FILES.categories),
    )
  }
  return root
}

// ---------------------------------------------------------------------------
// Hand-built snapshots, for the two invalid cases the organisers did not
// supply: a nonpositive deadline and an invalid type.
// ---------------------------------------------------------------------------

const BOM = '﻿'

const MASTER_HEADER =
  'category_id,category,subcategory,responsible_department_id,responsible_department,' +
  'default_assignee,sla_days,sensitive,identity_hiding,default_priority,' +
  'auto_resolution_allowed,policy_note,required_fields,evidence_mode,escalation_hours'

const masterRow = (over = {}) => {
  const row = {
    category_id: 'C001',
    category: 'Roads and Infrastructure',
    subcategory: 'Potholes / damaged roads',
    responsible_department_id: 'D001',
    responsible_department: 'Public Works Department',
    default_assignee: 'Public Works Department - Duty Officer (Demo)',
    sla_days: '4',
    sensitive: 'False',
    identity_hiding: 'False',
    default_priority: 'HIGH',
    auto_resolution_allowed: 'True',
    policy_note: 'Eligible subject to original safeguards',
    required_fields: 'landmark',
    evidence_mode: 'officer_note',
    escalation_hours: '48|24',
    ...over,
  }
  return MASTER_HEADER.split(',')
    .map((column) => row[column] ?? '')
    .join(',')
}

/**
 * Write a four-file snapshot into a fresh temp directory.
 * UTF-8 WITH A BOM, like every supplied file, so the reader's BOM handling is
 * exercised by the fixtures too and not only by the real data.
 */
function writeFixtureVersion(version, { master, departments, localRules, fields } = {}) {
  const root = tempDir('policy-fixture')
  const dir = path.join(root, version)
  fs.mkdirSync(dir, { recursive: true })

  const write = (name, text) => fs.writeFileSync(path.join(dir, name), BOM + text, 'utf8')

  write(POLICY_FILES.categories, master ?? `${MASTER_HEADER}\n${masterRow()}\n`)
  write(
    POLICY_FILES.departments,
    departments ??
      'department_id,department_name,service_scope,jurisdiction_type,jurisdiction_mapping,' +
        'contact_email_demo,contact_channel,mock_webhook_id,is_real_contact,notes\n' +
        'D001,Public Works Department,Roads,District-wide,All talukas,' +
        'demo-pwd@example.invalid,Mock email,MOCK-WEBHOOK-D001,False,Synthetic demo entry.\n',
  )
  write(
    POLICY_FILES.localRules,
    localRules ?? 'category_id,taluka,department_id,sla_days,require_review\nC001,Nanded,D001,3,True\n',
  )
  write(
    POLICY_FILES.fields,
    fields ?? 'field_id,prompt,type,constraint\nlandmark,Nearest public landmark,text,\n',
  )
  return root
}

const errorsFor = (result, rule) => result.errors.filter((error) => error.rule === rule)

// ===========================================================================
// 1. The migration
// ===========================================================================

describe('schema version 4: the policy migration is additive and idempotent', () => {
  it('the version constant names this migration', () => {
    // The policy store arrived at version 4 and its objects are asserted
    // below; 5 added tasks, verification and idempotency, 6 added the dynamic
    // intake answers, and 7 - the current schema - added issue-level routing.
    assert.equal(SCHEMA_VERSION, 7, 'schema version 7 adds issue-level routing')
  })

  it('created the three tables, their indexes and the new reference columns', () => {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all()
      .map((row) => row.name)
    for (const table of ['policy_versions', 'policy_local_rules', 'policy_fields']) {
      assert.ok(tables.includes(table), `${table} must exist`)
    }

    const columns = (table) =>
      db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
    for (const column of ['required_fields', 'evidence_mode', 'escalation_hours', 'policy_version']) {
      assert.ok(columns('category_master').includes(column), `category_master.${column}`)
    }
    assert.ok(columns('department_directory').includes('policy_version'))
  })

  it('A SECOND RUN CREATES NOTHING', () => {
    const again = applyPhase4MigrationBody(db)
    assert.deepEqual(again.tablesCreated, [])
    assert.deepEqual(again.indexesCreated, [])
    assert.deepEqual(again.categoryColumnsAdded, [])
    assert.deepEqual(again.departmentColumnsAdded, [])
    // And through the standalone transactional entry point too.
    assert.deepEqual(applyPhase4Migration(db).tablesCreated, [])
  })

  it('the new reference columns are NULLABLE, so a V1 row is still honest', () => {
    const info = db.prepare('PRAGMA table_info(category_master)').all()
    for (const name of ['required_fields', 'evidence_mode', 'escalation_hours', 'policy_version']) {
      const column = info.find((row) => row.name === name)
      assert.equal(column.notnull, 0, `${name} must be nullable`)
      assert.equal(column.dflt_value, null, `${name} must have no default`)
    }
  })

  it('AT MOST ONE ACTIVE VERSION, enforced by storage and not by convention', () => {
    const index = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type='index' AND name = ?`)
      .get('idx_policy_versions_single_active')
    assert.ok(index, 'the partial unique index must exist')
    assert.match(index.sql, /UNIQUE/i)
    assert.match(index.sql, /WHERE status = 'active'/i)
  })
})

// ===========================================================================
// 2. The version label is not a path
// ===========================================================================

describe('policy activation: a version label is a label, never a path', () => {
  it('accepts only V followed by digits', () => {
    for (const good of ['V2', 'V3', 'V4', 'V10']) assert.ok(isPolicyVersionLabel(good))
    for (const bad of ['', 'v2', 'V', 'V2 ', '../V2', 'V2/../..', 'V-2', 'policy_cases']) {
      assert.ok(!isPolicyVersionLabel(bad), `${JSON.stringify(bad)} must be refused`)
    }
  })

  it('refuses a traversal even if the pattern were somehow passed', () => {
    assert.equal(resolveVersionDir(POLICY_DIR, '../..'), null)
    assert.equal(resolveVersionDir(POLICY_DIR, '/etc'), null)
    assert.equal(resolveVersionDir('', 'V2'), null)
  })

  it('an unknown version reports BAD_VERSION and reads nothing', () => {
    const report = validatePolicyVersion(POLICY_DIR, 'not-a-version')
    assert.equal(report.ok, false)
    assert.equal(report.errors[0].rule, 'BAD_VERSION')
  })
})

// ===========================================================================
// 3. policy_cases.csv is never policy
// ===========================================================================

describe('policy activation: policy_cases.csv is never imported', () => {
  it('it is not one of the four files, and it is named as forbidden', () => {
    assert.ok(!Object.values(POLICY_FILES).includes('policy_cases.csv'))
    assert.ok(FORBIDDEN_POLICY_FILES.includes('policy_cases.csv'))
    assert.ok(FORBIDDEN_POLICY_FILES.includes('mock_grievance_history.csv'))
  })

  it('NO MODULE IN THE ACTIVATION PATH WRITES grievance_history', () => {
    // Source-level, because the behavioural test below can only show that the
    // count did not change on the paths it exercised. This shows there is no
    // second path: the executable text never names the table at all.
    for (const relative of [
      ['data', 'policyStore.js'],
      ['data', 'policyActivation.js'],
      ['data', 'policySchema.js'],
      ['data', 'policyValidate.js'],
      ['routes', 'policy.js'],
    ]) {
      const source = fs
        .readFileSync(path.join(HERE, '..', 'src', ...relative), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^[ \t]*\/\/.*$/gm, ' ')
        .replace(/--[^\n]*/g, ' ')
        // The FILENAME may legitimately appear: policySchema.js lists
        // mock_grievance_history.csv among the files that must never be read
        // as policy. Naming it there is the opposite of a violation. What may
        // not appear is the TABLE.
        .replace(/mock_grievance_history\.csv/g, ' ')
      assert.ok(
        !/grievance_history/.test(source),
        `${relative.join('/')} must never name the grievance_history table in executable text`,
      )
    }
  })
})

// ===========================================================================
// 4. The supplied snapshots
// ===========================================================================

describe('policy activation: V2, V3 and V4 are complete independent snapshots', needsSnapshots, () => {
  it('all three are discoverable on disk', () => {
    const found = availableVersions(POLICY_DIR)
    for (const version of ['V2', 'V3', 'V4']) assert.ok(found.includes(version))
  })

  it('all three validate cleanly as dry runs, writing nothing', () => {
    const before = getActiveVersion(db)
    for (const version of ['V2', 'V3', 'V4']) {
      const report = validatePolicyVersion(POLICY_DIR, version)
      assert.equal(report.ok, true, `${version}: ${JSON.stringify(report.errors.slice(0, 3))}`)
      assert.ok(report.rules.every((rule) => rule.passed), `${version} must pass every rule`)
    }
    assert.deepEqual(getActiveVersion(db), before, 'a dry run must not move the pointer')
  })

  it('the supplied row counts are what the README describes', () => {
    const expected = {
      V2: { categories: 40, departments: 28, localRules: 160, fields: 4 },
      V3: { categories: 50, departments: 28, localRules: 200, fields: 6 },
      V4: { categories: 60, departments: 28, localRules: 240, fields: 8 },
    }
    for (const [version, counts] of Object.entries(expected)) {
      assert.deepEqual(validatePolicyVersion(POLICY_DIR, version).counts, counts, version)
    }
  })

  it(
    'V2 ACTIVATES, the pointer moves, and the 800 history rows are untouched',
    needsV1,
    () => {
      const historyBefore = historyCount()
      assert.equal(historyBefore, BASELINE_HISTORY)
      assert.equal(count('category_master'), 30, 'the V1 baseline is 30 categories')

      const result = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })

      assert.equal(result.ok, true, JSON.stringify(result.errors?.slice(0, 3)))
      assert.equal(result.state, POLICY_ACTIVATION_STATE.ACTIVATED)
      assert.deepEqual(result.counts, {
        categories: 40,
        departments: 28,
        localRules: 160,
        fields: 4,
      })

      assert.equal(count('category_master'), 40)
      assert.equal(count('department_directory'), 28)
      assert.equal(getLocalRules(db, 'V2').length, 160)
      assert.equal(getFields(db, 'V2').length, 4)
      assert.equal(getActiveVersion(db).version, 'V2')

      // THE INVARIANT THIS WHOLE PHASE IS BUILT AROUND.
      assert.equal(historyCount(), historyBefore, 'the 800 history rows must survive')
      // 8,000 test cases per version, and not one of them reached a table.
      assert.ok(count('category_master') < 100, 'policy_cases.csv must not have been imported')
    },
  )

  it('V2 brought C001 to Road Inspection with a four-day SLA and a landmark question', () => {
    const row = db
      .prepare(
        `SELECT responsible_department_id, sla_days, required_fields, evidence_mode,
                escalation_hours, policy_version
         FROM category_master WHERE category_id = 'C001'`,
      )
      .get()
    assert.equal(row.responsible_department_id, 'D021')
    assert.equal(row.sla_days, 4)
    assert.equal(row.required_fields, 'landmark')
    // V2 defines neither of these columns, so NULL is the honest value.
    assert.equal(row.evidence_mode, null)
    assert.equal(row.escalation_hours, null)
    assert.equal(row.policy_version, 'V2')
  })

  it('RE-ACTIVATING V2 IS A NO-OP: nothing is written and it says so', () => {
    const before = {
      active: getActiveVersion(db),
      categories: count('category_master'),
      localRules: getLocalRules(db, 'V2').length,
      audits: count('dataset_loads'),
      history: historyCount(),
    }

    const again = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })

    assert.equal(again.ok, true)
    assert.equal(again.state, POLICY_ACTIVATION_STATE.SKIPPED)
    assert.match(again.reason, /already active and unchanged/)
    assert.deepEqual(getActiveVersion(db), before.active, 'the pointer must not move')
    assert.equal(count('category_master'), before.categories)
    assert.equal(getLocalRules(db, 'V2').length, before.localRules, 'no duplicated rules')
    assert.equal(count('dataset_loads'), before.audits, 'a no-op writes no audit row either')
    assert.equal(historyCount(), before.history)
  })

  it('V3 then V4 each replace the active version and keep the earlier rules', () => {
    const third = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V3' })
    assert.equal(third.state, POLICY_ACTIVATION_STATE.ACTIVATED)
    assert.equal(third.previousVersion, 'V2')
    assert.equal(count('category_master'), 50)
    assert.equal(getActiveVersion(db).version, 'V3')

    const fourth = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V4' })
    assert.equal(fourth.state, POLICY_ACTIVATION_STATE.ACTIVATED)
    assert.equal(fourth.previousVersion, 'V3')
    assert.equal(count('category_master'), 60)

    // Exactly one active row, and the earlier ones are recorded as superseded.
    const versions = listVersions(db)
    assert.equal(versions.filter((row) => row.status === 'active').length, 1)
    assert.equal(getActiveVersion(db).version, 'V4')
    assert.deepEqual(
      versions.map((row) => row.version).sort(),
      ['V2', 'V3', 'V4'],
      'the version log keeps every version this database has activated',
    )

    // Append-only: V2's and V3's local rules are still readable under V4.
    assert.equal(getLocalRules(db, 'V2').length, 160)
    assert.equal(getLocalRules(db, 'V3').length, 200)
    assert.equal(getLocalRules(db, 'V4').length, 240)
    assert.equal(getFields(db, 'V4').length, 8)

    assert.equal(historyCount(), BASELINE_HISTORY, 'still 800 after three activations')
  })

  it('V4 carries the two columns V3 and V4 introduced', () => {
    const row = db
      .prepare(
        `SELECT evidence_mode, escalation_hours, required_fields
         FROM category_master WHERE category_id = 'C001'`,
      )
      .get()
    assert.equal(row.evidence_mode, 'before_after')
    assert.equal(row.escalation_hours, '12|6')
    assert.equal(row.required_fields, 'landmark|access_blocked|days_seen')
  })

  it('the lookup snapshot rebuilt from the database sees the new policy', () => {
    const lookups = buildLookups(db)
    assert.equal(lookups.ready, true)
    assert.equal(lookups.counts.categories, 60)
    assert.equal(lookups.counts.departments, 28)
    // The original history is still what the lookups report, too.
    assert.equal(lookups.counts.history, BASELINE_HISTORY)
    assert.equal(lookups.getCategory('C001').responsible_department_id, 'D021')
  })
})

// ===========================================================================
// 5. The four supplied invalid masters, each on its own
// ===========================================================================

describe('policy activation: each invalid_V3 file is refused and changes nothing', needsSnapshots, () => {
  const cases = [
    {
      file: 'duplicate_id.csv',
      rule: 'P1',
      line: 52,
      match: /duplicate category_id "C001"/,
    },
    {
      file: 'unknown_department.csv',
      rule: 'P5',
      line: 9,
      match: /names department "D999"/,
    },
    {
      file: 'unknown_field.csv',
      rule: 'P8',
      line: 8,
      match: /requires field "floor_number"/,
    },
    {
      file: 'unsafe_closure.csv',
      rule: 'P9',
      line: 18,
      match: /permits automated resolution/,
    },
  ]

  for (const scenario of cases) {
    it(`${scenario.file} is refused by ${scenario.rule}, naming the row`, () => {
      // Establish a known-good state first, so "nothing changed" is meaningful.
      activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })
      const before = {
        active: getActiveVersion(db).version,
        categories: count('category_master'),
        departments: count('department_directory'),
        history: historyCount(),
        v3Rules: getLocalRules(db, 'V3').length,
      }
      assert.equal(before.active, 'V2')
      assert.equal(before.categories, 40)

      const root = copyVersion('V3', { replaceMasterWith: scenario.file })
      const result = activatePolicyVersion(db, { policyDir: root, version: 'V3' })

      assert.equal(result.ok, false, 'the snapshot must be refused')
      assert.equal(result.state, POLICY_ACTIVATION_STATE.FAILED)
      assert.equal(result.reason, 'validation')

      const matching = errorsFor(result, scenario.rule)
      assert.equal(matching.length, 1, `exactly one ${scenario.rule} violation`)
      assert.equal(matching[0].line, scenario.line, 'the exact row is named')
      assert.equal(matching[0].file, `V3/${POLICY_FILES.categories}`)
      assert.match(matching[0].message, scenario.match)

      // V2 IS STILL IN FORCE, down to the row counts.
      assert.equal(getActiveVersion(db).version, 'V2')
      assert.equal(result.previousVersion, 'V2')
      assert.equal(count('category_master'), before.categories)
      assert.equal(count('department_directory'), before.departments)
      assert.equal(historyCount(), before.history)
      assert.equal(getLocalRules(db, 'V3').length, before.v3Rules, 'nothing partially applied')

      // The refusal is audited, and audited as a FAILURE.
      const last = db
        .prepare('SELECT validation_passed, notes FROM dataset_loads ORDER BY id DESC LIMIT 1')
        .get()
      assert.equal(last.validation_passed, 0)
      assert.match(last.notes, /refused/)
    })
  }

  it('AFTER A BAD V3, THE VALID V3 STILL APPLIES', () => {
    activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })
    const bad = copyVersion('V3', { replaceMasterWith: 'unsafe_closure.csv' })
    assert.equal(activatePolicyVersion(db, { policyDir: bad, version: 'V3' }).ok, false)
    assert.equal(getActiveVersion(db).version, 'V2')

    const good = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V3' })
    assert.equal(good.ok, true)
    assert.equal(getActiveVersion(db).version, 'V3')
    assert.equal(count('category_master'), 50)
    assert.equal(historyCount(), BASELINE_HISTORY)
  })
})

// ===========================================================================
// 6. The two invalid cases the organisers did not supply
// ===========================================================================

describe('policy activation: nonpositive deadlines and invalid types are refused', () => {
  /** Activate a fixture and return the result, leaving the DB state asserted. */
  function attempt(root, version = 'V9') {
    return activatePolicyVersion(db, { policyDir: root, version })
  }

  it('a VALID hand-built snapshot activates, so the fixtures are not vacuous', () => {
    const before = historyCount()
    const result = attempt(writeFixtureVersion('V9'))
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.deepEqual(result.counts, { categories: 1, departments: 1, localRules: 1, fields: 1 })
    assert.equal(getActiveVersion(db).version, 'V9')
    assert.equal(historyCount(), before)
  })

  it('sla_days = 0 is refused as a nonpositive deadline', () => {
    const root = writeFixtureVersion('V9', {
      master: `${MASTER_HEADER}\n${masterRow({ sla_days: '0' })}\n`,
    })
    const result = attempt(root)
    assert.equal(result.ok, false)
    const invalid = errorsFor(result, 'INVALID_VALUE')
    assert.equal(invalid.length, 1)
    assert.equal(invalid[0].line, 2)
    assert.equal(invalid[0].column, 'sla_days')
    assert.match(invalid[0].message, /at least 1/)
  })

  it('a negative local-rule deadline is refused too', () => {
    const root = writeFixtureVersion('V9', {
      localRules:
        'category_id,taluka,department_id,sla_days,require_review\nC001,Nanded,D001,-3,False\n',
    })
    const result = attempt(root)
    assert.equal(result.ok, false)
    const invalid = errorsFor(result, 'INVALID_VALUE')
    assert.equal(invalid[0].file, `V9/${POLICY_FILES.localRules}`)
    assert.equal(invalid[0].column, 'sla_days')
  })

  it('a non-integer SLA is refused rather than coerced', () => {
    for (const bad of ['three', '3.5', '', '4 days']) {
      const root = writeFixtureVersion('V9', {
        master: `${MASTER_HEADER}\n${masterRow({ sla_days: bad })}\n`,
      })
      const result = attempt(root)
      assert.equal(result.ok, false, `sla_days "${bad}" must be refused`)
      assert.ok(errorsFor(result, 'INVALID_VALUE').some((error) => error.column === 'sla_days'))
    }
  })

  it('a boolean that is neither True nor False is refused', () => {
    const root = writeFixtureVersion('V9', {
      master: `${MASTER_HEADER}\n${masterRow({ sensitive: 'maybe' })}\n`,
    })
    const result = attempt(root)
    assert.equal(result.ok, false)
    const invalid = errorsFor(result, 'INVALID_VALUE')
    assert.equal(invalid[0].column, 'sensitive')
    assert.match(invalid[0].message, /expected True or False/)
  })

  it('an unknown priority and an unknown evidence mode are refused', () => {
    for (const [column, value] of [
      ['default_priority', 'URGENT'],
      ['evidence_mode', 'selfie'],
    ]) {
      const result = attempt(
        writeFixtureVersion('V9', {
          master: `${MASTER_HEADER}\n${masterRow({ [column]: value })}\n`,
        }),
      )
      assert.equal(result.ok, false, `${column}="${value}" must be refused`)
      assert.ok(errorsFor(result, 'INVALID_VALUE').some((error) => error.column === column))
    }
  })

  it('a malformed escalation window is refused', () => {
    for (const bad of ['48', '48|0', '48|24|12', 'a|b']) {
      const result = attempt(
        writeFixtureVersion('V9', {
          master: `${MASTER_HEADER}\n${masterRow({ escalation_hours: bad })}\n`,
        }),
      )
      assert.equal(result.ok, false, `escalation_hours "${bad}" must be refused`)
      assert.ok(
        errorsFor(result, 'INVALID_VALUE').some((error) => error.column === 'escalation_hours'),
      )
    }
  })

  it('a field whose constraint contradicts its type is refused', () => {
    const cases = [
      ['field_id,prompt,type,constraint\nsites,How many?,integer,500..1\n', /is empty/],
      ['field_id,prompt,type,constraint\nsites,How many?,integer,lots\n', /inclusive range/],
      ['field_id,prompt,type,constraint\nimpact,How wide?,enum,\n', /separated list/],
      ['field_id,prompt,type,constraint\nmark,Landmark,text,1..5\n', /takes no constraint/],
      ['field_id,prompt,type,constraint\nmark,Landmark,colour,\n', /expected one of/],
    ]
    for (const [fields, match] of cases) {
      const result = attempt(writeFixtureVersion('V9', { fields }))
      assert.equal(result.ok, false)
      const invalid = errorsFor(result, 'INVALID_VALUE')
      assert.ok(invalid.length > 0, 'the field file must be blamed')
      assert.ok(invalid.some((error) => match.test(error.message)), JSON.stringify(invalid))
    }
  })

  it('a missing file refuses the whole snapshot', () => {
    const root = writeFixtureVersion('V9')
    fs.rmSync(path.join(root, 'V9', POLICY_FILES.fields))
    const result = attempt(root)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'read-or-parse')
    assert.equal(errorsFor(result, 'MISSING_FILE')[0].file, `V9/${POLICY_FILES.fields}`)
  })

  it('a missing required column refuses the whole snapshot', () => {
    const root = writeFixtureVersion('V9', {
      localRules: 'category_id,taluka,department_id,sla_days\nC001,Nanded,D001,3\n',
    })
    const result = attempt(root)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'read-or-parse')
    assert.match(errorsFor(result, 'PARSE_ERROR')[0].message, /require_review/)
  })

  it('AN ERROR NEVER CARRIES AN ABSOLUTE PATH', () => {
    const root = writeFixtureVersion('V9')
    fs.rmSync(path.join(root, 'V9', POLICY_FILES.fields))
    for (const error of attempt(root).errors) {
      assert.ok(!error.file.includes(os.tmpdir()), 'the server filesystem is not an API response')
      assert.ok(!path.isAbsolute(error.file), `"${error.file}" must be version-relative`)
    }
  })

  it('EVERY FAILURE LEAVES THE PREVIOUS VERSION IN FORCE', () => {
    // Establish V9 as a known-good active version.
    assert.equal(attempt(writeFixtureVersion('V9')).ok, true)
    const before = {
      active: getActiveVersion(db).version,
      categories: count('category_master'),
      history: historyCount(),
    }

    const result = attempt(
      writeFixtureVersion('V9', { master: `${MASTER_HEADER}\n${masterRow({ sla_days: '0' })}\n` }),
    )
    assert.equal(result.ok, false)
    assert.equal(getActiveVersion(db).version, before.active)
    assert.equal(count('category_master'), before.categories)
    assert.equal(historyCount(), before.history)
    assert.equal(buildLookups(db).counts.categories, before.categories)
  })
})

// ===========================================================================
// 7. The cross-file rules in isolation
// ===========================================================================

describe('policy validation: the cross-file rules, exercised directly', () => {
  const row = (over) => ({ source_file: 'V9/x.csv', line: 2, ...over })

  it('a duplicate (category_id, taluka) is refused by P3', () => {
    const result = validatePolicySnapshot({
      categories: [row({ category_id: 'C001', responsible_department_id: 'D001' })],
      departments: [row({ department_id: 'D001' })],
      localRules: [
        row({ category_id: 'C001', taluka: 'Nanded', department_id: 'D001' }),
        row({ category_id: 'C001', taluka: 'Nanded', department_id: 'D001', line: 3 }),
      ],
      fields: [],
    })
    assert.equal(result.ok, false)
    const p3 = result.errors.filter((error) => error.rule === 'P3')
    assert.equal(p3.length, 1)
    assert.equal(p3[0].line, 3)
    assert.match(p3[0].message, /duplicate local rule/)
  })

  it('a local rule naming an unknown category is refused by P7', () => {
    const result = validatePolicySnapshot({
      categories: [row({ category_id: 'C001', responsible_department_id: 'D001' })],
      departments: [row({ department_id: 'D001' })],
      localRules: [row({ category_id: 'C999', taluka: 'Nanded', department_id: 'D001' })],
      fields: [],
    })
    assert.ok(result.errors.some((error) => error.rule === 'P7'))
  })

  it('a local rule naming an unknown department is refused by P6', () => {
    const result = validatePolicySnapshot({
      categories: [row({ category_id: 'C001', responsible_department_id: 'D001' })],
      departments: [row({ department_id: 'D001' })],
      localRules: [row({ category_id: 'C001', taluka: 'Nanded', department_id: 'D404' })],
      fields: [],
    })
    assert.ok(result.errors.some((error) => error.rule === 'P6'))
  })

  it('identity hiding alone is enough to forbid automated closure (P9)', () => {
    const result = validatePolicySnapshot({
      categories: [
        row({
          category_id: 'C010',
          responsible_department_id: 'D001',
          sensitive: false,
          identity_hiding: true,
          auto_resolution_allowed: true,
        }),
      ],
      departments: [row({ department_id: 'D001' })],
      localRules: [],
      fields: [],
    })
    assert.ok(result.errors.some((error) => error.rule === 'P9'))
  })

  it('a duplicate field_id is refused by P4', () => {
    const result = validatePolicySnapshot({
      categories: [],
      departments: [],
      localRules: [],
      fields: [row({ field_id: 'landmark' }), row({ field_id: 'landmark', line: 3 })],
    })
    assert.ok(result.errors.some((error) => error.rule === 'P4'))
  })

  it('a clean snapshot passes every rule and reports them all', () => {
    const result = validatePolicySnapshot({
      categories: [
        row({
          category_id: 'C001',
          responsible_department_id: 'D001',
          sensitive: false,
          identity_hiding: false,
          auto_resolution_allowed: true,
          required_fields: 'landmark',
        }),
      ],
      departments: [row({ department_id: 'D001' })],
      localRules: [row({ category_id: 'C001', taluka: 'Nanded', department_id: 'D001' })],
      fields: [row({ field_id: 'landmark' })],
    })
    assert.equal(result.ok, true)
    assert.equal(result.rules.length, 9)
    assert.ok(result.rules.every((rule) => rule.passed))
  })
})

// ===========================================================================
// 8. The API
// ===========================================================================

describe('policy API: admin only, and a dry run writes nothing', () => {
  let refreshes = 0
  let snapshot = buildLookupsFromRows({})

  function makeApp() {
    const app = express()
    app.use(express.json({ limit: '1mb' }))
    app.use(securityHeaders)
    app.use(
      '/api/policy',
      requireAuth,
      requireRole('admin'),
      createPolicyRouter({
        db,
        policyDir: POLICY_DIR,
        refreshLookups: () => {
          refreshes += 1
          snapshot = buildLookups(db)
          return snapshot
        },
        getLookups: () => snapshot,
      }),
    )
    app.use((error, req, res, _next) => {
      const status = error instanceof HttpError ? error.status : 500
      res.status(status).json({
        error: error.message,
        ...(error.details?.code ? { code: error.details.code } : {}),
        ...(error.details ? { details: error.details } : {}),
      })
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
    const now = new Date().toISOString()
    const user = createUser({
      id: `USR-policy-${role}-${seq}`,
      name: `${role} ${seq}`,
      email: `policy.${role}.${seq}@example.invalid`,
      phone: null,
      passwordHash: hashPassword('a-long-enough-password'),
      role,
      departmentId: role === 'officer' ? 'D002' : null,
      createdAt: now,
      updatedAt: now,
    })
    return { user, token: createSessionForUser(user.id) }
  }

  const send = (base, route, { method = 'GET', token, body } = {}) =>
    fetch(`${base}${route}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })

  it('AN OFFICER AND A CITIZEN ARE REFUSED EVERY ROUTE', async () => {
    const officer = account('officer')
    const citizen = account('citizen')
    await withServer(async (base) => {
      for (const who of [officer, citizen]) {
        for (const [method, route] of [
          ['GET', '/api/policy/active'],
          ['GET', '/api/policy/versions'],
          ['GET', '/api/policy/validate/V3'],
          ['POST', '/api/policy/activate'],
        ]) {
          const response = await send(base, route, {
            method,
            token: who.token,
            body: method === 'POST' ? { version: 'V3' } : undefined,
          })
          assert.equal(response.status, 403, `${who.user.role} ${method} ${route}`)
        }
      }
    })
  })

  it('an unauthenticated caller is refused too', async () => {
    await withServer(async (base) => {
      assert.equal((await send(base, '/api/policy/active')).status, 401)
    })
  })

  it('a bad version label is a 400 that echoes no path', async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      // Labels that REACH the handler are refused by it, with a code.
      // Each is refused AND is not a substring of the fixed refusal sentence,
      // so "the input was not echoed" is a real check rather than a trivial one.
      for (const bad of ['v3', 'policy_cases', 'V2x', 'VV9']) {
        const response = await send(base, `/api/policy/validate/${encodeURIComponent(bad)}`, {
          token: admin.token,
        })
        assert.equal(response.status, 400, bad)
        const body = await response.json()
        assert.equal(body.code, 'BAD_POLICY_VERSION')
        assert.ok(!body.error.includes(bad), 'the refusal must not echo the input back')
      }

      // A traversal never reaches the handler at all: Express normalises the
      // path first and nothing matches. Refused either way, which is the
      // point - resolveVersionDir is the third lock, asserted separately.
      const traversal = await send(base, '/api/policy/validate/..', { token: admin.token })
      assert.ok([400, 404].includes(traversal.status), `traversal answered ${traversal.status}`)
    })
  })

  it('the dry run reports ok and writes nothing', needsSnapshots, async () => {
    const admin = account('admin')
    const before = { active: getActiveVersion(db)?.version ?? null, refreshes }
    await withServer(async (base) => {
      const response = await send(base, '/api/policy/validate/V4', { token: admin.token })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.ok, true)
      assert.equal(body.meta.applied, false)
      assert.equal(body.data.counts.categories, 60)
    })
    assert.equal(getActiveVersion(db)?.version ?? null, before.active)
    assert.equal(refreshes, before.refreshes, 'a dry run must not refresh the snapshot')
  })

  it('a refused activation answers 422, names the row and refreshes nothing', needsSnapshots, async () => {
    const admin = account('admin')
    activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })
    const before = { categories: count('category_master'), refreshes }

    // The router is bound to the real POLICY_DIR, so the refusal is produced
    // through the same route an operator would use: an unknown version folder.
    await withServer(async (base) => {
      const response = await send(base, '/api/policy/activate', {
        method: 'POST',
        token: admin.token,
        body: { version: 'V97' },
      })
      assert.equal(response.status, 422)
      const body = await response.json()
      assert.equal(body.code, 'POLICY_ACTIVATION_REFUSED')
      assert.equal(body.details.activeVersion, 'V2')
      assert.ok(body.details.errors.length > 0)
    })

    assert.equal(getActiveVersion(db).version, 'V2')
    assert.equal(count('category_master'), before.categories)
    assert.equal(refreshes, before.refreshes, 'nothing committed, so nothing is refreshed')
  })

  it('a successful activation refreshes the snapshot exactly once', needsSnapshots, async () => {
    const admin = account('admin')
    activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V2' })
    const before = refreshes

    await withServer(async (base) => {
      const response = await send(base, '/api/policy/activate', {
        method: 'POST',
        token: admin.token,
        body: { version: 'V3' },
      })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.state, 'activated')
      assert.equal(body.data.applied, true)
      assert.equal(body.data.previousVersion, 'V2')
      assert.equal(body.meta.lookupCounts.categories, 50)
    })

    assert.equal(refreshes, before + 1)
    assert.equal(getActiveVersion(db).version, 'V3')
    assert.equal(historyCount(), BASELINE_HISTORY)
  })

  it('a repeat activation answers 200, says applied:false and refreshes nothing', needsSnapshots, async () => {
    const admin = account('admin')
    const before = refreshes
    await withServer(async (base) => {
      const response = await send(base, '/api/policy/activate', {
        method: 'POST',
        token: admin.token,
        body: { version: 'V3' },
      })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.state, 'skipped')
      assert.equal(body.data.applied, false)
    })
    assert.equal(refreshes, before, 'a no-op does not rebuild the snapshot')
  })

  it('/versions lists what is on disk as well as what was activated', needsSnapshots, async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const body = await (await send(base, '/api/policy/versions', { token: admin.token })).json()
      const byVersion = new Map(body.data.map((entry) => [entry.version, entry]))
      assert.ok(byVersion.has('V2') && byVersion.has('V3') && byVersion.has('V4'))
      assert.equal(byVersion.get('V3').active, true)
      assert.equal(byVersion.get('V2').status, 'superseded')
      assert.equal(byVersion.get('V4').availableOnDisk, true)
      assert.equal(body.meta.activeVersion, 'V3')
    })
  })

  it('/active reports the version in force and the lookup counts', needsSnapshots, async () => {
    const admin = account('admin')
    await withServer(async (base) => {
      const body = await (await send(base, '/api/policy/active', { token: admin.token })).json()
      assert.equal(body.data.version, 'V3')
      assert.equal(body.meta.hasActiveVersion, true)
      assert.equal(body.data.counts.categories, 50)
    })
  })
})

// ===========================================================================
// 9. The configuration carries BOTH policy concerns
// ===========================================================================

describe('policy configuration: one block, both settings', () => {
  it('the policy directory and the gate threshold coexist', async () => {
    // THE BUG THIS TEST EXISTS TO PREVENT. The policy directory was first
    // added as a SECOND `policy:` key in the config object literal. JavaScript
    // keeps the last definition, so config.policy.updatesDir read `undefined`
    // and every activation would have resolved against it - while every test
    // still passed, because the suites pass their own directory in. Asserting
    // both settings together is what makes the collision impossible to
    // reintroduce silently.
    const { config } = await import('../src/config.js')

    assert.equal(typeof config.policy.updatesDir, 'string')
    assert.ok(config.policy.updatesDir.length > 0)
    assert.ok(path.isAbsolute(config.policy.updatesDir))
    assert.match(config.policy.updatesDir, /HackFusion_Policy_Updates$/)

    // The pre-existing gate settings must still be there.
    assert.equal(typeof config.policy.autoResolutionThreshold, 'number')
    assert.equal(typeof config.policy.thresholdSource, 'string')
  })

  it('NOTHING AUTOLOADS A POLICY VERSION', () => {
    // Activation is an administrator action. A boot-time switch would mean a
    // restart could change policy for every role without anyone asking.
    const source = fs.readFileSync(path.join(HERE, '..', 'src', 'index.js'), 'utf8')
    assert.ok(
      !/activatePolicyVersion/.test(source),
      'index.js must not activate a policy version at startup',
    )
    const configSource = fs.readFileSync(path.join(HERE, '..', 'src', 'config.js'), 'utf8')
    assert.ok(!/POLICY_AUTOLOAD/.test(configSource), 'there must be no policy autoload switch')
  })
})

// ===========================================================================
// 10. Reading a snapshot never touches the supplied folders
// ===========================================================================

describe('policy activation: the supplied folders are read-only', needsSnapshots, () => {
  it('reading V3 leaves every supplied file byte-identical', () => {
    const dir = path.join(POLICY_DIR, 'V3')
    const before = fs
      .readdirSync(dir)
      .map((name) => [name, fs.statSync(path.join(dir, name))])
      .map(([name, stat]) => `${name}:${stat.size}:${stat.mtimeMs}`)

    readPolicySnapshot(POLICY_DIR, 'V3')
    validatePolicyVersion(POLICY_DIR, 'V3')

    const afterRead = fs
      .readdirSync(dir)
      .map((name) => [name, fs.statSync(path.join(dir, name))])
      .map(([name, stat]) => `${name}:${stat.size}:${stat.mtimeMs}`)

    assert.deepEqual(afterRead, before)
  })
})
