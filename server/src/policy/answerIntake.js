// ---------------------------------------------------------------------------
// ANSWERS, JUDGED AGAINST WHATEVER POLICY IS ACTIVE RIGHT NOW.
//
// This is the seam between policy/answerValidation.js (pure, knows the
// grammar) and the database (knows which version is active and what this
// category demands). Everything that writes an answer goes through here.
//
// THE THREE WAYS ANSWERS CHANGE, and they are genuinely different:
//
//   INTAKE        The citizen answered while filing. The category is not known
//                 until the assessment runs, so validation happens after it.
//   FOLLOW_UP     The citizen answered a question we asked afterwards. Earlier
//                 answers are kept; this one is merged over the top.
//   REVALIDATION  Nobody answered anything. A new policy version was activated
//                 and the EXISTING answers were re-judged against it.
//
// RE-VALIDATION NEVER TOUCHES AN ANSWER. It recomputes `invalid` and `missing`
// and writes those; `values` is carried across unchanged. That is what makes
// the README's two demands compatible - "revalidate using the active field
// definitions" and "preserve the original date, history, reference number and
// earlier decisions" - and it is why an answer of 340 sites, honest under V3's
// 1..500, becomes a question to ask again under V4's 1..100 rather than a
// deletion.
//
// A BAD ANSWER NEVER COSTS A CITIZEN THEIR REPORT. Nothing here can refuse an
// intake. The worst outcome is a recorded verdict saying a question still
// needs answering, which is precisely what the brief asks for: "Request
// missing information without losing a report or delaying urgent review."
// ---------------------------------------------------------------------------

import { getLookups } from '../data/lookupStore.js'
import {
  getActivePolicyFields,
  getGrievanceAnswersJson,
  listOpenGrievancesForRevalidation,
  recordGrievanceAnswers,
} from '../repository.js'
import {
  buildAnswersEnvelope,
  parseAnswersEnvelope,
  pendingQuestions,
  serialiseAnswers,
  validateAnswers,
} from './answerValidation.js'

/**
 * The required field ids for a category, from the ACTIVE snapshot.
 *
 * Reads through lookups.getPolicyFlags, which already parses `required_fields`
 * on the `|` separator and freezes the result, so the split rule lives in one
 * place rather than being re-implemented here.
 *
 * AN UNRESOLVED CATEGORY REQUIRES NOTHING. A complaint the assessment could
 * not categorise cannot be told which questions it owes, and inventing a list
 * would be worse than asking nothing.
 */
export function requiredFieldsFor(categoryId, lookups = null) {
  if (typeof categoryId !== 'string' || categoryId.trim() === '') return []
  try {
    const active = lookups ?? getLookups()
    const flags = active?.getPolicyFlags?.(categoryId)
    return flags?.requiredFields ? [...flags.requiredFields] : []
  } catch {
    return []
  }
}

/**
 * Judge a set of answers for one category without writing anything.
 *
 * Exported because two callers want the verdict and only one of them wants to
 * store it: the intake path persists, while a "what do you still need from
 * me?" read must not write a history row every time a citizen refreshes.
 */
export function assessAnswers(categoryId, values, { lookups = null } = {}) {
  const { policyVersion, fields } = getActivePolicyFields()
  const validation = validateAnswers(values, {
    fields,
    requiredFields: requiredFieldsFor(categoryId, lookups),
    policyVersion,
  })
  return { validation, fields, policyVersion, pending: pendingQuestions(validation, fields) }
}

/**
 * The questions a grievance still owes, read-only.
 *
 * @returns {{policyVersion, pending, invalid, missing, satisfied, answered}}
 */
export function questionsFor(grievanceId, categoryId, { lookups = null } = {}) {
  const stored = parseAnswersEnvelope(getGrievanceAnswersJson(grievanceId))
  const { validation, policyVersion, pending } = assessAnswers(categoryId, stored.values, {
    lookups,
  })
  return {
    policyVersion,
    pending,
    invalid: validation.invalid,
    missing: validation.missing,
    satisfied: validation.satisfied,
    // The field ids already answered acceptably - never the answers
    // themselves, so this stays usable in a list view.
    answered: Object.keys(stored.values).filter(
      (fieldId) => !validation.invalid.some((entry) => entry.fieldId === fieldId),
    ),
  }
}

/**
 * Merge new answers into whatever a grievance already holds, judge the result
 * against the active policy, and record both.
 *
 * MERGE, NEVER REPLACE. An answer the citizen gave in March is still theirs in
 * June; a follow-up supplies the fields it supplies and leaves the rest alone.
 * When a field IS answered again, the previous value is not lost either - the
 * append-only history row written in the same transaction holds it.
 *
 * @returns {{ok: true, validation, pending, policyVersion}
 *          |{ok: false, reason: 'TOO_LARGE'|'NOT_AN_OBJECT', message, limit?, bytes?}}
 */
