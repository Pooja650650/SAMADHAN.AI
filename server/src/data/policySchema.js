// ---------------------------------------------------------------------------
// Column contracts for the FOUR configuration files of a policy snapshot.
//
// HOW THIS DIFFERS FROM data/schema.js, AND WHY. That module applies the
// original three-file dataset and THROWS on the first structural problem,
// which is right for a boot-time load that either works or aborts the process.
//
// A policy activation is different: an operator is standing at an admin screen
// asking "what is wrong with V3?", and being told about one bad row at a time
// across four files is a poor answer. So every function here COLLECTS errors
// and keeps going. The activation refuses on the first error just as firmly -
// it simply reports all of them at once.
//
// EVERY ERROR NAMES FILE, LINE AND CAUSE, AND NOTHING ELSE.
//
// These four files are configuration: category names, department names, taluka
// names, SLA numbers and intake prompts. They contain NO citizen data, which
// is why an error may safely quote the offending value. Nothing here reads a
// complaint, a name, an address or policy_cases.csv, so no error built here
// can carry personal information. The cap on quoted length is belt-and-braces
// against a judging-day file that puts something unexpected in a cell.
//
// LINE NUMBERS. Row index + 2: one for the zero-based index, one for the
// header line. The same convention data/schema.js applySchema uses, so an
// operator reading either report counts lines the same way.
// ---------------------------------------------------------------------------

/** The four files that make up one snapshot. Order is report order. */
export const POLICY_FILES = Object.freeze({
  categories: 'grievance_category_master.csv',
  departments: 'department_directory.csv',
  localRules: 'local_rules.csv',
  fields: 'fields.csv',
})

export const POLICY_FILE_KEYS = Object.freeze(['categories', 'departments', 'localRules', 'fields'])

/**
 * Files that must NEVER be read as policy or as history.
 *
 * policy_cases.csv holds 8,000 independent TEST examples per version. The
 * supplied README says plainly: "Never import policy_cases.csv as policy or
 * history." mock_grievance_history.csv is the original 800-row retrieval
 * corpus and is not part of a policy snapshot at all - it must survive every
 * activation untouched.
 */
export const FORBIDDEN_POLICY_FILES = Object.freeze(['policy_cases.csv', 'mock_grievance_history.csv'])

export const PRIORITY_LEVELS = Object.freeze(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'])
export const EVIDENCE_MODES = Object.freeze(['before_after', 'officer_note'])
export const FIELD_TYPES = Object.freeze(['text', 'integer', 'boolean', 'enum'])

/** Bounds for a usable SLA, shared with policy/sla.js's reading of one. */
export const MIN_SLA_DAYS = 1
export const MAX_SLA_DAYS = 365

/** How much of an offending value may be quoted back in an error. */
const MAX_QUOTED = 60

const TRUE_VALUES = new Set(['true', 't', 'yes', 'y', '1'])
const FALSE_VALUES = new Set(['false', 'f', 'no', 'n', '0'])

function quote(value) {
  const text = String(value ?? '')
  return text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text
}

/**
 * One problem, in the shape every caller reports.
 *
 * @param {string} file   e.g. 'V3/grievance_category_master.csv'
 * @param {number|null} line  CSV line number, or null for a whole-file problem
 * @param {string} rule   a stable code, e.g. 'UNSAFE_CLOSURE'
 * @param {string} message  one sentence an operator can act on
 * @param {object} [extra]  column / id, never free text from a complaint
 */
export function policyError(file, line, rule, message, extra = {}) {
  return Object.freeze({ file, line, rule, message, ...extra })
}

// ---------------------------------------------------------------------------
// Cell readers. Each returns { ok, value, message } and never throws.
// ---------------------------------------------------------------------------

function readText(value, { required = true } = {}) {
  if (value === null || value === undefined) {
    return required ? { ok: false, message: 'is required but empty' } : { ok: true, value: null }
  }
  const text = String(value).trim()
  if (text === '') {
    return required ? { ok: false, message: 'is required but empty' } : { ok: true, value: null }
  }
  return { ok: true, value: text }
}

function readBoolean(value, { required = true } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return required
      ? { ok: false, message: 'is required but empty; expected True or False' }
      : { ok: true, value: null }
  }
  const text = String(value).trim().toLowerCase()
  if (TRUE_VALUES.has(text)) return { ok: true, value: true }
  if (FALSE_VALUES.has(text)) return { ok: true, value: false }
  return { ok: false, message: `expected True or False, received "${quote(value)}"` }
}

