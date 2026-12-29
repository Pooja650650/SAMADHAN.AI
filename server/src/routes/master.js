import { Router } from 'express'
import { historyCount, queryHistory } from '../data/historyQuery.js'
import { DATASET_FILES, latestSuccessfulLoads, referenceCounts } from '../data/loader.js'
import { parseRequiredFields } from '../data/policySchema.js'
import { HttpError } from '../errors.js'

// ---------------------------------------------------------------------------
// Master-data APIs: the official category master, department directory and
// synthetic grievance history.
//
// FACTORY, NOT A MODULE-LEVEL ROUTER. The other routers in this folder import
// the db.js singleton, which opens the live database the moment the module is
// imported. Doing that here would make it impossible to run integration tests
// against a temporary database, so the dependencies are injected instead.
//
// PRIVACY. Citizen responses are built from explicit allowlists. Internal
// policy and automation fields (auto_resolution_allowed, policy_note,
// default_assignee, identity_hiding) and all routing infrastructure
// (contact_email_demo, contact_channel, mock_webhook_id) are admin-only.
//
// The history corpus is admin-only in full: it holds 800 synthetic complaint
// texts, 127 of them sensitive, at locality granularity.
// ---------------------------------------------------------------------------

const SYNTHETIC_NOTICE =
  'Synthetic demo data for prototyping. Not verified real-world records.'

const isAdmin = (req) => req.user?.role === 'admin'

// --- projections -----------------------------------------------------------

/**
 * Citizen view of a category.
 *
 * `sensitive` is included deliberately: someone reporting a child-safety
 * concern benefits from seeing that the case is treated as sensitive, and the
 * flag reveals nothing exploitable because sensitive means MORE scrutiny.
 *
 * No behavioural promise is made here. A field such as "always reviewed by a
 * human" is withheld until the policy gate that enforces it actually exists.
 */
function categoryForCitizen(row) {
  return {
    categoryId: row.category_id,
    category: row.category,
    subcategory: row.subcategory,
    departmentId: row.responsible_department_id,
    department: row.responsible_department,
    slaDays: row.sla_days,
    defaultPriority: row.default_priority,
    sensitive: row.sensitive,
    // THE ONLY VERSIONED-SNAPSHOT FIELD A CITIZEN RECEIVES, and it is here
    // because it describes what THEY will be asked: 'landmark',
    // 'access_blocked'. It names no department, no automation decision, no
    // escalation timing and no internal policy, so it reveals nothing the
    // complaint form would not reveal by rendering the questions.
    //
    // Always an array, empty when the active version asks nothing extra.
    //
    // evidence_mode, escalation_hours and policy_version are deliberately NOT
    // here: the first two describe how OFFICERS are held to account and the
    // third is internal provenance. They stay in the admin projection with
    // the other internal fields.
    requiredFields: parseRequiredFields(row.required_fields),
  }
}

function categoryForAdmin(row) {
  return {
    ...categoryForCitizen(row),
    identityHiding: row.identity_hiding,
    autoResolutionAllowed: row.auto_resolution_allowed,
    defaultAssignee: row.default_assignee,
    policyNote: row.policy_note,
    // Versioned snapshot policy, admin-only. Null means the active version
    // defined nothing for this category - never a default.
    evidenceMode: row.evidence_mode ?? null,
    escalationHours: row.escalation_hours ?? null,
    policyVersion: row.policy_version ?? null,
  }
}

function departmentForCitizen(row) {
  return {
    departmentId: row.department_id,
    department: row.department_name,
    serviceScope: row.service_scope,
  }
}

function departmentForAdmin(row) {
  return {
    ...departmentForCitizen(row),
    jurisdictionType: row.jurisdiction_type,
    jurisdictionMapping: row.jurisdiction_mapping,
    contactEmailDemo: row.contact_email_demo,
    contactChannel: row.contact_channel,
    mockWebhookId: row.mock_webhook_id,
    isRealContact: row.is_real_contact,
    notes: row.notes,
  }
}

/** History is admin-only, so there is a single projection. */
function historyRow(row) {
  return {
    grievanceId: row.grievance_id,
    complaintText: row.complaint_text,
    categoryId: row.category_id,
    category: row.category,
    subcategory: row.subcategory,
    departmentId: row.department_id,
    taluka: row.broad_location_taluka,
    locality: row.broad_location_locality,
    submissionDate: row.submission_date,
    resolutionDate: row.resolution_date,
    status: row.status,
    resolutionText: row.resolution_text,
    citizenFeedback: row.citizen_feedback,
    priority: row.priority,
    slaDays: row.sla_days,
    sensitive: row.sensitive === 1,
    identityHiding: row.identity_hiding === 1,
    resolutionActor: row.resolution_actor,
    aiAutoClosed: row.ai_auto_closed === 1,
    dataOrigin: row.data_origin,
  }
}

