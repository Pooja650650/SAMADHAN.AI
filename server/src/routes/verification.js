import { Router } from 'express'
import { HttpError } from '../errors.js'
import {
  addTimelineEvent,
  createVerification,
  findEvidenceReuse,
  getGrievance,
  getGrievanceDepartmentId,
  getVerificationById,
  listAllEvidence,
  listVerificationsFor,
  newVerificationId,
  reviewVerification,
} from '../repository.js'
import { evidenceRelease } from '../policy/evidenceRelease.js'
import { OUTCOMES, assessEvidence, describeOutcome } from '../policy/evidenceSignals.js'
import { clean } from '../validation.js'

// ---------------------------------------------------------------------------
// FIELD VERIFICATION (HackFusion extension 04) - the officer's routes.
//
// "Show the officer what matched, what looks suspicious and what remains
//  uncertain. Send doubtful evidence to a human reviewer. An AI assessment
//  alone cannot prove that a repair happened."
//
// THE LAST SENTENCE IS A ROUTING RULE, NOT A DISCLAIMER. There is no endpoint
// here that marks a repair verified, and none that closes a grievance. The
// most this API can do is record what the signals appear to show and who
// looked at it. Closure remains where it was - the admin status route, which
// extension 03 already guards with the outstanding-task rule.
//
// OFFICER-ONLY AND DEPARTMENT-SCOPED, by the mount in index.js plus a
// per-grievance department check read from the database. Evidence is the most
// sensitive material this system holds; the scope is re-established on every
// request rather than inherited from a list the caller was shown earlier.
//
// EVIDENCE BYTES NEVER TRAVEL THROUGH THESE ROUTES. They return findings,
// reason codes and identifiers. The existing, already-authorised evidence file
// route in myDepartment.js remains the only way to fetch an image.
// ---------------------------------------------------------------------------

export const verificationRouter = Router()

function ownDepartment(req) {
  const own = typeof req.user?.departmentId === 'string' ? req.user.departmentId.trim() : ''
  if (own === '') throw new HttpError(403, 'Your account is not assigned to a department.')
  return own
}

/**
 * THE PROTECTED-CATEGORY GATE, APPLIED HERE TOO.
 *
 * WHAT THIS FIXES. These routes went in without it, and a pre-commit review
 * found the consequence: for a complaint in a `sensitive` or
 * `identity_hiding` category - or one never assessed, or one whose official
 * lookups are not loaded - the evidence LIST route in myDepartment.js refuses,
 * and this router answered anyway. It returned per-photograph capture times,
 * whether a location was recorded, the GPS source, file sizes, roles and a
 * full comparison, for exactly the cases the policy exists to withhold.
 *
 * METADATA IS LESS THAN AN IMAGE AND IT IS NOT NOTHING. When a photograph on a
 * protected case was taken says when someone was somewhere; whether a location
 * was recorded says whether that is discoverable at all. The policy's own rule
 * is that every uncertainty is a refusal, and a weaker rule invented for the
 * metadata surface would be a second policy, which is how two gates start
 * disagreeing.
 *
 * SO THE SAME FUNCTION DECIDES, imported from policy/evidenceRelease.js -
 * there is one implementation and both routers call it.
 *
 * AND IT IS CHECKED HERE, inside the one helper every route in this file uses
 * to resolve a complaint, rather than remembered separately at four call
 * sites. A gate a caller can forget is a gate that will be forgotten.
 */
function departmentGrievance(req) {
  const own = ownDepartment(req)
  const grievance = getGrievance(req.params.id)
  if (!grievance) throw new HttpError(404, 'Complaint not found.')
  const department = getGrievanceDepartmentId(grievance.id)
  if (department !== own) {
    throw new HttpError(403, 'This complaint belongs to another department.')
  }
  requireReleasable(grievance.id)
  return grievance
}

/**
 * Refuse unless this complaint's evidence may be released to officers.
 *
 * 403 AND THE POLICY'S OWN SENTENCE. The list route answers 200 with an empty
 * array and an explanation, because it is answering "what is attached" and
 * "nothing you may see" is a real answer to that. These routes are asked to
 * COMPARE evidence, and there is no honest empty-handed version of a
 * comparison - an UNCERTAIN finding on a case whose photographs were withheld
 * would read as a fact about the evidence rather than about the officer's
 * permissions. So it refuses, and says which of the three reasons applied.
 */
function requireReleasable(grievanceId) {
  const withheld = evidenceRelease(grievanceId)
  if (withheld !== null) {
    throw new HttpError(403, withheld.reason, { code: withheld.code })
  }
}

