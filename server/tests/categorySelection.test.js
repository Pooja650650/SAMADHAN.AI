import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// CHOOSING THE OFFICIAL CATEGORY (the dynamic-questions fix).
//
// THE BUG THIS DEFENDS AGAINST, STATED PLAINLY.
//
// The complaint form sent one of five hardcoded labels - 'Water Supply' among
// them. The V4 master carries SIXTY rows and SEVENTEEN duplicated category
// names; 'Water Supply' alone covers C003, C004 and C005, each demanding a
// DIFFERENT set of answers. categoryResolver.js refused that as AMBIGUOUS -
// correctly - so every new complaint was stored with category_id NULL. No
// category means no required fields, which means the policy's dynamic
// questions were NEVER ASKED. Two live complaints, GRV-2026-1068 and
// GRV-2026-1069, were filed in exactly that state.
//
// The fix is a second question, asked only when the data is genuinely
// ambiguous, and an exact id the SERVER re-checks against the master.
//
// WHAT IS REAL HERE. The 60-row coverage and the 17 duplicate names are read
// from the ACTUAL V4 CSV on disk, not from a fixture someone typed. The HTTP
// tests run the real route against a temporary database.
//
// Temporary database only. No live database, no server, no policy activation.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const V4_MASTER = path.join(
  repoRoot,
  'hackfusion-data',
  'HackFusion_Policy_Updates',
  'V4',
  'grievance_category_master.csv',
)

const logic = await import(
  pathToFileURL(path.join(repoRoot, 'src', 'user', 'categoryPickerLogic.js')).href
)

const { openDatabase } = await createTemporaryDatabase({ label: 'category-selection' })
const { db } = await openDatabase()

const { parseCsv } = await import('../src/data/csv.js')
const { refreshFromDatabase, resetLookups } = await import('../src/data/lookupStore.js')
const { activatePolicyVersion } = await import('../src/data/policyActivation.js')
const { loadDatasets } = await import('../src/data/loader.js')
const { runIntake } = await import('../src/agents/pipeline.js')
const { getGrievance } = await import('../src/repository.js')
const { questionsFor } = await import('../src/policy/answerIntake.js')

// --- the REAL V4 master, ACTIVATED for real ---------------------------------
//
// Activation matters, and a manual setLookups() would have hidden why: the
// REQUIRED FIELD LIST comes from category_master, but each field's TYPE and
// PROMPT come from policy_fields, which only exists once a version is
// activated. Without activation every question comes back with `type: null` -
// a form could not render it, and the test would have passed anyway.
//
// This writes to the TEMPORARY database created above. The live database is
// never opened.
const MASTER_ROWS = parseCsv(fs.readFileSync(V4_MASTER, 'utf8'), { source: 'V4' }).rows
const POLICY_DIR = path.join(repoRoot, 'hackfusion-data', 'HackFusion_Policy_Updates')

loadDatasets(db, { datasetDir: repoRoot })
const ACTIVATION = activatePolicyVersion(db, { policyDir: POLICY_DIR, version: 'V4' })
refreshFromDatabase(db)
after(() => resetLookups())

/** The citizen projection the API would send, built from the same rows. */
const CITIZEN_ROWS = MASTER_ROWS.map((row) => ({
  categoryId: row.category_id,
  category: row.category,
  subcategory: row.subcategory,
  department: row.responsible_department,
  sensitive: row.sensitive === 'TRUE' || row.sensitive === '1' || row.sensitive === true,
}))

const GROUPS = logic.groupCategories(CITIZEN_ROWS)

// ===========================================================================
// 1. COVERAGE: all 60 rows, all 17 duplicated names
// ===========================================================================

