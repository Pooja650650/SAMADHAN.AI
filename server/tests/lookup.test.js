import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  applySchema,
} from '../src/data/schema.js'
import { buildLookupsFromRows, emptyLookups, parseFlag } from '../src/data/lookup.js'

// See loader.test.js: fileURLToPath is the only portable way to turn an
// import.meta.url into a filesystem path.
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

const categories = applySchema(
  CATEGORY_MASTER_SCHEMA,
  readCsvFile(file('grievance_category_master.csv'), { requiredColumns: CATEGORY_MASTER_SCHEMA.required }).rows,
)
const departments = applySchema(
  DEPARTMENT_DIRECTORY_SCHEMA,
  readCsvFile(file('department_directory.csv'), { requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required }).rows,
)

const lookups = buildLookupsFromRows({ categories, departments, loadedAt: '2026-12-13T00:00:00.000Z', historyCount: 800 })

describe('lookup: structure', () => {
  it('indexes 30 categories and 20 departments', () => {
    assert.equal(lookups.ready, true)
    assert.deepEqual(lookups.counts, { categories: 30, departments: 20, history: 800 })
    assert.equal(lookups.getAllCategories().length, 30)
    assert.equal(lookups.getAllDepartments().length, 20)
  })

  it('groups 30 subcategory rows under 19 category names', () => {
    assert.equal(lookups.getCategoryNames().length, 19)
    assert.equal(lookups.getSubcategories('Women and Child Welfare').length, 2)
    assert.equal(lookups.getSubcategories('Water Supply').length, 3)
  })

  it('returns an empty array for an unknown category name', () => {
    assert.deepEqual(lookups.getSubcategories('Nonexistent'), [])
  })
})

describe('lookup: resolution', () => {
  it('resolves a known category', () => {
    const c018 = lookups.getCategory('C018')
    assert.equal(c018.category, 'Women and Child Welfare')
    assert.equal(c018.subcategory, 'Child safety / protection concern')
    assert.equal(c018.responsible_department_id, 'D018')
  })

  it('resolves the department responsible for a category', () => {
    const dept = lookups.getDepartmentForCategory('C018')
    assert.equal(dept.department_id, 'D018')
    assert.equal(dept.is_real_contact, false, 'demo contacts must never be marked real')
  })

  it('resolves the D009 orphan department by id even though no category points at it', () => {
    assert.equal(lookups.getDepartment('D009').department_id, 'D009')
    assert.equal(lookups.getAllCategories().some((c) => c.responsible_department_id === 'D009'), false)
  })

  it('returns the per-category SLA, which priority alone cannot determine', () => {
    assert.equal(lookups.getSlaDays('C014'), 15) // Land record correction
    assert.equal(lookups.getSlaDays('C018'), 1)  // Child safety
    assert.equal(lookups.getSlaDays('C005'), 2)  // Water quality

    // The structural proof that SLA must come from the category, not the
    // priority: at least one priority maps to several different sla_days.
    const slaByPriority = new Map()
    for (const category of lookups.getAllCategories()) {
      if (!slaByPriority.has(category.default_priority)) slaByPriority.set(category.default_priority, new Set())
      slaByPriority.get(category.default_priority).add(category.sla_days)
    }
    const ambiguous = [...slaByPriority.entries()].filter(([, values]) => values.size > 1)
    assert.ok(ambiguous.length > 0, 'a priority mapping to one SLA would make the inversion unnecessary')
  })
})

describe('lookup: unknown ids never return permissive defaults', () => {
  it('getCategory returns null for an unknown id', () => {
    assert.equal(lookups.getCategory('C999'), null)
  })

  it('getPolicyFlags returns NULL, not a permissive object', () => {
    const flags = lookups.getPolicyFlags('C999')
    assert.equal(flags, null, 'an unknown category must never yield autoResolutionAllowed:true')
  })

  it('getSlaDays and getDepartmentForCategory return null for an unknown id', () => {
    assert.equal(lookups.getSlaDays('C999'), null)
    assert.equal(lookups.getDepartmentForCategory('C999'), null)
    assert.equal(lookups.getDepartment('D999'), null)
  })

  it('handles null, undefined and non-string ids without throwing', () => {
    for (const bad of [null, undefined, '', 0, {}, []]) {
      assert.equal(lookups.getCategory(bad), null)
      assert.equal(lookups.getPolicyFlags(bad), null)
      assert.equal(lookups.getDepartment(bad), null)
    }
  })
})

