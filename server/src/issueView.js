// ---------------------------------------------------------------------------
// PROJECTIONS FOR ISSUE-LEVEL ROUTING (schema version 7).
//
// WHY A SEPARATE MODULE. citizen.js projects a GRIEVANCE; this projects the
// ISSUES inside one, and it needs the official lookups to turn a category id
// into a name a person can read. Keeping it apart means citizen.js stays a
// pure field-picker with no data dependency, which is what makes its key sets
// cheap to pin in tests.
//
// WHAT A CITIZEN IS TOLD, AND WHAT THEY ARE NOT.
//
//   TOLD: their own words back, which official category and department each
//   part was matched to, whether a person still has to look at it, and when
//   each part is due. That is what "you reported three things, here is where
//   each one went" requires.
//
//   NOT TOLD: the internal reason codes, the policy flags, the match
//   confidence, the category and department CODES, the issue's own primary
//   key, or anything about who is handling it. A reason code such as
//   POLICY_REQUIRES_HUMAN_REVIEW is an instruction to staff, not an
//   explanation to a citizen; it is replaced here by a plain sentence drawn
//   from a fixed table, never by the stored string.
//
// AN OFFICER IS TOLD MORE, BUT NOT EVERYTHING. The officer projection keeps
// the ids and the review state, because departmental work is done against
// them. It still drops the raw policy flags blob: those are the master's own
// record and have no business travelling through a task board.
// ---------------------------------------------------------------------------

/**
 * Plain sentences for the states an issue can be in. Keyed by the review
 * state, NOT by the internal reason code - a citizen is owed an explanation
 * of their complaint, not a trace of the rule engine.
 */
const REVIEW_WORDING = Object.freeze({
  CONFIRMED: 'Matched to a department and being handled.',
  NEEDS_REVIEW: 'An officer is checking which department should handle this part.',
  REJECTED: 'An officer decided this part is not a separate matter.',
})

function categoryName(lookups, categoryId) {
  if (!categoryId || typeof lookups?.getCategory !== 'function') return null
  try {
    const row = lookups.getCategory(categoryId)
    if (!row) return null
    return row.subcategory ? `${row.category} - ${row.subcategory}` : (row.category ?? null)
  } catch {
    return null
  }
}

function departmentName(lookups, departmentId) {
  if (!departmentId || typeof lookups?.getDepartment !== 'function') return null
  try {
    const row = lookups.getDepartment(departmentId)
    return row?.department_name ?? null
  } catch {
    return null
  }
}

/**
 * One issue, as its citizen may see it.
 *
 * `department` is null, not a guess, when the issue has not been resolved -
 * which is the whole point of keeping unresolved issues on the record rather
 * than filing them somewhere plausible.
 */
export function toCitizenIssue(issue, lookups) {
  if (!issue) return null
  return {
    issue: issue.issueText,
    category: categoryName(lookups, issue.categoryId),
    department: departmentName(lookups, issue.departmentId),
    state: issue.reviewState,
    stateLabel: REVIEW_WORDING[issue.reviewState] ?? REVIEW_WORDING.NEEDS_REVIEW,
    needsReview: issue.reviewState === 'NEEDS_REVIEW',
    dueAt: issue.dueAt ?? null,
  }
}

/**
 * Why an officer was not shown one issue's text. Two different facts, told
 * apart, because an officer chasing a blank line needs to know which.
 */
export const ISSUE_WITHHELD = Object.freeze({
  /** It is another department's part of the complaint. */
  OTHER_DEPARTMENT: 'OTHER_DEPARTMENT',
  /** The official master protects this category, and it is not theirs. */
  RESTRICTED_CATEGORY: 'RESTRICTED_CATEGORY',
})

/**
 * May this officer read the citizen's own words for this issue?
 *
 * THE TEXT IS THE CITIZEN'S, AND IT TRAVELS NO FURTHER THAN IT MUST.
 * A complaint split across departments means an officer can hold one task on a
 * case whose other parts are nothing to do with them - a pothole officer on a
 * complaint that also reports something at a women's shelter. They need to see
 * THAT the other parts exist, to understand why their task waits; they do not
 * need to read them.
 *
 * Three ways to be entitled, and nothing else:
 *
 *   1. THE ISSUE IS THEIRS. It was routed to their department, so the work is
 *      theirs to do and the words are how they do it. This holds even on a
 *      protected category - withholding the text from the people who must act
 *      on it would not protect the citizen, it would only lose the report.
 *
 *   2. IT IS THEIRS TO PLACE. An unresolved issue has no department precisely
 *      because the system could not place it, so there is no owning department
 *      to be entitled instead. The department holding the complaint is the one
 *      the review route lets rule on it, and they cannot rule on words they
 *      cannot read.
 *
 *   3. Nothing else. Holding the complaint does NOT entitle an officer to read
 *      another department's part of it.
 *
 * Case 3 then reports WHICH refusal applies: a protected category is named as
 * such, because that is a different fact from simple departmental scope and an
 * officer should not read it as an oversight.
 *
 * @param {object} issue
 * @param {object} context
 * @param {string} context.officerDepartmentId  from the verified session
 * @param {string|null} context.caseDepartmentId  the complaint's own department
 * @param {(categoryId: string|null) => string|null} context.release
 *        the category gate - policy/categoryRelease.js's categoryRelease
 * @returns {null|string} null when readable, else an ISSUE_WITHHELD code
 */