function readInteger(value, { min, max, required = true } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return required ? { ok: false, message: 'is required but empty' } : { ok: true, value: null }
  }
  const text = String(value).trim()
  // Strict: "3.0", "3 days" and "three" are all refused rather than coerced.
  if (!/^-?\d+$/.test(text)) {
    return { ok: false, message: `expected a whole number, received "${quote(value)}"` }
  }
  const parsed = Number.parseInt(text, 10)
  if (min !== undefined && parsed < min) {
    return { ok: false, message: `expected a whole number of at least ${min}, received ${parsed}` }
  }
  if (max !== undefined && parsed > max) {
    return { ok: false, message: `expected a whole number of at most ${max}, received ${parsed}` }
  }
  return { ok: true, value: parsed }
}

function readEnum(value, allowed, { required = true, upper = false } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return required
      ? { ok: false, message: `is required but empty; expected one of ${allowed.join(', ')}` }
      : { ok: true, value: null }
  }
  const text = String(value).trim()
  const candidate = upper ? text.toUpperCase() : text
  if (!allowed.includes(candidate)) {
    return {
      ok: false,
      message: `expected one of ${allowed.join(', ')}, received "${quote(value)}"`,
    }
  }
  return { ok: true, value: candidate }
}

// ---------------------------------------------------------------------------
// Compound values
// ---------------------------------------------------------------------------

/** `landmark|access_blocked` -> ['landmark', 'access_blocked']. Empty -> []. */
export function parseRequiredFields(value) {
  if (value === null || value === undefined) return []
  return String(value)
    .split('|')
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

/**
 * `48|24` -> { supervisor: 48, senior: 24 }.
 *
 * The supplied README: "The two values separated by | give the hours allowed
 * at supervisor and senior officer levels." Both must be positive whole
 * numbers; a zero-hour window is a deadline that has already passed.
 *
 * NOTHING IN PHASE 1 ACTS ON THIS. It is stored and validated so the value is
 * trustworthy when the escalation ladder is built; the escalation behaviour
 * itself is a later phase and is not implemented here.
 */
export function parseEscalationHours(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return { ok: true, value: null }
  }
  const text = String(value).trim()
  const parts = text.split('|')
  if (parts.length !== 2) {
    return {
      ok: false,
      message: `expected two values separated by "|", received "${quote(value)}"`,
    }
  }
  const hours = []
  for (const part of parts) {
    const read = readInteger(part, { min: 1 })
    if (!read.ok) return { ok: false, message: `${read.message} in "${quote(value)}"` }
    hours.push(read.value)
  }
  return { ok: true, value: text, supervisorHours: hours[0], seniorHours: hours[1] }
}

/**
 * Check a field definition's constraint against its own type.
 *
 * An `integer` field whose range reads `500..1` would accept nothing, and an
 * `enum` with no choices is a question with no valid answer. Both are refused
 * here rather than discovered when a citizen cannot submit.
 */
