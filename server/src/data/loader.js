import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CsvParseError, readCsvFile } from './csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  GRIEVANCE_HISTORY_SCHEMA,
  SchemaError,
  applySchema,
} from './schema.js'
import { validateDatasets } from './validate.js'

// ---------------------------------------------------------------------------
// Official dataset loader.
//
// ALL-OR-NONE. The three official CSVs form ONE dataset. Integrity rules R4-R6
// are cross-file, so a mix of old and new files could pass validation and still
// be mutually inconsistent. If any file is missing, malformed, or fails schema
// or integrity validation, NOTHING is loaded and the previous successful
// dataset is preserved exactly.
//
// The database handle is INJECTED, never imported from db.js. That is a safety
// property, not a style choice: tests pass a temporary database, so the suite
// can never write to the live one.
//
// This module performs no network access. It imports only node:fs, node:crypto,
// node:path and local modules. Demo contact details and mock webhook IDs are
// stored as inert strings; no department is ever contacted.
//
// NOTE ON SQL PLACEMENT: repository.js states "all SQL lives here", but every
// function there binds the db.js singleton. Honouring that convention would
// make it impossible to guarantee tests never touch the live database, so the
// reference-table SQL lives here instead, in the marked section below.
// ---------------------------------------------------------------------------

export const DATASET_FILES = Object.freeze({
  categories: 'grievance_category_master.csv',
  departments: 'department_directory.csv',
  history: 'mock_grievance_history.csv',
})

const SCHEMA_FOR = {
  categories: CATEGORY_MASTER_SCHEMA,
  departments: DEPARTMENT_DIRECTORY_SCHEMA,
  history: GRIEVANCE_HISTORY_SCHEMA,
}

const TABLE_FOR = {
  categories: 'category_master',
  departments: 'department_directory',
  history: 'grievance_history',
}

export const DATASET_KEYS = Object.freeze(['categories', 'departments', 'history'])

/** Outcome states surfaced to callers and (in reduced form) to /api/health. */
export const DATASET_STATE = Object.freeze({
  LOADED: 'loaded',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  EMPTY: 'empty',
  DISABLED: 'autoload-disabled',
})

const bit = (value) => (value ? 1 : 0)

// ---------------------------------------------------------------------------
// Reading and fingerprinting (no database access)
// ---------------------------------------------------------------------------

function sha256OfFile(filePath) {
  // Hash raw bytes, so a BOM or line-ending change is correctly seen as a change.
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

/**
 * Reads, fingerprints, parses and type-checks all three files.
 * Never writes anything. Collects every error rather than stopping at the first,
 * so a single report can explain everything that is wrong.
 */
export function readDatasets(datasetDir) {
  const datasets = {}
  const errors = []

  for (const key of DATASET_KEYS) {
    const fileName = DATASET_FILES[key]
    const filePath = path.join(datasetDir, fileName)
    const schema = SCHEMA_FOR[key]

    if (!fs.existsSync(filePath)) {
      errors.push({ key, file: fileName, stage: 'missing', message: `${fileName} not found` })
      continue
    }

    try {
      const sha256 = sha256OfFile(filePath)
      const parsed = readCsvFile(filePath, { requiredColumns: schema.required, source: fileName })
      const rows = applySchema(schema, parsed.rows)
      datasets[key] = { key, file: fileName, sha256, rows, extraColumns: parsed.extraColumns }
    } catch (error) {
      const stage = error instanceof CsvParseError ? 'parse'
        : error instanceof SchemaError ? 'schema'
          : 'read'
      errors.push({ key, file: fileName, stage, message: error.message })
    }
  }

  return { ok: errors.length === 0, datasets, errors }
}

// ---------------------------------------------------------------------------
// SQL for the four reference tables (and ONLY those four tables)
// ---------------------------------------------------------------------------

const INSERT_SQL = {
  categories: `
    INSERT INTO category_master (
      category_id, category, subcategory, responsible_department_id,
      responsible_department, default_assignee, sla_days, sensitive,
      identity_hiding, default_priority, auto_resolution_allowed, policy_note,
      source_file, loaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  departments: `
    INSERT INTO department_directory (
      department_id, department_name, service_scope, jurisdiction_type,
      jurisdiction_mapping, contact_email_demo, contact_channel, mock_webhook_id,
      is_real_contact, notes, source_file, loaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  history: `
    INSERT INTO grievance_history (
      grievance_id, complaint_text, category_id, category, subcategory,
      department_id, broad_location_taluka, broad_location_locality,
      submission_date, resolution_date, status, resolution_text, citizen_feedback,
      priority, sla_days, sensitive, identity_hiding, resolution_actor,
      ai_auto_closed, data_origin, source_file, loaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
}

const BIND = {
  categories: (r, file, at) => [
    r.category_id, r.category, r.subcategory, r.responsible_department_id,
    r.responsible_department, r.default_assignee, r.sla_days, bit(r.sensitive),
    bit(r.identity_hiding), r.default_priority, bit(r.auto_resolution_allowed),
    r.policy_note, file, at,
  ],
  departments: (r, file, at) => [
    r.department_id, r.department_name, r.service_scope, r.jurisdiction_type,
    r.jurisdiction_mapping, r.contact_email_demo, r.contact_channel,
    r.mock_webhook_id, bit(r.is_real_contact), r.notes, file, at,
  ],
  history: (r, file, at) => [
    r.grievance_id, r.complaint_text, r.category_id, r.category, r.subcategory,
    r.department_id, r.broad_location_taluka, r.broad_location_locality,
    r.submission_date, r.resolution_date, r.status, r.resolution_text,
    r.citizen_feedback, r.priority, r.sla_days, bit(r.sensitive),
    bit(r.identity_hiding), r.resolution_actor, bit(r.ai_auto_closed),
    r.data_origin, file, at,
  ],
}

export function referenceCounts(db) {
  const counts = {}
  for (const key of DATASET_KEYS) {
    counts[key] = db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE_FOR[key]}`).get().c
  }
  return counts
}

