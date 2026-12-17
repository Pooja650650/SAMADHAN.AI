import { config } from './config.js'
import { findDuplicateCandidates } from './data/duplicateSearch.js'
import { recordDuplicateSuggestions } from './data/duplicateSuggestions.js'
import { getLookups } from './data/lookupStore.js'
import { requireDatabase } from './db.js'
import { evaluatePolicy } from './policy/gate.js'
import { DECISIONS } from './policy/rules.js'
import { appendAudit } from './repository.js'

// ---------------------------------------------------------------------------
// SUGGEST_DUPLICATE policy evaluation - OBSERVE ONLY.
//
// THE ONE RULE THIS MODULE EXISTS TO KEEP: finding a possible duplicate
// changes nothing about either complaint. Not the status, not the priority,
// not the assignment, not the timeline, not the reference number - and above
// all, nothing is merged or linked. The only thing this module writes is one
// row in the append-only audit log saying what was observed and what the
// policy gate said about observing it.
//
// Both reference numbers survive untouched because neither grievance row is
// written to at all. That is a property of the code shape, not a promise.
//
// WHY A SUGGESTION IS NOT A MERGE
//
// The gate's normal answer here is ALLOW/G8, and ALLOW means exactly one
// thing: the AI was permitted to SUGGEST. MERGE_DUPLICATE is a different
// action and is stopped unconditionally by rule P5 in policy/gate.js, for
// every actor, every category and every confidence. This module never names
// that action, and the human-confirmed linking that would act on a suggestion
// does not exist yet. An ALLOW recorded here can never be replayed as
// authorisation to merge, because nothing reads these rows as authorisation.
//
// NO MODEL IS INVOLVED. Candidate search is lexical and deterministic: the
// same complaints always produce the same suggestion. No LLM is called, and
// `model` is recorded as null rather than invented.
//
// D1 - NO INVENTED DECISION WHEN LOOKUPS ARE UNAVAILABLE
//
// Exactly as in notifyPolicy.js. With no resolved category there is no policy
// to apply, so nothing is evaluated: no gate call, no audit row, no review
// demand. Evaluating anyway would return G4c HUMAN_REVIEW for every intake and
// fill the Needs Attention queue with cases the system never actually judged.
//
// SENSITIVE AND IDENTITY-HIDDEN CATEGORIES ARE NOT SEARCHED AT ALL
//
// Not filtered afterwards - refused before the search starts. Reading one
// sensitive complaint in order to compare it with another is the disclosure
// this is meant to avoid, and a filter applied after retrieval has already
// read the text. The flags come from the Category Master through
// lookups.getPolicyFlags, which is the single source of truth for them.
//
// ORDER AND TRANSACTION SEMANTICS
//
// The grievance is already committed by the time this runs. The audit row is
// a single independent INSERT inside a try/catch, in no new transaction, so an
// audit failure costs the evidence and nothing else - it can never roll back,
// alter or lose a citizen's complaint.
//
// ---------------------------------------------------------------------------
// STEP 1 LIMITATION - READ THIS BEFORE BUILDING ON IT
//
// THIS MODULE DOES NOT PROVIDE A DUPLICATE-REVIEW WORKFLOW. It provides
// evidence that a comparison happened, and nothing more. Specifically:
//
//   * The candidate ids exist ONLY in the object returned by
//     observeDuplicates(). They are never persisted.
//   * The pipeline DISCARDS that return value (see observeDuplicatesSafely in
//     agents/pipeline.js), so in production the ids are computed and dropped.
//   * The audit row records WHAT was decided about suggesting a duplicate, but
//     NOT WHICH complaint was matched. The audit schema's field allowlist has
//     no place for a candidate reference, and `recordId` already names the
//     complaint being assessed.
//   * An ALLOW therefore reaches no queue. ALLOW/G8 carries
//     requiresHumanReview=false, and the review queue selects on
//     requires_human_review=1, so a suggestion is not surfaced to any officer
//     by any existing screen.
//
// That is INTENTIONAL for an observe-only step: nothing can act on a
// suggestion, so nothing can go wrong with one. It is also why nobody should
// describe Step 1 as duplicate detection that officers can use - today it is
// duplicate detection that officers cannot see.
//
// STEP 2 must therefore design, and get approved, a mechanism that is
// authorised, recoverable and human-reviewable - persistence for the matched
// pair, a route that exposes it to officers only, and explicit human
// confirmation - BEFORE any linking exists. Rule P5 continues to refuse
// MERGE_DUPLICATE unconditionally in the meantime.
// ---------------------------------------------------------------------------