export function parseFieldConstraint(type, value) {
  const text = value === null || value === undefined ? '' : String(value).trim()

  if (type === 'text' || type === 'boolean') {
    if (text !== '') {
      return { ok: false, message: `a ${type} field takes no constraint, received "${quote(text)}"` }
    }
    return { ok: true, value: null }
  }

  if (type === 'integer') {
    const match = /^(-?\d+)\.\.(-?\d+)$/.exec(text)
    if (!match) {
      return { ok: false, message: `expected an inclusive range "a..b", received "${quote(text)}"` }
    }
    const low = Number.parseInt(match[1], 10)
    const high = Number.parseInt(match[2], 10)
    if (low > high) {
      return { ok: false, message: `range "${quote(text)}" is empty: ${low} is greater than ${high}` }
    }
    return { ok: true, value: text, min: low, max: high }
  }

  if (type === 'enum') {
    const choices = text.split('|').map((part) => part.trim())
    if (text === '' || choices.some((choice) => choice === '')) {
      return { ok: false, message: `expected a "|" separated list of choices, received "${quote(text)}"` }
    }
    const seen = new Set()
    for (const choice of choices) {
      if (seen.has(choice)) {
        return { ok: false, message: `choice "${quote(choice)}" is listed more than once` }
      }
      seen.add(choice)
    }
    return { ok: true, value: text, choices }
  }

  return { ok: false, message: `unknown field type "${quote(type)}"` }
}

// ---------------------------------------------------------------------------
// File contracts
// ---------------------------------------------------------------------------

/**
 * `required` columns must be present in the header or the file is rejected
 * before any row is read. The three columns V2/V3/V4 introduce one at a time -
 * required_fields, evidence_mode, escalation_hours - are deliberately NOT
 * required: V2 has no evidence_mode and refusing it would make the supplied
 * sequence impossible to replay.
 */
export const CATEGORY_CONTRACT = Object.freeze({
  key: 'categories',
  file: POLICY_FILES.categories,
  idField: 'category_id',
  required: Object.freeze([
    'category_id',
    'category',
    'subcategory',
    'responsible_department_id',
    'sla_days',
    'sensitive',
    'identity_hiding',
    'auto_resolution_allowed',
  ]),
  map(row) {
    const errors = []
    const take = (column, read) => {
      if (read.ok) return read.value
      errors.push({ column, message: read.message })
      return null
    }

    const value = {
      category_id: take('category_id', readText(row.category_id)),
      category: take('category', readText(row.category)),
      subcategory: take('subcategory', readText(row.subcategory)),
      responsible_department_id: take(
        'responsible_department_id',
        readText(row.responsible_department_id),
      ),
      responsible_department: take(
        'responsible_department',
        readText(row.responsible_department, { required: false }),
      ),
      default_assignee: take('default_assignee', readText(row.default_assignee, { required: false })),
      sla_days: take('sla_days', readInteger(row.sla_days, { min: MIN_SLA_DAYS, max: MAX_SLA_DAYS })),
      sensitive: take('sensitive', readBoolean(row.sensitive)),
      identity_hiding: take('identity_hiding', readBoolean(row.identity_hiding)),
      // Strict, unlike data/schema.js which falls back to MEDIUM. An
      // activation is an operator action on a file they can fix; silently
      // rewriting a priority they got wrong would hide the mistake.
      default_priority: take(
        'default_priority',
        readEnum(row.default_priority, PRIORITY_LEVELS, { upper: true }),
      ),
      auto_resolution_allowed: take(
        'auto_resolution_allowed',
        readBoolean(row.auto_resolution_allowed),
      ),
      policy_note: take('policy_note', readText(row.policy_note, { required: false })),
      required_fields: take('required_fields', readText(row.required_fields, { required: false })),
      evidence_mode: take(
        'evidence_mode',
        readEnum(row.evidence_mode, EVIDENCE_MODES, { required: false }),
      ),
      escalation_hours: null,
    }

    const escalation = parseEscalationHours(row.escalation_hours)
    if (escalation.ok) value.escalation_hours = escalation.value
    else errors.push({ column: 'escalation_hours', message: escalation.message })

    return { value, errors }
  },
})

