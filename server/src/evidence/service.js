import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { config } from '../config.js'
import { HttpError } from '../errors.js'
import {
  addTimelineEvent,
  countEvidence,
  countEvidenceWithHash,
  getEvidence,
  recordEvidence,
  withdrawEvidenceRecord,
} from '../repository.js'
import { EvidenceStorageError, openEvidence, removeEvidence, storeEvidence } from './storage.js'
import {
  ALLOWED_MIME_TYPES,
  EVIDENCE_ERRORS,
  extensionForMime,
  normalizeMimeType,
  sanitizeDisplayName,
  validateCapturedAt,
  validateEvidenceRole,
  validateEvidenceTaskId,
  validateGps,
} from './validate.js'
import {
  AUTHENTICITY,
  AUTHENTICITY_REASONS,
  authenticityMessage,
  authenticityMessageKey,
} from './authenticity.js'

// ---------------------------------------------------------------------------
// THE EVIDENCE SERVICE - one implementation, used by two roles.
//
// WHY THIS MODULE EXISTS. A citizen reading their own photo and an officer
// reading a photo from their own department must receive BYTE-FOR-BYTE the
// same response: the same headers, the same projection, the same refusals.
// Two hand-written copies of that would drift, and the field that eventually
// differed would be a privacy decision nobody made on purpose. So the response
// is built once here, and each router supplies only the thing that genuinely
// differs between them - WHO IS ALLOWED TO ASK.
//
// AUTHORIZATION IS NOT HERE, DELIBERATELY. Nothing in this file consults a
// session, a role or a department. The callers establish that first:
// routes/my.js through ownedGrievance(), routes/myDepartment.js through the
// department id read from the database. A helper that could authorise would
// eventually be called by something that forgot to.
//
// NO PUBLIC URL EXISTS. Bytes are streamed from a private root through an
// authenticated route. The storage key is never returned to a client, so a
// caller cannot learn - let alone construct - a path.
//
// NOTHING HERE DECIDES WHETHER A COMPLAINT IS TRUE. The projection carries no
// verification, confidence or authenticity field, the GPS is labelled as what
// the device reported, and the capture time is kept apart from the server's
// own received-at. A photograph proves that a photograph exists.
// ---------------------------------------------------------------------------

/**
 * The fail-closed default for which roles a caller may declare.
 *
 * EMPTY MEANS NONE, NOT ALL. Every route must say what its own callers are
 * allowed to claim; silence is refusal.
 */
const NO_ROLES = Object.freeze([])

/** The caller's permitted roles, with anything malformed read as "none". */
const permittedRoles = (allowedRoles) => (Array.isArray(allowedRoles) ? allowedRoles : NO_ROLES)

/**
 * The per-complaint ceiling has been reached.
 *
 * THE LIMIT IS NOT CHANGED HERE, AND IS NOT BYPASSED. `maxPerComplaint`
 * counts every stored photograph on a complaint, whoever attached it, exactly
 * as it always has.
 *
 * WHAT IS FIXED IS THE SENTENCE. Until departments could upload, only a
 * citizen ever saw this, and "this complaint already has the maximum" told
 * them the one useful thing - withdraw one and try again. An officer blocked
 * from attaching the "after" photograph got that same sentence, which does not
 * mention the one thing they can actually do, and leaves field verification
 * stuck on UNCERTAIN with no explanation of why.
 *
 * A STABLE CODE TRAVELS WITH IT so a screen can tell this apart from the other
 * 409s on these routes.
 *
 * WHAT WAS CONSIDERED AND NOT DONE. Reserving a slot for departmental evidence
 * would be the tidier answer, and it would change what the configured limit
 * MEANS for a citizen - either lowering how many they may attach or raising
 * the total a complaint can hold. Both are policy decisions about an approved
 * operational limit, not refactors, so neither was improvised. The constraint
 * and the reasoning are reported rather than worked around.
 */
