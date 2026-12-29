// ---------------------------------------------------------------------------
// Cross-file validation for one policy snapshot.
//
// WHAT THE SUPPLIED README DEMANDS, QUOTED, BECAUSE THESE ARE THE RULES:
//
//   "Reject duplicate keys, broken references, nonpositive deadlines, invalid
//    types and any permission to auto-close a protected category. Explain
//    failures without exposing citizen details. Never partially apply an
//    update."
//
// Those five refusals are encoded below as P1-P9. Per-cell problems - a
// non-integer SLA, a boolean that is neither True nor False, an unknown
// priority or evidence mode, a malformed field constraint - are caught one
// level down, by data/policySchema.js, and arrive here already collected.
// This module adds everything that can only be seen by comparing rows and
// files to each other.
//
// PURE. No database, no filesystem, no clock, no environment. It is given four
// row arrays and returns what is wrong with them, so every rule below is
// unit-testable without a fixture database.
//
// ONE RULE THAT IS DELIBERATELY NOT HERE.
//
//   "require_review=True adds review. False cannot remove master protections."
//
// That is a rule about how an effective policy is COMPUTED, not about whether
// a file is valid: a local rule carrying False is a perfectly legal row, and
// refusing the snapshot over it would reject all three supplied versions.
// The stored value therefore stays faithful to the file, and the engine that
// combines a master row with a local rule must never let False downgrade a
// master protection. That engine is a later phase and is not implemented here;
// nothing in Phase 1 computes an effective policy at all.
//
// NO CITIZEN DATA CAN REACH AN ERROR FROM HERE. The four files are
// configuration - category names, department names, taluka names, numbers and
// intake prompts. No complaint, no name, no address and no row of
// policy_cases.csv is read by this module or by anything it is given.
// ---------------------------------------------------------------------------

import { parseRequiredFields, policyError } from './policySchema.js'

const MAX_SAMPLES = 5

/**
 * The nine cross-file rules, declared so a report can list them whether they
 * passed or failed. `severity` is informational: every one of them blocks.
 */
export const POLICY_RULES = Object.freeze([
  Object.freeze({ id: 'P1', severity: 'blocking', description: 'category_id is unique in the category master' }),
  Object.freeze({ id: 'P2', severity: 'blocking', description: 'department_id is unique in the department directory' }),
  Object.freeze({ id: 'P3', severity: 'blocking', description: 'at most one local rule per (category_id, taluka)' }),
  Object.freeze({ id: 'P4', severity: 'blocking', description: 'field_id is unique in the field definitions' }),
  Object.freeze({ id: 'P5', severity: 'blocking', description: 'every category names a department that exists' }),
  Object.freeze({ id: 'P6', severity: 'blocking', description: 'every local rule names a department that exists' }),
  Object.freeze({ id: 'P7', severity: 'blocking', description: 'every local rule names a category that exists' }),
  Object.freeze({ id: 'P8', severity: 'blocking', description: 'every required field is defined in fields.csv' }),
  Object.freeze({
    id: 'P9',
    severity: 'blocking',
    description: 'no protected category permits automated closure',
  }),
])

const ruleById = new Map(POLICY_RULES.map((rule) => [rule.id, rule]))

function ruleResult(id, violations) {
  const rule = ruleById.get(id)
  return Object.freeze({
    id,
    severity: rule.severity,
    description: rule.description,
    passed: violations.length === 0,
    violationCount: violations.length,
    samples: Object.freeze(violations.slice(0, MAX_SAMPLES)),
  })
}

/**
 * Validate one snapshot.
 *
 * @param {object} snapshot  { categories, departments, localRules, fields }
 *        Each is an array of rows mapped by data/policySchema.js, carrying
 *        `source_file` and `line`.
 * @param {object[]} [cellErrors]  problems already found row by row
 * @returns {{ok: boolean, errors: object[], rules: object[]}}
 */
