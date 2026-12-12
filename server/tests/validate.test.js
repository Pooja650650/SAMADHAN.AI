import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  GRIEVANCE_HISTORY_SCHEMA,
  SchemaError,
  applySchema,
  toBoolean,
  toInteger,
} from '../src/data/schema.js'
import {
  INTEGRITY_RULES,
  IntegrityError,
  assertDatasetIntegrity,
  validateDatasets,
} from '../src/data/validate.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

// --- the real official datasets, loaded once -------------------------------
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
const history = applySchema(
  GRIEVANCE_HISTORY_SCHEMA,
  readCsvFile(file('mock_grievance_history.csv'), {
    requiredColumns: GRIEVANCE_HISTORY_SCHEMA.required,
  }).rows,
)

// --- minimal in-memory fixtures for the negative cases ---------------------
const DEPTS = [{ department_id: 'D001', department_name: 'Public Works' }]
const safeCategory = (over = {}) => ({
  category_id: 'C001',
  category: 'Roads',
  subcategory: 'Potholes',
  responsible_department_id: 'D001',
  sla_days: 5,
  sensitive: false,
  identity_hiding: false,
  default_priority: 'HIGH',
  auto_resolution_allowed: true,
  ...over,
})
const historyRow = (over = {}) => ({
  grievance_id: 'GRV-00001',
  complaint_text: 'Pothole on the main road',
  category_id: 'C001',
  department_id: 'D001',
  sensitive: false,
  identity_hiding: false,
  resolution_actor: 'NOT_RESOLVED',
  ai_auto_closed: false,
  ...over,
})

describe('schema: type coercion', () => {
  it('reads Python-style True/False booleans', () => {
    assert.equal(toBoolean('True'), true)
    assert.equal(toBoolean('False'), false)
    assert.equal(toBoolean('TRUE'), true)
  })

  it('rejects a non-boolean rather than guessing', () => {
    assert.throws(() => toBoolean('maybe', { field: 'sensitive' }), SchemaError)
  })

  it('defaults to false only when a fallback is explicitly allowed', () => {
    assert.equal(toBoolean(null, { fallback: false }), false)
    assert.throws(() => toBoolean(null, { field: 'sensitive' }), SchemaError)
  })

  it('rejects a non-integer sla_days', () => {
    assert.throws(() => toInteger('five', { field: 'sla_days' }), SchemaError)
  })

  it('rejects sla_days below the minimum', () => {
    assert.throws(() => toInteger('0', { field: 'sla_days', min: 1 }), SchemaError)
  })
})

describe('schema: applied to the real datasets', () => {
  it('loads 30 categories, 20 departments and 800 history rows', () => {
    assert.equal(categories.length, 30)
    assert.equal(departments.length, 20)
    assert.equal(history.length, 800)
  })

  it('coerces sla_days to integers and booleans to real booleans', () => {
    const c018 = categories.find((row) => row.category_id === 'C018')
    assert.equal(c018.sla_days, 1)
    assert.equal(typeof c018.sla_days, 'number')
    assert.equal(c018.sensitive, true)
    assert.equal(c018.auto_resolution_allowed, false)
  })

  it('identifies exactly the five sensitive categories', () => {
    const ids = categories.filter((row) => row.sensitive).map((row) => row.category_id).sort()
    assert.deepEqual(ids, ['C010', 'C017', 'C018', 'C026', 'C030'])
  })

  it('rejects duplicate ids', () => {
    assert.throws(
      () => applySchema(CATEGORY_MASTER_SCHEMA, [
        { ...safeCategory(), sla_days: '5', sensitive: 'False', identity_hiding: 'False', auto_resolution_allowed: 'True' },
        { ...safeCategory(), sla_days: '5', sensitive: 'False', identity_hiding: 'False', auto_resolution_allowed: 'True' },
      ]),
      (error) => error instanceof SchemaError && /duplicate category_id/.test(error.message),
    )
  })

  it('rejects a row with a missing id', () => {
    assert.throws(
      () => applySchema(CATEGORY_MASTER_SCHEMA, [
        { ...safeCategory({ category_id: '' }), sla_days: '5', sensitive: 'False', identity_hiding: 'False', auto_resolution_allowed: 'True' },
      ]),
      (error) => error instanceof SchemaError && /category_id is required/.test(error.message),
    )
  })

  it('names the file and line number when a row is malformed', () => {
    assert.throws(
      () => applySchema(CATEGORY_MASTER_SCHEMA, [
        { ...safeCategory(), sla_days: 'five', sensitive: 'False', identity_hiding: 'False', auto_resolution_allowed: 'True' },
      ]),
      (error) => /grievance_category_master\.csv line 2/.test(error.message),
    )
  })
})

