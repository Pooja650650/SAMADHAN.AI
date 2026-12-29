import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CsvParseError, readCsvFile } from './csv.js'
import { recordAttempts } from './loader.js'
import {
  FORBIDDEN_POLICY_FILES,
  POLICY_CONTRACTS,
  POLICY_FILES,
  POLICY_FILE_KEYS,
  mapPolicyRows,
  policyError,
} from './policySchema.js'
import { applySnapshot, getActiveVersion } from './policyStore.js'
import { validatePolicySnapshot } from './policyValidate.js'

// ---------------------------------------------------------------------------
// LIVE POLICY ACTIVATION.
//
// Activating V2, V3 or V4 while the server runs: read four files, validate all
// of them together, write them in one transaction, and switch the active
// pointer. The caller refreshes the in-process lookup snapshot afterwards -
// and ONLY after a commit.
//
// FOUR FILES, ALL OR NOTHING. The supplied README: "Activate the four
// configuration files together." They are cross-referential - a local rule
// names a department, a category names a field - so a mix of old and new could
// pass each file's own checks and still be mutually inconsistent. If any file
// is missing, unparseable or fails validation, NOTHING is written and the
// previously active version stays exactly as it was.
//
// WHAT IS NEVER READ.
//   policy_cases.csv            8,000 test examples per version. The README is
//                               explicit: never imported as policy or history.
//                               It is not in POLICY_FILES, and readSnapshot
//                               refuses any attempt to add it.
//   mock_grievance_history.csv  the original 800 retrieval rows. Not part of a
//                               snapshot, and `grievance_history` is not
//                               written by any statement in this module or in
//                               data/policyStore.js.
//
// THE VERSION LABEL IS NOT A PATH. It arrives from an HTTP request, so it is
// matched against a strict pattern AND the resolved directory is proved to sit
// inside the configured policy root. Either check alone would be enough; both
// are cheap.
//
// IDEMPOTENCE. Activating the version that is already active, from files whose
// fingerprint has not changed, writes nothing at all and reports SKIPPED. The
// README requires it: "A repeat import must not duplicate work orders or
// cases." Here that is stronger than not duplicating - it is not writing.
//
// The database handle is INJECTED, never imported from db.js, so the suite can
// never reach the protected application database through this module.
// ---------------------------------------------------------------------------

/** Outcome states, mirroring data/loader.js DATASET_STATE. */
export const POLICY_ACTIVATION_STATE = Object.freeze({
  ACTIVATED: 'activated',
  SKIPPED: 'skipped',
  FAILED: 'failed',
})

/** A version label: 'V' followed by digits. Nothing else is accepted. */
export const VERSION_PATTERN = /^V\d{1,3}$/

export function isPolicyVersionLabel(value) {
  return typeof value === 'string' && VERSION_PATTERN.test(value)
}

/**
 * The directory holding one version's files, or null when the label is not a
 * version label or would escape the policy root.
 */
