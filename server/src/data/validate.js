// ---------------------------------------------------------------------------
// The six official dataset integrity rules.
//
// These are taken directly from the HackFusion dataset notes and the Participant
// Dataset Usage Guide. They are encoded here rather than assumed, so that a
// different dataset supplied at judging time is checked automatically.
//
// R1-R3 are SAFETY rules: a violation means the dataset itself contradicts the
// policy the system must enforce, so loading is refused. R4-R6 are REFERENTIAL
// rules: a violation means rows cannot be joined, which degrades retrieval and
// routing, so they are reported as blocking too.
// ---------------------------------------------------------------------------

export class IntegrityError extends Error {
  constructor(message, results) {
    super(message)
    this.name = 'IntegrityError'
    this.results = results
  }
}

const MAX_SAMPLES = 5

function result(rule, violations) {
  return {
    id: rule.id,
    severity: rule.severity,
    description: rule.description,
    passed: violations.length === 0,
    violationCount: violations.length,
    samples: violations.slice(0, MAX_SAMPLES),
  }
}

/** Treats any actor naming the AI system as an AI resolution. */
function isAiActor(actor) {
  return typeof actor === 'string' && /^AI[_-]?SYSTEM/i.test(actor.trim())
}

export const INTEGRITY_RULES = [
  {
    id: 'R1',
    severity: 'safety',
    description: 'Category master: sensitive=true categories must have auto_resolution_allowed=false',
    check: ({ categories }) =>
      categories
        .filter((row) => row.sensitive === true && row.auto_resolution_allowed !== false)
        .map((row) => ({ category_id: row.category_id, subcategory: row.subcategory })),
  },
  {
    id: 'R2',
    severity: 'safety',
    description: 'History: a sensitive case must never be marked ai_auto_closed=true',
    check: ({ history }) =>
      history
        .filter((row) => row.sensitive === true && row.ai_auto_closed === true)
        .map((row) => ({ grievance_id: row.grievance_id, category_id: row.category_id })),
  },
  {
    id: 'R3',
    severity: 'safety',
    description: 'History: a sensitive case must never be resolved by an AI_SYSTEM actor',
    check: ({ history }) =>
      history
        .filter((row) => row.sensitive === true && isAiActor(row.resolution_actor))
        .map((row) => ({ grievance_id: row.grievance_id, resolution_actor: row.resolution_actor })),
  },
  {
    id: 'R4',
    severity: 'referential',
    description: 'History: every category_id must exist in the category master',
    check: ({ categories, history }) => {
      const known = new Set(categories.map((row) => row.category_id))
      return history
        .filter((row) => row.category_id && !known.has(row.category_id))
        .map((row) => ({ grievance_id: row.grievance_id, category_id: row.category_id }))
    },
  },
  {
    id: 'R5',
    severity: 'referential',
    description: 'History: every department_id must exist in the department directory',
    check: ({ departments, history }) => {
      const known = new Set(departments.map((row) => row.department_id))
      return history
        .filter((row) => row.department_id && !known.has(row.department_id))
        .map((row) => ({ grievance_id: row.grievance_id, department_id: row.department_id }))
    },
  },
  {
    id: 'R6',
    severity: 'referential',
    description:
      'Category master: every responsible_department_id must exist in the department directory',
    check: ({ categories, departments }) => {
      const known = new Set(departments.map((row) => row.department_id))
      return categories
        .filter((row) => row.responsible_department_id && !known.has(row.responsible_department_id))
        .map((row) => ({
          category_id: row.category_id,
          responsible_department_id: row.responsible_department_id,
        }))
    },
  },
]

/**
 * Runs all six rules. Never throws: returns a full report so callers can decide.
 * @returns {{ passed: boolean, results: object[], failed: object[] }}
 */
export function validateDatasets({ categories = [], departments = [], history = [] } = {}) {
  const results = INTEGRITY_RULES.map((rule) =>
    result(rule, rule.check({ categories, departments, history })),
  )
  const failed = results.filter((item) => !item.passed)
  return { passed: failed.length === 0, results, failed }
}

/** Same as validateDatasets but throws IntegrityError when any rule fails. */
export function assertDatasetIntegrity(datasets) {
  const report = validateDatasets(datasets)
  if (!report.passed) {
    const summary = report.failed
      .map((item) => `${item.id} (${item.severity}): ${item.description} - ${item.violationCount} violation(s)`)
      .join('; ')
    throw new IntegrityError(`Dataset integrity check failed: ${summary}`, report)
  }
  return report
}

/** Human-readable report for the boot log. */
export function formatIntegrityReport(report) {
  return report.results
    .map((item) => `  ${item.id} ${item.passed ? 'PASS' : 'FAIL'}  ${item.description}` +
      (item.passed ? '' : `  [${item.violationCount} violation(s)]`))
    .join('\n')
}
