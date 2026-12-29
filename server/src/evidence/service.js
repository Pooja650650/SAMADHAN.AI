import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { config } from '../config.js'
import { HttpError } from '../errors.js'
import {
  addTimelineEvent,
  countEvidence,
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
  validateGps,
} from './validate.js'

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
  // Camera metadata is a refusal about the MEDIA, not about the request, so it
  // shares 415 with the other "this file is not acceptable" answers.
  [EVIDENCE_ERRORS.METADATA_PRESENT]: 415,
  [EVIDENCE_ERRORS.METADATA_UNVERIFIED]: 415,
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
    if (status) return new HttpError(status, error.message)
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
function readMetadata(query = {}, now) {
  const gps = validateGps({
    latitude: query.lat,
    longitude: query.lng,
    accuracyM: query.accuracy,
    source: query.source,
  })
  if (!gps.ok) throw new HttpError(STATUS_BY_CODE[gps.code] ?? 400, gps.message)

  const capturedAt = validateCapturedAt(query.capturedAt, now)
  if (!capturedAt.ok) throw new HttpError(STATUS_BY_CODE[capturedAt.code] ?? 400, capturedAt.message)

  return {
    gps: gps.value,
    capturedAt: capturedAt.value,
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
 */
export async function receiveEvidence({ req, grievance, uploaderId, now = new Date() }) {
  const mimeType = requireUploadType(req)
  const metadata = readMetadata(req.query, now)

  if (countEvidence(grievance.id) >= config.evidence.maxPerComplaint) {
    throw new HttpError(
      409,
      `This complaint already has the maximum of ${config.evidence.maxPerComplaint} photos.`,
    )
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
    throw new HttpError(
      409,
      `This complaint already has the maximum of ${config.evidence.maxPerComplaint} photos.`,
    )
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
      actor: 'Citizen',
      action: 'Photo attached',
      note: `A photograph was attached to this complaint (${row.mime_type}).`,
      type: 'citizen',
    })
  } catch {
    // The evidence is stored and recorded; a timeline failure must not undo
    // that or report the upload as failed. It is the weaker of the two records.
  }

  return toPublicEvidence(row)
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