export function resolveVersionDir(policyDir, version) {
  if (!isPolicyVersionLabel(version)) return null
  if (typeof policyDir !== 'string' || policyDir === '') return null

  const root = path.resolve(policyDir)
  const resolved = path.resolve(root, version)

  // Containment, checked on the RESOLVED paths. The pattern above already
  // excludes '..' and separators; this is the second lock on the same door.
  const relative = path.relative(root, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null
  return resolved
}

/** Version folders present on disk, sorted by their numeric part. */
export function availableVersions(policyDir) {
  if (typeof policyDir !== 'string' || policyDir === '') return []
  let entries
  try {
    entries = fs.readdirSync(policyDir, { withFileTypes: true })
  } catch {
    // An absent or unreadable policy directory is not an error here: the
    // caller is asking what is available, and the answer is "nothing".
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && isPolicyVersionLabel(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
}

function sha256OfFile(filePath) {
  // Raw bytes, so a BOM or a line-ending change counts as a change - the same
  // fingerprinting data/loader.js uses.
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

/**
 * One fingerprint for the whole snapshot.
 *
 * Built from the four per-file hashes in a fixed key order, so the same four
 * files always produce the same value and a change in any one of them changes
 * it. This is what makes "already active and unchanged" a decidable question.
 */
export function snapshotFingerprint(fileHashes) {
  const parts = POLICY_FILE_KEYS.map((key) => `${POLICY_FILES[key]}:${fileHashes[key] ?? ''}`)
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex')
}

/**
 * Read, parse and map one version's four files. No database, no writes.
 *
 * Every problem is collected rather than thrown: an operator fixing a bad
 * snapshot should see all four files' worth of trouble in one answer.
 *
 * @returns {{ok, version, dir, snapshot, files, fingerprint, errors}}
 */
export function readPolicySnapshot(policyDir, version) {
  const dir = resolveVersionDir(policyDir, version)
  if (dir === null) {
    return {
      ok: false,
      version,
      dir: null,
      snapshot: null,
      files: [],
      fingerprint: null,
      errors: [
        policyError(
          String(version ?? ''),
          null,
          'BAD_VERSION',
          'not a policy version label; expected a folder such as V2, V3 or V4',
        ),
      ],
    }
  }

  const errors = []
  const snapshot = { categories: [], departments: [], localRules: [], fields: [] }
  const files = []
  const fileHashes = {}

  for (const key of POLICY_FILE_KEYS) {
    const contract = POLICY_CONTRACTS[key]
    const fileName = POLICY_FILES[key]

    // A standing guarantee rather than a runtime possibility: the file list is
    // a frozen constant, so this can only fire if someone edits POLICY_FILES
    // to include a file that must never be read as policy.
    if (FORBIDDEN_POLICY_FILES.includes(fileName)) {
      errors.push(
        policyError(fileName, null, 'FORBIDDEN_FILE', 'this file must never be read as policy'),
      )
      continue
    }

    const label = `${version}/${fileName}`
    const filePath = path.join(dir, fileName)

    if (!fs.existsSync(filePath)) {
      errors.push(policyError(label, null, 'MISSING_FILE', 'file not found in this version folder'))
      continue
    }

    let parsed
    try {
      fileHashes[key] = sha256OfFile(filePath)
      parsed = readCsvFile(filePath, { requiredColumns: contract.required, source: label })
    } catch (error) {
      const rule = error instanceof CsvParseError ? 'PARSE_ERROR' : 'READ_ERROR'
      // The CSV reader already prefixes its message with the source label, and
      // the label is the version-relative name - never an absolute path, which
      // would expose the server's filesystem layout to an API caller.
      errors.push(policyError(label, null, rule, String(error.message).replace(`${label}: `, '')))
      continue
    }

    const mapped = mapPolicyRows(contract, parsed.rows, label)
    snapshot[key] = mapped.rows
    errors.push(...mapped.errors)
    files.push({ file: label, sha256: fileHashes[key], rowCount: mapped.rows.length })
  }

  return {
    ok: errors.length === 0,
    version,
    dir,
    snapshot,
    files,
    fingerprint: errors.some((error) => error.rule === 'MISSING_FILE' || error.rule === 'READ_ERROR')
      ? null
      : snapshotFingerprint(fileHashes),
    errors,
  }
}

/**
 * Read and validate a version WITHOUT writing anything.
 *
 * This is what GET /api/policy/validate/:version answers. It opens no
 * transaction, writes no audit row and leaves the active version alone, so it
 * is safe to run against a live server at any time.
 */
export function validatePolicyVersion(policyDir, version) {
  const read = readPolicySnapshot(policyDir, version)

  // A file that could not be read or parsed cannot be cross-checked: the rows
  // simply are not there. Reporting those problems alone is honest; running
  // the cross-file rules over a half-read snapshot would invent references.
  const unreadable = read.errors.some((error) =>
    ['BAD_VERSION', 'MISSING_FILE', 'READ_ERROR', 'PARSE_ERROR', 'FORBIDDEN_FILE'].includes(error.rule),
  )
  if (unreadable) {
    return {
      ok: false,
      version,
      errors: read.errors,
      rules: [],
      counts: null,
      fingerprint: read.fingerprint,
    }
  }

  const validation = validatePolicySnapshot(read.snapshot, read.errors)
  return {
    ok: validation.ok,
    version,
    errors: validation.errors,
    rules: validation.rules,
    counts: {
      categories: read.snapshot.categories.length,
      departments: read.snapshot.departments.length,
      localRules: read.snapshot.localRules.length,
      fields: read.snapshot.fields.length,
    },
    fingerprint: read.fingerprint,
  }
}

/**
 * Activate one version.
 *
 * ORDER, AND WHY IT IS THIS ORDER:
 *   1. read + map          no writes; a bad file stops here
 *   2. cross-file validate no writes; a bad snapshot stops here
 *   3. already active?     identical fingerprint writes NOTHING and reports
 *                          SKIPPED
 *   4. one transaction     four tables and the pointer, together
 *
 * On any failure the previous active version, the previous reference tables
 * and the caller's lookup snapshot are all untouched, and the attempt is
 * audited in its own transaction so auditing a failure can never alter
 * reference data.
 *
 * @param {object} db      injected handle
 * @param {object} options { policyDir, version, now, activatedBy, notes }
 */
export function activatePolicyVersion(db, options = {}) {
  const { policyDir, version, now = new Date(), activatedBy = null, notes = null } = options
  const loadedAt = now instanceof Date ? now.toISOString() : String(now)

  const previous = getActiveVersion(db)

  // --- 1. read -------------------------------------------------------------
  const read = readPolicySnapshot(policyDir, version)
  const unreadable = read.errors.some((error) =>
    ['BAD_VERSION', 'MISSING_FILE', 'READ_ERROR', 'PARSE_ERROR', 'FORBIDDEN_FILE'].includes(error.rule),
  )

  if (unreadable) {
    const audit = auditFailure(db, read, version, 'read-or-parse', loadedAt)
    return failure('read-or-parse', version, read.errors, [], previous, audit)
  }

  // --- 2. validate ---------------------------------------------------------
  const validation = validatePolicySnapshot(read.snapshot, read.errors)
  if (!validation.ok) {
    const audit = auditFailure(db, read, version, 'validation', loadedAt)
    return failure('validation', version, validation.errors, validation.rules, previous, audit)
  }

  // --- 3. the no-op --------------------------------------------------------
  if (previous && previous.version === version && previous.fingerprint === read.fingerprint) {
    return {
      state: POLICY_ACTIVATION_STATE.SKIPPED,
      ok: true,
      version,
      reason: 'already active and unchanged',
      errors: [],
      rules: validation.rules,
      counts: {
        categories: previous.category_count,
        departments: previous.department_count,
        localRules: previous.local_rule_count,
        fields: previous.field_count,
      },
      fingerprint: read.fingerprint,
      previousVersion: previous.version,
      activatedAt: previous.activated_at,
      audited: true,
      auditError: null,
    }
  }

  // --- 4. write ------------------------------------------------------------
  let applied
  try {
    applied = applySnapshot(db, read.snapshot, {
      version,
      fingerprint: read.fingerprint,
      loadedAt,
      activatedBy,
      notes,
      files: read.files,
    })
  } catch (error) {
    const audit = recordAttempts(
      db,
      read.files.map((file) => ({
        file: file.file,
        sha256: file.sha256,
        rowCount: file.rowCount,
        validationPassed: false,
        notes: `activation ${version} write failed: ${error.message}`.slice(0, 500),
        loadedAt,
      })),
    )
    return failure(
      'write',
      version,
      [policyError(version, null, 'WRITE_FAILED', error.message)],
      validation.rules,
      previous,
      audit,
    )
  }

  return {
    state: POLICY_ACTIVATION_STATE.ACTIVATED,
    ok: true,
    version,
    reason: previous ? `replaced ${previous.version}` : 'first activation',
    errors: [],
    rules: validation.rules,
    counts: applied.counts,
    fingerprint: read.fingerprint,
    previousVersion: previous?.version ?? null,
    activatedAt: loadedAt,
    audited: true,
    auditError: null,
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Audit a refused activation, in its own transaction.
 *
 * recordAttempts never throws: an audit problem is reported in the result and
 * must never mask the real outcome, nor leave reference data in a different
 * state than the caller was told about.
 */
function auditFailure(db, read, version, reason, loadedAt) {
  const entries =
    read.files.length > 0
      ? read.files.map((file) => ({
          file: file.file,
          sha256: file.sha256,
          rowCount: file.rowCount,
          validationPassed: false,
          notes: `activation ${version} refused: ${reason}`.slice(0, 500),
          loadedAt,
        }))
      : [
          {
            file: `${version}/`,
            sha256: '',
            rowCount: 0,
            validationPassed: false,
            notes: `activation ${version} refused: ${reason}`.slice(0, 500),
            loadedAt,
          },
        ]
  return recordAttempts(db, entries)
}

function failure(reason, version, errors, rules, previous, audit) {
  return {
    state: POLICY_ACTIVATION_STATE.FAILED,
    ok: false,
    version,
    reason,
    errors,
    rules,
    counts: null,
    fingerprint: null,
    // Named explicitly in the result so a caller can say, truthfully, which
    // policy is still in force after the refusal.
    previousVersion: previous?.version ?? null,
    activatedAt: previous?.activated_at ?? null,
    audited: audit.audited,
    auditError: audit.error,
  }
}