export const DEPARTMENT_CONTRACT = Object.freeze({
  key: 'departments',
  file: POLICY_FILES.departments,
  idField: 'department_id',
  required: Object.freeze(['department_id', 'department_name']),
  map(row) {
    const errors = []
    const take = (column, read) => {
      if (read.ok) return read.value
      errors.push({ column, message: read.message })
      return null
    }

    return {
      value: {
        department_id: take('department_id', readText(row.department_id)),
        department_name: take('department_name', readText(row.department_name)),
        service_scope: take('service_scope', readText(row.service_scope, { required: false })),
        jurisdiction_type: take('jurisdiction_type', readText(row.jurisdiction_type, { required: false })),
        jurisdiction_mapping: take(
          'jurisdiction_mapping',
          readText(row.jurisdiction_mapping, { required: false }),
        ),
        contact_email_demo: take(
          'contact_email_demo',
          readText(row.contact_email_demo, { required: false }),
        ),
        contact_channel: take('contact_channel', readText(row.contact_channel, { required: false })),
        mock_webhook_id: take('mock_webhook_id', readText(row.mock_webhook_id, { required: false })),
        // Unknown -> false. Never assume a demo contact is a real one; the
        // same safe default data/lookup.js applies.
        is_real_contact: take('is_real_contact', readBoolean(row.is_real_contact, { required: false })) ?? false,
        notes: take('notes', readText(row.notes, { required: false })),
      },
      errors,
    }
  },
})

export const LOCAL_RULE_CONTRACT = Object.freeze({
  key: 'localRules',
  file: POLICY_FILES.localRules,
  // The key is a PAIR, so there is no single id field.
  idField: null,
  required: Object.freeze(['category_id', 'taluka', 'department_id', 'sla_days', 'require_review']),
  map(row) {
    const errors = []
    const take = (column, read) => {
      if (read.ok) return read.value
      errors.push({ column, message: read.message })
      return null
    }

    return {
      value: {
        category_id: take('category_id', readText(row.category_id)),
        taluka: take('taluka', readText(row.taluka)),
        department_id: take('department_id', readText(row.department_id)),
        sla_days: take('sla_days', readInteger(row.sla_days, { min: MIN_SLA_DAYS, max: MAX_SLA_DAYS })),
        require_review: take('require_review', readBoolean(row.require_review)),
      },
      errors,
    }
  },
})

export const FIELD_CONTRACT = Object.freeze({
  key: 'fields',
  file: POLICY_FILES.fields,
  idField: 'field_id',
  required: Object.freeze(['field_id', 'prompt', 'type', 'constraint']),
  map(row) {
    const errors = []
    const take = (column, read) => {
      if (read.ok) return read.value
      errors.push({ column, message: read.message })
      return null
    }

    const type = take('type', readEnum(row.type, FIELD_TYPES))
    const value = {
      field_id: take('field_id', readText(row.field_id)),
      prompt: take('prompt', readText(row.prompt)),
      type,
      constraint_text: null,
    }

    if (type !== null) {
      const parsed = parseFieldConstraint(type, row.constraint)
      if (parsed.ok) value.constraint_text = parsed.value
      else errors.push({ column: 'constraint', message: parsed.message })
    }

    return { value, errors }
  },
})

export const POLICY_CONTRACTS = Object.freeze({
  categories: CATEGORY_CONTRACT,
  departments: DEPARTMENT_CONTRACT,
  localRules: LOCAL_RULE_CONTRACT,
  fields: FIELD_CONTRACT,
})

/**
 * Apply a contract to parsed CSV rows, collecting every problem.
 *
 * @param {object} contract  one of the four above
 * @param {object[]} rows    from data/csv.js parseCsv
 * @param {string} fileLabel e.g. 'V3/grievance_category_master.csv'
 * @returns {{rows: object[], errors: object[]}}
 */
export function mapPolicyRows(contract, rows, fileLabel) {
  const mapped = []
  const errors = []

  for (const [index, row] of rows.entries()) {
    const line = index + 2
    const { value, errors: cellErrors } = contract.map(row)
    for (const cellError of cellErrors) {
      errors.push(
        policyError(
          fileLabel,
          line,
          'INVALID_VALUE',
          `${cellError.column} ${cellError.message}`,
          { column: cellError.column },
        ),
      )
    }
    // The row is kept even when it has errors, so later cross-file rules can
    // still report everything they see in one pass. Nothing is ever written
    // unless the whole error list is empty.
    value.source_file = fileLabel
    value.line = line
    mapped.push(value)
  }

  return { rows: mapped, errors }
}