/** The agent label recorded on the audit row. Never an agent_runs label. */
export const DUPLICATE_AGENT = 'duplicate-agent'

/** Why an intake was not evaluated. Each one is a safe, silent no-op. */
export const OBSERVE_OUTCOMES = Object.freeze({
  /** The gate allowed it, candidates were found, and one audit row was written. */
  OBSERVED: 'OBSERVED',
  /**
   * The gate did not return ALLOW, so nothing was retrieved. The refusal is
   * recorded; `observed` is false and no candidate id exists to return.
   */
  POLICY_REFUSED: 'POLICY_REFUSED',
  NO_CANDIDATES: 'NO_CANDIDATES',
  POLICY_UNAVAILABLE: 'POLICY_UNAVAILABLE',
  SENSITIVE_CATEGORY: 'SENSITIVE_CATEGORY',
  IDENTITY_HIDDEN_CATEGORY: 'IDENTITY_HIDDEN_CATEGORY',
  SEARCH_SKIPPED: 'SEARCH_SKIPPED',
  AUDIT_FAILED: 'AUDIT_FAILED',
})

/**
 * The official policy flags for a category, or null when the gate cannot be
 * asked. Never throws: a broken lookup is "unavailable", not an error.
 *
 * Deliberately a local copy of the same helper in notifyPolicy.js. Sharing it
 * would mean editing that module, and a working observe-only feature is not
 * worth touching to save nine lines.
 */
function readPolicySource(categoryId, lookups) {
  if (typeof categoryId !== 'string' || categoryId === '') return null
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') return null
  try {
    const flags = lookups.getPolicyFlags(categoryId)
    return flags && typeof flags === 'object' ? flags : null
  } catch {
    return null
  }
}

/**
 * Ask the gate whether this actor may suggest a duplicate on this category, or
 * return null when policy cannot be applied. Pure apart from the injected
 * lookups.
 *
 * No confidence is passed. Confidence in the gate means classification
 * confidence, and a lexical overlap score is a different quantity; supplying
 * it would let rule P4 fire on a number it was never meant to read.
 *
 * @returns {object|null} the gate result, or null when evaluation was skipped
 */
export function evaluateDuplicatePolicy({ actor, categoryId, lookups }) {
  const policySource = readPolicySource(categoryId, lookups)
  if (policySource === null) return null // D1: unavailable, so nothing is claimed

  return evaluatePolicy({
    actor,
    requestedAction: 'SUGGEST_DUPLICATE',
    categoryId,
    policySource,
  })
}

/**
 * Write the one audit row this module is allowed to write.
 *
 * NEVER THROWS. An audit failure costs the evidence and nothing else: the
 * grievance is already committed, this is a single independent INSERT in no
 * new transaction, and the caller is told by the return value rather than by
 * an exception that would travel back into the intake.
 *
 * Only the error MESSAGE is logged - never complaint text, never a candidate
 * id, never a score, never a credential.
 *
 * @returns {boolean} true when the row was persisted
 */
function recordDecision({ grievance, actor, at, decision }) {
  try {
    appendAudit(
      {
        actor,
        at,
        action: 'SUGGEST_DUPLICATE',
        decision: decision.decision,
        ruleId: decision.ruleId,
        requiresHumanReview: decision.requiresHumanReview,
        anonymiseIdentity: decision.anonymiseIdentity,
        categoryId: grievance.categoryId,
        agent: DUPLICATE_AGENT,
        // Lexical and deterministic. No model ran, so none is claimed.
        model: null,
        recordId: grievance.id,
      },
      { grievanceId: grievance.id },
    )
    return true
  } catch (error) {
    console.warn(`[duplicate-policy] decision not recorded: ${error.message}`)
    return false
  }
}