function capReached(actor) {
  const max = config.evidence.maxPerComplaint
  const message =
    actor === 'Citizen'
      ? `This complaint already has the maximum of ${max} photos. Withdraw one of your own photographs if you need to attach another.`
      : `This complaint already holds the maximum of ${max} photographs, so no further evidence can be attached to it. The limit counts every photograph on the case, including the citizen's. Ask the citizen to withdraw one of theirs, or record your finding from the evidence already attached and note the constraint in your review.`
  return new HttpError(409, message, { code: 'EVIDENCE_CAP_REACHED' })
}

/** Status codes for the refusals storage and validation can produce. */
const STATUS_BY_CODE = Object.freeze({
  [EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE]: 415,
  [EVIDENCE_ERRORS.MIME_MISMATCH]: 415,
  [EVIDENCE_ERRORS.FILE_TOO_LARGE]: 413,
  [EVIDENCE_ERRORS.EMPTY_FILE]: 400,
  [EVIDENCE_ERRORS.MALFORMED_INPUT]: 400,
  [EVIDENCE_ERRORS.GPS_INCOMPLETE]: 400,
  [EVIDENCE_ERRORS.GPS_OUT_OF_RANGE]: 400,
  [EVIDENCE_ERRORS.GPS_ACCURACY_INVALID]: 400,
  [EVIDENCE_ERRORS.GPS_SOURCE_INVALID]: 400,
  [EVIDENCE_ERRORS.CAPTURED_AT_INVALID]: 400,
  [EVIDENCE_ERRORS.ROLE_INVALID]: 400,
  [EVIDENCE_ERRORS.TASK_INVALID]: 400,
  // Camera metadata is a refusal about the MEDIA, not about the request, so it
  // shares 415 with the other "this file is not acceptable" answers.
  [EVIDENCE_ERRORS.METADATA_PRESENT]: 415,
  [EVIDENCE_ERRORS.METADATA_UNVERIFIED]: 415,
  // A file that is not really the image it claims to be, and a file whose own
  // metadata says software made it. Both are refusals about the MEDIA, so they
  // share 415 with the rest of that family.
  [EVIDENCE_ERRORS.IMAGE_UNREADABLE]: 415,
  [EVIDENCE_ERRORS.IMAGE_SYNTHETIC]: 415,
  INVALID_GRIEVANCE_ID: 400,
  INVALID_STORAGE_KEY: 400,
  NOT_FOUND: 404,
})

/**
 * Turn a storage or validation code into an HTTP failure.
 *
 * ANYTHING UNRECOGNISED BECOMES A 500 WITH A GENERIC MESSAGE. A path escape or
 * a write failure is a server-side fault, and its text must not describe the
 * filesystem to whoever triggered it.
 */
function asHttpError(error) {
  if (error instanceof HttpError) return error
  if (error instanceof EvidenceStorageError) {
    const status = STATUS_BY_CODE[error.code]
    // THE CODE TRAVELS WITH THE REFUSAL, but only for codes this map already
    // recognises. That keeps a storage-internal code - a path escape, a write
    // failure - from reaching a client as a label it could probe, while
    // letting the browser word a known refusal in the citizen's own language
    // instead of showing the English sentence below it.
    if (status) return new HttpError(status, error.message, { code: error.code })
    return new HttpError(500, 'The photo could not be saved. Please try again.')
  }
  return null
}

/**
 * THE RESPONSE ALLOWLIST.
 *
 * Fields are named IN, never stripped out, so a column added to the table in
 * future cannot appear in an API response by default - the same discipline
 * routes/myDepartment.js applies to the case list.
 *
 * `storage_key` is absent on purpose and must stay absent: it is the internal
 * location of the file, and a client that knew it would be one bug away from
 * being able to ask for it.
 *
 * `sha256` IS included. It describes the bytes the server stored, lets a
 * citizen confirm the file they sent is the file that was kept, and reveals
 * nothing about the image's contents.
 */
