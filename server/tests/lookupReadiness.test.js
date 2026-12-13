import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  applySchema,
} from '../src/data/schema.js'
import { buildLookupsFromRows, emptyLookups } from '../src/data/lookup.js'
import { describeReadiness, getLookups, resetLookups, setLookups } from '../src/data/lookupStore.js'

// In-memory fixtures only: no database, no loader, no server, no dataset load.
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const file = (name) => path.join(PROJECT_ROOT, name)

const realLookups = buildLookupsFromRows({
  categories: applySchema(
    CATEGORY_MASTER_SCHEMA,
    readCsvFile(file('grievance_category_master.csv'), {
      requiredColumns: CATEGORY_MASTER_SCHEMA.required,
    }).rows,
  ),
  departments: applySchema(
    DEPARTMENT_DIRECTORY_SCHEMA,
    readCsvFile(file('department_directory.csv'), {
      requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
    }).rows,
  ),
})

describe('lookupStore: readiness warning', () => {
  it('warns when the official lookups are empty', () => {
    const readiness = describeReadiness(emptyLookups())
    assert.equal(readiness.ready, false)
    assert.ok(readiness.warning)
    assert.match(readiness.warning, /NOT ready/)
    assert.match(readiness.warning, /OBSERVE-ONLY/)
    assert.match(readiness.warning, /no authoritative\s+SLA escalation will occur/)
    assert.match(readiness.warning, /DATASET_AUTOLOAD=true/)
  })

  it('does not warn when the official lookups are ready', () => {
    const readiness = describeReadiness(realLookups)
    assert.equal(readiness.ready, true)
    assert.equal(readiness.warning, null)
  })

  it('reads the same flag the policy modules act on', () => {
    assert.equal(describeReadiness(realLookups).ready, realLookups.ready)
    assert.equal(describeReadiness(emptyLookups()).ready, emptyLookups().ready)
  })

  it('treats a missing or malformed snapshot as not ready', () => {
    for (const snapshot of [undefined, null, {}, { ready: false }, { ready: 'yes' }, 42, []]) {
      const readiness = describeReadiness(snapshot)
      assert.equal(readiness.ready, false, String(snapshot))
      assert.ok(readiness.warning)
    }
  })

  it('defaults to the current store snapshot', () => {
    resetLookups()
    assert.equal(describeReadiness().ready, false)

    setLookups(realLookups)
    try {
      assert.equal(describeReadiness().ready, true)
      assert.equal(describeReadiness().warning, null)
      assert.equal(getLookups().ready, true)
    } finally {
      resetLookups()
    }
    assert.equal(describeReadiness().ready, false)
  })

  it('returns a frozen result with exactly two keys', () => {
    for (const snapshot of [emptyLookups(), realLookups]) {
      const readiness = describeReadiness(snapshot)
      assert.equal(Object.isFrozen(readiness), true)
      assert.deepEqual(Object.keys(readiness).sort(), ['ready', 'warning'])
    }
  })

  it('changes no behaviour: the snapshot is not mutated', () => {
    const before = JSON.stringify(realLookups.getAllCategories())
    describeReadiness(realLookups)
    describeReadiness(emptyLookups())
    assert.equal(JSON.stringify(realLookups.getAllCategories()), before)
    assert.equal(realLookups.ready, true)
  })
})
