// ---------------------------------------------------------------------------
// Column contracts for the three official HackFusion datasets.
//
// Design note on strictness. The organisers state that the supplied CSVs are
// for development only and will NOT be used at judging, so a different file
// with the same shape must load cleanly. Two different levels are used:
//
//   * grievance_category_master.csv is the policy SOURCE OF TRUTH. A missing
//     policy column there would silently disable a safety rule, so those
//     columns are REQUIRED and a missing one aborts the load.
//   * mock_grievance_history.csv is supporting evidence for retrieval. It is
//     allowed to be partial, so only the join keys and the text are required.
//
// Unknown columns are always preserved. `data_origin` and `is_real_contact`
// exist in the real files but are absent from the official PDF column list.
// ---------------------------------------------------------------------------

export class SchemaError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'SchemaError'
    this.details = details
  }
}

const TRUE_VALUES = new Set(['true', 't', 'yes', 'y', '1'])
const FALSE_VALUES = new Set(['false', 'f', 'no', 'n', '0'])

/** The datasets use Python-style "True"/"False" strings, not JSON booleans. */
export function toBoolean(value, { field = 'value', fallback = undefined } = {}) {
  if (value === null || value === undefined) {
    if (fallback !== undefined) return fallback
    throw new SchemaError(`${field}: expected a boolean, received empty value`, { field })
  }
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (TRUE_VALUES.has(text)) return true
  if (FALSE_VALUES.has(text)) return false
  if (fallback !== undefined) return fallback
  throw new SchemaError(`${field}: expected a boolean, received "${value}"`, { field, value })
}

export function toInteger(value, { field = 'value', min, fallback = undefined } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    if (fallback !== undefined) return fallback
    throw new SchemaError(`${field}: expected an integer, received empty value`, { field })
  }
  const text = String(value).trim()
  if (!/^-?\d+$/.test(text)) {
    if (fallback !== undefined) return fallback
    throw new SchemaError(`${field}: expected an integer, received "${value}"`, { field, value })
  }
  const parsed = Number.parseInt(text, 10)
  if (min !== undefined && parsed < min) {
    throw new SchemaError(`${field}: expected an integer >= ${min}, received ${parsed}`, { field, value: parsed })
  }
  return parsed
}

export function toText(value, { fallback = null } = {}) {
  if (value === null || value === undefined) return fallback
  const text = String(value).trim()
  return text === '' ? fallback : text
}

export function toEnum(value, allowed, { field = 'value', fallback = undefined, upper = true } = {}) {
  const text = toText(value)
  if (text === null) {
    if (fallback !== undefined) return fallback
    throw new SchemaError(`${field}: expected one of ${allowed.join(', ')}, received empty value`, { field })
  }
  const candidate = upper ? text.toUpperCase() : text
  if (!allowed.includes(candidate)) {
    if (fallback !== undefined) return fallback
    throw new SchemaError(
      `${field}: expected one of ${allowed.join(', ')}, received "${value}"`,
      { field, value, allowed },
    )
  }
  return candidate
}

/** ISO date (YYYY-MM-DD). Returns null for blanks: 304/800 history rows are unresolved. */
export function toDate(value, { field = 'value' } = {}) {
  const text = toText(value)
  if (text === null) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new SchemaError(`${field}: expected YYYY-MM-DD, received "${value}"`, { field, value })
  }
  return text
}

export const PRIORITY_LEVELS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const CATEGORY_MASTER_SCHEMA = {
  name: 'category_master',
  file: 'grievance_category_master.csv',
  idField: 'category_id',
  // Policy-critical: a missing column here would disable a safety rule.
  required: [
    'category_id',
    'category',
    'subcategory',
    'responsible_department_id',
    'sla_days',
    'sensitive',
    'identity_hiding',
    'auto_resolution_allowed',
  ],
  map(row) {
    const id = toText(row.category_id)
    const at = (field) => `${this.file}[${id ?? '?'}].${field}`
    return {
      category_id: id,
      category: toText(row.category),
      subcategory: toText(row.subcategory),
      responsible_department_id: toText(row.responsible_department_id),
      responsible_department: toText(row.responsible_department),
      default_assignee: toText(row.default_assignee),
      sla_days: toInteger(row.sla_days, { field: at('sla_days'), min: 1 }),
      sensitive: toBoolean(row.sensitive, { field: at('sensitive') }),
      identity_hiding: toBoolean(row.identity_hiding, { field: at('identity_hiding') }),
      default_priority: toEnum(row.default_priority, PRIORITY_LEVELS, {
        field: at('default_priority'),
        fallback: 'MEDIUM',
      }),
      auto_resolution_allowed: toBoolean(row.auto_resolution_allowed, {
        field: at('auto_resolution_allowed'),
      }),
      policy_note: toText(row.policy_note),
    }
  },
}