export function toPublicEvidence(row) {
  if (!row) return null
  return {
    id: row.id,
    grievanceId: row.grievance_id,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    fileName: row.display_name ?? null,
    // The SERVER's clock, at the moment the bytes were stored. Authoritative.
    uploadedAt: row.created_at,
    // What the DEVICE said, which is a different claim and kept separate.
    capturedAt: row.captured_at ?? null,
    location:
      row.gps_latitude === null || row.gps_latitude === undefined
        ? null
        : {
            latitude: row.gps_latitude,
            longitude: row.gps_longitude,
            accuracyM: row.gps_accuracy_m ?? null,
            // 'device' or 'manual'. Recorded, never interpreted.
            source: row.gps_source ?? null,
          },
    status: row.status,
    // WHAT THIS PHOTOGRAPH WAS SUBMITTED AS: 'complaint', 'before', 'after',
    // or null for anything uploaded before roles existed. It is a LABEL THE
    // UPLOADER CHOSE, not a finding - calling a picture an "after" photo does
    // not make it one, and field verification treats it as a claim to check.
    role: row.evidence_role ?? null,
    // The repair task it was attached to, when the officer named one.
    taskId: row.task_id ?? null,
  }
}

/** The declared Content-Type, or a 415 naming what is accepted. */
function requireUploadType(req) {
  const declared = normalizeMimeType(req.headers['content-type'])
  if (declared === null || !ALLOWED_MIME_TYPES.includes(declared)) {
    throw new HttpError(415, 'Only JPEG, PNG and WebP photos can be attached.')
  }
  return declared
}

/**
 * Metadata from the query string, validated BEFORE a single byte is read.
 *
 * Reading the body first would mean a five-megabyte upload travels, lands in a
 * temporary file and is hashed before an obviously wrong coordinate refuses
 * it. The cheap check goes first.
 */
function readMetadata(query = {}, now, { allowedRoles = NO_ROLES } = {}) {
  const gps = validateGps({
    latitude: query.lat,
    longitude: query.lng,
    accuracyM: query.accuracy,
    source: query.source,
  })
  if (!gps.ok) throw new HttpError(STATUS_BY_CODE[gps.code] ?? 400, gps.message)

  const capturedAt = validateCapturedAt(query.capturedAt, now)
  if (!capturedAt.ok) throw new HttpError(STATUS_BY_CODE[capturedAt.code] ?? 400, capturedAt.message)

  const role = validateEvidenceRole(query.role)
  if (!role.ok) throw new HttpError(STATUS_BY_CODE[role.code] ?? 400, role.message)

  // THE SECOND GATE, AND THE ONE THAT MATTERS.
  //
  // The validator above only decides whether the word is a real role. WHICH
  // ROLES THIS PARTICULAR CALLER MAY USE is decided by the route, which knows
  // whether it is serving a citizen or an officer, and is passed in here. A
  // citizen cannot declare a photograph to be the "after" picture of a repair
  // they did not carry out.
  //
  // IT FAILS CLOSED. An omitted, null or non-array `allowedRoles` permits NO
  // role at all - not every role, which is what it used to mean. A future
  // route that forgets to say what its callers may declare gets a refusal it
  // will notice immediately, rather than silently letting anyone call their
  // photograph the proof that a repair was finished.
  //
  // OMITTING THE ROLE ENTIRELY IS STILL FINE, on every route, forever: an
  // unlabelled attachment is the ordinary case and predates roles existing.
  if (role.value !== null && !permittedRoles(allowedRoles).includes(role.value)) {
    throw new HttpError(403, `A photograph cannot be attached as "${role.value}" here.`)
  }

  const taskId = validateEvidenceTaskId(query.taskId)
  if (!taskId.ok) throw new HttpError(STATUS_BY_CODE[taskId.code] ?? 400, taskId.message)

  return {
    gps: gps.value,
    capturedAt: capturedAt.value,
    role: role.value,
    taskId: taskId.value,
    // Display only, and sanitised: it is never a path component anywhere.
    displayName: sanitizeDisplayName(query.filename),
  }
}