/**
 * The result shape.
 *
 * `observed` is true for exactly ONE status: a suggestion that the gate
 * ALLOWED, that found candidates, and that was successfully recorded. A
 * refusal, a skipped search and a failed audit are all `observed: false`, so a
 * caller reading the boolean can never mistake a blocked attempt for a
 * suggestion that stands.
 */
function outcome(status, extra = {}) {
  return Object.freeze({
    status,
    observed: status === OBSERVE_OUTCOMES.OBSERVED,
    candidateCount: 0,
    candidateIds: Object.freeze([]),
    decision: null,
    ruleId: null,
    requiresHumanReview: null,
    searchReason: null,
    // null means 'not attempted on this path'; a boolean means it was tried.
    suggestionsRecorded: null,
    ...extra,
  })
}

/**
 * Look for possible duplicates of a freshly created complaint and record what
 * the policy gate said about suggesting them. Writes at most one audit row and
 * nothing else, ever.
 *
 * @param {object} grievance  the committed grievance, plus the category id
 *        resolved by the assessment: { id, categoryId, title, description,
 *        location, broadLocationTaluka, createdAt }
 * @param {object} [context]
 * @param {string} [context.actor]     ACTORS member; AI_SYSTEM by default
 * @param {object} [context.lookups]   defaults to the current snapshot
 * @param {object} [context.database]  defaults to the application database
 * @param {object} [context.settings]  defaults to config.duplicate
 * @param {string} [context.at]        audit timestamp; defaults to now
 * @returns {Readonly<object>} what happened. Carries ids and counts only -
 *          never complaint text, and never a citizen's details.
 */