/** Most recent SUCCESSFUL load per file. Failed attempts never become a baseline. */
export function latestSuccessfulLoads(db) {
  const rows = db.prepare(`
    SELECT file, sha256, row_count, loaded_at
    FROM dataset_loads
    WHERE validation_passed = 1
      AND id IN (SELECT MAX(id) FROM dataset_loads WHERE validation_passed = 1 GROUP BY file)
  `).all()
  const byFile = {}
  for (const row of rows) byFile[row.file] = row
  return byFile
}

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

/**
 * A reload is skipped only when every file's hash matches the last successful
 * load AND the table actually holds that many rows. The row-count clause is
 * what makes this self-healing: if a reference table is emptied by hand, the
 * hashes still match but the data is gone, and a hash-only check would leave
 * the policy table permanently empty.
 */
export function evaluateChange(db, datasets) {
  const previous = latestSuccessfulLoads(db)
  const counts = referenceCounts(db)
  const reasons = []

  for (const key of DATASET_KEYS) {
    const current = datasets[key]
    const prior = previous[current.file]
    if (!prior) {
      reasons.push(`${current.file}: no previous successful load`)
      continue
    }
    if (prior.sha256 !== current.sha256) {
      reasons.push(`${current.file}: content changed`)
      continue
    }
    if (counts[key] !== current.rows.length) {
      reasons.push(`${current.file}: table holds ${counts[key]} rows, expected ${current.rows.length}`)
    }
  }

  return { skip: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// Auditing
// ---------------------------------------------------------------------------

/**
 * Records attempts in dataset_loads. Used on the FAILURE path in its own
 * transaction, so auditing a failure can never alter reference tables.
 *
 * If the audit write itself fails the error is swallowed and reported in the
 * returned result: an audit problem must never mask the real outcome, and must
 * never leave reference data in a different state than the caller was told.
 */
export function recordAttempts(db, entries) {
  try {
    // Prepared inside the try: if dataset_loads is missing or damaged, preparing
    // the statement itself throws, and an audit problem must never escape.
    const insert = db.prepare(`
      INSERT INTO dataset_loads (file, sha256, row_count, validation_passed, notes, loaded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    db.exec('BEGIN')
    try {
      for (const e of entries) {
        insert.run(e.file, e.sha256 ?? '', e.rowCount ?? 0, bit(e.validationPassed), e.notes ?? null, e.loadedAt)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* nothing to roll back */ }
      throw error
    }
    return { audited: true, error: null }
  } catch (error) {
    return { audited: false, error: error.message }
  }
}

// ---------------------------------------------------------------------------
// Transactional load
// ---------------------------------------------------------------------------

/**
 * Replaces all three reference tables in ONE transaction.
 *
 * DELETE + INSERT rather than upsert: if a category is removed from a newer
 * file, an upsert would leave the old row behind. A stale sensitive category
 * lingering in the policy table is exactly the silent safety failure to avoid.
 *
 * Touches category_master, department_directory, grievance_history and
 * dataset_loads only. No application table is referenced anywhere.
 */
export function writeDatasets(db, datasets, loadedAt) {
  const inserts = {}
  for (const key of DATASET_KEYS) inserts[key] = db.prepare(INSERT_SQL[key])
  const auditInsert = db.prepare(`
    INSERT INTO dataset_loads (file, sha256, row_count, validation_passed, notes, loaded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  db.exec('BEGIN')
  try {
    for (const key of DATASET_KEYS) {
      db.exec(`DELETE FROM ${TABLE_FOR[key]}`)
      const { rows, file } = datasets[key]
      const bind = BIND[key]
      for (const row of rows) inserts[key].run(...bind(row, file, loadedAt))
    }
    for (const key of DATASET_KEYS) {
      const d = datasets[key]
      auditInsert.run(d.file, d.sha256, d.rows.length, 1, 'loaded', loadedAt)
    }
    db.exec('COMMIT')
  } catch (error) {
    // The rollback is best-effort. If it fails too, the ORIGINAL error is what
    // explains the problem, so it must not be replaced. Swallowing the rollback
    // error also prevents an open transaction from breaking the failure audit
    // that runs immediately afterwards.
    try { db.exec('ROLLBACK') } catch { /* transaction already resolved */ }
    throw error
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Loads the three official datasets, all-or-none.
 *
 * @param {object} db        an open SQLite database handle (injected)
 * @param {object} options   { datasetDir, now }
 * @returns {{ state, ok, counts, loadedAt, reasons, errors, integrity, audited }}
 */
export function loadDatasets(db, { datasetDir, now = new Date() } = {}) {
  if (!datasetDir) throw new Error('loadDatasets requires options.datasetDir')
  const loadedAt = now.toISOString()

  // --- 1. read + parse + type-check (no writes) ---------------------------
  const read = readDatasets(datasetDir)
  if (!read.ok) {
    const audit = recordAttempts(db, read.errors.map((e) => ({
      file: e.file, sha256: '', rowCount: 0, validationPassed: false,
      notes: `${e.stage}: ${e.message}`.slice(0, 500), loadedAt,
    })))
    return {
      state: DATASET_STATE.FAILED, ok: false,
      reason: 'read-or-schema',
      errors: read.errors,
      integrity: null,
      counts: referenceCounts(db),
      loadedAt: null,
      audited: audit.audited,
      auditError: audit.error,
    }
  }

  const { categories, departments, history } = read.datasets

  // --- 2. change detection -------------------------------------------------
  const change = evaluateChange(db, read.datasets)
  if (change.skip) {
    return {
      state: DATASET_STATE.SKIPPED, ok: true,
      reason: 'unchanged',
      errors: [],
      integrity: null,
      counts: referenceCounts(db),
      loadedAt: latestSuccessfulLoads(db)[categories.file]?.loaded_at ?? null,
      audited: true,
      auditError: null,
    }
  }

  // --- 3. integrity rules R1-R6 (still no writes) --------------------------
  const integrity = validateDatasets({
    categories: categories.rows,
    departments: departments.rows,
    history: history.rows,
  })
  if (!integrity.passed) {
    const failedIds = integrity.failed.map((f) => f.id).join(',')
    const audit = recordAttempts(db, DATASET_KEYS.map((key) => {
      const d = read.datasets[key]
      return {
        file: d.file, sha256: d.sha256, rowCount: d.rows.length, validationPassed: false,
        notes: `integrity failed: ${failedIds}`, loadedAt,
      }
    }))
    return {
      state: DATASET_STATE.FAILED, ok: false,
      reason: 'integrity',
      errors: integrity.failed.map((f) => ({
        key: 'integrity', file: '', stage: f.id,
        message: `${f.id} (${f.severity}): ${f.description} - ${f.violationCount} violation(s)`,
      })),
      integrity,
      counts: referenceCounts(db),
      loadedAt: null,
      audited: audit.audited,
      auditError: audit.error,
    }
  }

  // --- 4. write, all three, one transaction --------------------------------
  try {
    writeDatasets(db, read.datasets, loadedAt)
  } catch (error) {
    const audit = recordAttempts(db, DATASET_KEYS.map((key) => {
      const d = read.datasets[key]
      return {
        file: d.file, sha256: d.sha256, rowCount: d.rows.length, validationPassed: false,
        notes: `write failed: ${error.message}`.slice(0, 500), loadedAt,
      }
    }))
    return {
      state: DATASET_STATE.FAILED, ok: false,
      reason: 'write',
      errors: [{ key: 'write', file: '', stage: 'transaction', message: error.message }],
      integrity,
      counts: referenceCounts(db),
      loadedAt: null,
      audited: audit.audited,
      auditError: audit.error,
    }
  }

  return {
    state: DATASET_STATE.LOADED, ok: true,
    reason: change.reasons.join('; '),
    errors: [],
    integrity,
    counts: referenceCounts(db),
    loadedAt,
    audited: true,
    auditError: null,
  }
}

/** Read-only status for /api/health. Exposes no paths and no error detail. */
export function getDatasetStatus(db) {
  const counts = referenceCounts(db)
  const previous = latestSuccessfulLoads(db)
  const loadedAt = previous[DATASET_FILES.categories]?.loaded_at ?? null
  const ready = counts.categories > 0 && counts.departments > 0
  return { ready, counts, loadedAt }
}