/**
 * Receive one upload for a complaint the caller has ALREADY been authorised for.
 *
 * ORDER MATTERS, and this is the order:
 *   1. the declared type, so a refusal costs no bandwidth;
 *   2. the metadata, for the same reason;
 *   3. the per-complaint ceiling, before anything is written;
 *   4. the bytes, streamed, hashed and size-capped as they arrive, with the
 *      stored type confirmed from what actually landed;
 *   5. the row;
 *   6. the timeline entry.
 *
 * IF THE ROW CANNOT BE WRITTEN, THE FILE IS REMOVED. A file with no row is
 * unreferenced bytes nobody can find, account for or delete through the
 * application, so the two are kept consistent even on the failure path.
 *
 * @param {object} options
 * @param {import('express').Request} options.req   the request, read as a stream
 * @param {object} options.grievance                the ALREADY-authorised complaint
 * @param {string} options.uploaderId               the authenticated account
 * @param {string[]} [options.allowedRoles]         which roles THIS caller may
 *   declare. OMITTING IT PERMITS NONE: a route must state its own rule, and a
 *   route that says nothing gets the safe answer rather than the open one.
 * @param {string} [options.actor]                  who the timeline should name
 * @param {(taskId: string) => void} [options.verifyTaskId]
 *   the ROUTE's check that the named task exists, belongs to this complaint and
 *   belongs to this caller's department. It must throw to refuse. It is not
 *   implemented here because that decision needs a session, and nothing in this
 *   module is allowed to read one.
 */
