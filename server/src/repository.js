import crypto from 'node:crypto'
import { AGENT_NAMES } from './constants.js'
import { appendAuditRecord, listAuditRecords } from './data/auditLog.js'
import {
  advanceTaskOwner,
  appendTaskEvent,
  claimTask,
  listEscalatableTasks as escalatableTasks,
  getTask as taskById,
  insertTask,
  listTaskEvents,
  listTaskEventsForGrievance,
  listTasksForDepartment,
  listTasksForGrievance,
  markReady,
  setTaskStatus,
  transferTask,
} from './data/taskQueries.js'
import {
  findHashReuse,
  getVerification,
  insertVerification,
  listVerifications,
  recordReview,
} from './data/verificationQueries.js'
import {
  currentDecisionsFor,
  listDecisionHistory,
  recordDuplicateDecision,
} from './data/duplicateDecisions.js'
import { listDuplicateSuggestions } from './data/duplicateSuggestions.js'
import {
  countEvidenceByHash,
  countEvidenceForGrievance,
  getEvidenceById,
  insertEvidence,
  listEvidenceForGrievance,
  withdrawEvidence,
} from './data/evidenceStore.js'
import {
  escalationDedupeKey,
  findAnyIssueByKey,
  findIssueByKey,
  getIssue as issueById,
  insertIssue,
  listIssuesForGrievance,
  listTaskEscalations,
  newIssueId,
  recordTaskEscalation,
  updateIssue,
} from './data/issueQueries.js'
import { getActiveLocalRule, getActiveVersion, getFields } from './data/policyStore.js'
import { requireDatabase } from './db.js'
import { DECISION_ACTIONS, deriveProposalState, OFFICER_ACTOR } from './policy/proposalState.js'
import { deriveReviewState } from './policy/reviewState.js'
import {
  departmentDurationStats,
  historyAvailable,
  knownTalukas,
  recurrenceCount,
  recurrenceEpisodeRows,
} from './data/riskStats.js'

// All SQL lives here. Routes and agents call these functions instead of
// writing queries themselves, which keeps the data access in one place.

// This module prepares statements at import time, so it needs a database that
// is ALREADY open and migrated. requireDatabase() turns "imported too early"
// into an actionable error naming the supported entry points, instead of a
// null dereference deep inside the first query.
const db = requireDatabase()

const FIELD_TO_COLUMN = {
  userId: 'user_id',
  title: 'title',
  description: 'description',
  citizen: 'citizen',
  email: 'email',
  phone: 'phone',
  category: 'category',
  department: 'department',
  location: 'location',
  status: 'status',
  priority: 'priority',
  channel: 'channel',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  slaHours: 'sla_hours',
  dueAt: 'due_at',
  sentiment: 'sentiment',
  aiSummary: 'ai_summary',
  aiConfidence: 'ai_confidence',
  assignedAgent: 'assigned_agent',
  assignedTo: 'assigned_to',
  tags: 'tags',
  // --- official dataset fields, added by the Phase 1 migration -------------
  // All seven are nullable. NULL means "not evaluated against the official
  // category master", which is the honest value for a legacy grievance.
  //
  // DELIBERATELY ABSENT: sensitive, identity_hiding and auto_resolution_allowed.
  // Those columns exist, but the Category Master is the source of truth for
  // them and a copy on the grievance row would go stale the moment a dataset
  // is reloaded. Read them through lookups.getPolicyFlags(categoryId) instead,
  // so there is exactly one source of policy truth.
  //
  // ALSO ABSENT: any mapping for a resolver MATCH confidence. ai_confidence
  // holds the AI's CLASSIFICATION confidence; the two are different quantities
  // and must not share a column.
  categoryId: 'category_id',
  subcategory: 'subcategory',
  departmentId: 'department_id',
  slaDays: 'sla_days',
  policyDecision: 'policy_decision',
  policyReason: 'policy_reason',
  broadLocationTaluka: 'broad_location_taluka',
  // WHICH POLICY SNAPSHOT LAST EVALUATED THIS CASE. Updatable on purpose,
  // unlike client_submission_id: a re-assessment under a newer version must be
  // able to record that it happened. NULL means no recorded version has ever
  // evaluated this grievance.
  appliedPolicyVersion: 'applied_policy_version',
  // --- schema version 7: routing metadata -----------------------------------
  routingMode: 'routing_mode',
  primaryIssueId: 'primary_issue_id',
}

/**
 * The INSERT contract for `grievances`, as one ordered list.
 *
 * Each entry is [column, readValue]. The column list and the placeholder list
 * are both generated from this array, so they cannot drift apart - the classic
 * failure when a hand-written VALUES (?, ?, ...) is extended by hand.
 *
 * The first 23 entries are the original columns in their original order, with
 * their original value expressions. The seven that follow are the official
 * dataset fields; each defaults to NULL, so a caller that passes none of them
 * writes exactly the row it writes today.
 */
const INSERT_FIELDS = [
  ['id', (data) => data.id],
  ['user_id', (data) => data.userId ?? null],
  ['title', (data) => data.title],
  ['description', (data) => data.description],
  ['citizen', (data) => data.citizen],
  ['email', (data) => data.email ?? null],
  ['phone', (data) => data.phone ?? null],
  ['category', (data) => data.category],
  ['department', (data) => data.department],
  ['location', (data) => data.location],
  ['status', (data) => data.status],
  ['priority', (data) => data.priority],
  ['channel', (data) => data.channel],
  ['created_at', (data) => data.createdAt],
  ['updated_at', (data) => data.updatedAt],
  ['sla_hours', (data) => data.slaHours],
  ['due_at', (data) => data.dueAt],
  ['sentiment', (data) => data.sentiment ?? null],
  ['ai_summary', (data) => data.aiSummary ?? null],
  ['ai_confidence', (data) => data.aiConfidence ?? null],
  ['assigned_agent', (data) => data.assignedAgent ?? null],
  ['assigned_to', (data) => data.assignedTo ?? null],
  ['tags', (data) => JSON.stringify(data.tags ?? [])],
  // --- official dataset fields --------------------------------------------
  ['category_id', (data) => data.categoryId ?? null],
  ['subcategory', (data) => data.subcategory ?? null],
  ['department_id', (data) => data.departmentId ?? null],
  ['sla_days', (data) => data.slaDays ?? null],
  ['policy_decision', (data) => data.policyDecision ?? null],
  ['policy_reason', (data) => data.policyReason ?? null],
  ['broad_location_taluka', (data) => data.broadLocationTaluka ?? null],
  // --- schema version 5 ----------------------------------------------------
  //
  // WRITE-ONCE, AND ENFORCED BY ABSENCE. `client_submission_id` is written
  // here and is deliberately NOT in FIELD_TO_COLUMN, so updateGrievance() has
  // no path to change it afterwards. A retry key that could be rewritten
  // would not be a retry key.
  ['client_submission_id', (data) => data.clientSubmissionId ?? null],
  ['applied_policy_version', (data) => data.appliedPolicyVersion ?? null],
  // --- schema version 6 ----------------------------------------------------
  //
  // WRITTEN AT CREATION SO AN ANSWER CAN NEVER BE LOST. The category is not
  // resolved until the assessment runs, so the answers cannot be VALIDATED
  // here - but they can be STORED here, verbatim, and they are. If the
  // assessment then fails, the citizen's answers are already safe on the row
  // rather than sitting in a request that is about to be discarded.
  //
  // Like client_submission_id, `answersJson` is deliberately NOT in
  // FIELD_TO_COLUMN: every later change goes through recordGrievanceAnswers(),
  // which appends a history row in the same transaction.
  ['answers_json', (data) => data.answersJson ?? null],
  // --- schema version 7 ------------------------------------------------------
  // SINGLE is the default for every legacy/single-category complaint.
  ['routing_mode', (data) => data.routingMode ?? 'SINGLE'],
  ['primary_issue_id', (data) => data.primaryIssueId ?? null],
]

const INSERT_SQL = `
  INSERT INTO grievances (${INSERT_FIELDS.map(([column]) => column).join(', ')})
  VALUES (${INSERT_FIELDS.map(() => '?').join(', ')})
`

function mapRow(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id ?? null,
    title: row.title,
    description: row.description,
    citizen: row.citizen,
    email: row.email,
    phone: row.phone,
    category: row.category,
    department: row.department,
    location: row.location,
    status: row.status,
    priority: row.priority,
    channel: row.channel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    slaHours: row.sla_hours,
    dueAt: row.due_at,
    sentiment: row.sentiment,
    aiSummary: row.ai_summary,
    aiConfidence: row.ai_confidence,
    assignedAgent: row.assigned_agent,
    assignedTo: row.assigned_to,
    tags: JSON.parse(row.tags || '[]'),
    // --- official policy fields, admin-facing -------------------------------
    // Written by the assessment pipeline; NULL until it has run against
    // trusted lookups. Exposed so the officer view can show the policy-gate
    // reason the problem statement asks for. Never surfaced to citizens: the
    // citizen projection in citizen.js picks its own fields.
    categoryId: row.category_id,
    slaDays: row.sla_days,
    policyDecision: row.policy_decision,
    policyReason: row.policy_reason,
    // DELIBERATELY NOT PROJECTED HERE: broad_location_taluka.
    //
    // Three suites pin this key set, and escalationProjection.test.js states
    // the rule in as many words - "broadLocationTaluka must stay out of the
    // API shape". The official place a complaint came from is a locational
    // detail about a citizen, and widening the admin projection to carry it
    // would push it into every reader of a grievance at once.
    //
    // The effective-policy engine reads it through getGrievanceTaluka()
    // instead, which is scoped to the one caller that needs it - the same
    // approach getGrievanceCategoryId and getGrievanceDepartmentId already
    // take for their single-field reads.
    timeline: [],
    // escalated / escalatedAt are derived in attachTimeline, which is the only
    // place where both the row and its timeline are available.
  }
}

const selectOne = db.prepare('SELECT * FROM grievances WHERE id = ?')
const selectTimeline = db.prepare(
  'SELECT at, actor, action, note, type FROM timeline_events WHERE grievance_id = ? ORDER BY at ASC, id ASC',
)
const insertTimeline = db.prepare(`
  INSERT INTO timeline_events (grievance_id, at, actor, action, note, type)
  VALUES (?, ?, ?, ?, ?, ?)
`)

