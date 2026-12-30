import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ALLOWED_MIME_TYPES,
  EVIDENCE_ERRORS,
  JPEG_SCAN_BYTES,
  MAX_FILE_BYTES,
  SNIFF_BYTES,
  extensionForMime,
  inspectImageMetadata,
  normalizeMimeType,
  sniffImageType,
} from './validate.js'
import { AUTHENTICITY, assessImageAuthenticity, isAuthenticityRefusal } from './authenticity.js'

// ---------------------------------------------------------------------------
// EVIDENCE STORAGE - private files on disk, with the database holding the facts.
//
// WHY NOT IN SQLITE. This application uses node:sqlite's DatabaseSync, which is
// synchronous: every query blocks the event loop for every concurrent request.
// Reading a five-megabyte BLOB back out to answer one officer would stall every
// other citizen's request behind it. Bytes therefore live on the filesystem and
// the row holds the identifier, the hash, the size and the type.
//
// NOTHING HERE IS EVER SERVED STATICALLY. This server mounts no express.static
// and must not start: the only way bytes leave is an authenticated route that
// streams them after checking who is asking. The path on disk is an internal
// detail and is never a URL.
//
// THE CLIENT NEVER NAMES A PATH, NOT EVEN PARTLY. The directory comes from the
// server's clock, the complaint id is checked against a strict segment pattern
// before it is used, the filename is a random server-generated id, and the
// extension is chosen from the type the BYTES were found to be. There is no
// component of the stored path that an uploader controls, which is what makes
// path traversal structurally impossible rather than merely filtered.
//
// WRITE TO .part, THEN RENAME. A crash, a disconnect or a file that turns out
// to exceed the limit halfway through must not leave a half-written image at
// the path the database is about to point at. The partial file carries a
// suffix, and rename within one directory is atomic, so the final path either
// does not exist or holds the complete, verified file.
//
// SYMLINKS ARE TREATED AS AN ESCAPE ATTEMPT, NOT AS A CONVENIENCE. Every path
// is resolved with realpath and required to stay inside the real root, and the
// final file is opened with 'wx' so an existing link cannot be followed and
// written through. An operator who genuinely wants storage elsewhere points
// the root there; a symlink underneath it is not how that is asked for.
// ---------------------------------------------------------------------------

/** Suffix carried by a file that is still being written. */
export const PART_SUFFIX = '.part'

/** Mode for stored files: readable and writable by the service account only. */
export const FILE_MODE = 0o600

/** Mode for the directories this module creates. */
export const DIR_MODE = 0o700

/** Shape of a generated identifier: 128 bits of randomness, hex encoded. */
export const EVIDENCE_ID_PATTERN = /^EVD-[0-9a-f]{32}$/

/**
 * What a path segment supplied by the application may look like.
 *
 * Deliberately an ALLOWLIST of characters rather than a blocklist of dangerous
 * ones: 'GRV-2026-0001' passes, and '..', 'a/b', 'C:\\x', a NUL byte and a
 * leading dash all fail without this pattern having to anticipate each of them.
 */
export const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Error codes raised here, in addition to the validation codes re-used below. */
export const STORAGE_ERRORS = Object.freeze({
  INVALID_GRIEVANCE_ID: 'INVALID_GRIEVANCE_ID',
  INVALID_STORAGE_KEY: 'INVALID_STORAGE_KEY',
  PATH_ESCAPE: 'PATH_ESCAPE',
  NOT_FOUND: 'NOT_FOUND',
  NOT_A_REGULAR_FILE: 'NOT_A_REGULAR_FILE',
  WRITE_FAILED: 'WRITE_FAILED',
})

/**
 * A storage failure with a code a route can map to a status.
 *
 * The message is safe to show a user: it never contains an absolute path, a
 * username or anything else about the server's filesystem.
 */
export class EvidenceStorageError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EvidenceStorageError'
    this.code = code
  }
}

const refuse = (code, message) => {
  throw new EvidenceStorageError(code, message)
}

/** An unpredictable identifier. Guessing one must not be a way to find a file. */
export function newEvidenceId() {
  return `EVD-${crypto.randomBytes(16).toString('hex')}`
}

/** Is this a single path segment the server is willing to write? */
export function isSafeSegment(value) {
  return typeof value === 'string' && value !== '..' && SAFE_SEGMENT_PATTERN.test(value)
}

/** Two-digit month/day, so keys sort lexically in date order. */
const pad2 = (value) => String(value).padStart(2, '0')

/**
 * Where one piece of evidence lives, relative to the storage root.
 *
 * `YYYY/MM/<grievanceId>/<evidenceId>.<ext>`, in UTC. Dated directories keep any
 * one directory small enough to list, and grouping by complaint means an
 * operator answering a deletion request has one place to look.
 */
