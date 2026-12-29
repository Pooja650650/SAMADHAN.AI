// ---------------------------------------------------------------------------
// In-memory lookup indexes over the official reference data.
//
// IMMUTABILITY. Object.freeze does not protect a Map or a Set - freezing the
// wrapper still leaves .set() and .delete() working. So no Map or Set is ever
// handed out. The indexes are held in closure scope and reachable only through
// read-only accessors that return frozen rows and frozen copies of arrays.
//
// SAFETY. An unknown category id returns null, never a permissive default.
// Returning { sensitive: false, autoResolutionAllowed: true } for a typo or a
// missing dataset would silently unlock auto-resolution; null forces every
// caller to handle the unknown case explicitly.
//
// `sensitive` and `identity_hiding` are two INDEPENDENT flags. They happen to
// be perfectly correlated in the current synthetic file, but nothing here
// derives one from the other.
// ---------------------------------------------------------------------------

import { parseRequiredFields } from './policySchema.js'

const EMPTY_ARRAY = Object.freeze([])

function frozenRow(row) {
  return Object.freeze({ ...row })
}

/**
 * Parses a stored flag into a definite boolean, or null when the value is not
 * recognised. Returning null (rather than guessing) lets each caller pick its
 * own safe direction, which is NOT the same for every flag.
 *
 * Recognised: booleans, the integers 0/1, the BigInts 0n/1n, and the usual
 * textual spellings. Anything else is "unknown".
 */
export function parseFlag(value) {
  if (value === true || value === false) return value
  if (value === 1) return true
  if (value === 0) return false
  if (typeof value === 'bigint') {
    if (value === 1n) return true
    if (value === 0n) return false
    return null
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'true' || text === '1' || text === 't' || text === 'yes') return true
    if (text === 'false' || text === '0' || text === 'f' || text === 'no') return false
    return null
  }
  return null
}

/**
 * Resolves a flag, falling back to the RESTRICTIVE answer when the stored value
 * cannot be understood. The restrictive answer differs per flag:
 *
 *   sensitive               -> true   assume sensitive, force human review
 *   identity_hiding         -> true   assume the identity must be hidden
 *   auto_resolution_allowed -> false  never unlock automation on a guess
 *   is_real_contact         -> false  never treat a demo contact as real
 *
 * Every one of those is the cautious choice; only the boolean value differs.
 * A blanket "unknown means true" would wrongly enable auto-resolution.
 */
function flagOr(value, safeDefault) {
  const parsed = parseFlag(value)
  return parsed === null ? safeDefault : parsed
}

function normaliseCategory(row) {
  return frozenRow({
    category_id: row.category_id,
    category: row.category,
    subcategory: row.subcategory,
    responsible_department_id: row.responsible_department_id,
    responsible_department: row.responsible_department ?? null,
    default_assignee: row.default_assignee ?? null,
    sla_days: row.sla_days === null || row.sla_days === undefined ? null : Number(row.sla_days),
    // Unknown -> assume sensitive, so an unreadable value forces human review.
    sensitive: flagOr(row.sensitive, true),
    // Unknown -> assume the identity must be hidden.
    identity_hiding: flagOr(row.identity_hiding, true),
    default_priority: row.default_priority ?? null,
    // Unknown -> never allow automation. The opposite default would let a
    // corrupt value silently unlock auto-resolution.
    auto_resolution_allowed: flagOr(row.auto_resolution_allowed, false),
    policy_note: row.policy_note ?? null,

    // --- the four columns a versioned policy snapshot adds (schema v4) ------
    //
    // CARRIED THROUGH VERBATIM, EXACTLY AS STORED. `SELECT *` already fetched
    // them; before this they were silently dropped here, so nothing in the
    // running system could see a required field, an evidence mode or an
    // escalation window however carefully a snapshot had been validated.
    //
    // NULL IS THE HONEST VALUE AND THE SAFE ONE. A row loaded from the
    // original three-file V1 dataset has no such columns, and a database still
    // at schema 3 does not have them at all - in both cases `row.x` is
    // `undefined` and becomes null here. A caller must read null as "this
    // version defined nothing", never as a default, which is why none of these
    // is coerced the way the safety flags above are: inventing an evidence
    // mode or an escalation window would be worse than admitting there is none.
    //
    // NOTHING ACTS ON THESE YET. Exposure is deliberately separate from
    // enforcement: local-rule overrides, dynamic intake questions, evidence
    // modes and the escalation ladder are later, explicitly approved work.
    required_fields: row.required_fields ?? null,
    evidence_mode: row.evidence_mode ?? null,
    escalation_hours: row.escalation_hours ?? null,
    policy_version: row.policy_version ?? null,
  })
}

function normaliseDepartment(row) {
  return frozenRow({
    department_id: row.department_id,
    department_name: row.department_name,
    service_scope: row.service_scope ?? null,
    jurisdiction_type: row.jurisdiction_type ?? null,
    jurisdiction_mapping: row.jurisdiction_mapping ?? null,
    contact_email_demo: row.contact_email_demo ?? null,
    contact_channel: row.contact_channel ?? null,
    mock_webhook_id: row.mock_webhook_id ?? null,
    // Unknown -> never assume a demo contact is real.
    is_real_contact: flagOr(row.is_real_contact, false),
    notes: row.notes ?? null,
  })
}