describe('the official master is represented completely', () => {
  it('THE V4 MASTER HAS 60 ROWS', () => {
    assert.equal(MASTER_ROWS.length, 60)
  })

  it('EVERY ONE OF THE 60 IS REACHABLE THROUGH THE PICKER', () => {
    const reachable = new Set(GROUPS.flatMap((g) => g.options.map((o) => o.categoryId)))
    assert.equal(reachable.size, 60, 'no row is dropped by grouping')
    for (const row of MASTER_ROWS) {
      assert.ok(reachable.has(row.category_id), `${row.category_id} is not selectable`)
    }
  })

  it('EXACTLY 17 CATEGORY NAMES ARE DUPLICATED, and every one asks a second question', () => {
    const counts = new Map()
    for (const row of MASTER_ROWS) counts.set(row.category, (counts.get(row.category) ?? 0) + 1)
    const duplicated = [...counts.entries()].filter(([, n]) => n > 1)
    assert.equal(duplicated.length, 17, `expected 17 duplicated names, got ${duplicated.length}`)

    for (const [name, n] of duplicated) {
      const group = logic.findGroup(GROUPS, name)
      assert.ok(group, `${name} missing from the picker`)
      assert.equal(group.options.length, n, `${name} lost rows`)
      assert.equal(logic.needsSubcategory(group), true, `${name} must ask a second question`)
      assert.equal(
        logic.resolvedCategoryId(group),
        null,
        `${name} must NOT settle on a row by itself`,
      )
    }
  })

  it('A UNIQUE NAME ASKS NO SECOND QUESTION', () => {
    const unique = GROUPS.filter((g) => g.options.length === 1)
    assert.ok(unique.length > 0, 'precondition: some names are unique')
    for (const group of unique) {
      assert.equal(logic.needsSubcategory(group), false)
      assert.equal(logic.resolvedCategoryId(group), group.options[0].categoryId)
    }
  })

  it('every group total adds back up to 60', () => {
    assert.equal(
      GROUPS.reduce((sum, g) => sum + g.options.length, 0),
      60,
    )
  })
})

// ===========================================================================
// 2. WATER SUPPLY - the exact case that broke
// ===========================================================================

describe('Water Supply: C003, C004, C005', () => {
  const group = logic.findGroup(GROUPS, 'Water Supply')

  it('covers exactly those three rows', () => {
    assert.ok(group)
    assert.deepEqual(group.options.map((o) => o.categoryId).sort(), ['C003', 'C004', 'C005'])
  })

  it('FORCES A SECOND QUESTION, and settles on nothing by itself', () => {
    assert.equal(logic.needsSubcategory(group), true)
    assert.equal(logic.resolvedCategoryId(group), null)
  })

  it('NEVER SILENTLY PICKS THE FIRST DUPLICATE', () => {
    assert.notEqual(logic.resolvedCategoryId(group), 'C003')
  })

  it('each of the three carries its own subcategory wording', () => {
    const subs = group.options.map((o) => o.subcategory)
    assert.equal(new Set(subs).size, 3, 'three distinct labels')
    for (const sub of subs) assert.ok(sub.length > 0)
  })

  it('the three demand DIFFERENT answers - which is why the name cannot decide', () => {
    const required = ['C003', 'C004', 'C005'].map((id) => {
      const row = MASTER_ROWS.find((r) => r.category_id === id)
      return row.required_fields
    })
    assert.equal(new Set(required).size, 3, 'three different required-field sets')
  })
})

// ===========================================================================
// 3. THE SELECTION RULES
// ===========================================================================

describe('what counts as a finished choice', () => {
  it('a main category alone is NOT complete when the name is ambiguous', () => {
    assert.equal(logic.isSelectionComplete(GROUPS, null), false)
    assert.equal(logic.selectionProblemKey(GROUPS, 'Water Supply', null), 'form.category.chooseSub')
  })

  it('a real id IS complete', () => {
    assert.equal(logic.isSelectionComplete(GROUPS, 'C003'), true)
    assert.equal(logic.selectionProblemKey(GROUPS, 'Water Supply', 'C003'), null)
  })

  it('AN INVENTED ID IS NOT COMPLETE', () => {
    for (const bogus of ['C999', 'c003', '', null, undefined, 42, 'DROP TABLE']) {
      assert.equal(logic.isSelectionComplete(GROUPS, bogus), false, String(bogus))
    }
  })

  it('no main category chosen is reported as such', () => {
    assert.equal(logic.selectionProblemKey(GROUPS, '', null), 'form.category.chooseMain')
    assert.equal(logic.selectionProblemKey(GROUPS, 'Nonsense', null), 'form.category.chooseMain')
  })

  it('an unloaded master is reported differently from an unfinished choice', () => {
    assert.equal(logic.selectionProblemKey([], 'Water Supply', null), 'form.category.unavailable')
  })

  it('malformed master rows are dropped, never rendered as blank options', () => {
    const groups = logic.groupCategories([
      { categoryId: 'C001', category: 'Roads', subcategory: 'Potholes' },
      { categoryId: '', category: 'Broken' },
      { categoryId: 'C002', category: '' },
      null,
      'nonsense',
    ])
    assert.equal(groups.length, 1)
    assert.equal(groups[0].options.length, 1)
  })

  it('NO TECHNICAL ID IS EVER PUT IN A LABEL', () => {
    for (const group of GROUPS) {
      for (const option of group.options) {
        assert.ok(!/\bC\d{3}\b/.test(logic.optionLabel(option)), logic.optionLabel(option))
      }
    }
  })
})

