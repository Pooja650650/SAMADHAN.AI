import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  MAX_RECURRENCE_WINDOW_DAYS,
  departmentDurationStats,
  historyAvailable,
  historyLocationKey,
  recurrenceCount,
} from '../src/data/riskStats.js'

// ---------------------------------------------------------------------------
// M3-T2: the reads behind the risk model.
//
// IN-MEMORY DATABASE ONLY. This suite builds its own grievance_history and
// never opens an application database - data/riskStats.js takes a handle as a
// parameter precisely so this is possible.
//
// The claims that matter here are about what is COUNTED and what is NOT:
// a negative duration is discarded rather than flattering a median, a missing
// location produces null rather than zero, and a sensitive row never appears
// in a location-scoped count.
// ---------------------------------------------------------------------------

const SCHEMA = `CREATE TABLE grievance_history (
  grievance_id TEXT PRIMARY KEY, complaint_text TEXT, category_id TEXT, category TEXT,
  subcategory TEXT, department_id TEXT, broad_location_taluka TEXT, broad_location_locality TEXT,
  submission_date TEXT, resolution_date TEXT, status TEXT, resolution_text TEXT,
  citizen_feedback TEXT, priority TEXT, sla_days INTEGER, sensitive INTEGER NOT NULL DEFAULT 0,
  identity_hiding INTEGER NOT NULL DEFAULT 0, resolution_actor TEXT,
  ai_auto_closed INTEGER NOT NULL DEFAULT 0, data_origin TEXT,
  source_file TEXT NOT NULL, loaded_at TEXT NOT NULL)`

function freshDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  let seq = 0
  const insert = db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, department_id, broad_location_taluka,
        broad_location_locality, submission_date, resolution_date, sla_days, sensitive,
        source_file, loaded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'fixture.csv', '2026-01-01T00:00:00.000Z')`,
  )
  const add = (over = {}) => {
    seq += 1
    const {
      departmentId = 'D002',
      categoryId = 'C003',
      taluka = 'Nanded',
      locality = null,
      submission = '2026-10-01',
      days = 2,
      slaDays = 3,
      sensitive = 0,
      resolution = undefined,
    } = over
    const resolved =
      resolution !== undefined
        ? resolution
        : days === null
          ? null
          : new Date(Date.parse(submission) + days * 86_400_000).toISOString().slice(0, 10)
    insert.run(
      `H-${seq}`, 'text', categoryId, departmentId, taluka, locality,
      submission, resolved, slaDays, sensitive,
    )
    return `H-${seq}`
  }
  return { db, add }
}

const statsFor = (db, departmentId) =>
  departmentDurationStats(db).find((entry) => entry.departmentId === departmentId)

// ===========================================================================

describe('M3-T2: historyAvailable', () => {
  it('is false on an empty table and true once rows exist', () => {
    const { db, add } = freshDb()
    assert.equal(historyAvailable(db), false)
    add()
    assert.equal(historyAvailable(db), true)
  })

  it('is false, not a throw, when the table does not exist at all', () => {
    const db = new DatabaseSync(':memory:')
    assert.equal(historyAvailable(db), false)
  })
})

describe('M3-T2: duration statistics', () => {
  it('computes a median and a nearest-rank p90 from real observations', () => {
    const { db, add } = freshDb()
    for (const days of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) add({ days, slaDays: 20 })
    const s = statsFor(db, 'D002')
    assert.equal(s.resolvedCount, 10)
    assert.equal(s.medianDays, 5.5, 'an even sample averages the two middle values')
    assert.equal(s.p90Days, 9, 'nearest-rank: a duration someone really waited')
  })

  it('A NEGATIVE DURATION IS DISCARDED, never counted as a fast resolution', () => {
    const { db, add } = freshDb()
    for (const days of [4, 4, 4, 4, 4]) add({ days, slaDays: 10 })
    add({ submission: '2026-10-10', resolution: '2026-10-01', slaDays: 10 })
    const s = statsFor(db, 'D002')
    assert.equal(s.resolvedCount, 5, 'the impossible row is not in the sample')
    assert.equal(s.medianDays, 4, 'and has not dragged the median down')
  })

  it('an unresolved case is not a zero-day resolution', () => {
    const { db, add } = freshDb()
    for (const days of [6, 6, 6]) add({ days, slaDays: 10 })
    add({ days: null })
    add({ days: null })
    const s = statsFor(db, 'D002')
    assert.equal(s.resolvedCount, 3)
    assert.equal(s.medianDays, 6)
  })

  it('EACH CASE IS JUDGED AGAINST THE SLA IT WAS HELD TO', () => {
    const { db, add } = freshDb()
    // Five days taken. Under an old 10-day window that was fine; under a
    // later 3-day window it would not be. Counting both against today's
    // number would invent breaches that never happened.
    for (let i = 0; i < 3; i += 1) add({ days: 5, slaDays: 10 })
    for (let i = 0; i < 3; i += 1) add({ days: 5, slaDays: 3 })
    const s = statsFor(db, 'D002')
    assert.equal(s.resolvedCount, 6)
    assert.equal(s.breachedCount, 3, 'only the ones that missed their own deadline')
  })

  it('reports no SLA rather than guessing one when none is recorded', () => {
    const { db, add } = freshDb()
    for (let i = 0; i < 6; i += 1) add({ days: 2, slaDays: null })
    const s = statsFor(db, 'D002')
    assert.equal(s.slaDays, null)
    assert.equal(s.breachedCount, null, 'nothing can be called a breach without a window')
    assert.equal(s.resolvedCount, 6, 'the durations are still counted')
  })

  it('separates departments and skips rows with no department at all', () => {
    const { db, add } = freshDb()
    for (let i = 0; i < 3; i += 1) add({ departmentId: 'D001', days: 1 })
    for (let i = 0; i < 3; i += 1) add({ departmentId: 'D002', days: 9 })
    add({ departmentId: null, days: 1 })
    add({ departmentId: '   ', days: 1 })
    const all = departmentDurationStats(db)
    assert.deepEqual(all.map((e) => e.departmentId), ['D001', 'D002'])
    assert.equal(all.reduce((sum, e) => sum + e.resolvedCount, 0), 6)
  })
})

describe('M3-T2: recurrence counting', () => {
  const NOW = '2026-12-23'

  it('counts repeats of the same category at the same place inside the window', () => {
    const { db, add } = freshDb()
    for (let i = 0; i < 4; i += 1) add({ categoryId: 'C003', taluka: 'Nanded', submission: '2026-12-01' })
    const r = recurrenceCount(db, { categoryId: 'C003', locationKey: 'nanded', windowDays: 90, now: NOW })
    assert.equal(r.count, 4)
    assert.equal(r.windowDays, 90)
  })

  it('does not count a different category or a different place', () => {
    const { db, add } = freshDb()
    add({ categoryId: 'C003', taluka: 'Nanded', submission: '2026-12-01' })
    add({ categoryId: 'C004', taluka: 'Nanded', submission: '2026-12-01' })
    add({ categoryId: 'C003', taluka: 'Bhokar', submission: '2026-12-01' })
    const r = recurrenceCount(db, { categoryId: 'C003', locationKey: 'nanded', windowDays: 90, now: NOW })
    assert.equal(r.count, 1)
  })

  it('does not count anything older than the window', () => {
    const { db, add } = freshDb()
    add({ submission: '2026-12-01' })
    add({ submission: '2024-01-01' })
    const r = recurrenceCount(db, { categoryId: 'C003', locationKey: 'nanded', windowDays: 30, now: NOW })
    assert.equal(r.count, 1)
  })

  it('excludes the case being asked about', () => {
    const { db, add } = freshDb()
    const mine = add({ submission: '2026-12-01' })
    add({ submission: '2026-12-02' })
    const r = recurrenceCount(db, {
      categoryId: 'C003', locationKey: 'nanded', windowDays: 90, now: NOW, excludeGrievanceId: mine,
    })
    assert.equal(r.count, 1)
  })

  it('SENSITIVE ROWS ARE NEVER COUNTED AT A LOCATION', () => {
    const { db, add } = freshDb()
    for (let i = 0; i < 5; i += 1) {
      add({ categoryId: 'C777', taluka: 'Loha', submission: '2026-12-01', sensitive: 1 })
    }
    const r = recurrenceCount(db, { categoryId: 'C777', locationKey: 'loha', windowDays: 90, now: NOW })
    assert.equal(r.count, 0, 'a count at a small place is where re-identification would live')
  })

  it('A MISSING LOCATION OR CATEGORY RETURNS null, WHICH IS NOT ZERO', () => {
    const { db, add } = freshDb()
    add({ submission: '2026-12-01' })
    for (const input of [
      { categoryId: 'C003', locationKey: null },
      { categoryId: 'C003', locationKey: '  ' },
      { categoryId: '', locationKey: 'nanded' },
      {},
    ]) {
      const r = recurrenceCount(db, { ...input, now: NOW })
      assert.equal(r.count, null, JSON.stringify(input))
      assert.equal(r.since, null, 'and no window was applied, because nothing was asked')
    }
  })

  it('the window is capped rather than allowed to scan everything', () => {
    const { db } = freshDb()
    const r = recurrenceCount(db, {
      categoryId: 'C003', locationKey: 'nanded', windowDays: 999_999, now: NOW,
    })
    assert.equal(r.windowDays, MAX_RECURRENCE_WINDOW_DAYS)
  })

  it('falls back to locality when there is no taluka, matching the key helper', () => {
    const { db, add } = freshDb()
    add({ taluka: null, locality: 'Bhokar', submission: '2026-12-01' })
    const key = historyLocationKey({ taluka: '', locality: 'Bhokar' })
    assert.equal(key, 'bhokar')
    assert.equal(recurrenceCount(db, { categoryId: 'C003', locationKey: key, windowDays: 90, now: NOW }).count, 1)
  })
})

describe('M3-T2: historyLocationKey', () => {
  it('prefers taluka, trims, lower-cases, and refuses nothing-at-all', () => {
    assert.equal(historyLocationKey({ taluka: '  Nanded ', locality: 'Bhokar' }), 'nanded')
    assert.equal(historyLocationKey({ taluka: '   ', locality: ' Bhokar ' }), 'bhokar')
    assert.equal(historyLocationKey({}), null)
    assert.equal(historyLocationKey({ taluka: null, locality: null }), null)
  })
})