export function buildStorageKey({ grievanceId, evidenceId, mimeType, now = new Date() }) {
  if (!isSafeSegment(grievanceId)) {
    refuse(STORAGE_ERRORS.INVALID_GRIEVANCE_ID, 'The complaint reference is not a storable value.')
  }
  if (!EVIDENCE_ID_PATTERN.test(String(evidenceId ?? ''))) {
    refuse(STORAGE_ERRORS.INVALID_STORAGE_KEY, 'The evidence identifier is not a generated one.')
  }

  const extension = extensionForMime(mimeType)
  if (extension === null) {
    refuse(EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE, 'Only JPEG, PNG and WebP photos can be stored.')
  }

  const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  return [
    String(at.getUTCFullYear()),
    pad2(at.getUTCMonth() + 1),
    grievanceId,
    `${evidenceId}.${extension}`,
  ].join('/')
}

/**
 * Is this a key this module could itself have produced?
 *
 * Checked on the way IN as well as on the way out, because a key read back from
 * the database is still input: a row altered by any means must not be able to
 * name a file outside the root.
 */
export function isSafeStorageKey(key) {
  if (typeof key !== 'string' || key === '' || key.includes('\\') || key.includes('\0')) {
    return false
  }
  if (path.isAbsolute(key)) return false

  const segments = key.split('/')
  if (segments.length !== 4) return false

  const [year, month, grievanceId, filename] = segments
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month)) return false
  if (!isSafeSegment(grievanceId)) return false

  const match = /^(EVD-[0-9a-f]{32})\.([a-z]{3,4})$/.exec(filename)
  if (!match) return false
  return ALLOWED_MIME_TYPES.some((mime) => extensionForMime(mime) === match[2])
}

/**
 * Resolve a relative key against a real root, refusing anything that leaves it.
 *
 * path.relative is the comparison rather than a string prefix test, because
 * '/data/evidence-old' starts with '/data/evidence' and is a different
 * directory. It also handles Windows drive letters and case rules correctly,
 * which a hand-written prefix check does not.
 */
export function resolveWithinRoot(realRoot, relativeKey) {
  const absolute = path.resolve(realRoot, relativeKey)
  const relative = path.relative(realRoot, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    refuse(STORAGE_ERRORS.PATH_ESCAPE, 'The evidence location is outside the storage area.')
  }
  return absolute
}

/** Create the root if needed and return its REAL path, following any links once. */
export async function ensureRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    refuse(STORAGE_ERRORS.INVALID_STORAGE_KEY, 'No evidence storage location is configured.')
  }
  await fs.mkdir(root, { recursive: true, mode: DIR_MODE })
  return fs.realpath(root)
}

/**
 * The real path of a directory, required to still be inside the real root.
 *
 * This is what closes the symlink hole that a purely textual check leaves open:
 * `<root>/2026/01/GRV-1` may be a link to somewhere else entirely, and only
 * resolving it reveals that.
 */
async function realDirectoryInsideRoot(realRoot, directory) {
  const real = await fs.realpath(directory)
  const relative = path.relative(realRoot, real)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    refuse(STORAGE_ERRORS.PATH_ESCAPE, 'The evidence location is outside the storage area.')
  }
  return real
}