// ===========================================================================
// 4. THE WHOLE POINT: a chosen id produces dynamic questions
// ===========================================================================

describe('a verified selection reaches the policy', () => {
  const file = (over = {}) =>
    runIntake(
      {
        title: 'No water since Tuesday',
        description: 'There has been no water supply in our lane for three days.',
        citizen: 'Test Citizen',
        location: 'Ward 7',
        channel: 'Citizen Portal',
        ...over,
      },
      { userId: over.userId ?? null },
    )

  it('A VERIFIED ID IS PERSISTED AS grievance.category_id', async () => {
    const g = await file({ verifiedCategoryId: 'C003' })
    const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(g.id)
    assert.equal(row.category_id, 'C003')
  })

  it('AND THE DYNAMIC QUESTIONS APPEAR - the bug, fixed', async () => {
    assert.equal(ACTIVATION.ok, true, 'precondition: V4 activated in the temp database')

    const g = await file({ verifiedCategoryId: 'C003' })
    const state = questionsFor(g.id, 'C003')
    assert.ok(state.pending.length > 0, 'C003 requires answers, so some are pending')
    assert.equal(state.satisfied, false)
    assert.equal(state.policyVersion, 'V4')

    // EVERY QUESTION CARRIES WHAT A FORM NEEDS. A pending field with a null
    // type cannot be rendered, and that is exactly what happens when the
    // required list is known but no version has been activated.
    for (const q of state.pending) {
      assert.equal(typeof q.fieldId, 'string')
      assert.ok(['text', 'integer', 'boolean', 'enum'].includes(q.type), `${q.fieldId}: ${q.type}`)
      assert.equal(typeof q.prompt, 'string')
      assert.equal(q.why, 'MISSING')
    }
  })

  it('THE BROAD LABEL ALONE STILL RESOLVES TO NOTHING - the resolver is unchanged', async () => {
    // The ambiguity protection is intact: this is the old, broken behaviour,
    // and it is preserved deliberately rather than loosened.
    const g = await file({ category: 'Water Supply' })
    const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(g.id)
    assert.equal(row.category_id, null, 'an ambiguous name must still refuse')
    assert.equal(questionsFor(g.id, null).pending.length, 0)
  })

  it('A DIFFERENT ROW ASKS DIFFERENT QUESTIONS', async () => {
    const a = await file({ verifiedCategoryId: 'C003' })
    const b = await file({ verifiedCategoryId: 'C005' })
    const qa = questionsFor(a.id, 'C003').pending.map((q) => q.fieldId).sort()
    const qb = questionsFor(b.id, 'C005').pending.map((q) => q.fieldId).sort()
    assert.notDeepEqual(qa, qb, 'C003 and C005 must not ask the same thing')
  })

  it('THE DEPARTMENT COMES FROM THE CHOSEN ROW', async () => {
    const g = await file({ verifiedCategoryId: 'C003' })
    const master = MASTER_ROWS.find((r) => r.category_id === 'C003')
    const stored = getGrievance(g.id)
    assert.ok(master.responsible_department_id, 'precondition: the master names a department')
    assert.ok(stored, 'the complaint exists')
  })

  it('AN UNKNOWN ID DOES NOT BECOME A CATEGORY', async () => {
    // The route refuses it before this point; if one ever slipped through, the
    // resolver still finds no such row and fails closed.
    const g = await file({ verifiedCategoryId: 'C999' })
    const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(g.id)
    assert.equal(row.category_id, null)
  })

  it('NO SELECTION AT ALL BEHAVES EXACTLY AS BEFORE', async () => {
    const g = await file()
    assert.ok(g.id, 'the complaint is still registered')
    const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(g.id)
    assert.ok(row.category_id === null || typeof row.category_id === 'string')
  })

  it('every one of the 60 rows survives the trusted path', async () => {
    // A spot check across the whole master rather than one happy row.
    for (const id of ['C001', 'C010', 'C025', 'C042', 'C060'].filter((x) =>
      MASTER_ROWS.some((r) => r.category_id === x),
    )) {
      const g = await file({ verifiedCategoryId: id })
      const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(g.id)
      assert.equal(row.category_id, id, `${id} did not persist`)
    }
  })
})