export async function receiveEvidence({
  req,
  grievance,
  uploaderId,
  now = new Date(),
  allowedRoles = NO_ROLES,
  actor = 'Citizen',
  verifyTaskId = null,
}) {
  const mimeType = requireUploadType(req)
  const metadata = readMetadata(req.query, now, { allowedRoles })

  // THE TASK IS CHECKED BEFORE A SINGLE BYTE IS READ, like everything else
  // cheap. A task id that does not survive the route's check never reaches the
  // row, so `task_id` cannot point at another department's work.
  if (metadata.taskId !== null) {
    if (typeof verifyTaskId !== 'function') {
      throw new HttpError(400, 'A photograph cannot be attached to a task here.')
    }
    verifyTaskId(metadata.taskId)
  }

  if (countEvidence(grievance.id) >= config.evidence.maxPerComplaint) {
    throw capReached(actor)
  }

  let stored
  try {
    stored = await storeEvidence({
      root: config.evidence.dir,
      grievanceId: grievance.id,
      mimeType,
      // The request IS the stream. Nothing buffers the whole upload, so the
      // ceiling is enforced while the bytes are still arriving rather than
      // after a client has already sent them all.
      source: req,
      maxBytes: config.evidence.maxBytes,
      now,
    })
  } catch (error) {
    throw asHttpError(error) ?? error
  }

  // --- IS THIS PHOTOGRAPH ALREADY SOMEWHERE? -------------------------------
  //
  // CHECKED HERE RATHER THAN IN storage.js because the hash is only known once
  // the last byte has arrived, and because this is the first layer that may
  // talk to the database at all.
  //
  // NOT A REFUSAL, AND THAT IS A DELIBERATE READING OF THE RULES. Nothing in
  // this system prohibits attaching the same photograph twice - the existing
  // verification engine treats re-use as SUSPICIOUS and puts it in front of an
  // officer. Hard-refusing it here would both contradict that and break the
  // honest case of a citizen attaching one photo to two genuinely related
  // complaints. So the verdict becomes REVIEW_REQUIRED and a person decides.
  let authenticity = stored.authenticity ?? null
  let duplicate = false
  try {
    duplicate = countEvidenceWithHash(stored.sha256) > 0
  } catch {
    // A failed duplicate probe must not fail an upload. The image is still
    // judged on everything else, and the verdict simply does not claim to
    // know about re-use.
  }
  if (duplicate) {
    // The structural walk already ran against the bytes as they arrived and
    // those bytes are not held in memory afterwards, so re-running it is not
    // possible. The duplicate reason is MERGED INTO the existing verdict
    // rather than replacing it, and the outcome can only move downwards: a
    // file that was already REJECTED never reaches this line, and one that was
    // ACCEPTED becomes REVIEW_REQUIRED.
    const reasons = [
      ...new Set([...(authenticity?.reasons ?? []), AUTHENTICITY_REASONS.DUPLICATE_BYTES]),
    ]
    authenticity = {
      ...(authenticity ?? {}),
      outcome: AUTHENTICITY.REVIEW_REQUIRED,
      reasons,
      messageKey: authenticityMessageKey(AUTHENTICITY.REVIEW_REQUIRED),
      message: authenticityMessage(AUTHENTICITY.REVIEW_REQUIRED, reasons),
    }
  }

  let row
  try {
    row = recordEvidence(
      {
        id: stored.evidenceId,
        grievanceId: grievance.id,
        uploaderId,
        storageKey: stored.storageKey,
        mimeType: stored.mimeType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        displayName: metadata.displayName,
        createdAt: now.toISOString(),
        capturedAt: metadata.capturedAt,
        gps: metadata.gps,
        evidenceRole: metadata.role,
        taskId: metadata.taskId,
      },
      // The ceiling is enforced inside the INSERT as well as in the early
      // check above, so two uploads racing for the last slot cannot both win.
      { maxPerComplaint: config.evidence.maxPerComplaint },
    )
  } catch (error) {
    await removeEvidence({ root: config.evidence.dir, storageKey: stored.storageKey }).catch(
      () => {},
    )
    throw error
  }

  // LOST THE RACE. Another upload took the last slot while this one was being
  // received, so the file just written has no row and must not be left behind.
  if (row === null) {
    await removeEvidence({ root: config.evidence.dir, storageKey: stored.storageKey }).catch(
      () => {},
    )
    // The same refusal as the early check, so losing a race and arriving late
    // read identically to whoever was refused.
    throw capReached(actor)
  }

  // THE COMPLAINT'S OWN HISTORY, not an AI audit record.
  //
  // audit_log exists for AI decisions and makes `decision`, `rule_id` and
  // `reasoning` mandatory; attaching a photo is a person's action under no
  // policy rule, so writing one there would mean inventing a decision that was
  // never taken. The timeline is where a human action on a complaint belongs.
  //
  // THE NOTE NAMES NOTHING PRIVATE: no path, no storage key, no coordinates
  // and nothing about the image's contents.
  try {
    addTimelineEvent(grievance.id, {
      at: row.created_at,
      actor,
      action: 'Photo attached',
      note: row.evidence_role
        ? `A photograph was attached to this complaint as "${row.evidence_role}" (${row.mime_type}).`
        : `A photograph was attached to this complaint (${row.mime_type}).`,
      // A CITIZEN'S OWN UPLOAD IS THEIR HISTORY AND THEY SHOULD SEE IT. An
      // officer's after-photo is departmental work; it is recorded as such and
      // reaches the citizen through the resolution, not as a raw file event.
      type: actor === 'Citizen' ? 'citizen' : 'human',
    })
  } catch {
    // The evidence is stored and recorded; a timeline failure must not undo
    // that or report the upload as failed. It is the weaker of the two records.
  }

  // THE PHOTO IS STORED BUT NOT VOUCHED FOR, and that has to be visible.
  //
  // WHY THE TIMELINE AND NOT A COLUMN. Recording the verdict on the row would
  // mean a schema change, which this task is not permitted to make. The
  // timeline is the record a human actually reads, and writing it here means
  // an unverified photograph cannot sit in the evidence list looking exactly
  // like a verified one.
  //
  // THE NOTE SAYS NOTHING ABOUT WHY. No reason code, no measurement and no
  // other complaint's reference: a citizen reads their own timeline, and
  // "these bytes are also on GRV-2026-1041" would be a disclosure.
  if (authenticity && authenticity.outcome === AUTHENTICITY.REVIEW_REQUIRED) {
    try {
      addTimelineEvent(grievance.id, {
        at: row.created_at,
        actor: 'System',
        action: 'Photo needs checking',
        note: 'This photograph was stored but could not be confirmed as original, so it needs to be checked before it is relied on as evidence.',
        type: 'system',
      })
    } catch {
      /* the same reasoning as above: the weaker record must not fail the upload */
    }
  }

  return {
    ...toPublicEvidence(row),
    // WHAT THE STRUCTURAL CHECK CONCLUDED, so the citizen's page can say so
    // instead of showing an unqualified success.
    //
    // CALLED `imageCheck`, NOT `authenticity`, AND THAT IS NOT COSMETIC. This
    // API must never tell a citizen their photograph is authentic, verified or
    // proof of anything - a passing check means no signal contradicted a
    // photograph, which is a much smaller claim than the word would carry. The
    // existing suite asserts those words are absent from every response and it
    // is right to.
    //
    // THE REASON CODES ARE NOT INCLUDED. They would tell whoever is probing
    // exactly which check to defeat, and would mean nothing to the person
    // reading them.
    imageCheck: authenticity
      ? {
          outcome: authenticity.outcome,
          messageKey: authenticity.messageKey,
          message: authenticity.message,
        }
      : null,
  }
}