/** Normalise the accepted source shapes into something `for await` can read. */
function toChunkIterable(source) {
  if (source === null || source === undefined) {
    refuse(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded data could not be read.')
  }
  if (source instanceof Uint8Array) return [source]
  if (source instanceof ArrayBuffer) return [new Uint8Array(source)]
  if (ArrayBuffer.isView(source)) {
    return [new Uint8Array(source.buffer, source.byteOffset, source.byteLength)]
  }
  if (typeof source[Symbol.asyncIterator] === 'function') return source
  if (typeof source[Symbol.iterator] === 'function') return source
  return refuse(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded data could not be read.')
}

/** A chunk as bytes, or a refusal. Strings are rejected: an image is not text. */
function chunkBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  return refuse(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded data could not be read as bytes.')
}

/**
 * Store one image and report what was actually written.
 *
 * THE LIMIT IS ENFORCED WHILE THE BYTES ARRIVE, not after. Waiting for a
 * Content-Length to be confirmed would mean a client that lies about its size,
 * or sends none, could fill the disk before anything noticed.
 *
 * THE TYPE IS CONFIRMED FROM WHAT WAS WRITTEN. The caller has usually checked
 * the declared type already; this checks the bytes that actually landed, so a
 * stream whose head differs from its promise is refused and removed rather
 * than stored under a type it is not.
 *
 * @param {object} options
 * @param {string} options.root            storage root; created if absent
 * @param {string} options.grievanceId     the complaint this belongs to
 * @param {string} options.mimeType        the type the bytes must turn out to be
 * @param {Uint8Array|AsyncIterable|Iterable} options.source the image bytes
 * @param {number} [options.maxBytes]      ceiling, default MAX_FILE_BYTES
 * @param {Date}   [options.now]           injected clock, for a deterministic key
 * @returns {Promise<{evidenceId: string, storageKey: string, absolutePath: string,
 *                    byteSize: number, sha256: string, mimeType: string}>}
 */
export async function storeEvidence({
  root,
  grievanceId,
  mimeType,
  source,
  maxBytes = MAX_FILE_BYTES,
  now = new Date(),
}) {
  const type = normalizeMimeType(mimeType)
  if (type === null || !ALLOWED_MIME_TYPES.includes(type)) {
    refuse(EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE, 'Only JPEG, PNG and WebP photos can be stored.')
  }
  if (!isSafeSegment(grievanceId)) {
    refuse(STORAGE_ERRORS.INVALID_GRIEVANCE_ID, 'The complaint reference is not a storable value.')
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    refuse(STORAGE_ERRORS.INVALID_STORAGE_KEY, 'The configured size limit is not usable.')
  }

  const realRoot = await ensureRoot(root)
  const evidenceId = newEvidenceId()
  const storageKey = buildStorageKey({ grievanceId, evidenceId, mimeType: type, now })

  // Textual containment first, so an impossible key never reaches mkdir.
  const plannedPath = resolveWithinRoot(realRoot, storageKey)
  const directory = path.dirname(plannedPath)
  await fs.mkdir(directory, { recursive: true, mode: DIR_MODE })

  // Then containment of what that directory REALLY is, which is the check a
  // symlink planted underneath the root would otherwise pass.
  const realDirectory = await realDirectoryInsideRoot(realRoot, directory)
  const absolutePath = path.join(realDirectory, path.basename(plannedPath))
  const partPath = `${absolutePath}${PART_SUFFIX}`

  const hash = crypto.createHash('sha256')
  // THE HEAD IS KEPT FOR TWO SEPARATE CHECKS, and it is bounded: the first
  // JPEG_SCAN_BYTES of the file, never the whole upload. The first few bytes
  // identify the format; the rest is what the metadata scan walks.
  const head = []
  let headLength = 0
  let byteSize = 0
  let handle = null

  try {
    // 'wx' refuses to open an existing path, so a pre-planted file or symlink
    // at this location is an error rather than something written through.
    handle = await fs.open(partPath, 'wx', FILE_MODE)

    for await (const chunk of toChunkIterable(source)) {
      const bytes = chunkBytes(chunk)
      if (bytes.byteLength === 0) continue

      byteSize += bytes.byteLength
      if (byteSize > maxBytes) {
        const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10
        refuse(EVIDENCE_ERRORS.FILE_TOO_LARGE, `This photo is larger than the ${mb} MB limit.`)
      }

      hash.update(bytes)
      if (headLength < JPEG_SCAN_BYTES) {
        const wanted = JPEG_SCAN_BYTES - headLength
        head.push(bytes.subarray(0, wanted))
        headLength += Math.min(bytes.byteLength, wanted)
      }

      await handle.write(bytes)
    }

    if (byteSize === 0) {
      refuse(EVIDENCE_ERRORS.EMPTY_FILE, 'The uploaded file is empty.')
    }

    const leading = Buffer.concat(head.map((part) => Buffer.from(part)))
    const sniffed = sniffImageType(leading.subarray(0, SNIFF_BYTES))
    if (sniffed === null) {
      refuse(
        EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE,
        'Only JPEG, PNG and WebP photos can be stored.',
      )
    }
    if (sniffed !== type) {
      refuse(
        EVIDENCE_ERRORS.MIME_MISMATCH,
        'The file contents do not match the file type that was sent.',
      )
    }

    // CAMERA METADATA IS REFUSED HERE, against the bytes that actually landed
    // rather than against anything the client said about them. A JPEG carrying
    // APP1 - EXIF or XMP, either of which can hold the exact place the photo
    // was taken - is rejected and removed with the rest of the failure path
    // below. See validate.js for why it is refused rather than stripped.
    const metadata = inspectImageMetadata(sniffed, leading)
    if (!metadata.ok) {
      refuse(metadata.code, metadata.message)
    }

    // IS THIS FILE REALLY AN IMAGE, AND DOES IT SAY WHO MADE IT?
    //
    // RUN AFTER THE METADATA REFUSAL ABOVE, DELIBERATELY. That check is a
    // privacy control and has the stronger claim on a JPEG: a photo carrying
    // EXIF must be refused whatever else is true of it, and reordering these
    // would change what an existing upload is told.
    //
    // WHAT THIS ADDS. The sniff above reads three bytes and is satisfied; this
    // walks the container's whole chunk chain, so a JPEG header glued to a zip,
    // a truncated PNG or a WebP whose declared length disagrees with the bytes
    // received is caught here rather than stored as a photograph nobody can
    // open. It also reads what the file's own metadata says about its origin.
    //
    // THE VERDICT IS RETURNED, NOT ONLY ENFORCED. Only the two REJECTED_*
    // outcomes refuse; REVIEW_REQUIRED is a fact about the image that the
    // caller records, because refusing an unreadable-but-not-invalid photo
    // would throw away a citizen's only evidence over a check that is honest
    // about not being sure.
    const authenticity = assessImageAuthenticity({
      mimeType: sniffed,
      head: leading,
      byteSize,
      // The walk can only claim completeness when it saw everything there was.
      wholeFile: byteSize <= JPEG_SCAN_BYTES,
    })
    if (isAuthenticityRefusal(authenticity.outcome)) {
      refuse(
        authenticity.outcome === AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC
          ? EVIDENCE_ERRORS.IMAGE_SYNTHETIC
          : EVIDENCE_ERRORS.IMAGE_UNREADABLE,
        authenticity.message,
      )
    }

    // Durable before the rename, so the name that the database will record
    // cannot appear while the contents behind it are still in a cache.
    await handle.sync()
    await handle.close()
    handle = null

    await fs.rename(partPath, absolutePath)

    return {
      evidenceId,
      storageKey,
      absolutePath,
      byteSize,
      sha256: hash.digest('hex'),
      mimeType: type,
      // WHAT THE STRUCTURAL CHECK CONCLUDED. ACCEPTED or REVIEW_REQUIRED by
      // this point - the refusals never reach here.
      authenticity,
    }
  } catch (error) {
    // The partial file is removed on EVERY failure path, including a refusal
    // raised by this function itself. Leaving one behind would accumulate
    // unreferenced bytes that no database row describes.
    if (handle) {
      try {
        await handle.close()
      } catch {
        /* the handle is being discarded either way */
      }
    }
    try {
      await fs.unlink(partPath)
    } catch {
      /* it may never have been created */
    }

    if (error instanceof EvidenceStorageError) throw error
    throw new EvidenceStorageError(
      STORAGE_ERRORS.WRITE_FAILED,
      'The photo could not be saved. Please try again.',
    )
  }
}

/**
 * Locate a stored file for reading, refusing anything that is not one.
 *
 * Returns a path and a size; it does NOT open a stream, because the caller is
 * the one that knows whether it is answering a request and must set the
 * response headers. Authorization is the caller's job too - this function
 * knows nothing about who is asking.
 */
export async function openEvidence({ root, storageKey }) {
  if (!isSafeStorageKey(storageKey)) {
    refuse(STORAGE_ERRORS.INVALID_STORAGE_KEY, 'The evidence reference is not valid.')
  }

  let realRoot
  try {
    realRoot = await fs.realpath(root)
  } catch {
    refuse(STORAGE_ERRORS.NOT_FOUND, 'The stored photo could not be found.')
  }

  const absolutePath = resolveWithinRoot(realRoot, storageKey)

  // lstat, not stat: a symlink at this path must be refused rather than
  // followed, even when it happens to point somewhere harmless today.
  let stats
  try {
    stats = await fs.lstat(absolutePath)
  } catch {
    refuse(STORAGE_ERRORS.NOT_FOUND, 'The stored photo could not be found.')
  }
  if (stats.isSymbolicLink()) {
    refuse(STORAGE_ERRORS.PATH_ESCAPE, 'The evidence location is not a stored file.')
  }
  if (!stats.isFile()) {
    refuse(STORAGE_ERRORS.NOT_A_REGULAR_FILE, 'The evidence location is not a stored file.')
  }

  // The containing directory must still really be inside the root.
  await realDirectoryInsideRoot(realRoot, path.dirname(absolutePath))

  return { absolutePath, byteSize: stats.size }
}

/**
 * Remove one stored file. Idempotent: a file that is already gone is reported
 * as `false`, not as an error, so a retry after a partial failure is safe.
 *
 * It does not touch the database row. Withdrawal is a record, and the row that
 * says a photo existed is what makes that record meaningful.
 */
export async function removeEvidence({ root, storageKey }) {
  if (!isSafeStorageKey(storageKey)) {
    refuse(STORAGE_ERRORS.INVALID_STORAGE_KEY, 'The evidence reference is not valid.')
  }

  let realRoot
  try {
    realRoot = await fs.realpath(root)
  } catch {
    return false
  }

  const absolutePath = resolveWithinRoot(realRoot, storageKey)

  let stats
  try {
    stats = await fs.lstat(absolutePath)
  } catch {
    return false
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    refuse(STORAGE_ERRORS.PATH_ESCAPE, 'The evidence location is not a stored file.')
  }

  await fs.unlink(absolutePath)
  return true
}