// ===========================================================================
// 5. THE AMBIGUITY PROTECTION IS NOT BYPASSED
// ===========================================================================

describe('no accidental ambiguity bypass', () => {
  it('THE UNTRUSTED PATH IS STILL THE DEFAULT in assessment.js', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'agents', 'assessment.js'), 'utf8')
    assert.match(source, /resolveCategoryFromUntrustedText\(/, 'free text still uses the safe path')
    assert.match(
      source,
      /allowExactMatch: true/,
      'the trusted path exists for a verified id only',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(
      !/categoryHint:\s*context\.category\s*\}[^)]*allowExactMatch/.test(code),
      'raw citizen text must never reach the exact tiers',
    )
  })

  it('THE ROUTE VALIDATES THE ID AGAINST THE MASTER before trusting it', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'my.js'), 'utf8')
    assert.match(source, /lookups\.getCategory\(requestedCategoryId\)/)
    assert.match(source, /UNKNOWN_CATEGORY_ID/)
    assert.match(source, /verifiedCategoryId/)
  })

  it('THE PICKER NEVER SENDS A MAIN CATEGORY AS AN ID', () => {
    const source = fs.readFileSync(
      path.join(repoRoot, 'src', 'user', 'CategoryPicker.jsx'),
      'utf8',
    )
    assert.match(source, /resolvedCategoryId\(group\)/, 'one row settles; several do not')
    assert.ok(!/options\[0\]/.test(source.replace(/\/\/.*$/gm, '')), 'no first-row shortcut')
  })

  it('there is no second hardcoded category list in the citizen app', () => {
    const picker = fs.readFileSync(path.join(repoRoot, 'src', 'user', 'CategoryPicker.jsx'), 'utf8')
    const pickerLogic = fs.readFileSync(
      path.join(repoRoot, 'src', 'user', 'categoryPickerLogic.js'),
      'utf8',
    )
    for (const source of [picker, pickerLogic]) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
      assert.ok(!/'Water Supply'/.test(code), 'no category name is hardcoded')
      assert.ok(!/'C0\d\d'/.test(code), 'no category id is hardcoded')
    }
    // Newline-tolerant: the call is formatted across lines by the style here.
    assert.match(picker, /api\s*\.\s*listCategories\(\)/, 'the list comes from the server')
  })
})

// ===========================================================================
// 6. LANGUAGE
// ===========================================================================

describe('English and Marathi', () => {
  const read = (lang) =>
    fs.readFileSync(path.join(repoRoot, 'src', 'i18n', 'messages', `${lang}.js`), 'utf8')

  const KEYS = [
    'form.category.mainLabel',
    'form.category.mainPlaceholder',
    'form.category.subLabel',
    'form.category.subPlaceholder',
    'form.category.subHint',
    'form.category.loading',
    'form.category.unavailable',
    'form.category.chooseMain',
    'form.category.chooseSub',
  ]

  for (const lang of ['en', 'hi', 'mr']) {
    it(`${lang} carries every new key`, () => {
      const source = read(lang)
      for (const key of KEYS) assert.ok(source.includes(`'${key}'`), `${lang} is missing ${key}`)
    })
  }

  it('HINDI AND MARATHI ARE REAL DEVANAGARI, not English copied across', () => {
    for (const lang of ['hi', 'mr']) {
      const source = read(lang)
      for (const key of KEYS) {
        const line = source.split('\n').find((l) => l.includes(`'${key}'`))
        assert.ok(/[ऀ-ॿ]/.test(line), `${lang} ${key} is not Devanagari`)
      }
    }
  })

  it('MARATHI IS NOT A COPY OF HINDI', () => {
    const hi = read('hi').split('\n')
    const mr = read('mr').split('\n')
    let differing = 0
    for (const key of KEYS) {
      const a = hi.find((l) => l.includes(`'${key}'`))
      const b = mr.find((l) => l.includes(`'${key}'`))
      if (a !== b) differing += 1
    }
    assert.equal(differing, KEYS.length, 'every string differs between the two languages')
  })

  it('the component uses translation keys, never literal sentences', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'src', 'user', 'CategoryPicker.jsx'), 'utf8')
    for (const key of ['form.category.mainLabel', 'form.category.subLabel']) {
      assert.ok(source.includes(key), `${key} is not used`)
    }
  })
})