/**
 * Stream one stored file to the response.
 *
 * The caller has already decided this reader may see this row.
 *
 * WHY THE SIZE IS CHECKED AGAINST THE ROW. The database records how many bytes
 * were stored. If the file on disk no longer agrees, something changed it
 * outside this application, and serving it would mean sending content the
 * recorded hash does not describe. That is refused rather than streamed.
 */
export async function sendEvidenceFile(res, row) {
  if (!row || row.status !== 'stored') {
    throw new HttpError(404, 'That photo is not available.')
  }

  let opened
  try {
    opened = await openEvidence({ root: config.evidence.dir, storageKey: row.storage_key })
  } catch (error) {
    const mapped = asHttpError(error)
    if (mapped?.status === 404) throw new HttpError(404, 'That photo is not available.')
    throw new HttpError(500, 'That photo could not be read.')
  }

  if (opened.byteSize !== row.byte_size) {
    throw new HttpError(500, 'That photo could not be verified and was not sent.')
  }

  const extension = extensionForMime(row.mime_type) ?? 'bin'
  res.setHeader('Content-Type', row.mime_type)
  res.setHeader('Content-Length', String(opened.byteSize))
  // The filename is the server's identifier, never the citizen's original
  // name: that name is untrusted text and has no business in a header.
  res.setHeader('Content-Disposition', `inline; filename="${row.id}.${extension}"`)
  // Private material. No shared cache may hold it, and no disk cache either.
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')

  await pipeline(createReadStream(opened.absolutePath), res)
}

/**
 * Withdraw one row the caller has already been authorised for.
 *
 * A STATUS CHANGE. The row survives, the complaint is untouched, and the file
 * is deliberately left on disk: deleting bytes is a retention decision that
 * has not been made, and an irreversible one made by accident here would be
 * unrecoverable.
 */
export function withdrawEvidence(row, now = new Date()) {
  if (!row || row.status !== 'stored') {
    throw new HttpError(404, 'That photo is not available.')
  }

  const at = now.toISOString()
  if (!withdrawEvidenceRecord(row.id, at)) {
    // Another request withdrew it between the read and the update.
    throw new HttpError(404, 'That photo is not available.')
  }

  try {
    addTimelineEvent(row.grievance_id, {
      at,
      actor: 'Citizen',
      action: 'Photo withdrawn',
      note: 'A photograph attached to this complaint was withdrawn by the citizen.',
      type: 'citizen',
    })
  } catch {
    // The withdrawal is recorded; the timeline entry is the weaker record.
  }

  return toPublicEvidence(getEvidence(row.id))
}