/**
 * Attach the timeline and derive the escalation indicator.
 *
 * WHY DERIVED. Escalation used to be represented by overwriting `status` with
 * 'escalated', which destroyed the real open/in-progress state and made a case
 * unable to escalate again. The sweep no longer does that, so the signal has
 * to come from somewhere else - and three different things can escalate a
 * case, each leaving a different trace:
 *
 *   new automatic escalation  status unchanged + an 'Escalation Agent' event
 *   legacy automatic (pre-9E) status 'escalated' + an 'Escalation Agent' event
 *   manual officer action     status 'escalated' + an 'Officer' event
 *
 * The flag is the union, so every one of them is visible. `status` is read
 * here and never written.
 *
 * `escalatedAt` comes only from a real 'Escalation Agent' event. A case that
 * an officer escalated by hand has no such event, so the timestamp stays null
 * rather than being guessed from the status change.
 *
 * `timeline` may be supplied by a caller that has already loaded it in bulk
 * (see listReviewQueue). The default keeps every existing caller unchanged and
 * means the escalation rule still lives in exactly one place rather than being
 * re-implemented by whoever happens to have the events to hand.
 */
function attachTimeline(grievance, timeline = null) {
  if (!grievance) return null
  grievance.timeline = timeline ?? selectTimeline.all(grievance.id)

  // selectTimeline orders by (at ASC, id ASC), so the last match is the latest.
  const escalations = grievance.timeline.filter(
    (event) => event.actor === AGENT_NAMES.escalation,
  )
  grievance.escalated = grievance.status === 'escalated' || escalations.length > 0
  grievance.escalatedAt = escalations.length > 0 ? escalations[escalations.length - 1].at : null

  return grievance
}

export function listGrievances(filters = {}) {
  const clauses = []
  const params = []
  const { status, priority, category, q, userId, departmentId, limit, offset } = filters

  // 'escalated' is a DERIVED indicator, not a column value.
  //
  // Automatic escalation preserves the grievance's real status (decision D3),
  // so an escalated case still reads 'open' or 'in-progress' in the status
  // column. A SQL `status = 'escalated'` test therefore returned only legacy
  // and manually escalated rows and silently missed every automatically
  // escalated one - the same blind spot the dashboards had before Step 12A.
  //
  // The filter is applied AFTER attachTimeline instead, because that is the
  // single place the escalation rule lives. Re-expressing it as a SQL EXISTS
  // subquery would create a second copy that could drift from the first.
  //
  // Every other status keeps its original SQL path untouched.
  const filterByDerivedEscalation = status === 'escalated'

  if (userId) {
    clauses.push('user_id = ?')
    params.push(userId)
  }
  // DEPARTMENT SCOPE, APPLIED IN SQL exactly as ownership is.
  //
  // `department_id = ?` EXCLUDES NULL, and that is the intended behaviour, not
  // an oversight: a grievance with no department was never routed to one, so it
  // belongs to no department's queue. Fail closed. Legacy rows predating the
  // official datasets are NULL (data/migrations.js:158) and stay invisible here.
  //
  // The caller passes the id from the authenticated session. Nothing in this
  // function reads a request, so a forged parameter cannot reach it.
  if (departmentId) {
    clauses.push('department_id = ?')
    params.push(departmentId)
  }
  if (status && !filterByDerivedEscalation) {
    clauses.push('status = ?')
    params.push(status)
  }
  if (priority) {
    clauses.push('priority = ?')
    params.push(priority)
  }
  if (category) {
    clauses.push('category = ?')
    params.push(category)
  }
  if (q) {
    clauses.push(
      '(LOWER(title) LIKE ? OR LOWER(citizen) LIKE ? OR LOWER(id) LIKE ? OR LOWER(location) LIKE ?)',
    )
    const term = `%${String(q).toLowerCase()}%`
    params.push(term, term, term, term)
  }

  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''

  // PAGINATION IS OPTIONAL, AND OFF UNLESS ASKED FOR. Every existing caller -
  // the admin list and the citizen's own list - passes neither, so their SQL is
  // byte-identical to what it was.
  //
  // IT CANNOT BE APPLIED IN SQL WHEN THE ESCALATION FILTER IS IN PLAY. That
  // filter runs in JavaScript, after attachTimeline, because escalation is
  // derived rather than stored. A SQL LIMIT would therefore count rows that the
  // filter is about to discard and hand back a page short of its own size - or
  // empty, while later pages still had matches. So the slice happens after the
  // filter instead, on the filtered array, and the two orderings agree because
  // both preserve created_at DESC.
  const paginate = Number.isInteger(limit) && limit >= 0
  const from = Number.isInteger(offset) && offset > 0 ? offset : 0
  const sqlPaging = paginate && !filterByDerivedEscalation ? ` LIMIT ? OFFSET ?` : ''
  const sqlParams = sqlPaging ? [...params, limit, from] : params

  const rows = db
    .prepare(`SELECT * FROM grievances${where} ORDER BY created_at DESC${sqlPaging}`)
    .all(...sqlParams)
  const grievances = rows.map((row) => attachTimeline(mapRow(row)))

  // Ownership and every other filter have already been applied in SQL, so this
  // narrows that result and can never widen it: a citizen still sees only
  // their own rows. Array order is preserved, so created_at DESC still holds.
  if (!filterByDerivedEscalation) return grievances

  const escalated = grievances.filter((grievance) => grievance.escalated === true)
  return paginate ? escalated.slice(from, from + limit) : escalated
}

/**
 * How many grievances a filter matches, ignoring pagination.
 *
 * Exists so a paginated caller can report a total without reading every page.
 * It reuses listGrievances rather than re-expressing the WHERE clause, because
 * a second copy of the ownership and department rules could drift from the
 * first - and the escalation filter is not expressible in SQL at all.
 */
export function countGrievancesMatching(filters = {}) {
  const { limit: _limit, offset: _offset, ...rest } = filters
  return listGrievances(rest).length
}

export function getGrievance(id) {
  return attachTimeline(mapRow(selectOne.get(id)))
}

export function countGrievances() {
  return db.prepare('SELECT COUNT(*) AS count FROM grievances').get().count
}

/**
 * Resolved cases an officer actually approved a drafted resolution for.
 *
 * COUNTED FROM THE DECISION, NOT FROM AN ATTRIBUTION FIELD. The analytics
 * summary used to count `assignedAgent === 'Resolution Agent'` and label the
 * result "each one approved by an officer". `assignedAgent` records which
 * agent a case was routed to; it is set at intake and says nothing about
 * whether a person ever approved anything. On a database where no officer had
 * approved a single draft, the admin dashboard still reported three.
 *
 * The approval is a timeline event written by routes/proposals.js with the
 * actor and action literals that policy/proposalState.js keys on, so counting
 * those events counts approvals that genuinely happened. DISTINCT, because a
 * case has one approval but may carry several timeline rows.
 *
 * Restricted to cases that are currently resolved, so the number answers the
 * question the tile asks - how many cases were CLOSED this way.
 */
export function countOfficerApprovedResolutions() {
  return db
    .prepare(
      `SELECT COUNT(DISTINCT t.grievance_id) AS count
         FROM timeline_events t
         JOIN grievances g ON g.id = t.grievance_id
        WHERE t.actor = ? AND t.action = ? AND g.status = 'resolved'`,
    )
    .get(OFFICER_ACTOR, DECISION_ACTIONS.APPROVED).count
}

export function nextSequence() {
  const grievanceRow = db
    .prepare('SELECT MAX(CAST(substr(id, 10) AS INTEGER)) AS max FROM grievances')
    .get()
  let maxSeq = Number(grievanceRow?.max ?? 1048)

  // Also check the append-only audit_log so deleting the highest-numbered
  // complaint never causes a new complaint to reuse an old ticket ID.
  if (tableExists('audit_log')) {
    const auditRow = db
      .prepare('SELECT MAX(CAST(substr(grievance_id, 10) AS INTEGER)) AS max FROM audit_log')
      .get()
    maxSeq = Math.max(maxSeq, Number(auditRow?.max ?? 0))
  }

  return maxSeq + 1
}

export function createGrievance(data) {
  db.exec('BEGIN')
  try {
    db.prepare(INSERT_SQL).run(...INSERT_FIELDS.map(([, readValue]) => readValue(data)))

    for (const event of data.timeline ?? []) {
      insertTimeline.run(data.id, event.at, event.actor, event.action, event.note ?? null, event.type)
    }

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getGrievance(data.id)
}

export function updateGrievance(id, fields) {
  // Object.hasOwn, not truthiness. A plain `FIELD_TO_COLUMN[key]` test also
  // reaches INHERITED members of Object.prototype, so a field named
  // 'constructor' or 'toString' passed the filter and then had its function
  // stringified straight into the SQL - producing a syntax error rather than a
  // rejected key. An own-property check is the only thing that makes the
  // allowlist an actual allowlist.
  const keys = Object.keys(fields).filter((key) => Object.hasOwn(FIELD_TO_COLUMN, key))
  if (keys.length === 0) return getGrievance(id)

  const assignments = keys.map((key) => `${FIELD_TO_COLUMN[key]} = ?`).join(', ')
  const values = keys.map((key) => (key === 'tags' ? JSON.stringify(fields.tags ?? []) : fields[key]))
  db.prepare(`UPDATE grievances SET ${assignments} WHERE id = ?`).run(...values, id)
  return getGrievance(id)
}

function tableExists(name) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name)
  return Boolean(row)
}

/**
 * Permanently delete a grievance and its dependent rows inside a transaction.
 * Used when a citizen deletes their own still-open complaint submitted by mistake.
 * Returns true if the grievance existed and was removed, false otherwise.
 */