export function recordAnswers(grievanceId, categoryId, incoming, { source, at, lookups = null } = {}) {
  if (incoming !== undefined && (typeof incoming !== 'object' || incoming === null || Array.isArray(incoming))) {
    return {
      ok: false,
      reason: 'NOT_AN_OBJECT',
      message: 'answers must be an object of fieldId to answer',
    }
  }

  const stored = parseAnswersEnvelope(getGrievanceAnswersJson(grievanceId))
  const merged = { ...stored.values, ...(incoming ?? {}) }

  const { validation, fields, policyVersion } = assessAnswers(categoryId, merged, { lookups })

  // NOTHING TO SAY, SO NOTHING IS WRITTEN. No answers were ever given, nothing
  // is required and nothing is invalid - an ordinary complaint in a category
  // that asks no questions. Storing an empty envelope would put a row of
  // punctuation on every such grievance and a history entry behind it, which
  // is noise rather than record-keeping. The column stays NULL, which is the
  // honest value: this complaint has never been asked anything.
  if (
    Object.keys(validation.values).length === 0 &&
    validation.missing.length === 0 &&
    validation.invalid.length === 0
  ) {
    return { ok: true, skipped: true, validation, policyVersion, pending: [] }
  }

  const envelope = buildAnswersEnvelope(validation, at)

  // THE SIZE BOUND IS CHECKED BEFORE ANY WRITE, so an oversized payload is
  // refused with the row untouched rather than rolled back from inside a
  // transaction.
  const serialised = serialiseAnswers(envelope)
  if (!serialised.ok) {
    return {
      ok: false,
      reason: 'TOO_LARGE',
      message: serialised.message,
      bytes: serialised.bytes,
      limit: serialised.limit,
    }
  }

  // The raw payload for THIS moment. For a revalidation nothing new arrived,
  // so the merged set is what was examined - which is the honest record.
  const raw = serialiseAnswers(source === 'REVALIDATION' ? merged : (incoming ?? {}))
  const verdict = serialiseAnswers({
    invalid: validation.invalid,
    missing: validation.missing,
    unknown: validation.unknown,
  })
  if (!raw.ok || !verdict.ok) {
    return {
      ok: false,
      reason: 'TOO_LARGE',
      message: raw.ok ? verdict.message : raw.message,
      bytes: raw.ok ? verdict.bytes : raw.bytes,
      limit: serialised.limit,
    }
  }

  recordGrievanceAnswers(grievanceId, {
    envelopeJson: serialised.json,
    rawJson: raw.json,
    verdictJson: verdict.json,
    source,
    policyVersion,
    satisfied: validation.satisfied,
    at,
  })

  return {
    ok: true,
    validation,
    policyVersion,
    pending: pendingQuestions(validation, fields),
  }
}

/**
 * Re-judge every OPEN case against the policy version that has just become
 * active (HackFusion extension 01).
 *
 * "Re-evaluate open cases on activation, including overdue cases. Preserve the
 * original date, history, reference number and earlier decisions."
 *
 * WHAT CHANGES: the verdict - which questions are now unanswered or no longer
 * acceptable. WHAT NEVER CHANGES: the answers, the reference number, the
 * original createdAt, the timeline, and every earlier decision. This function
 * writes exactly two things per case, `answers_json` and one append-only
 * history row, and touches no other column.
 *
 * ONLY CASES THAT HAVE SOMETHING TO RE-JUDGE. A grievance with no answers and
 * no required fields is skipped outright, so activating a version on a
 * database of ordinary complaints writes nothing at all and the operation
 * stays cheap.
 *
 * ONE CASE'S FAILURE NEVER STOPS THE SWEEP. A single unreadable envelope is
 * counted and reported; the remaining cases are still re-judged. An activation
 * has already committed by the time this runs, so throwing here would leave
 * the operator with a policy that is live and a sweep that half happened,
 * reported as a total failure.
 *
 * @returns {{examined, rewritten, unchanged, nowIncomplete, failed, errors}}
 */
export function revalidateOpenGrievances({ at, lookups = null, limit = 5000 } = {}) {
  const summary = {
    examined: 0,
    rewritten: 0,
    unchanged: 0,
    nowIncomplete: 0,
    failed: 0,
    errors: [],
  }

  let rows
  try {
    rows = listOpenGrievancesForRevalidation(limit)
  } catch {
    // A database without the v6 column cannot be re-validated, and that is not
    // a reason to fail an activation that already succeeded.
    return summary
  }

  for (const row of rows) {
    const stored = parseAnswersEnvelope(row.answersJson)
    const required = requiredFieldsFor(row.categoryId, lookups)
    const hasAnswers = Object.keys(stored.values).length > 0

    // Nothing to re-judge: no answers were ever given and this category asks
    // for nothing. Skipping keeps the sweep proportional to the work that
    // actually exists.
    if (!hasAnswers && required.length === 0) continue

    summary.examined += 1
    try {
      const result = recordAnswers(row.id, row.categoryId, undefined, {
        source: 'REVALIDATION',
        at,
        lookups,
      })
      if (!result.ok) {
        summary.failed += 1
        summary.errors.push({ grievanceId: row.id, reason: result.reason })
        continue
      }
      const wasSatisfied = stored.invalid.length === 0 && stored.missing.length === 0
      if (result.validation.satisfied === wasSatisfied) summary.unchanged += 1
      else summary.rewritten += 1
      if (!result.validation.satisfied) summary.nowIncomplete += 1
    } catch (error) {
      summary.failed += 1
      summary.errors.push({ grievanceId: row.id, reason: error.message?.slice(0, 200) ?? 'unknown' })
    }
  }

  return summary
}