// --- factory ---------------------------------------------------------------

export function createMasterRouters({ db, getLookups }) {
  if (!db) throw new Error('createMasterRouters requires a database handle')
  if (typeof getLookups !== 'function') {
    throw new Error('createMasterRouters requires a getLookups function')
  }

  const notReady = () =>
    new HttpError(503, 'The official dataset has not been loaded yet.', {
      code: 'DATASET_NOT_READY',
    })

  // ---- categories ---------------------------------------------------------
  const categoriesRouter = Router()

  categoriesRouter.get('/', (req, res) => {
    const lookups = getLookups()
    const project = isAdmin(req) ? categoryForAdmin : categoryForCitizen
    const data = lookups.getAllCategories().map(project)
    res.json({ data, total: data.length, ready: lookups.ready, loadedAt: lookups.loadedAt })
  })

  categoriesRouter.get('/:id', (req, res) => {
    const lookups = getLookups()
    if (!lookups.ready) throw notReady()
    const row = lookups.getCategory(req.params.id)
    if (!row) {
      throw new HttpError(404, 'Category not found.', { code: 'CATEGORY_NOT_FOUND' })
    }
    const project = isAdmin(req) ? categoryForAdmin : categoryForCitizen
    res.json({ data: project(row) })
  })

  // ---- departments --------------------------------------------------------
  const departmentsRouter = Router()

  departmentsRouter.get('/', (req, res) => {
    const lookups = getLookups()
    const project = isAdmin(req) ? departmentForAdmin : departmentForCitizen
    const data = lookups.getAllDepartments().map(project)
    res.json({ data, total: data.length, ready: lookups.ready, loadedAt: lookups.loadedAt })
  })

  departmentsRouter.get('/:id', (req, res) => {
    const lookups = getLookups()
    if (!lookups.ready) throw notReady()
    const row = lookups.getDepartment(req.params.id)
    if (!row) {
      throw new HttpError(404, 'Department not found.', { code: 'DEPARTMENT_NOT_FOUND' })
    }
    const project = isAdmin(req) ? departmentForAdmin : departmentForCitizen
    res.json({ data: project(row) })
  })

  // ---- history (admin only, enforced at the mount) ------------------------
  const historyRouter = Router()

  historyRouter.get('/', (req, res) => {
    const result = queryHistory(db, req.query)
    res.json({
      data: result.rows.map(historyRow),
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      sort: result.sort,
      ready: historyCount(db) > 0,
      loadedAt: getLookups().loadedAt,
      // Never let retrieved history be mistaken for verified fact.
      synthetic: true,
      notice: SYNTHETIC_NOTICE,
    })
  })

  // ---- dataset status (admin only, enforced at the mount) -----------------
  const datasetsRouter = Router()

  datasetsRouter.get('/status', (req, res) => {
    // Diagnostic endpoint: it must always answer, including when nothing has
    // been loaded, because that is exactly when an admin needs to read it.
    const counts = referenceCounts(db)
    const successful = latestSuccessfulLoads(db)

    const files = Object.values(DATASET_FILES)
      .filter((file) => successful[file])
      .map((file) => ({
        file,
        rowCount: successful[file].row_count,
        validationPassed: true,
        sha256Prefix: String(successful[file].sha256 ?? '').slice(0, 8),
        loadedAt: successful[file].loaded_at,
      }))

    // One small read of the audit trail. Kept here rather than in loader.js so
    // Step 6 modifies no previously committed source file.
    const attempt = db
      .prepare(
        `SELECT loaded_at, validation_passed, notes
         FROM dataset_loads ORDER BY id DESC LIMIT 1`,
      )
      .get()

    res.json({
      data: {
        ready: counts.categories > 0 && counts.departments > 0,
        autoLoad: Boolean(req.app?.locals?.datasetAutoLoad),
        counts,
        loadedAt: successful[DATASET_FILES.categories]?.loaded_at ?? null,
        files,
        lastAttempt: attempt
          ? {
              at: attempt.loaded_at,
              validationPassed: attempt.validation_passed === 1,
              notes: attempt.notes,
            }
          : null,
      },
    })
  })

  return { categoriesRouter, departmentsRouter, historyRouter, datasetsRouter }
}