export function deleteGrievance(id) {
  if (!id) return false
  const existing = db.prepare('SELECT id FROM grievances WHERE id = ?').get(id)
  if (!existing) return false

  db.exec('BEGIN IMMEDIATE')
  try {
    // CHILD-FIRST, IN FOREIGN-KEY ORDER. Every table that references a row we
    // are deleting is cleared inside this one transaction, so a grievance with
    // tasks, issues, evidence or escalation history can be deleted without
    // leaving orphans or hitting an FK failure. Any failure rolls all of it
    // back, including the parent delete.
    if (tableExists('duplicate_decisions') && tableExists('duplicate_suggestions')) {
      db.prepare(
        `DELETE FROM duplicate_decisions
         WHERE suggestion_id IN (
           SELECT id FROM duplicate_suggestions WHERE grievance_id = ? OR candidate_id = ?
         )`,
      ).run(id, id)
    }
    if (tableExists('duplicate_suggestions')) {
      db.prepare('DELETE FROM duplicate_suggestions WHERE grievance_id = ? OR candidate_id = ?').run(
        id,
        id,
      )
    }
    // Task-level escalation history must go before its task.
    if (tableExists('grievance_task_escalations')) {
      db.prepare('DELETE FROM grievance_task_escalations WHERE grievance_id = ?').run(id)
    }
    if (tableExists('grievance_task_events')) {
      db.prepare(
        `DELETE FROM grievance_task_events
         WHERE task_id IN (SELECT id FROM grievance_tasks WHERE grievance_id = ?)`,
      ).run(id)
    }
    // Evidence verifications reference both tasks and evidence.
    if (tableExists('evidence_verifications')) {
      db.prepare('DELETE FROM evidence_verifications WHERE grievance_id = ?').run(id)
    }
    if (tableExists('grievance_evidence')) {
      db.prepare('DELETE FROM grievance_evidence WHERE grievance_id = ?').run(id)
    }
    // Tasks reference their parent and their issue; delete all tasks for this
    // grievance in one statement so depends_on_task_id has no dangling target.
    if (tableExists('grievance_tasks')) {
      db.prepare('DELETE FROM grievance_tasks WHERE grievance_id = ?').run(id)
    }
    // Issues come after tasks because grievance_tasks.issue_id references them.
    if (tableExists('grievance_issues')) {
      db.prepare('DELETE FROM grievance_issues WHERE grievance_id = ?').run(id)
    }
    if (tableExists('grievance_answer_events')) {
      db.prepare('DELETE FROM grievance_answer_events WHERE grievance_id = ?').run(id)
    }
    if (tableExists('notifications')) {
      db.prepare('DELETE FROM notifications WHERE grievance_id = ?').run(id)
    }
    if (tableExists('timeline_events')) {
      db.prepare('DELETE FROM timeline_events WHERE grievance_id = ?').run(id)
    }
    const result = db.prepare('DELETE FROM grievances WHERE id = ?').run(id)
    db.exec('COMMIT')
    return result.changes > 0
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function addTimelineEvent(grievanceId, event) {
  insertTimeline.run(
    grievanceId,
    event.at,
    event.actor,
    event.action,
    event.note ?? null,
    event.type,
  )
  return getGrievance(grievanceId)
}

// ---------------------------------------------------------------------------
// ISSUE-LEVEL ROUTING STORAGE (schema version 7).
//
// Issues are the durable source of truth for multi-category/multi-department
// complaints. The parent grievance keeps its original id, primary category and
// department for backward compatibility; routing_mode and primary_issue_id
// describe how its issues were resolved.
// ---------------------------------------------------------------------------

export function getGrievanceRouting(grievanceId) {
  const row = db
    .prepare('SELECT routing_mode, primary_issue_id FROM grievances WHERE id = ?')
    .get(grievanceId)
  if (!row) return null
  return {
    routingMode: row.routing_mode ?? 'SINGLE',
    primaryIssueId: row.primary_issue_id ?? null,
  }
}

export function listIssues(grievanceId) {
  return listIssuesForGrievance(db, grievanceId)
}

export function getIssue(id) {
  return issueById(db, id)
}

export function findIssue(grievanceId, issueKey) {
  return findIssueByKey(db, grievanceId, issueKey)
}

/**
 * Create one issue idempotently for a grievance. Returns the existing issue
 * when the same issue_key is already on file, or null when the grievance does
 * not exist.
 *
 * A REJECTED ISSUE IS RETURNED, NOT REPLACED. The dedupe index deliberately
 * excludes rejected rows, so the database would happily accept a second row
 * with the same key - and a re-run of the planner would then undo an officer's
 * decision to set that part of the complaint aside, silently and with no
 * record that it had happened. Reversing an authorised human decision takes
 * another authorised human decision, so this declines and hands back what is
 * already there.
 */
export function createIssue(issue) {
  const exists = db.prepare('SELECT id FROM grievances WHERE id = ?').get(issue.grievanceId)
  if (!exists) return null
  const existing = findAnyIssueByKey(db, issue.grievanceId, issue.issueKey)
  if (existing) return existing
  const created = { id: newIssueId(), ...issue }
  insertIssue(db, created)
  return issueById(db, created.id)
}

export function setIssue(id, fields) {
  return updateIssue(db, id, fields)
}

/**
 * Write one complaint's whole routing plan, or none of it.
 *
 * WHY THIS EXISTS RATHER THAN A LOOP IN THE CALLER. The plan is several
 * writes across three tables - the issues, the parent's routing columns, the
 * department tasks with their CREATED events, and one timeline note. Done one
 * call at a time, a failure part-way through leaves issues on file with the
 * parent still marked SINGLE and no tasks: a complaint that IS split but does
 * not say so, which nothing afterwards re-reads or repairs. Intake has already
 * succeeded by then, so the citizen is told nothing is wrong.
 *
 * One transaction makes the plan all-or-nothing. On failure the caller reports
 * it and the complaint keeps the single-issue behaviour it had before, which
 * is a state the rest of the system already understands.
 *
 * THE PRIMITIVES ARE THE INJECTED-HANDLE ONES ON PURPOSE. createIssue() and
 * createTask() open transactions of their own, and SQLite has no nested
 * BEGIN - calling them here would throw. insertIssue/insertTask/
 * appendTaskEvent/insertTimeline write without opening anything.
 *
 * IDEMPOTENT. An issue_key already on file is reused rather than inserted
 * (including one an officer rejected), and a task is written only for an issue
 * that has none, so a second run over the same complaint writes nothing.
 *
 * @param {string} grievanceId
 * @param {object} plan
 * @param {Array}  plan.issues    issue records to store, in order
 * @param {string} plan.routingMode
 * @param {string} plan.primaryIssueKey  which stored issue is the parent's primary
 * @param {Array}  plan.tasks     {issueKey, departmentId, title, status, required, dueAt}
 * @param {object|null} plan.timelineEvent written only when tasks or issues were added
 * @param {string} at
 * @returns {{ok: boolean, issues: Array, tasks: Array, added: boolean}}
 */
export function saveIssuePlan(grievanceId, plan, at) {
  const exists = db.prepare('SELECT id FROM grievances WHERE id = ?').get(grievanceId)
  if (!exists) return { ok: false, issues: [], tasks: [], added: false }

  db.exec('BEGIN IMMEDIATE')
  try {
    const storedIssues = []
    let added = false
    for (const issue of plan.issues ?? []) {
      const existing = findAnyIssueByKey(db, grievanceId, issue.issueKey)
      if (existing) {
        storedIssues.push(existing)
        continue
      }
      const created = { ...issue, id: newIssueId(), grievanceId, createdAt: at }
      insertIssue(db, created)
      storedIssues.push(issueById(db, created.id))
      added = true
    }

    const primary =
      storedIssues.find((issue) => issue.issueKey === plan.primaryIssueKey) ?? null
    // updateGrievance opens no transaction of its own, so it composes here.
    updateGrievance(grievanceId, {
      routingMode: plan.routingMode,
      primaryIssueId: primary?.id ?? null,
    })

    // Only an issue that has no task yet gets one, so a repeat run adds none.
    const alreadyLinked = new Set(
      listTasksForGrievance(db, grievanceId)
        .map((task) => task.issueId)
        .filter(Boolean),
    )
    const storedTasks = []
    for (const proposal of plan.tasks ?? []) {
      const issue = storedIssues.find((row) => row.issueKey === proposal.issueKey)
      // A REJECTED issue never gets work created for it, however the plan was
      // built: the officer who set it aside decided there is nothing to do.
      if (!issue || issue.reviewState === 'REJECTED' || alreadyLinked.has(issue.id)) continue
      const task = {
        id: newTaskId(),
        grievanceId,
        departmentId: proposal.departmentId,
        title: proposal.title,
        status: proposal.status,
        required: proposal.required,
        dueAt: proposal.dueAt,
        issueId: issue.id,
        createdAt: at,
      }
      insertTask(db, task)
      appendTaskEvent(db, {
        taskId: task.id,
        at,
        event: 'CREATED',
        fromDepartmentId: null,
        toDepartmentId: task.departmentId,
        actorUserId: null,
        note: proposal.note ?? null,
      })
      storedTasks.push(taskById(db, task.id))
      added = true
    }

    if (added && plan.timelineEvent) {
      insertTimeline.run(
        grievanceId,
        at,
        plan.timelineEvent.actor,
        plan.timelineEvent.action,
        plan.timelineEvent.note ?? null,
        plan.timelineEvent.type,
      )
    }

    db.exec('COMMIT')
    return { ok: true, issues: storedIssues, tasks: storedTasks, added }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function setGrievanceRouting(grievanceId, { routingMode, primaryIssueId }) {
  return updateGrievance(grievanceId, { routingMode, primaryIssueId })
}

/** Append one task-escalation record; false when dedupeKey already exists. */
export function addTaskEscalation(record) {
  const dedupeKey = record.dedupeKey ?? escalationDedupeKey(record)
  return recordTaskEscalation(db, { ...record, dedupeKey })
}

export function getTaskEscalations(taskId, limit) {
  return listTaskEscalations(db, taskId, limit)
}

/**
 * Apply one task-level escalation atomically: advance the task's own ladder
 * window and append its history row. Never touches original due_at, nor the
 * parent grievance's assigned_to, due_at or status.
 */
export function applyTaskEscalation(taskId, decision, { at, note }) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const task = taskById(db, taskId)
    if (!task) {
      db.exec('ROLLBACK')
      return { ok: false, reason: 'TASK_NOT_FOUND' }
    }
    const moved = advanceTaskOwner(db, taskId, {
      fromLevel: decision.from,
      toLevel: decision.to,
      ownerDueAt: decision.dueAt ?? null,
      // The task's own `updated_at`, like every other write that changes a
      // task row. `due_at` - the deadline the work was given - is untouched.
      at,
    })
    if (!moved) {
      db.exec('ROLLBACK')
      return { ok: false, reason: 'LEVEL_CHANGED', task }
    }
    const added = recordTaskEscalation(db, {
      taskId,
      grievanceId: task.grievanceId,
      fromLevel: decision.from,
      toLevel: decision.to,
      trigger: decision.trigger,
      dueAt: decision.dueAt ?? null,
      note: note ?? decision.note,
      actor: 'AI_SYSTEM',
      dedupeKey: escalationDedupeKey({
        taskId,
        fromLevel: decision.from,
        toLevel: decision.to,
        trigger: decision.trigger,
      }),
      createdAt: at,
    })
    if (!added) {
      db.exec('ROLLBACK')
      return { ok: false, reason: 'ALREADY_RECORDED', task }
    }
    db.exec('COMMIT')
    return { ok: true, task: taskById(db, taskId) }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Append one validated AI audit record.
 *
 * Thin binding of data/auditLog.js to the application database. Validation and
 * the 0-100 to 0-1 confidence conversion live there; this only supplies the
 * handle. Throws AuditValidationError or AuditPersistenceError on failure, so
 * a caller is never told an action was recorded when it was not.
 */
export function appendAudit(context, refs = {}) {
  return appendAuditRecord(db, context, refs)
}

/** Audit history for one grievance, oldest first. Read-only. */
export function getAuditRecords(grievanceId, limit = 100) {
  return listAuditRecords(db, grievanceId, limit)
}

/**
 * Duplicate suggestions touching one grievance, oldest first. Read-only.
 *
 * Returns rows where the grievance is on EITHER side of the pair: an officer
 * looking at the earlier complaint should see that a later one was flagged
 * against it, not only the other way round.
 *
 * A suggestion is an observation, never a confirmed relationship. Nothing in
 * this path can link, merge or change either case.
 */
export function getDuplicateSuggestions(grievanceId, limit = 100) {
  return listDuplicateSuggestions(db, grievanceId, limit)
}

/**
 * One suggestion together with BOTH grievances' stored department ids.
 *
 * THE TRUST BOUNDARY FOR DEPARTMENT AUTHORIZATION. Every value here is read
 * from the database by primary key. Nothing comes from a request body, so a
 * caller cannot nominate the department it would like to be checked against.
 *
 * `departmentIds` is the pair to be matched; either entry may be null when a
 * grievance was never assessed, and the guard refuses on null rather than
 * guessing (decision D-6).
 *
 * @returns {object|null} null when the suggestion does not exist
 */
export function getDuplicateSuggestionContext(suggestionId) {
  if (!Number.isInteger(suggestionId) || suggestionId <= 0) return null

  const row = db
    .prepare('SELECT * FROM duplicate_suggestions WHERE id = ?')
    .get(suggestionId)
  if (!row) return null

  const readDepartment = (id) =>
    db.prepare('SELECT department_id FROM grievances WHERE id = ?').get(id)?.department_id ?? null

  const grievanceDepartmentId = readDepartment(row.grievance_id)
  const candidateDepartmentId = readDepartment(row.candidate_id)

  return Object.freeze({
    suggestionId: row.id,
    grievanceId: row.grievance_id,
    candidateId: row.candidate_id,
    categoryId: row.category_id,
    grievanceDepartmentId,
    candidateDepartmentId,
    departmentIds: Object.freeze([grievanceDepartmentId, candidateDepartmentId]),
    // True only when both sides resolve to the SAME non-null department.
    actionable:
      typeof grievanceDepartmentId === 'string' &&
      grievanceDepartmentId.trim() !== '' &&
      grievanceDepartmentId === candidateDepartmentId,
  })
}

/**
 * The stored department of one grievance, or null.
 *
 * A DIRECT, TRUSTED READ. The general grievance projection (`mapRow`) exposes
 * `categoryId` but deliberately not `departmentId`, so authorization must not
 * be built on it - reading an absent field would make every check silently
 * fail closed in a way that looks like a permission problem. Widening that
 * shared projection to suit one guard would change every existing read, so the
 * guard gets its own narrow query instead.
 */
// ---------------------------------------------------------------------------
// Citizen-attached evidence.
//
// Thin bindings of data/evidenceStore.js to the application database. All the
// SQL, the ordering and the withdrawn-row rule live there so the same
// behaviour can be exercised against a disposable database; these only supply
// the handle, exactly as the audit-log and duplicate bindings above do.
//
// NONE OF THESE APPLIES AUTHORIZATION. Each returns rows for a complaint id
// the CALLER has already established the asker may read - ownership for a
// citizen, department for an officer - and the routes do that against the
// session before calling in here.
// ---------------------------------------------------------------------------

/**
 * Record one stored file. Every value comes from the server, never a request.
 *
 * Returns null when the complaint was already at `maxPerComplaint`, which the
 * INSERT itself enforces so two concurrent uploads cannot both take the last
 * slot. The caller removes the file it had written.
 */
export function recordEvidence(record, options) {
  return insertEvidence(db, record, options)
}

/** One evidence row by id, or null. The caller must still check who may see it. */
export function getEvidence(evidenceId) {
  return getEvidenceById(db, evidenceId)
}

/** Everything attached to one complaint. Withdrawn rows are excluded. */
export function listEvidence(grievanceId, options = {}) {
  return listEvidenceForGrievance(db, grievanceId, options)
}

/** How many usable files a complaint already carries. Backs the per-case cap. */
export function countEvidence(grievanceId) {
  return countEvidenceForGrievance(db, grievanceId)
}

/**
 * How many stored files anywhere already carry these exact bytes.
 *
 * Used at upload time to notice that a photograph is being re-used. It returns
 * a COUNT and nothing else, so noticing a duplicate can never become a way to
 * read another complaint's evidence.
 */
export function countEvidenceWithHash(sha256) {
  return countEvidenceByHash(db, sha256)
}

/** Withdraw one row. A status change: no row and no file is deleted. */
export function withdrawEvidenceRecord(evidenceId, withdrawnAt) {
  return withdrawEvidence(db, evidenceId, withdrawnAt)
}

export function getGrievanceDepartmentId(grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return null
  const row = db.prepare('SELECT department_id FROM grievances WHERE id = ?').get(grievanceId)
  return row?.department_id ?? null
}

/**
 * The official category a grievance was assessed as, or null.
 *
 * ITS OWN NARROW QUERY, for the same reason getGrievanceDepartmentId has one:
 * a guard must read the value it is about to decide on directly from the
 * database, by primary key, rather than from a shared projection that a future
 * change could reshape. mapRow does expose `categoryId`, but building an
 * authorization decision on a projection shared by every read is how a check
 * ends up silently depending on a field somebody else owns.
 *
 * NULL MEANS "NEVER ASSESSED", and a caller deciding whether sensitive
 * material may be shown must treat that as a refusal, not as "not sensitive".
 */
export function getGrievanceCategoryId(grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return null
  const row = db.prepare('SELECT category_id FROM grievances WHERE id = ?').get(grievanceId)
  return row?.category_id ?? null
}

/**
 * The OFFICIAL taluka a grievance was recognised as coming from, or null.
 *
 * ITS OWN NARROW QUERY, and deliberately NOT a field on mapRow. The admin
 * projection's key set is pinned by three suites, one of which states the rule
 * outright - "broadLocationTaluka must stay out of the API shape" - because the
 * place a citizen complained from is a locational detail that has no business
 * travelling with every grievance read in the system.
 *
 * The effective-policy engine needs it to find the (category_id, taluka) local
 * rule of the active policy version, and that is the only caller.
 *
 * NULL MEANS "NO OFFICIAL PLACE WAS ESTABLISHED" - the citizen's text named
 * none, named two, or predates taluka resolution. A caller must read that as
 * "no local rule can apply", never as a licence to guess one.
 */
/**
 * The grievance this citizen already filed under this submission key, or null.
 *
 * THE READ BEHIND IDEMPOTENT SUBMISSION (HackFusion extension 05): "A retry
 * must produce only one grievance and one reference number."
 *
 * SCOPED TO ONE USER, ALWAYS. The key is generated by a client, so two
 * citizens may independently produce the same string; it identifies a
 * submission only in combination with the account that sent it. A caller
 * without a user id gets null and must create normally - which is why
 * routes/grievances.js refuses the field entirely on the admin path rather
 * than relying on this lookup to deduplicate it.
 *
 * Returns the FULL grievance, so a replayed request can answer with exactly
 * what the first one did.
 */
export function findGrievanceByClientSubmissionId(userId, clientSubmissionId) {
  if (typeof userId !== 'string' || userId === '') return null
  if (typeof clientSubmissionId !== 'string' || clientSubmissionId.trim() === '') return null
  const row = db
    .prepare(
      'SELECT id FROM grievances WHERE user_id = ? AND client_submission_id = ?',
    )
    .get(userId, clientSubmissionId.trim())
  return row ? getGrievance(row.id) : null
}

export function getGrievanceTaluka(grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return null
  const row = db
    .prepare('SELECT broad_location_taluka FROM grievances WHERE id = ?')
    .get(grievanceId)
  return row?.broad_location_taluka ?? null
}

// ---------------------------------------------------------------------------
// Linked department tasks (schema version 5, HackFusion extension 03)
//
// THE RULES LIVE IN policy/taskGraph.js; this is the part that touches rows.
// Every operation that changes a task writes its history row in the SAME
// transaction, so "keep the transfer history" is a property of the storage
// rather than a habit of the callers.
// ---------------------------------------------------------------------------

/** A task identifier this application generated. Matches the GLOB 'TSK-*'. */
export function newTaskId() {
  return `TSK-${crypto.randomBytes(12).toString('hex')}`
}

export function getTask(id) {
  return taskById(db, id)
}

export function listTasks(grievanceId) {
  return listTasksForGrievance(db, grievanceId)
}

export function listDepartmentTasks(departmentId, options) {
  return listTasksForDepartment(db, departmentId, options)
}

/**
 * Every task the task-level escalation sweep could still have to act on.
 *
 * Read-only, and narrow on purpose: a terminal task, a task with no department
 * and a task with no deadline of any kind can never escalate, so none of them
 * is loaded.
 */
export function listEscalatableTasks(options) {
  return escalatableTasks(db, options)
}

export function getTaskEvents(taskId, limit) {
  return listTaskEvents(db, taskId, limit)
}

export function getGrievanceTaskEvents(grievanceId, limit) {
  return listTaskEventsForGrievance(db, grievanceId, limit)
}

/**
 * Create one linked task, with its CREATED event, atomically.
 *
 * The caller has already decided the status (blocked when it waits on
 * something, ready when it does not) and has already refused a cycle. This
 * writes what it is given and records that it happened.
 */
export function createTask(task, { actorUserId, note = null }) {
  db.exec('BEGIN')
  try {
    const created = insertTask(db, task)
    appendTaskEvent(db, {
      taskId: task.id,
      at: task.createdAt,
      event: 'CREATED',
      fromDepartmentId: null,
      toDepartmentId: task.departmentId,
      actorUserId,
      note,
    })
    db.exec('COMMIT')
    return created
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Claim a task for one officer.
 *
 * THE RACE IS DECIDED BY THE DATABASE, not by a read followed by a write. Two
 * officers pressing Claim together both reach this line; the conditional
 * UPDATE inside claimTask lets exactly one of them change a row, and the other
 * is told plainly that it is already taken.
 *
 * @returns {{ok: true, task}|{ok: false, reason: 'ALREADY_CLAIMED'|'NOT_READY', task}}
 */
export function claimTaskFor(taskId, ownerUserId, at) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const won = claimTask(db, taskId, ownerUserId, at)
    if (!won) {
      db.exec('ROLLBACK')
      const current = taskById(db, taskId)
      return {
        ok: false,
        reason: current?.ownerUserId ? 'ALREADY_CLAIMED' : 'NOT_READY',
        task: current,
      }
    }
    appendTaskEvent(db, {
      taskId,
      at,
      event: 'CLAIMED',
      fromDepartmentId: null,
      toDepartmentId: null,
      actorUserId: ownerUserId,
      note: null,
    })
    db.exec('COMMIT')
    return { ok: true, task: taskById(db, taskId) }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Apply a status transition, record it, and release anything it unblocks.
 *
 * ALL THREE IN ONE TRANSACTION. A completion that released a dependant but
 * failed to record the event - or released nothing because the process died
 * between statements - would leave a case that can never finish and no trace
 * of why.
 *
 * @param {string[]} releaseIds ids to move blocked -> ready, decided by the caller
 */
export function applyTaskStatus(taskId, { from, to, at, actorUserId, note = null, releaseIds = [] }) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const moved = setTaskStatus(db, taskId, { from, to, at })
    if (!moved) {
      db.exec('ROLLBACK')
      return { ok: false, reason: 'STATE_CHANGED', task: taskById(db, taskId) }
    }

    const eventName =
      to === 'done' ? 'COMPLETED' : to === 'cancelled' ? 'CANCELLED' : 'PROGRESSED'
    appendTaskEvent(db, {
      taskId,
      at,
      event: eventName,
      fromDepartmentId: null,
      toDepartmentId: null,
      actorUserId,
      note,
    })

    const released = []
    for (const id of releaseIds) {
      if (markReady(db, id, at)) {
        released.push(id)
        // The released task's OWN history records why it may now start. An
        // officer opening it sees the reason without cross-referencing.
        appendTaskEvent(db, {
          taskId: id,
          at,
          event: 'PROGRESSED',
          fromDepartmentId: null,
          toDepartmentId: null,
          actorUserId: null, // the system, not a person
          note: `Unblocked: prerequisite ${taskId} completed.`,
        })
      }
    }

    db.exec('COMMIT')
    return { ok: true, task: taskById(db, taskId), released }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Hand a task to another department, with the reason, atomically. */
export function transferTaskTo(taskId, { fromDepartmentId, toDepartmentId, at, actorUserId, note }) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const moved = transferTask(db, taskId, { toDepartmentId, at })
    if (!moved) {
      db.exec('ROLLBACK')
      return { ok: false, reason: 'NOT_TRANSFERABLE', task: taskById(db, taskId) }
    }
    appendTaskEvent(db, {
      taskId,
      at,
      event: 'TRANSFERRED',
      fromDepartmentId,
      toDepartmentId,
      actorUserId,
      note,
    })
    db.exec('COMMIT')
    return { ok: true, task: taskById(db, taskId) }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Record that a hand-off loop was stopped and a senior officer alerted.
 *
 * ITS OWN EVENT TYPE, because "who took responsibility when the loop stopped"
 * is a question the brief asks by name and a status column cannot answer.
 */
export function recordLoopStopped(taskId, { at, actorUserId, note }) {
  db.exec('BEGIN')
  try {
    appendTaskEvent(db, {
      taskId,
      at,
      event: 'LOOP_STOPPED',
      fromDepartmentId: null,
      toDepartmentId: null,
      actorUserId,
      note,
    })
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// ---------------------------------------------------------------------------
// Evidence verification findings (schema version 5, HackFusion extension 04)
//
// The SIGNALS live in policy/evidenceSignals.js, which is pure; this is the
// part that touches rows. A finding is appended and never rewritten - a
// re-check writes a new row, so what the system concluded and when is
// preserved.
// ---------------------------------------------------------------------------

/** A verification identifier this application generated. Matches GLOB 'VER-*'. */
export function newVerificationId() {
  return `VER-${crypto.randomBytes(12).toString('hex')}`
}

export function createVerification(record) {
  return insertVerification(db, record)
}

export function getVerificationById(id) {
  return getVerification(db, id)
}

export function listVerificationsFor(grievanceId, limit) {
  return listVerifications(db, grievanceId, limit)
}

/**
 * Record a human's review of a finding.
 *
 * @returns {{ok: true, verification}|{ok: false, reason: 'ALREADY_REVIEWED', verification}}
 */
export function reviewVerification(id, { reviewedBy, reviewedAt }) {
  const won = recordReview(db, id, { reviewedBy, reviewedAt })
  const current = getVerification(db, id)
  return won ? { ok: true, verification: current } : { ok: false, reason: 'ALREADY_REVIEWED', verification: current }
}

/** Which OTHER grievances carry these exact bytes. Ids only, never rows. */
export function findEvidenceReuse(grievanceId, hashes) {
  try {
    return findHashReuse(db, grievanceId, hashes)
  } catch {
    return []
  }
}

/** Every evidence row on one grievance, including withdrawn ones. */
export function listAllEvidence(grievanceId) {
  return listEvidenceForGrievance(db, grievanceId, { includeWithdrawn: true })
}

// ---------------------------------------------------------------------------
// Dynamic intake answers (schema version 6)
// ---------------------------------------------------------------------------

/**
 * The stored answers envelope for one grievance, as raw JSON text, or null.
 *
 * ITS OWN NARROW QUERY, and deliberately NOT a field on mapRow - the same
 * decision broad_location_taluka got, for the same reason. Three suites pin the
 * admin projection's key set, and a citizen's free-text answers are exactly the
 * kind of material that should reach a reader who asked for it rather than
 * riding along with every grievance read in the system.
 */
export function getGrievanceAnswersJson(grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return null
  const row = db.prepare('SELECT answers_json FROM grievances WHERE id = ?').get(grievanceId)
  return row?.answers_json ?? null
}

/**
 * Record a set of answers AND the verdict that judged them, together.
 *
 * THE ONLY WRITE PATH FOR `answers_json`, and the reason is structural:
 * `answersJson` is deliberately absent from FIELD_TO_COLUMN, so
 * updateGrievance() cannot reach the column at all. Every change therefore
 * comes through here, and every call through here APPENDS a history row in the
 * same transaction. "Never silently delete an invalid answer" is not a rule
 * somebody has to remember - there is no code path that could.
 *
 * ONE TRANSACTION. The current envelope and its history entry are written
 * together or not at all; a crash between them would otherwise produce a case
 * whose answers had no record of where they came from.
 *
 * @param {string} grievanceId
 * @param {object} entry
 * @param {string} entry.envelopeJson  the merged envelope to store on the row
 * @param {string} entry.rawJson       what was examined at this moment, verbatim
 * @param {string} entry.verdictJson   the verdict at this moment
 * @param {string} entry.source        INTAKE | FOLLOW_UP | REVALIDATION
 * @param {string|null} entry.policyVersion
 * @param {boolean} entry.satisfied
 * @param {string} entry.at
 */
export function recordGrievanceAnswers(grievanceId, entry) {
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE grievances SET answers_json = ? WHERE id = ?').run(
      entry.envelopeJson,
      grievanceId,
    )
    db.prepare(
      `INSERT INTO grievance_answer_events
         (grievance_id, at, source, policy_version, answers_json, verdict_json, satisfied)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      grievanceId,
      entry.at,
      entry.source,
      entry.policyVersion ?? null,
      entry.rawJson,
      entry.verdictJson,
      entry.satisfied ? 1 : 0,
    )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getGrievanceAnswersJson(grievanceId)
}

/**
 * Open cases whose required questions are STILL unanswered - the follow-up queue.
 *
 * WHAT MAKES A CASE SILENT. Its LATEST answer event is unsatisfied. Latest,
 * not any: a case that was unsatisfied in March and answered in April has a
 * satisfied row on top and is not owed anything. The correlated subquery picks
 * the newest row per grievance using the same (at, id) ordering
 * listAnswerEvents uses, so "newest" means the same thing in both places.
 *
 * THE INDEX THIS USES ALREADY EXISTED. data/answerStore.js created
 * idx_answer_events_satisfied with the comment "the follow-up queue: cases
 * whose required questions are still unanswered" - this is that query. No
 * schema change was needed to ask the question it was built for.
 *
 * FINISHED CASES ARE EXCLUDED IN SQL, not by the caller. Chasing a citizen for
 * a detail on a complaint that was resolved weeks ago is the kind of thing a
 * reminder system does when nobody scoped its query.
 *
 * IDENTIFIERS ONLY. The caller loads the case it is about to act on anyway -
 * it needs the timeline to count prior reminders, which no projection carries
 * - so returning priority, status, dates or the department here would be
 * fields nobody reads. `department_id` in particular is kept out on purpose:
 * mapRow omits it deliberately, and a queue is not the place to widen where
 * the official location of a complaint travels.
 *
 * @param {object} [filters]
 * @param {string} [filters.departmentId]  officer scope; omit for every department
 * @param {number} [filters.limit]
 * @returns {Array<{id: string}>} oldest-asked first
 */
export function listSilentCases(filters = {}) {
  if (!tableExists('grievance_answer_events')) return []

  const departmentId =
    typeof filters.departmentId === 'string' && filters.departmentId.trim() !== ''
      ? filters.departmentId.trim()
      : null
  const limit = Number.isInteger(filters.limit) && filters.limit > 0 ? Math.min(filters.limit, 5000) : 500

  const sql = `
    SELECT g.id AS id
      FROM grievances g
      JOIN grievance_answer_events e ON e.grievance_id = g.id
     WHERE g.status NOT IN ('resolved', 'closed', 'rejected')
       AND e.satisfied = 0
       ${departmentId ? 'AND g.department_id = ?' : ''}
       AND e.id = (
             SELECT e2.id
               FROM grievance_answer_events e2
              WHERE e2.grievance_id = g.id
              ORDER BY e2.at DESC, e2.id DESC
              LIMIT 1
           )
     ORDER BY e.at ASC
     LIMIT ?`

  return departmentId
    ? db.prepare(sql).all(departmentId, limit)
    : db.prepare(sql).all(limit)
}

export function listAnswerEvents(grievanceId, limit = 200) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return []
  return db
    .prepare(
      `SELECT id, at, source, policy_version, answers_json, verdict_json, satisfied
       FROM grievance_answer_events WHERE grievance_id = ? ORDER BY at ASC, id ASC LIMIT ?`,
    )
    .all(grievanceId, limit)
    .map((row) => ({
      id: row.id,
      at: row.at,
      source: row.source,
      policyVersion: row.policy_version,
      answersJson: row.answers_json,
      verdictJson: row.verdict_json,
      satisfied: row.satisfied === 1,
    }))
}

/**
 * Open cases a policy activation must re-examine.
 *
 * "Re-evaluate open cases on activation, including overdue cases." Resolved
 * and closed work is deliberately excluded: the README is equally explicit
 * that completed history is left intact.
 *
 * Returns only the three values re-validation needs - never the complaint text
 * or the complainant - so a sweep over every open case cannot become a second
 * route to bulk-read citizen reports.
 */
export function listOpenGrievancesForRevalidation(limit = 5000) {
  return db
    .prepare(
      `SELECT id, category_id, answers_json
       FROM grievances
       WHERE status NOT IN ('resolved', 'closed')
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .all(limit)
    .map((row) => ({
      id: row.id,
      categoryId: row.category_id,
      answersJson: row.answers_json,
    }))
}

/**
 * Suggestions still awaiting a decision, scoped to one department.
 *
 * THE OFFICER'S WORK QUEUE, and the only listing an officer gets. It is built
 * from suggestions rather than from grievances on purpose: listing grievances
 * would need a department-scoped case-access model that nobody has approved,
 * and this needs none - a row qualifies only when BOTH sides already resolve
 * to the same non-null department.
 *
 * Pass null for `departmentId` to see every department; the route allows that
 * only for an admin, who may read everything and decide nothing.
 *
 * Returns reference numbers and scores. No complaint text, name, e-mail,
 * telephone number or location is selected, because none is stored.
 */
export function listPendingDuplicateSuggestions(departmentId = null, limit = 100) {
  const scoped = typeof departmentId === 'string' && departmentId.trim() !== ''
  const scope = scoped ? departmentId.trim() : null

  return db
    .prepare(
      `SELECT s.id, s.grievance_id, s.candidate_id, s.similarity, s.shared_terms,
              s.category_id, s.created_at, g1.department_id AS department_id
       FROM duplicate_suggestions s
       JOIN grievances g1 ON g1.id = s.grievance_id
       JOIN grievances g2 ON g2.id = s.candidate_id
       WHERE g1.department_id IS NOT NULL
         AND g1.department_id = g2.department_id
         AND (? IS NULL OR g1.department_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM duplicate_decisions d WHERE d.suggestion_id = s.id
         )
       ORDER BY s.id DESC
       LIMIT ?`,
    )
    .all(scope, scope, limit)
    .map((row) =>
      Object.freeze({
        id: row.id,
        grievanceId: row.grievance_id,
        candidateId: row.candidate_id,
        similarity: row.similarity,
        sharedTerms: row.shared_terms,
        categoryId: row.category_id,
        departmentId: row.department_id,
        createdAt: row.created_at,
      }),
    )
}

/** Append one human duplicate decision. Append-only; never updates history. */
export function appendDuplicateDecision(input) {
  return recordDuplicateDecision(db, input)
}

/** Every decision ever recorded for one suggestion, oldest first. */
export function getDuplicateDecisionHistory(suggestionId, limit = 100) {
  return listDecisionHistory(db, suggestionId, limit)
}

/** The decision in force for each of several suggestions. Derived, not stored. */
export function getCurrentDuplicateDecisions(suggestionIds) {
  return currentDecisionsFor(db, suggestionIds)
}

// ---------------------------------------------------------------------------
// The human-review queue.
//
// Read-only throughout: three SELECTs and a pure derivation. Nothing here
// writes, and no audit row is touched - the append-only history is the
// evidence this reads, never something it edits.
//
// NOT N+1. The naive shape is "list grievances, then per grievance fetch
// audit rows and the timeline", which is 2N+1 queries. Instead the demands
// are narrowed in ONE grouped query, and only the few cases that have ever
// demanded review have their history loaded - two further queries in total,
// regardless of how many grievances exist.
//
// The 100-row cap on listAuditRecords is deliberately NOT inherited: the
// derivation has to see the complete demand history for a case, and a cap
// could hide the latest demand behind older rows.
// ---------------------------------------------------------------------------

/** Grievance ids that have ever carried a review demand. One grouped query. */
const selectReviewCandidates = db.prepare(`
  SELECT grievance_id AS id
  FROM audit_log
  WHERE requires_human_review = 1 AND grievance_id IS NOT NULL
  GROUP BY grievance_id
`)

/**
 * Grievances whose latest review demand is still outstanding.
 *
 * The derived filter is applied AFTER deriveReviewState, exactly as
 * listGrievances does for escalation (see the note there): re-expressing the
 * rule as SQL would create a second copy that could drift from the first.
 *
 * @returns {Array<object>} full admin grievance records, each with `review`
 */
export function listReviewQueue() {
  const candidates = selectReviewCandidates.all().map((row) => row.id)
  if (candidates.length === 0) return []

  const placeholders = candidates.map(() => '?').join(', ')

  // Complete audit history for the candidates only - no LIMIT, because a
  // truncated history could hide the demand that is actually outstanding.
  const auditByGrievance = new Map()
  for (const row of db
    .prepare(`SELECT * FROM audit_log WHERE grievance_id IN (${placeholders}) ORDER BY id ASC`)
    .all(...candidates)) {
    const bucket = auditByGrievance.get(row.grievance_id)
    if (bucket) bucket.push(row)
    else auditByGrievance.set(row.grievance_id, [row])
  }

  // Same column list and ordering as selectTimeline, so a grievance built here
  // is indistinguishable from one built by any other read. grievance_id is
  // selected only for bucketing and is dropped from the event itself.
  const timelineByGrievance = new Map()
  for (const row of db
    .prepare(
      `SELECT grievance_id, at, actor, action, note, type FROM timeline_events
       WHERE grievance_id IN (${placeholders}) ORDER BY at ASC, id ASC`,
    )
    .all(...candidates)) {
    const { grievance_id: owner, ...event } = row
    const bucket = timelineByGrievance.get(owner)
    if (bucket) bucket.push(event)
    else timelineByGrievance.set(owner, [event])
  }

  const rows = db
    .prepare(`SELECT * FROM grievances WHERE id IN (${placeholders}) ORDER BY created_at DESC`)
    .all(...candidates)

  const queue = []
  for (const row of rows) {
    const timeline = timelineByGrievance.get(row.id) ?? []
    const review = deriveReviewState({
      auditRecords: auditByGrievance.get(row.id) ?? [],
      timeline,
    })
    if (!review || !review.pending) continue

    // The already-loaded timeline is handed to attachTimeline rather than
    // letting it re-query per row, which would reintroduce the N+1 this
    // function exists to avoid. attachTimeline still owns the escalation rule,
    // so the queue entry is the ordinary admin record plus `review`. The
    // grievance's own status and id are read, never written.
    const grievance = attachTimeline(mapRow(row), timeline)
    grievance.review = review
    queue.push(grievance)
  }

  return queue
}

const selectProposalCandidates = db.prepare(`
  SELECT grievance_id AS id
  FROM audit_log
  WHERE action = 'AUTO_RESOLVE' AND grievance_id IS NOT NULL
  GROUP BY grievance_id
`)

/**
 * Grievances with a drafted resolution still awaiting an officer's answer.
 *
 * SCOPED BY DEPARTMENT, and the scope is applied in SQL against the stored
 * `department_id` - never against anything a request body supplied. Pass null
 * to see every department; routes/proposals.js allows that only for an admin,
 * who may read everything and decide nothing, exactly as the duplicate queue
 * already works.
 *
 * The pending filter is applied AFTER deriveProposalState rather than being
 * re-expressed as SQL, for the same reason listReviewQueue does it that way: a
 * second copy of the rule is a second thing that can drift.
 */
export function listProposalQueue(departmentId = null, limit = 100) {
  const candidates = selectProposalCandidates.all().map((row) => row.id)
  if (candidates.length === 0) return []

  const placeholders = candidates.map(() => '?').join(', ')

  // Complete audit history for the candidates - no LIMIT, because a truncated
  // history could hide the proposal that is actually outstanding.
  const auditByGrievance = new Map()
  for (const row of db
    .prepare(`SELECT * FROM audit_log WHERE grievance_id IN (${placeholders}) ORDER BY id ASC`)
    .all(...candidates)) {
    const bucket = auditByGrievance.get(row.grievance_id)
    if (bucket) bucket.push(row)
    else auditByGrievance.set(row.grievance_id, [row])
  }

  const timelineByGrievance = new Map()
  for (const row of db
    .prepare(
      `SELECT grievance_id, at, actor, action, note, type FROM timeline_events
       WHERE grievance_id IN (${placeholders}) ORDER BY at ASC, id ASC`,
    )
    .all(...candidates)) {
    const { grievance_id: owner, ...event } = row
    const bucket = timelineByGrievance.get(owner)
    if (bucket) bucket.push(event)
    else timelineByGrievance.set(owner, [event])
  }

  const scoped =
    typeof departmentId === 'string' && departmentId !== ''
      ? db
          .prepare(
            `SELECT * FROM grievances
             WHERE id IN (${placeholders}) AND department_id = ?
             ORDER BY created_at DESC`,
          )
          .all(...candidates, departmentId)
      : db
          .prepare(
            `SELECT * FROM grievances WHERE id IN (${placeholders}) ORDER BY created_at DESC`,
          )
          .all(...candidates)

  const queue = []
  for (const row of scoped) {
    const timeline = timelineByGrievance.get(row.id) ?? []
    const proposal = deriveProposalState({
      auditRecords: auditByGrievance.get(row.id) ?? [],
      timeline,
    })
    if (!proposal || !proposal.pending) continue

    const grievance = attachTimeline(mapRow(row), timeline)
    grievance.proposal = proposal
    queue.push(grievance)
    if (queue.length >= limit) break
  }

  return queue
}

/**
 * The proposal state for one grievance, or null when none was ever attempted.
 *
 * Reads the complete audit history, not a page of it: the decision route uses
 * this to refuse a second answer, and a truncated read could miss the first.
 */
export function getProposalState(grievanceId) {
  if (typeof grievanceId !== 'string' || grievanceId === '') return null
  const auditRecords = db
    .prepare('SELECT * FROM audit_log WHERE grievance_id = ? ORDER BY id ASC')
    .all(grievanceId)
  if (auditRecords.length === 0) return null
  const timeline = db
    .prepare(
      `SELECT at, actor, action, note, type FROM timeline_events
       WHERE grievance_id = ? ORDER BY at ASC, id ASC`,
    )
    .all(grievanceId)
  return deriveProposalState({ auditRecords, timeline })
}

// ---------------------------------------------------------------------------
// Predictive risk reads (M3-T2).
//
// Thin wrappers that supply the handle and nothing else. The SQL lives in
// data/riskStats.js and the judgement in policy/riskModel.js; neither reaches
// db.js, which is what keeps the policy layer testable without a fixture
// database and is asserted by tests/testArchitecture.test.js.
// ---------------------------------------------------------------------------

/** Resolution-duration statistics per department, from the official history. */
export function departmentRiskStats() {
  if (!historyAvailable(db)) return []
  return departmentDurationStats(db)
}

/** How often this category has come from this place lately. */
export function historyRecurrence(input = {}) {
  if (!historyAvailable(db)) return { count: null, windowDays: 90, since: null }
  return recurrenceCount(db, input)
}

/**
 * The history rows behind a recurrence count, with their dates.
 *
 * The same scope and the same exclusions as historyRecurrence; see
 * data/riskStats.js:recurrenceEpisodeRows. Returns rows: null when the
 * history is not loaded, which policy/recurrencePattern.js reports as
 * INSUFFICIENT_DATA rather than as "nothing has happened here".
 */
export function historyRecurrenceRows(input) {
  if (!historyAvailable(db)) return { rows: null, windowDays: 90, since: null }
  return recurrenceEpisodeRows(db, input)
}

/** Whether there is any history to reason from at all. */
export function isHistoryAvailable() {
  return historyAvailable(db)
}

/** The official place names the history uses, for locationResolver.js. */
export function knownTalukaNames() {
  if (!historyAvailable(db)) return []
  return knownTalukas(db)
}

/**
 * The ACTIVE policy version's local rule for one category and place, or null.
 *
 * NULL IS A NORMAL ANSWER, and the supplied README defines what it means:
 * "No match means master defaults." It is also what a database with no
 * activated policy version returns, and what a schema that predates the
 * policy tables returns - the query is wrapped because an absent table must
 * degrade to "no local rule" rather than fail an intake. A complaint is never
 * lost because a reference table is missing.
 */
export function getActivePolicyLocalRule(categoryId, taluka) {
  try {
    return getActiveLocalRule(db, categoryId, taluka)
  } catch {
    return null
  }
}

/**
 * The ACTIVE policy version's field definitions, and the version's label.
 *
 * THE DEFINITIONS AN ANSWER IS JUDGED AGAINST, read fresh on every call rather
 * than cached. "Live" means a new required question takes effect while the app
 * runs, so a cached definition list would be the one thing guaranteed to make
 * that untrue.
 *
 * AN EMPTY LIST IS A NORMAL ANSWER. A database with no activated version, or
 * one predating the policy tables, has no dynamic questions - every answer is
 * then unknown and nothing is required, which is exactly right for a system
 * still running on the original three-file dataset. A complaint is never lost
 * because a reference table is missing.
 */
export function getActivePolicyFields() {
  try {
    const active = getActiveVersion(db)
    if (!active) return { policyVersion: null, fields: [] }
    return { policyVersion: active.version, fields: getFields(db, active.version) }
  } catch {
    return { policyVersion: null, fields: [] }
  }
}

/**
 * Open cases, with the official department, for risk analysis only.
 *
 * ITS OWN PROJECTION, AND DELIBERATELY NOT mapRow's.
 *
 * `department_id` is one of the raw policy fields the admin grievance shape
 * keeps out on purpose - escalationProjection.test.js asserts that by name,
 * alongside `sensitive` and `identityHiding` - because those are read through
 * lookups rather than carried on the record. Adding it to mapRow to serve this
 * feature would have widened a public API shape for an internal query, and the
 * suite caught exactly that attempt.
 *
 * So this returns the narrow set routes/insights.js needs and nothing else.
 * There is no description, no citizen, no contact detail and no location here:
 * an at-risk list is a view of OTHER people's open cases, and the fields it
 * cannot carry are the ones it must not leak.
 */
export function listOpenCasesForRisk(departmentId = null, limit = 500) {
  const scoped = typeof departmentId === 'string' && departmentId.trim() !== ''
  const sql = `
    SELECT id, title, department, department_id AS departmentId, category_id AS categoryId,
           location, priority, status, created_at AS createdAt, due_at AS dueAt
      FROM grievances
     WHERE status <> 'resolved'
       ${scoped ? 'AND department_id = ?' : ''}
     ORDER BY due_at ASC
     LIMIT ?`
  return scoped
    ? db.prepare(sql).all(departmentId.trim(), limit)
    : db.prepare(sql).all(limit)
}

/**
 * Store an AI assessment and its audit record as one atomic unit.
 *
 * WHY THIS EXISTS. The policy columns on a grievance are the visible claim
 * that official policy was evaluated. The audit record is the evidence. If the
 * evidence cannot be written, the claim must not survive either, or the row
 * would assert a decision that nothing accounts for.
 *
 * Both writes therefore share one transaction, using the same BEGIN / COMMIT /
 * ROLLBACK shape as createGrievance. On any failure - a rejected audit record
 * or a database error - nothing at all is written and the error is rethrown.
 * The caller is never told the assessment was recorded when it was not.
 *
 * SCOPE OF THE GUARANTEE. This covers the assessment and its audit only. The
 * grievance itself is committed earlier, by createGrievance, and is a
 * citizen's submission rather than an AI action: it is deliberately NOT rolled
 * back here, because discarding a filed complaint because an audit row failed
 * would lose the citizen's reference number.
 *
 * @throws {AuditValidationError|AuditPersistenceError|Error}
 */
export function saveAssessmentWithAudit(id, fields, auditContext, refs = {}) {
  db.exec('BEGIN')
  try {
    updateGrievance(id, fields)
    const record = appendAuditRecord(db, auditContext, refs)
    db.exec('COMMIT')
    return record
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function recordAgentRun(run) {
  db.prepare(
    'INSERT INTO agent_runs (agent, grievance_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(run.agent, run.grievanceId ?? null, run.action, run.detail ?? null, run.createdAt)
}

export function listAgentRuns(limit = 25) {
  return db
    .prepare('SELECT * FROM agent_runs ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit)
    .map((row) => ({
      id: row.id,
      agent: row.agent,
      grievanceId: row.grievance_id,
      action: row.action,
      detail: row.detail,
      createdAt: row.created_at,
    }))
}

export function agentRunCounts() {
  const rows = db
    .prepare('SELECT agent, COUNT(*) AS count FROM agent_runs GROUP BY agent')
    .all()
  const counts = {}
  for (const row of rows) counts[row.agent] = row.count
  return counts
}

export function workloadByOfficer() {
  const rows = db
    .prepare(
      `SELECT assigned_to AS officer, COUNT(*) AS count
       FROM grievances
       WHERE status IN ('open', 'in-progress', 'escalated')
       GROUP BY assigned_to`,
    )
    .all()

  const workload = {}
  for (const row of rows) workload[row.officer] = row.count
  return workload
}

// ---------------------------------------------------------------------------
// Users, sessions and citizen notifications
// ---------------------------------------------------------------------------

function mapUser(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    passwordHash: row.password_hash,
    role: row.role,
    // Stage 2B-3. NULL for every citizen and admin, and for an officer it
    // means 'cannot decide anything' - the guard requires a non-null match.
    departmentId: row.department_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createUser(user) {
  db.prepare(`
    INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at, department_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    user.id,
    user.name,
    user.email,
    user.phone ?? null,
    user.passwordHash,
    user.role ?? 'citizen',
    user.createdAt,
    user.updatedAt ?? user.createdAt,
    // Set ONLY here, at creation. `updateUser` has no department_id branch, so
    // a department cannot be changed through any existing write path - which
    // is what makes "an officer cannot change their own department" a property
    // of the code rather than a rule someone has to remember.
    user.departmentId ?? null,
  )
  return findUserById(user.id)
}

/** Officer accounts, for the admin roster. Never returns a password hash. */
export function listOfficers(limit = 200) {
  return db
    .prepare("SELECT * FROM users WHERE role = 'officer' ORDER BY name ASC, id ASC LIMIT ?")
    .all(limit)
    .map(mapUser)
}

/** User IDs for all administrator accounts (for in-app notifications). */
export function listAdminIds() {
  return db
    .prepare("SELECT id FROM users WHERE role = 'admin'")
    .all()
    .map((row) => row.id)
}

/**
 * Has this user already been told about this grievance since `since`?
 *
 * READ-ONLY, and narrow on purpose. It exists so the escalation ladder can
 * tell the difference between "the new owner was notified" and "the write
 * that would have notified them failed", without keeping retry state of its
 * own. The notification table IS the record of what was delivered, so the
 * question is asked of it directly.
 *
 * `since` is compared with >=, because the notification that matters is the
 * one written at or after the escalation it belongs to - an older one, from a
 * previous rung, is not evidence for this one.
 */
export function hasNotificationSince(userId, grievanceId, type, since) {
  if (!userId || !grievanceId || !since) return false
  const row = db
    .prepare(
      `SELECT 1 FROM notifications
       WHERE user_id = ? AND grievance_id = ? AND type = ? AND created_at >= ?
       LIMIT 1`,
    )
    .get(userId, grievanceId, type, since)
  return Boolean(row)
}

/**
 * The same question for ONE TASK of a complaint.
 *
 * WHY THE PLAIN VERSION IS NOT ENOUGH. hasNotificationSince keys on
 * (user, grievance, type) and has no task dimension, because when it was
 * written a complaint had one ladder. A complaint can now have several
 * department tasks climbing their own ladders, and two of them in the same
 * department escalate on the same sweep with the SAME timestamp. The plain
 * check would then see the first task's notification, conclude the second
 * task's officer had already been told, and never send - which is precisely
 * the gap the reconcile pass exists to close.
 *
 * The task id is matched inside the message because notifications carry no
 * task column. instr() is used rather than LIKE so the id needs no wildcard
 * escaping; task ids are server-generated and match 'TSK-' + hex.
 */
export function hasTaskNotificationSince(userId, grievanceId, taskId, type, since) {
  if (!userId || !grievanceId || !taskId || !since) return false
  const row = db
    .prepare(
      `SELECT 1 FROM notifications
       WHERE user_id = ? AND grievance_id = ? AND type = ? AND created_at >= ?
         AND instr(message, ?) > 0
       LIMIT 1`,
    )
    .get(userId, grievanceId, type, since, taskId)
  return Boolean(row)
}

// ---------------------------------------------------------------------------
// EXPLICIT TRANSACTION CONTROL.
//
// This file already opens transactions inline with db.exec('BEGIN') in a
// dozen places, each one scoped to a single function that owns all of its own
// writes. These three exist for the case that pattern does not cover: a
// caller in another module that must group writes made through several
// exported functions - the escalation ladder groups a timeline event, a
// grievance update and an agent-run record.
//
// NOT A GENERAL-PURPOSE HANDLE. They deliberately do not expose `db`, so a
// caller can group the writes this module already offers and nothing more.
// ---------------------------------------------------------------------------

/** Open a transaction. Pair with commitTransaction or rollbackTransaction. */
export function beginTransaction() {
  db.exec('BEGIN')
}

/** Commit the open transaction. */
export function commitTransaction() {
  db.exec('COMMIT')
}

/**
 * Roll back the open transaction.
 *
 * ATTEMPTED UNCONDITIONALLY, NOT GUARDED BY A STATE CHECK. The first version
 * of this asked `if (db.inTransaction)` first, which looked careful and was
 * in fact a silent no-op: the driver here is node:sqlite's DatabaseSync, which
 * exposes no `inTransaction` property at all, so the guard read `undefined`
 * and skipped every rollback. A transaction opened by a failed write was then
 * left open, and the next unrelated BEGIN anywhere in the process failed with
 * "cannot start a transaction within a transaction".
 *
 * Issuing the ROLLBACK and swallowing the error covers both cases exactly -
 * it ends a transaction that is open, and does nothing when none is. Every
 * other rollback in this file is unguarded for the same reason.
 *
 * NEVER THROWS. It is called from a catch block, where a second exception
 * would replace the original failure with a less useful one.
 */
export function rollbackTransaction() {
  try {
    db.exec('ROLLBACK')
  } catch {
    // No transaction was open. Nothing to undo, and nothing to report.
  }
}

/** User IDs for officers assigned to a specific official department. */
export function listOfficerIdsByDepartment(departmentId) {
  if (!departmentId) return []
  return db
    .prepare("SELECT id FROM users WHERE role = 'officer' AND department_id = ?")
    .all(departmentId)
    .map((row) => row.id)
}

/**
 * Update an OFFICER's profile: name, email and department, and nothing else.
 *
 * WHY THIS IS NOT A WIDENING OF updateUser(). That function is what the
 * citizen-facing PATCH /api/auth/profile calls, and it deliberately has no
 * branch for `role`, `email` or `department_id` - routes/officers.js:35 says
 * so in as many words, because that absence is what stops a signed-in user
 * moving themselves into a department or taking another account's address.
 * Adding those branches there would put the capability one careless spread
 * away from every authenticated caller. A separate function keeps it where
 * only an admin route can reach it.
 *
 * ROLE IS IN THE WHERE CLAUSE: a citizen or admin id matches no row, so this
 * cannot edit one however it is called.
 *
 * ONE TRANSACTION, with the email-uniqueness check INSIDE it. Checking first
 * and writing afterwards would let two concurrent edits both pass the check
 * and leave two accounts sharing an address.
 *
 * @param {string} userId
 * @param {{name?: string, email?: string, departmentId?: string}} fields
 * @returns {{updated: null|object, reason: null|'NOT_FOUND'|'EMAIL_TAKEN'}}
 */
export function updateOfficerProfile(userId, fields) {
  const columns = []
  const values = []

  if (fields.name !== undefined) {
    columns.push('name = ?')
    values.push(fields.name)
  }
  if (fields.email !== undefined) {
    columns.push('email = ?')
    values.push(fields.email)
  }
  if (fields.departmentId !== undefined) {
    columns.push('department_id = ?')
    values.push(fields.departmentId)
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const row = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'officer'").get(userId)
    if (!row) {
      db.exec('ROLLBACK')
      return { updated: null, reason: 'NOT_FOUND' }
    }

    if (fields.email !== undefined) {
      // Any OTHER account, whatever its role: email is unique across the whole
      // table, so a clash with a citizen is still a clash.
      const clash = db
        .prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?')
        .get(fields.email, userId)
      if (clash) {
        db.exec('ROLLBACK')
        return { updated: null, reason: 'EMAIL_TAKEN' }
      }
    }

    if (columns.length > 0) {
      columns.push('updated_at = ?')
      values.push(new Date().toISOString())
      db.prepare(`UPDATE users SET ${columns.join(', ')} WHERE id = ? AND role = 'officer'`).run(
        ...values,
        userId,
      )
    }

    db.exec('COMMIT')
    return { updated: findUserById(userId), reason: null }
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* the transaction is already resolved */
    }
    throw error
  }
}

export function findUserByEmail(email) {
  return mapUser(
    db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(String(email)),
  )
}

export function findUserById(id) {
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id))
}

/**
 * The department recorded for one user, read FRESH FROM THE DATABASE.
 *
 * WHY THIS EXISTS ALONGSIDE req.user.departmentId. The session projection is
 * already server-side and already trustworthy, so this is not a correction -
 * it is a narrowing. Phase 4.4 retrieval scopes officer-only knowledge by
 * department, and the value that does the scoping is read here, by the
 * authenticated user id, from the users table: one column, one row, no body,
 * no header, no parameter a caller can influence.
 *
 * Deliberately mirrors getGrievanceDepartmentId rather than reusing
 * findUserById, for the same reason that function exists: the password hash
 * and every other column stay out of a value used only for authorization.
 *
 * Returns null when the user does not exist or belongs to no department. NULL
 * means "cannot be scoped", and every caller must fail closed on it.
 */
export function getUserDepartmentId(userId) {
  const row = db.prepare('SELECT department_id FROM users WHERE id = ?').get(userId)
  const value = row?.department_id
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

export function updateUser(id, fields) {
  const columns = []
  const values = []
  if (fields.name !== undefined) {
    columns.push('name = ?')
    values.push(fields.name)
  }
  if (fields.phone !== undefined) {
    columns.push('phone = ?')
    values.push(fields.phone)
  }
  if (fields.passwordHash !== undefined) {
    columns.push('password_hash = ?')
    values.push(fields.passwordHash)
  }
  if (fields.updatedAt !== undefined) {
    columns.push('updated_at = ?')
    values.push(fields.updatedAt)
  }
  if (columns.length === 0) return findUserById(id)
  db.prepare(`UPDATE users SET ${columns.join(', ')} WHERE id = ?`).run(...values, id)
  return findUserById(id)
}

export function createSession(session) {
  db.prepare(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(session.token, session.userId, session.createdAt, session.expiresAt)
}

export function findSessionWithUser(token) {
  const row = db
    .prepare(
      `SELECT s.expires_at, u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
    )
    .get(token)
  if (!row) return null
  return { expiresAt: row.expires_at, user: mapUser(row) }
}

export function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
}

/**
 * Revoke every session belonging to one user.
 *
 * Scoped by user_id, so no other account is ever affected. Uses the existing
 * idx_sessions_user index.
 *
 * @returns {number} how many sessions were revoked
 */
export function deleteSessionsForUser(userId) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes
}

/**
 * Change a password and rotate that user's sessions, as one atomic unit.
 *
 * WHY THIS EXISTS. Changing a password is how someone reacts to a suspected
 * compromise. Leaving the previously issued tokens alive means the intruder
 * keeps their access until the session TTL lapses, which defeats the point of
 * the change. The old sessions must therefore die with the old password.
 *
 * ATOMICITY. All three writes share one transaction, using the same
 * BEGIN / COMMIT / ROLLBACK shape as saveAssessmentWithAudit. The order is
 * deliberate - new hash, then revoke, then issue - so that any failure rolls
 * back to the consistent prior state: old password still valid, old sessions
 * still valid, no half-rotated account that nobody can sign in to.
 *
 * @param {string} userId
 * @param {object} change
 * @param {string} change.passwordHash  the already-hashed new password
 * @param {string} change.updatedAt
 * @param {object} change.session       the replacement session to insert
 * @returns {{revoked: number}} sessions revoked, excluding the new one
 * @throws rethrows any database error after rolling back
 */
export function changePasswordAndRotateSessions(userId, { passwordHash, updatedAt, session }) {
  db.exec('BEGIN')
  try {
    updateUser(userId, { passwordHash, updatedAt })
    const revoked = deleteSessionsForUser(userId)
    createSession(session)
    db.exec('COMMIT')
    return { revoked }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function purgeExpiredSessions(nowIso) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso)
}

export function createNotification(notification) {
  const result = db
    .prepare(
      `INSERT INTO notifications
        (user_id, grievance_id, title, message, type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      notification.userId,
      notification.grievanceId ?? null,
      notification.title,
      notification.message,
      notification.type ?? 'update',
      notification.createdAt,
    )
  return Number(result.lastInsertRowid)
}

export function listNotifications(userId, limit = 50) {
  return db
    .prepare(
      `SELECT * FROM notifications
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(userId, limit)
    .map((row) => ({
      id: row.id,
      grievanceId: row.grievance_id,
      title: row.title,
      message: row.message,
      type: row.type,
      readAt: row.read_at,
      createdAt: row.created_at,
    }))
}

export function getNotificationById(userId, id) {
  const row = db
    .prepare('SELECT * FROM notifications WHERE user_id = ? AND id = ?')
    .get(userId, id)
  if (!row) return null
  return {
    id: row.id,
    grievanceId: row.grievance_id,
    title: row.title,
    message: row.message,
    type: row.type,
    readAt: row.read_at,
    createdAt: row.created_at,
  }
}

export function unreadNotificationCount(userId) {
  return db
    .prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(userId).count
}

export function markNotificationRead(userId, id, readAt) {
  const result = db
    .prepare(
      'UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL',
    )
    .run(readAt, id, userId)
  return result.changes > 0
}

export function markAllNotificationsRead(userId, readAt) {
  return db
    .prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
    .run(readAt, userId).changes
}