describe('integrity: all six rules pass on the real official datasets', () => {
  const report = validateDatasets({ categories, departments, history })

  it('defines exactly six rules', () => {
    assert.equal(INTEGRITY_RULES.length, 6)
    assert.deepEqual(INTEGRITY_RULES.map((r) => r.id), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'])
  })

  it('passes overall', () => {
    assert.equal(report.passed, true, JSON.stringify(report.failed, null, 2))
  })

  for (const id of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']) {
    it(`${id} passes with zero violations`, () => {
      const item = report.results.find((r) => r.id === id)
      assert.equal(item.passed, true)
      assert.equal(item.violationCount, 0)
    })
  }

  it('assertDatasetIntegrity does not throw on the real data', () => {
    assert.doesNotThrow(() => assertDatasetIntegrity({ categories, departments, history }))
  })
})

describe('integrity: each rule fails on a deliberately broken dataset', () => {
  it('R1 catches a sensitive category that allows auto-resolution', () => {
    const report = validateDatasets({
      categories: [safeCategory({ sensitive: true, auto_resolution_allowed: true })],
      departments: DEPTS,
      history: [],
    })
    const r1 = report.results.find((r) => r.id === 'R1')
    assert.equal(r1.passed, false)
    assert.equal(r1.violationCount, 1)
    assert.equal(r1.severity, 'safety')
    assert.equal(report.passed, false)
  })

  it('R2 catches a sensitive case marked ai_auto_closed', () => {
    const report = validateDatasets({
      categories: [safeCategory()],
      departments: DEPTS,
      history: [historyRow({ sensitive: true, ai_auto_closed: true })],
    })
    const r2 = report.results.find((r) => r.id === 'R2')
    assert.equal(r2.passed, false)
    assert.equal(r2.samples[0].grievance_id, 'GRV-00001')
  })

  it('R3 catches a sensitive case resolved by an AI actor', () => {
    const report = validateDatasets({
      categories: [safeCategory()],
      departments: DEPTS,
      history: [historyRow({ sensitive: true, resolution_actor: 'AI_SYSTEM_DEMO' })],
    })
    assert.equal(report.results.find((r) => r.id === 'R3').passed, false)
  })

  it('R3 also catches AI_SYSTEM actor name variants', () => {
    for (const actor of ['AI_SYSTEM', 'ai_system_demo', 'AI-SYSTEM-V2']) {
      const report = validateDatasets({
        categories: [safeCategory()],
        departments: DEPTS,
        history: [historyRow({ sensitive: true, resolution_actor: actor })],
      })
      assert.equal(report.results.find((r) => r.id === 'R3').passed, false, `actor ${actor} should violate R3`)
    }
  })

  it('R3 does not flag a sensitive case resolved by a human officer', () => {
    const report = validateDatasets({
      categories: [safeCategory()],
      departments: DEPTS,
      history: [historyRow({ sensitive: true, resolution_actor: 'HUMAN_OFFICER' })],
    })
    assert.equal(report.results.find((r) => r.id === 'R3').passed, true)
  })

  it('R4 catches a history row pointing at an unknown category', () => {
    const report = validateDatasets({
      categories: [safeCategory()],
      departments: DEPTS,
      history: [historyRow({ category_id: 'C999' })],
    })
    const r4 = report.results.find((r) => r.id === 'R4')
    assert.equal(r4.passed, false)
    assert.equal(r4.samples[0].category_id, 'C999')
  })

  it('R5 catches a history row pointing at an unknown department', () => {
    const report = validateDatasets({
      categories: [safeCategory()],
      departments: DEPTS,
      history: [historyRow({ department_id: 'D999' })],
    })
    assert.equal(report.results.find((r) => r.id === 'R5').passed, false)
  })

  it('R6 catches a category pointing at an unknown department', () => {
    const report = validateDatasets({
      categories: [safeCategory({ responsible_department_id: 'D999' })],
      departments: DEPTS,
      history: [],
    })
    assert.equal(report.results.find((r) => r.id === 'R6').passed, false)
  })

  it('assertDatasetIntegrity throws and reports every failing rule', () => {
    assert.throws(
      () => assertDatasetIntegrity({
        categories: [safeCategory({ sensitive: true, auto_resolution_allowed: true })],
        departments: DEPTS,
        history: [historyRow({ sensitive: true, ai_auto_closed: true })],
      }),
      (error) => error instanceof IntegrityError && /R1/.test(error.message) && /R2/.test(error.message),
    )
  })

  it('validateDatasets never throws, even on empty input', () => {
    const report = validateDatasets({})
    assert.equal(report.passed, true)
    assert.equal(report.results.length, 6)
  })
})

describe('integrity: D009 orphan department is tolerated', () => {
  it('a department with no categories pointing at it is not a violation', () => {
    const referenced = new Set(categories.map((row) => row.responsible_department_id))
    const orphans = departments.filter((row) => !referenced.has(row.department_id))
    assert.deepEqual(orphans.map((row) => row.department_id), ['D009'])
    assert.equal(validateDatasets({ categories, departments, history }).passed, true)
  })
})
