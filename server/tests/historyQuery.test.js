import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DATASET_FILES, loadDatasets } from '../src/data/loader.js'
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  historyCount,
  normaliseHistoryFilters,
  queryHistory,
} from '../src/data/historyQuery.js'
import { applyPhase1Migration } from '../src/data/migrations.js'

// Temporary databases and temporary CSV fixtures only. db.js is never imported.
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function fixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-hq-'))
  tempDirs.push(dir)
  for (const file of Object.values(DATASET_FILES)) {
    fs.copyFileSync(path.join(PROJECT_ROOT, file), path.join(dir, file))
  }
  return dir
}

function loadedDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE grievances (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      citizen TEXT NOT NULL, email TEXT, phone TEXT, category TEXT NOT NULL, department TEXT NOT NULL,
      location TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'medium',
      channel TEXT NOT NULL DEFAULT 'Web', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      sla_hours INTEGER NOT NULL, due_at TEXT NOT NULL, sentiment TEXT, ai_summary TEXT,
      ai_confidence INTEGER, assigned_agent TEXT, assigned_to TEXT, tags TEXT NOT NULL DEFAULT '[]',
      user_id TEXT);
  `)
  applyPhase1Migration(db)
  const result = loadDatasets(db, { datasetDir: fixtureDir() })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  return db
}

function emptyDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE grievances (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
    citizen TEXT NOT NULL, email TEXT, phone TEXT, category TEXT NOT NULL, department TEXT NOT NULL,
    location TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'medium',
    channel TEXT NOT NULL DEFAULT 'Web', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    sla_hours INTEGER NOT NULL, due_at TEXT NOT NULL, sentiment TEXT, ai_summary TEXT,
    ai_confidence INTEGER, assigned_agent TEXT, assigned_to TEXT, tags TEXT NOT NULL DEFAULT '[]',
    user_id TEXT);`)
  applyPhase1Migration(db)
  return db
}

const db = loadedDb()

describe('historyQuery: pagination clamping', () => {
  it('applies the documented defaults', () => {
    const f = normaliseHistoryFilters({})
    assert.equal(f.limit, DEFAULT_LIMIT)
    assert.equal(f.offset, 0)
    assert.equal(f.sort, 'newest')
  })

  it('clamps an oversized limit instead of erroring', () => {
    assert.equal(normaliseHistoryFilters({ limit: 9999 }).limit, MAX_LIMIT)
    assert.equal(queryHistory(db, { limit: 9999 }).rows.length, MAX_LIMIT)
  })

  it('clamps zero and negative limits up to the minimum', () => {
    assert.equal(normaliseHistoryFilters({ limit: 0 }).limit, 1)
    assert.equal(normaliseHistoryFilters({ limit: -5 }).limit, 1)
  })

  it('clamps a negative offset to zero', () => {
    assert.equal(normaliseHistoryFilters({ offset: -1 }).offset, 0)
  })

  it('falls back to defaults for non-numeric values', () => {
    const f = normaliseHistoryFilters({ limit: 'abc', offset: {} })
    assert.equal(f.limit, DEFAULT_LIMIT)
    assert.equal(f.offset, 0)
  })

  it('returns an empty page when the offset is past the end', () => {
    const result = queryHistory(db, { offset: 5000 })
    assert.equal(result.rows.length, 0)
    assert.equal(result.total, 800, 'total still reports the full match count')
  })
})