/**
 * Raw evidence rows speak snake_case; the signals engine speaks camelCase.
 *
 * THE PROJECTION IS NARROW ON PURPOSE. It carries the hash, the sizes and the
 * metadata the comparison needs - never the storage key, never the uploader,
 * never the display name a citizen chose.
 */
const toSignalRow = (row) =>
  row
    ? {
        id: row.id,
        sha256: row.sha256,
        role: row.evidence_role ?? null,
        taskId: row.task_id ?? null,
        mimeType: row.mime_type,
        byteSize: row.byte_size,
        capturedAt: row.captured_at ?? null,
        gpsLatitude: typeof row.gps_latitude === 'number' ? row.gps_latitude : null,
        gpsLongitude: typeof row.gps_longitude === 'number' ? row.gps_longitude : null,
        gpsAccuracyM: typeof row.gps_accuracy_m === 'number' ? row.gps_accuracy_m : null,
        gpsSource: row.gps_source ?? null,
        status: row.status,
        createdAt: row.created_at,
      }
    : null

/** Pick the before/after pair a check should compare. Newest of each role. */
function selectPair(rows, { beforeId = null, afterId = null } = {}) {
  const usable = rows.filter((row) => row.status !== 'withdrawn')
  const byId = (id) => usable.find((row) => row.id === id) ?? null
  const newestWithRole = (role) =>
    usable.filter((row) => row.role === role).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null

  return {
    before: beforeId ? byId(beforeId) : newestWithRole('before'),
    after: afterId ? byId(afterId) : newestWithRole('after'),
  }
}

// ===========================================================================
// Reading
// ===========================================================================

/**
 * GET /api/my-department/grievances/:id/verification
 *
 * What the evidence on this case appears to show, plus every finding already
 * recorded. READ-ONLY: it computes a preview but writes nothing, so opening a
 * case costs no history.
 */
verificationRouter.get('/grievances/:id/verification', (req, res) => {
  const grievance = departmentGrievance(req)
  const rows = listAllEvidence(grievance.id).map(toSignalRow)
  const { before, after } = selectPair(rows)

  const hashes = rows.filter((r) => r.status !== 'withdrawn').map((r) => r.sha256)
  const reusedHashes = findEvidenceReuse(grievance.id, hashes)

  const preview = assessEvidence({
    before,
    after,
    complaintCreatedAt: grievance.createdAt,
    reusedHashes,
    allEvidence: rows,
  })

  res.json({
    data: {
      grievanceId: grievance.id,
      // The narrow projection - no storage keys, no uploader ids.
      evidence: rows.map((r) => ({
        id: r.id,
        role: r.role,
        taskId: r.taskId,
        mimeType: r.mimeType,
        byteSize: r.byteSize,
        capturedAt: r.capturedAt,
        hasLocation: r.gpsLatitude !== null && r.gpsLongitude !== null,
        gpsSource: r.gpsSource,
        status: r.status,
        createdAt: r.createdAt,
      })),
      pair: { beforeId: before?.id ?? null, afterId: after?.id ?? null },
      preview: { ...preview, summary: describeOutcome(preview.outcome) },
      // COUNT AND IDS ONLY. An officer learns THAT a photograph is reused
      // without being handed another department's evidence record.
      reuse: reusedHashes.map((entry) => ({ otherGrievanceCount: entry.grievanceIds.length })),
      history: listVerificationsFor(grievance.id),
    },
  })
})

// ===========================================================================
// Recording a finding
// ===========================================================================

/**
 * POST /api/my-department/grievances/:id/verification
 *
 * Run the comparison and APPEND the finding. Re-running writes a new row, so
 * what the system concluded, and when, is never overwritten.
 *
 * IT DOES NOT DECIDE ANYTHING. `reviewerRequired` comes back true for every
 * outcome, including MATCHED.
 */