describe('lookup: policy flags', () => {
  it('reports the five sensitive categories as never auto-resolvable', () => {
    const ids = lookups.getSensitiveCategoryIds()
    assert.deepEqual([...ids], ['C010', 'C017', 'C018', 'C026', 'C030'])
    for (const id of ids) {
      const flags = lookups.getPolicyFlags(id)
      assert.equal(flags.sensitive, true, `${id} must be sensitive`)
      assert.equal(flags.autoResolutionAllowed, false, `${id} must never allow auto-resolution`)
    }
  })

  it('exposes sensitive and identityHiding as two independent booleans', () => {
    const flags = lookups.getPolicyFlags('C018')
    assert.equal(typeof flags.sensitive, 'boolean')
    assert.equal(typeof flags.identityHiding, 'boolean')
    // Independence: a fixture where they differ must be reported faithfully.
    const mixed = buildLookupsFromRows({
      categories: [{
        category_id: 'X1', category: 'Test', subcategory: 'Test',
        responsible_department_id: 'D001', sla_days: 3,
        sensitive: false, identity_hiding: true,
        default_priority: 'MEDIUM', auto_resolution_allowed: true,
      }],
      departments: [{ department_id: 'D001', department_name: 'Test Dept' }],
    })
    const mixedFlags = mixed.getPolicyFlags('X1')
    assert.equal(mixedFlags.sensitive, false)
    assert.equal(mixedFlags.identityHiding, true, 'identityHiding must not be derived from sensitive')
  })

  it('never derives autoResolutionAllowed from sensitive', () => {
    const odd = buildLookupsFromRows({
      categories: [{
        category_id: 'X2', category: 'T', subcategory: 'T', responsible_department_id: 'D001',
        sla_days: 1, sensitive: false, identity_hiding: false,
        default_priority: 'LOW', auto_resolution_allowed: false,
      }],
      departments: [{ department_id: 'D001', department_name: 'T' }],
    })
    assert.equal(odd.getPolicyFlags('X2').sensitive, false)
    assert.equal(odd.getPolicyFlags('X2').autoResolutionAllowed, false)
  })

  it('every one of the 30 categories yields complete flags', () => {
    for (const category of lookups.getAllCategories()) {
      const flags = lookups.getPolicyFlags(category.category_id)
      assert.ok(flags, `${category.category_id} must resolve`)
      assert.equal(typeof flags.sensitive, 'boolean')
      assert.equal(typeof flags.identityHiding, 'boolean')
      assert.equal(typeof flags.autoResolutionAllowed, 'boolean')
      assert.equal(typeof flags.slaDays, 'number')
      if (flags.sensitive) assert.equal(flags.autoResolutionAllowed, false)
    }
  })
})

describe('lookup: external consumers cannot mutate the data', () => {
  it('exposes no Map or Set', () => {
    for (const value of Object.values(lookups)) {
      assert.equal(value instanceof Map, false, 'a Map would be mutable via .set()')
      assert.equal(value instanceof Set, false, 'a Set would be mutable via .add()')
    }
  })

  it('rejects mutation of a returned category row', () => {
    const row = lookups.getCategory('C018')
    assert.throws(() => { row.sensitive = false }, TypeError)
    assert.throws(() => { row.auto_resolution_allowed = true }, TypeError)
    assert.equal(lookups.getCategory('C018').sensitive, true, 'index must be unaffected')
  })

  it('rejects mutation of a returned policy-flags object', () => {
    const flags = lookups.getPolicyFlags('C026')
    assert.throws(() => { flags.autoResolutionAllowed = true }, TypeError)
    assert.equal(lookups.getPolicyFlags('C026').autoResolutionAllowed, false)
  })

  it('rejects mutation of returned arrays', () => {
    assert.throws(() => lookups.getAllCategories().push({}), TypeError)
    assert.throws(() => lookups.getAllDepartments().pop(), TypeError)
    assert.throws(() => lookups.getCategoryNames().sort(), TypeError)
    assert.throws(() => lookups.getSensitiveCategoryIds().push('C001'), TypeError)
    assert.equal(lookups.getAllCategories().length, 30)
    assert.equal(lookups.getSensitiveCategoryIds().length, 5)
  })

  it('rejects mutation of the lookups object itself', () => {
    assert.throws(() => { lookups.getPolicyFlags = () => ({ autoResolutionAllowed: true }) }, TypeError)
    assert.throws(() => { lookups.ready = false }, TypeError)
  })

  it('survives a hostile consumer attempting every mutation at once', () => {
    try { lookups.getAllCategories().length = 0 } catch { /* expected */ }
    try { lookups.getSubcategories('Water Supply').splice(0) } catch { /* expected */ }
    try { Object.assign(lookups.getCategory('C017'), { sensitive: false }) } catch { /* expected */ }
    assert.equal(lookups.getAllCategories().length, 30)
    assert.equal(lookups.getSubcategories('Water Supply').length, 3)
    assert.equal(lookups.getPolicyFlags('C017').sensitive, true)
  })
})