export function validatePolicySnapshot(snapshot, cellErrors = []) {
  const categories = snapshot.categories ?? []
  const departments = snapshot.departments ?? []
  const localRules = snapshot.localRules ?? []
  const fields = snapshot.fields ?? []

  const errors = [...cellErrors]
  const rules = []

  // --- P1 / P2 / P4: duplicate primary keys --------------------------------
  const push = (list, error) => {
    list.push(error)
    errors.push(error)
  }

  const duplicateIds = (rows, idField, ruleId) => {
    const violations = []
    const firstSeen = new Map()
    for (const row of rows) {
      const id = row[idField]
      if (id === null || id === undefined) continue // already an INVALID_VALUE
      if (firstSeen.has(id)) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            ruleId,
            `duplicate ${idField} "${id}" (first seen on line ${firstSeen.get(id)})`,
            { id, firstLine: firstSeen.get(id) },
          ),
        )
        continue
      }
      firstSeen.set(id, row.line)
    }
    rules.push(ruleResult(ruleId, violations))
  }

  duplicateIds(categories, 'category_id', 'P1')
  duplicateIds(departments, 'department_id', 'P2')

  // --- P3: the local-rule key is a PAIR ------------------------------------
  {
    const violations = []
    const firstSeen = new Map()
    for (const row of localRules) {
      if (row.category_id === null || row.taluka === null) continue
      const key = `${row.category_id}\u0000${row.taluka}`
      if (firstSeen.has(key)) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            'P3',
            `duplicate local rule for category ${row.category_id} and taluka "${row.taluka}" ` +
              `(first seen on line ${firstSeen.get(key)})`,
            { categoryId: row.category_id, taluka: row.taluka, firstLine: firstSeen.get(key) },
          ),
        )
        continue
      }
      firstSeen.set(key, row.line)
    }
    rules.push(ruleResult('P3', violations))
  }

  duplicateIds(fields, 'field_id', 'P4')

  // --- P5 / P6: department references --------------------------------------
  const knownDepartments = new Set(
    departments.map((row) => row.department_id).filter((id) => typeof id === 'string'),
  )

  {
    const violations = []
    for (const row of categories) {
      const id = row.responsible_department_id
      if (id === null || id === undefined) continue
      if (!knownDepartments.has(id)) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            'P5',
            `category ${row.category_id ?? '?'} names department "${id}", ` +
              'which is not in the department directory of this snapshot',
            { categoryId: row.category_id, departmentId: id },
          ),
        )
      }
    }
    rules.push(ruleResult('P5', violations))
  }

  {
    const violations = []
    for (const row of localRules) {
      const id = row.department_id
      if (id === null || id === undefined) continue
      if (!knownDepartments.has(id)) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            'P6',
            `local rule names department "${id}", which is not in the department ` +
              'directory of this snapshot',
            { categoryId: row.category_id, taluka: row.taluka, departmentId: id },
          ),
        )
      }
    }
    rules.push(ruleResult('P6', violations))
  }

  // --- P7: local rules may only override a category that exists ------------
  const knownCategories = new Set(
    categories.map((row) => row.category_id).filter((id) => typeof id === 'string'),
  )

  {
    const violations = []
    for (const row of localRules) {
      const id = row.category_id
      if (id === null || id === undefined) continue
      if (!knownCategories.has(id)) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            'P7',
            `local rule names category "${id}", which is not in the category master ` +
              'of this snapshot',
            { categoryId: id, taluka: row.taluka },
          ),
        )
      }
    }
    rules.push(ruleResult('P7', violations))
  }

  // --- P8: every question a category demands must be defined ---------------
  //
  // An undefined field is a question the intake cannot render, validate or
  // answer: the citizen would be blocked by a requirement nothing describes.
  const knownFields = new Set(
    fields.map((row) => row.field_id).filter((id) => typeof id === 'string'),
  )

  {
    const violations = []
    for (const row of categories) {
      for (const field of parseRequiredFields(row.required_fields)) {
        if (!knownFields.has(field)) {
          push(
            violations,
            policyError(
              row.source_file,
              row.line,
              'P8',
              `category ${row.category_id ?? '?'} requires field "${field}", ` +
                'which is not defined in fields.csv of this snapshot',
              { categoryId: row.category_id, fieldId: field },
            ),
          )
        }
      }
    }
    rules.push(ruleResult('P8', violations))
  }

  // --- P9: a protected category may never permit automated closure ---------
  //
  // THE SAFETY RULE THIS WHOLE VALIDATOR EXISTS FOR. The dataset guide states
  // "Never auto-close a sensitive grievance", and the policy update README
  // adds "Sensitive OR identity_hiding OR auto_resolution_allowed=False
  // requires human review". A snapshot that marks a category sensitive AND
  // permits automated resolution contradicts the policy this system enforces,
  // so it is refused rather than loaded and worked around.
  //
  // Identity hiding counts as protection here, matching data/validate.js R1's
  // intent: a case whose complainant must stay anonymous is not a case to
  // close automatically.
  {
    const violations = []
    for (const row of categories) {
      const protectedRow = row.sensitive === true || row.identity_hiding === true
      if (protectedRow && row.auto_resolution_allowed === true) {
        push(
          violations,
          policyError(
            row.source_file,
            row.line,
            'P9',
            `category ${row.category_id ?? '?'} is protected ` +
              `(sensitive=${row.sensitive}, identity_hiding=${row.identity_hiding}) ` +
              'but permits automated resolution; a protected category must never be auto-closed',
            { categoryId: row.category_id },
          ),
        )
      }
    }
    rules.push(ruleResult('P9', violations))
  }

  return {
    ok: errors.length === 0,
    errors,
    rules: Object.freeze(rules),
  }
}

/**
 * A short, operator-facing summary of a failed validation.
 *
 * Caps the number of lines so a file with hundreds of problems produces a
 * readable answer rather than a wall. Carries file, line and cause only.
 */
export function formatPolicyErrors(errors, limit = 10) {
  if (!Array.isArray(errors) || errors.length === 0) return 'No problems found.'
  const shown = errors.slice(0, limit).map((error) => {
    const where = error.line === null || error.line === undefined ? error.file : `${error.file} line ${error.line}`
    return `  [${error.rule}] ${where}: ${error.message}`
  })
  const more = errors.length > shown.length ? `\n  … and ${errors.length - shown.length} more` : ''
  return `${errors.length} problem(s):\n${shown.join('\n')}${more}`
}