verificationRouter.post('/grievances/:id/verification', (req, res) => {
  const grievance = departmentGrievance(req)
  const rows = listAllEvidence(grievance.id).map(toSignalRow)

  const beforeId = clean(req.body?.beforeEvidenceId, 64) || null
  const afterId = clean(req.body?.afterEvidenceId, 64) || null
  const { before, after } = selectPair(rows, { beforeId, afterId })

  if (beforeId && !before) throw new HttpError(400, 'That before photograph is not on this complaint.')
  if (afterId && !after) throw new HttpError(400, 'That after photograph is not on this complaint.')
  if (!before && !after) {
    throw new HttpError(409, 'There is no evidence on this complaint to compare.', {
      code: 'NO_EVIDENCE',
    })
  }

  const hashes = rows.filter((r) => r.status !== 'withdrawn').map((r) => r.sha256)
  const assessment = assessEvidence({
    before,
    after,
    complaintCreatedAt: grievance.createdAt,
    reusedHashes: findEvidenceReuse(grievance.id, hashes),
    allEvidence: rows,
  })

  const at = new Date().toISOString()
  const findings = {
    outcome: assessment.outcome,
    reasons: assessment.reasons,
    signals: assessment.signals,
    // Which task this repair belongs to, when the evidence names one.
    taskId: after?.taskId ?? before?.taskId ?? null,
    assessedBy: 'deterministic-signals-v1',
  }

  const created = createVerification({
    id: newVerificationId(),
    grievanceId: grievance.id,
    taskId: after?.taskId ?? before?.taskId ?? null,
    beforeEvidenceId: before?.id ?? null,
    afterEvidenceId: after?.id ?? null,
    outcome: assessment.outcome,
    reviewerRequired: true,
    findingsJson: JSON.stringify(findings).slice(0, 8000),
    createdAt: at,
  })

  // The case timeline records that a check ran and what it concluded - never
  // the evidence itself. `type: 'human'` keeps it out of citizen projections,
  // which expose only `type: 'citizen'`.
  addTimelineEvent(grievance.id, {
    at,
    actor: 'Evidence Check',
    action: `Evidence comparison: ${assessment.outcome}`,
    note: describeOutcome(assessment.outcome),
    type: 'human',
  })

  res.status(201).json({ data: { ...created, summary: describeOutcome(assessment.outcome) } })
})

// ===========================================================================
// Human review
// ===========================================================================

/**
 * POST /api/my-department/verification/:verificationId/review
 *
 * A PERSON records that they looked. This is the only thing that can satisfy
 * a finding, and it requires an authenticated officer of the owning
 * department.
 *
 * THE OUTCOME IS NOT REWRITTEN. The officer's conclusion is recorded as a
 * timeline note beside the finding; overwriting SUSPICIOUS with MATCHED would
 * erase the very observation that prompted the review.
 */
verificationRouter.post('/verification/:verificationId/review', (req, res) => {
  const existing = getVerificationById(req.params.verificationId)
  if (!existing) throw new HttpError(404, 'Verification not found.')

  const own = ownDepartment(req)
  const department = getGrievanceDepartmentId(existing.grievanceId)
  if (department !== own) {
    throw new HttpError(403, 'This complaint belongs to another department.')
  }
  // THE SAME GATE, on the one route that resolves a complaint through a
  // finding id rather than through departmentGrievance(). A case can become
  // protected after a finding was recorded - a category correction is an
  // ordinary thing - and the review surface must follow the case as it is now.
  requireReleasable(existing.grievanceId)

  const note = clean(req.body?.note, 1000)
  if (!note) {
    throw new HttpError(400, 'A review needs a note saying what you concluded.', {
      code: 'REVIEW_NOTE_REQUIRED',
    })
  }

  const at = new Date().toISOString()
  const result = reviewVerification(existing.id, { reviewedBy: req.user.id, reviewedAt: at })
  if (!result.ok) {
    throw new HttpError(409, 'Another officer has already reviewed this finding.', {
      code: result.reason,
    })
  }

  addTimelineEvent(existing.grievanceId, {
    at,
    actor: 'Officer',
    action: 'Evidence reviewed',
    note,
    type: 'human',
  })

  res.json({ data: result.verification })
})

/**
 * POST /api/my-department/grievances/:id/verification/request-evidence
 *
 * "A missing timestamp or an unclear image is a reason to ask for more
 *  evidence. It does not prove that someone cheated."
 *
 * The normal next step for an UNCERTAIN finding, and the reason this is a
 * first-class action rather than a free-text note: asking again must be as
 * easy as accepting, or an officer under time pressure will accept.
 *
 * It records the request on the case. It does NOT notify the citizen here -
 * that would need the notification policy gate and a decision about what a
 * citizen may be told about an evidence doubt, which is deferred rather than
 * guessed at.
 */
verificationRouter.post('/grievances/:id/verification/request-evidence', (req, res) => {
  const grievance = departmentGrievance(req)
  const reason = clean(req.body?.note, 1000)
  if (!reason) {
    throw new HttpError(400, 'Say what further evidence is needed.', {
      code: 'REQUEST_REASON_REQUIRED',
    })
  }

  const at = new Date().toISOString()
  addTimelineEvent(grievance.id, {
    at,
    actor: 'Officer',
    action: 'More evidence requested',
    note: reason,
    type: 'human',
  })

  res.status(201).json({ data: { grievanceId: grievance.id, requestedAt: at, note: reason } })
})

export const VERIFICATION_OUTCOMES = OUTCOMES