describe('lookup: empty state', () => {
  it('reports not ready and returns null for everything', () => {
    const empty = emptyLookups()
    assert.equal(empty.ready, false)
    assert.deepEqual(empty.counts, { categories: 0, departments: 0, history: 0 })
    assert.equal(empty.getCategory('C001'), null)
    assert.equal(empty.getPolicyFlags('C001'), null)
    assert.equal(empty.getSlaDays('C001'), null)
    assert.equal(empty.getDepartment('D001'), null)
    assert.deepEqual(empty.getAllCategories(), [])
    assert.deepEqual(empty.getSensitiveCategoryIds(), [])
  })

  it('is not ready when departments are missing even if categories loaded', () => {
    const partial = buildLookupsFromRows({ categories, departments: [] })
    assert.equal(partial.ready, false)
  })
})

describe('lookup: regression - fail-safe flag parsing (fix 2)', () => {
  it('parses every value SQLite or a fixture can legitimately produce', () => {
    for (const truthy of [true, 1, 1n, 'True', 'true', '1', 'yes', ' T ']) {
      assert.equal(parseFlag(truthy), true, `${String(truthy)} should parse as true`)
    }
    for (const falsy of [false, 0, 0n, 'False', 'false', '0', 'no', ' f ']) {
      assert.equal(parseFlag(falsy), false, `${String(falsy)} should parse as false`)
    }
  })

  it('returns null for values it cannot understand, instead of guessing', () => {
    for (const unknown of [null, undefined, 'maybe', 2, -1, 7n, {}, [], NaN]) {
      assert.equal(parseFlag(unknown), null, `${String(unknown)} must be reported as unknown`)
    }
  })

  const unknownRow = (over) => buildLookupsFromRows({
    categories: [{
      category_id: 'U1', category: 'Unknown', subcategory: 'Unknown',
      responsible_department_id: 'D001', sla_days: 3, default_priority: 'MEDIUM',
      sensitive: 'garbage', identity_hiding: 'garbage', auto_resolution_allowed: 'garbage',
      ...over,
    }],
    departments: [{ department_id: 'D001', department_name: 'D', is_real_contact: 'garbage' }],
  })

  it('treats an unreadable sensitive flag as SENSITIVE', () => {
    assert.equal(unknownRow().getPolicyFlags('U1').sensitive, true,
      'an unreadable value must never make a category look non-sensitive')
  })

  it('treats an unreadable identity_hiding flag as HIDING', () => {
    assert.equal(unknownRow().getPolicyFlags('U1').identityHiding, true)
  })

  it('treats an unreadable auto_resolution_allowed flag as NOT ALLOWED', () => {
    assert.equal(unknownRow().getPolicyFlags('U1').autoResolutionAllowed, false,
      'the safe direction here is false - the opposite of the sensitive flag')
  })

  it('treats an unreadable is_real_contact flag as NOT REAL', () => {
    assert.equal(unknownRow().getDepartment('D001').is_real_contact, false,
      'never assume a demo contact is a real one')
  })

  it('does not blanket-default unknowns to true', () => {
    const flags = unknownRow().getPolicyFlags('U1')
    assert.equal(flags.autoResolutionAllowed, false)
    assert.equal(unknownRow().getDepartment('D001').is_real_contact, false)
    // If every unknown became true, these two would be true and unsafe.
  })

  it('still reports genuine values correctly after hardening', () => {
    assert.equal(lookups.getPolicyFlags('C018').sensitive, true)
    assert.equal(lookups.getPolicyFlags('C018').autoResolutionAllowed, false)
    assert.equal(lookups.getPolicyFlags('C001').sensitive, false)
    assert.equal(lookups.getPolicyFlags('C001').autoResolutionAllowed, true)
    assert.equal(lookups.getDepartment('D001').is_real_contact, false)
  })

  it('keeps all 30 real categories unchanged by the hardening', () => {
    assert.deepEqual([...lookups.getSensitiveCategoryIds()], ['C010', 'C017', 'C018', 'C026', 'C030'])
    assert.equal(lookups.getAllCategories().filter((c) => c.auto_resolution_allowed).length, 25)
  })
})

describe('lookup: regression - portable test paths (fix 1)', () => {
  it('resolves PROJECT_ROOT to an absolute path on any platform', () => {
    assert.equal(path.isAbsolute(PROJECT_ROOT), true)
    assert.equal(fs.existsSync(file('grievance_category_master.csv')), true)
  })
})

describe('lookup: source hygiene', () => {
  it('does not import the db singleton', () => {
    const source = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'src', 'data', 'lookup.js'), 'utf8')
    assert.equal(/from '\.\.\/db\.js'/.test(source), false, 'lookup must take an injected handle')
  })
})