export function issueTextWithheld(issue, context = {}) {
  const own = context.officerDepartmentId ?? null
  if (!issue || !own) return ISSUE_WITHHELD.OTHER_DEPARTMENT

  // 1. Their own department's work.
  if (issue.departmentId && issue.departmentId === own) return null

  // 2. Unplaced, and they hold the complaint it belongs to.
  if (!issue.departmentId && context.caseDepartmentId === own) return null

  // 3. Someone else's part. The text is withheld either way; the code only
  //    says WHICH fact withheld it, and an officer reading "protected
  //    category" about a part that simply has no category would be told
  //    something untrue.
  //
  //    An issue with no category id was never placed - that is departmental
  //    scope, not a marking. An issue that HAS one is put to the release gate,
  //    which fails closed on a protected category, an id the loaded master
  //    does not carry, and an unloaded master alike.
  if (!issue.categoryId) return ISSUE_WITHHELD.OTHER_DEPARTMENT
  const release = typeof context.release === 'function' ? context.release : () => null
  return release(issue.categoryId) === null
    ? ISSUE_WITHHELD.OTHER_DEPARTMENT
    : ISSUE_WITHHELD.RESTRICTED_CATEGORY
}

/**
 * One issue stripped to what any officer on the case may know about it.
 *
 * WHAT SURVIVES: whose it is, what is happening to it, and when it is due.
 * That is everything the drawer needs to explain a blocked task and nothing
 * more.
 *
 * WHAT DOES NOT: the citizen's own words, the internal resolution reason, and
 * the category - on a protected case the category name IS the sensitive fact,
 * so it is dropped for both refusals rather than for only one.
 */
export function toWithheldOfficerIssue(issue, lookups, withheld) {
  return {
    id: issue.id,
    departmentId: issue.departmentId,
    department: departmentName(lookups, issue.departmentId),
    reviewState: issue.reviewState,
    status: issue.status,
    dueAt: issue.dueAt ?? null,
    withheld,
  }
}

/**
 * One issue, as an officer of the department that owes it may see it.
 *
 * Carries the ids, because departmental work is done against them, and the
 * internal reason, because an officer deciding what to do about an unresolved
 * issue needs to know why the system could not place it. Still no raw policy
 * flags blob.
 */
export function toOfficerIssue(issue, lookups) {
  if (!issue) return null
  return {
    id: issue.id,
    issueKey: issue.issueKey,
    issue: issue.issueText,
    categoryId: issue.categoryId,
    category: categoryName(lookups, issue.categoryId),
    subcategory: issue.subcategory ?? null,
    departmentId: issue.departmentId,
    department: departmentName(lookups, issue.departmentId),
    reviewState: issue.reviewState,
    status: issue.status,
    priority: issue.priority ?? null,
    slaDays: issue.slaDays ?? null,
    dueAt: issue.dueAt ?? null,
    source: issue.source,
    // The internal code, for staff. Never sent to a citizen.
    reason: issue.resolutionReason ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    // Present on every entry so a reader never has to infer which form they
    // were given. Null is the full one.
    withheld: null,
  }
}

/**
 * The issue list for one officer: full entries for their own work, redacted
 * ones for everybody else's.
 *
 * ONE ENTRY PER ISSUE EITHER WAY. A redacted part is still listed, because
 * "this complaint has three parts and one of them is Water Supply's" is what
 * makes a blocked task comprehensible. Dropping it entirely would leave the
 * drawer unable to explain itself.
 */
export function toOfficerIssueList(issues, lookups, context) {
  return (Array.isArray(issues) ? issues : []).map((issue) => {
    const withheld = issueTextWithheld(issue, context)
    return withheld === null
      ? toOfficerIssue(issue, lookups)
      : toWithheldOfficerIssue(issue, lookups, withheld)
  })
}

/**
 * How far along the whole complaint is, counted across every department task.
 *
 * COUNTS ONLY. No task id, no title, no department and no owner: a citizen is
 * owed progress, and a task board is somebody else's screen. `total: 0` is the
 * honest answer for a complaint that has no department tasks, which is every
 * single-issue and every legacy complaint.
 */
export function toCitizenProgress(tasks = []) {
  const rows = Array.isArray(tasks) ? tasks : []
  const count = (...statuses) => rows.filter((task) => statuses.includes(task.status)).length
  const done = count('done')
  return {
    total: rows.length,
    done,
    inProgress: count('in_progress'),
    waiting: count('blocked'),
    ready: count('ready'),
    cancelled: count('cancelled'),
    // Whole percent, or null when there is nothing to measure. Never rounded
    // up to 100 while work remains: a citizen reading "100%" on an open
    // complaint would reasonably believe it was finished.
    percentComplete: rows.length === 0 ? null : Math.floor((done / rows.length) * 100),
  }
}

/**
 * The routing block that hangs off a citizen's complaint detail.
 *
 * ADDITIVE AND BACKWARD COMPATIBLE: it is a SIBLING of `data`, never a field
 * inside it, because several suites pin the citizen grievance projection's key
 * set exactly. A client that does not know about it is unaffected.
 */
export function toCitizenRouting({ routingMode, issues = [], tasks = [] }, lookups) {
  const rows = Array.isArray(issues) ? issues : []
  return {
    mode: routingMode ?? 'SINGLE',
    needsReview: rows.some((issue) => issue.reviewState === 'NEEDS_REVIEW'),
    issues: rows.map((issue) => toCitizenIssue(issue, lookups)),
    progress: toCitizenProgress(tasks),
  }
}