export const DEPARTMENT_DIRECTORY_SCHEMA = {
  name: 'department_directory',
  file: 'department_directory.csv',
  idField: 'department_id',
  required: ['department_id', 'department_name'],
  map(row) {
    return {
      department_id: toText(row.department_id),
      department_name: toText(row.department_name),
      service_scope: toText(row.service_scope),
      jurisdiction_type: toText(row.jurisdiction_type),
      jurisdiction_mapping: toText(row.jurisdiction_mapping),
      contact_email_demo: toText(row.contact_email_demo),
      contact_channel: toText(row.contact_channel),
      mock_webhook_id: toText(row.mock_webhook_id),
      // Defaults to false: never assume a demo contact is a real one.
      is_real_contact: toBoolean(row.is_real_contact, { fallback: false }),
      notes: toText(row.notes),
    }
  },
}

export const GRIEVANCE_HISTORY_SCHEMA = {
  name: 'grievance_history',
  file: 'mock_grievance_history.csv',
  idField: 'grievance_id',
  // Supporting evidence only: tolerate a partial file.
  required: ['grievance_id', 'complaint_text', 'category_id'],
  map(row) {
    const id = toText(row.grievance_id)
    const at = (field) => `${this.file}[${id ?? '?'}].${field}`
    return {
      grievance_id: id,
      complaint_text: toText(row.complaint_text),
      category_id: toText(row.category_id),
      category: toText(row.category),
      subcategory: toText(row.subcategory),
      department_id: toText(row.department_id),
      broad_location_taluka: toText(row.broad_location_taluka),
      broad_location_locality: toText(row.broad_location_locality),
      submission_date: toDate(row.submission_date, { field: at('submission_date') }),
      resolution_date: toDate(row.resolution_date, { field: at('resolution_date') }),
      status: toText(row.status),
      resolution_text: toText(row.resolution_text),
      citizen_feedback: toText(row.citizen_feedback),
      priority: toEnum(row.priority, PRIORITY_LEVELS, { field: at('priority'), fallback: null }),
      sla_days: toInteger(row.sla_days, { field: at('sla_days'), min: 1, fallback: null }),
      sensitive: toBoolean(row.sensitive, { fallback: false }),
      identity_hiding: toBoolean(row.identity_hiding, { fallback: false }),
      resolution_actor: toText(row.resolution_actor) ?? 'NOT_RESOLVED',
      ai_auto_closed: toBoolean(row.ai_auto_closed, { fallback: false }),
      data_origin: toText(row.data_origin) ?? 'UNKNOWN',
    }
  },
}

export const SCHEMAS = {
  category_master: CATEGORY_MASTER_SCHEMA,
  department_directory: DEPARTMENT_DIRECTORY_SCHEMA,
  grievance_history: GRIEVANCE_HISTORY_SCHEMA,
}

/**
 * Applies a schema to parsed CSV rows: coerces types and enforces unique ids.
 * Throws SchemaError on the first structural problem, naming the row.
 */
export function applySchema(schema, rows) {
  const mapped = []
  const seen = new Set()

  for (const [index, row] of rows.entries()) {
    const lineNumber = index + 2 // +1 for zero-index, +1 for the header line
    let record
    try {
      record = schema.map(row)
    } catch (error) {
      throw new SchemaError(`${schema.file} line ${lineNumber}: ${error.message}`, {
        file: schema.file,
        line: lineNumber,
        cause: error,
      })
    }

    const id = record[schema.idField]
    if (!id) {
      throw new SchemaError(`${schema.file} line ${lineNumber}: ${schema.idField} is required`, {
        file: schema.file,
        line: lineNumber,
      })
    }
    if (seen.has(id)) {
      throw new SchemaError(`${schema.file} line ${lineNumber}: duplicate ${schema.idField} "${id}"`, {
        file: schema.file,
        line: lineNumber,
        id,
      })
    }
    seen.add(id)
    mapped.push(record)
  }

  return mapped
}