describe('historyQuery: deterministic ordering', () => {
  it('walks the whole corpus with no duplicates and no omissions', () => {
    const seen = new Set()
    let offset = 0
    let guard = 0
    while (offset < 800 && guard++ < 50) {
      for (const row of queryHistory(db, { limit: 100, offset }).rows) seen.add(row.grievance_id)
      offset += 100
    }
    assert.equal(seen.size, 800, 'every row must appear exactly once across pages')
  })

  it('returns an identical order for repeated identical queries', () => {
    const a = queryHistory(db, { limit: 50 }).rows.map((r) => r.grievance_id)
    const b = queryHistory(db, { limit: 50 }).rows.map((r) => r.grievance_id)
    assert.deepEqual(a, b)
  })

  it('breaks date ties by grievance_id so paging is stable', () => {
    const rows = queryHistory(db, { limit: MAX_LIMIT }).rows
    for (let i = 1; i < rows.length; i += 1) {
      if (rows[i].submission_date === rows[i - 1].submission_date) {
        assert.ok(rows[i].grievance_id > rows[i - 1].grievance_id,
          'equal-dated rows must be ordered by grievance_id ascending')
      }
    }
  })

  it('supports oldest-first and reverses the boundary rows', () => {
    const newest = queryHistory(db, { limit: 1, sort: 'newest' }).rows[0]
    const oldest = queryHistory(db, { limit: 1, sort: 'oldest' }).rows[0]
    assert.ok(newest.submission_date >= oldest.submission_date)
    assert.notEqual(newest.grievance_id, oldest.grievance_id)
  })

  it('ignores an unknown sort key rather than erroring', () => {
    assert.equal(normaliseHistoryFilters({ sort: 'garbage' }).sort, 'newest')
    assert.equal(normaliseHistoryFilters({ sort: 'DROP TABLE' }).sort, 'newest')
  })
})

describe('historyQuery: filtering', () => {
  it('filters by category_id', () => {
    const result = queryHistory(db, { categoryId: 'C021', limit: MAX_LIMIT })
    assert.ok(result.total > 0)
    assert.ok(result.rows.every((r) => r.category_id === 'C021'))
  })

  it('filters by department, taluka and status', () => {
    assert.ok(queryHistory(db, { departmentId: 'D012' }).total > 0)
    assert.ok(queryHistory(db, { taluka: 'Nanded' }).total > 0)
    assert.ok(queryHistory(db, { status: 'Resolved' }).total > 0)
  })

  it('filters by the sensitive flag in both directions', () => {
    const sensitive = queryHistory(db, { sensitive: 'true' })
    const ordinary = queryHistory(db, { sensitive: 'false' })
    assert.equal(sensitive.total, 127)
    assert.equal(ordinary.total, 673)
    assert.equal(sensitive.total + ordinary.total, 800)
  })

  it('performs a case-insensitive text search', () => {
    const lower = queryHistory(db, { q: 'pothole' }).total
    const upper = queryHistory(db, { q: 'POTHOLE' }).total
    assert.ok(lower > 0)
    assert.equal(lower, upper)
  })

  it('reports total for the filter, not for the page', () => {
    const result = queryHistory(db, { categoryId: 'C021', limit: 2 })
    assert.equal(result.rows.length, 2)
    assert.ok(result.total > 2)
  })

  it('combines filters with AND', () => {
    const combined = queryHistory(db, { categoryId: 'C021', sensitive: 'true' })
    assert.equal(combined.total, 0, 'C021 is not a sensitive category')
  })
})

describe('historyQuery: SQL safety', () => {
  it('treats injection attempts as literal text and changes nothing', () => {
    const before = historyCount(db)
    const attempts = [
      "'; DROP TABLE grievance_history; --",
      "' OR '1'='1",
      "x' UNION SELECT * FROM category_master --",
    ]
    for (const q of attempts) {
      assert.equal(queryHistory(db, { q }).total, 0, `"${q}" must match nothing`)
      assert.equal(queryHistory(db, { categoryId: q }).total, 0)
    }
    assert.equal(historyCount(db), before, 'the corpus must be untouched')
  })

  it('caps an oversized search string', () => {
    const f = normaliseHistoryFilters({ q: 'a'.repeat(5000) })
    assert.equal(f.q.length, 200)
  })
})

describe('historyQuery: empty corpus', () => {
  it('returns an empty result rather than throwing', () => {
    const empty = emptyDb()
    const result = queryHistory(empty, {})
    assert.deepEqual(result.rows, [])
    assert.equal(result.total, 0)
    assert.equal(result.limit, DEFAULT_LIMIT)
    assert.equal(historyCount(empty), 0)
    empty.close()
  })
})