/**
 * Builds the lookup object from plain row arrays.
 * @returns a frozen object exposing only functions and primitives.
 */
export function buildLookupsFromRows({ categories = [], departments = [], loadedAt = null, historyCount = 0 } = {}) {
  const categoryById = new Map()
  const departmentById = new Map()
  const subcategoriesByName = new Map()
  const sensitiveIds = []

  for (const raw of categories) {
    const row = normaliseCategory(raw)
    categoryById.set(row.category_id, row)
    if (row.sensitive) sensitiveIds.push(row.category_id)
    if (!subcategoriesByName.has(row.category)) subcategoriesByName.set(row.category, [])
    subcategoriesByName.get(row.category).push(row)
  }
  for (const raw of departments) {
    const row = normaliseDepartment(raw)
    departmentById.set(row.department_id, row)
  }

  // Pre-freeze every array that can be handed out.
  const allCategories = Object.freeze([...categoryById.values()])
  const allDepartments = Object.freeze([...departmentById.values()])
  const categoryNames = Object.freeze([...subcategoriesByName.keys()].sort())
  const frozenSensitiveIds = Object.freeze([...sensitiveIds].sort())
  const frozenSubcategories = new Map()
  for (const [name, rows] of subcategoriesByName) frozenSubcategories.set(name, Object.freeze([...rows]))

  const ready = categoryById.size > 0 && departmentById.size > 0

  const api = {
    ready,
    loadedAt,
    counts: Object.freeze({
      categories: categoryById.size,
      departments: departmentById.size,
      history: historyCount,
    }),

    // --- categories -------------------------------------------------------
    getCategory(categoryId) {
      if (typeof categoryId !== 'string' || categoryId === '') return null
      return categoryById.get(categoryId) ?? null
    },
    getAllCategories() {
      return allCategories
    },
    getCategoryNames() {
      return categoryNames
    },
    getSubcategories(categoryName) {
      return frozenSubcategories.get(categoryName) ?? EMPTY_ARRAY
    },
    getSensitiveCategoryIds() {
      return frozenSensitiveIds
    },

    // --- departments ------------------------------------------------------
    getDepartment(departmentId) {
      if (typeof departmentId !== 'string' || departmentId === '') return null
      return departmentById.get(departmentId) ?? null
    },
    getAllDepartments() {
      return allDepartments
    },
    getDepartmentForCategory(categoryId) {
      const category = api.getCategory(categoryId)
      if (!category) return null
      return departmentById.get(category.responsible_department_id) ?? null
    },

    // --- policy -----------------------------------------------------------
    /** SLA in days for a category, or null when the category is unknown. */
    getSlaDays(categoryId) {
      const category = api.getCategory(categoryId)
      return category ? category.sla_days : null
    },
    /**
     * Policy flags for a category, or NULL for an unknown category.
     * Callers must treat null as "not evaluated" and route to human review.
     *
     * ADDITIVE ONLY. The six original keys keep their names, types and
     * meanings exactly; the four below were added when versioned snapshots
     * began carrying them. policy/gate.js reads `sensitive`, `identityHiding`
     * and `autoResolutionAllowed` and documents that every other key is
     * ignored, and policy/sla.js reads only `slaDays`, so widening this object
     * changes no decision anywhere. A test pins that the original six are
     * still present and unchanged.
     *
     * `requiredFields` is the one value PARSED rather than passed through: it
     * is stored as a '|' separated string and every caller would otherwise
     * split it themselves, which is four chances to disagree about trimming
     * and empty segments. It is always an array - empty, never null - so a
     * caller can iterate without a null check. The other three stay exactly as
     * stored, including null for "this version defined nothing".
     */
    getPolicyFlags(categoryId) {
      const category = api.getCategory(categoryId)
      if (!category) return null
      return Object.freeze({
        categoryId: category.category_id,
        sensitive: category.sensitive,
        identityHiding: category.identity_hiding,
        autoResolutionAllowed: category.auto_resolution_allowed,
        slaDays: category.sla_days,
        defaultPriority: category.default_priority,
        // --- versioned snapshot policy (schema v4). Nothing enforces these
        // yet; they are exposed so the later effective-policy engine has a
        // single, already-tested place to read them from.
        requiredFields: Object.freeze(parseRequiredFields(category.required_fields)),
        evidenceMode: category.evidence_mode,
        escalationHours: category.escalation_hours,
        policyVersion: category.policy_version,
      })
    },
  }

  return Object.freeze(api)
}

/** Builds lookups by reading the reference tables from an injected database. */
export function buildLookups(db) {
  const categories = db.prepare('SELECT * FROM category_master ORDER BY category_id').all()
  const departments = db.prepare('SELECT * FROM department_directory ORDER BY department_id').all()
  const historyCount = db.prepare('SELECT COUNT(*) AS c FROM grievance_history').get().c
  const loadedAt = categories.length > 0 ? categories[0].loaded_at ?? null : null
  return buildLookupsFromRows({ categories, departments, loadedAt, historyCount })
}

/** An always-empty lookup object, used before any dataset has been loaded. */
export function emptyLookups() {
  return buildLookupsFromRows({})
}