export function observeDuplicates(grievance, context = {}) {
  const {
    actor = 'AI_SYSTEM',
    lookups = getLookups(),
    // Resolved at CALL time, and only when the caller supplied no handle, so
    // an uninitialized database fails with an actionable message instead of a
    // null dereference. Every test passes its own handle and never reaches it.
    database = requireDatabase(),
    settings = config.duplicate,
    at = new Date().toISOString(),
  } = context

  if (typeof grievance !== 'object' || grievance === null) {
    return outcome(OBSERVE_OUTCOMES.SEARCH_SKIPPED, { searchReason: 'INVALID_INPUT' })
  }

  // D1 first: with no applicable policy there is nothing to evaluate, and
  // nothing may be read on the strength of a category the system cannot
  // resolve.
  const policySource = readPolicySource(grievance.categoryId, lookups)
  if (policySource === null) return outcome(OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)

  // REFUSED BEFORE RETRIEVAL, not filtered after it.
  if (policySource.sensitive === true) return outcome(OBSERVE_OUTCOMES.SENSITIVE_CATEGORY)
  if (policySource.identityHiding === true) {
    return outcome(OBSERVE_OUTCOMES.IDENTITY_HIDDEN_CATEGORY)
  }

  // -------------------------------------------------------------------------
  // AUTHORISE FIRST, THEN RETRIEVE. The gate is asked BEFORE a single row of
  // anyone else's complaint is read.
  //
  // This order is the whole point. Searching first and asking afterwards means
  // a principal the gate goes on to refuse has already caused other citizens'
  // complaints to be read and their ids assembled in memory - the refusal then
  // decides only whether to admit it. For a CITIZEN actor the gate returns
  // BLOCK/A1, so under the old order a blocked caller still received candidate
  // ids. Nothing reachable in production did that, but the function takes an
  // `actor` argument, and an authorisation check that runs after the act it
  // authorises is not an authorisation check.
  //
  // ONLY ALLOW PROCEEDS. That is the gate's own contract, not a new rule
  // invented here: policy/gate.js defines `decision` as "may this action
  // proceed automatically, right now?" and guarantees that any answer other
  // than ALLOW implies requiresHumanReview. For SUGGEST_DUPLICATE the
  // reachable non-ALLOW answers are BLOCK (A1 citizen, G2 unknown actor) and
  // HUMAN_REVIEW (G3, a malformed or mismatched category policy record). G3 in
  // particular means policy could NOT be applied - reading other citizens'
  // complaints on the strength of a record the gate could not validate is
  // exactly the thing to refuse, so both non-ALLOW answers fail closed.
  // -------------------------------------------------------------------------
  const decision = evaluateDuplicatePolicy({ actor, categoryId: grievance.categoryId, lookups })
  if (decision === null) return outcome(OBSERVE_OUTCOMES.POLICY_UNAVAILABLE)

  if (decision.decision !== DECISIONS.ALLOW) {
    // Recorded, because a refused attempt is worth more in the audit trail
    // than silence - and recorded WITHOUT retrieving anything, so the row says
    // only that something was asked for and refused. There are no candidate
    // ids to leak, because none were ever read.
    recordDecision({ grievance, actor, at, decision })
    return outcome(OBSERVE_OUTCOMES.POLICY_REFUSED, {
      decision: decision.decision,
      ruleId: decision.ruleId,
      requiresHumanReview: decision.requiresHumanReview,
    })
  }

  const search = findDuplicateCandidates(database, grievance, {
    windowDays: settings?.windowDays,
    maxCandidates: settings?.maxCandidates,
    minScore: settings?.minScore,
  })

  if (search.reason !== null) {
    return outcome(OBSERVE_OUTCOMES.SEARCH_SKIPPED, { searchReason: search.reason })
  }
  // Nothing was suggested, so there is nothing to record. Writing "allowed to
  // suggest nothing" on every intake would bury the rows that mean something
  // under rows that do not.
  if (search.candidates.length === 0) return outcome(OBSERVE_OUTCOMES.NO_CANDIDATES)

  const candidateIds = Object.freeze(search.candidates.map((candidate) => candidate.id))

  if (!recordDecision({ grievance, actor, at, decision })) {
    return outcome(OBSERVE_OUTCOMES.AUDIT_FAILED, {
      candidateCount: search.candidates.length,
      candidateIds,
      decision: decision.decision,
      ruleId: decision.ruleId,
      requiresHumanReview: decision.requiresHumanReview,
    })
  }

  // Stage 2B-1. Reached ONLY here: the category resolved, it is neither
  // sensitive nor identity-hiding, the gate returned ALLOW, candidates were
  // found, and the decision was audited. Every earlier return is a path on
  // which nothing is stored.
  //
  // Suggestions only. This writes one table and links nothing: no status, no
  // timeline, no notification, no merge, and neither grievance row is touched,
  // so both reference numbers are untouched by construction.
  const suggestionsRecorded = persistSuggestions({
    database,
    grievance,
    candidates: search.candidates,
    at,
  })

  return outcome(OBSERVE_OUTCOMES.OBSERVED, {
    candidateCount: search.candidates.length,
    candidateIds,
    decision: decision.decision,
    ruleId: decision.ruleId,
    requiresHumanReview: decision.requiresHumanReview,
    suggestionsRecorded,
  })
}

/**
 * Store the suggestions, and never let storing them cost anything.
 *
 * SAME FAILURE CONTRACT AS THE AUDIT ROW. The grievance is already committed
 * and is not in any transaction opened here; a failure loses the record of
 * what was suggested and nothing else. The caller is told through the return
 * value - reported as `suggestionsRecorded` on the outcome - rather than by an
 * exception that would travel back into the intake.
 *
 * Only the error MESSAGE is logged: never complaint text, never a candidate
 * reference number, never a score.
 *
 * @returns {boolean} true when the suggestions were stored
 */
function persistSuggestions({ database, grievance, candidates, at }) {
  try {
    recordDuplicateSuggestions(database, {
      grievanceId: grievance.id,
      candidates,
      categoryId: grievance.categoryId,
      at,
    })
    return true
  } catch (error) {
    console.warn(`[duplicate-policy] suggestions not stored: ${error.message}`)
    return false
  }
}
