// ---------------------------------------------------------------------------
// EVIDENCE VALIDATION - pure, and deliberately suspicious of everything.
//
// WHAT THIS MODULE IS. A set of total functions over untrusted input: bytes a
// citizen uploaded, a MIME type their browser claimed, a filename their phone
// produced, and coordinates a device reported. It reads no file, opens no
// database, consults no clock it was not given and imports nothing from the
// application. storage.js performs the I/O; this decides what is acceptable.
//
// WHY THE CLAIMED TYPE IS NEVER TRUSTED. `Content-Type: image/png` is a string
// the client chose. An HTML document, an SVG carrying script, or an executable
// can all arrive under it. The only statement about a file that cannot be
// forged by renaming it is the file's own leading bytes, so the type is SNIFFED
// and the claim is then required to AGREE with what was found. A mismatch is
// refused rather than silently corrected: a caller that disagrees with its own
// payload is not a caller to guess on behalf of.
//
// WHY SVG AND GIF ARE REFUSED ALONGSIDE THE OBVIOUS ONES. SVG is an XML
// document that may contain <script>, so serving one back - even from an
// authenticated route - is stored XSS against the officer who opens it. GIF is
// excluded because nothing in this product needs it and every accepted format
// is another decoder exposed to hostile input; the allowlist is kept to the
// three formats a phone camera actually produces.
//
// NOTHING HERE DECIDES WHETHER A COMPLAINT IS GENUINE. A photo that validates
// is a photo that is well-formed and small enough. It is not corroboration,
// and GPS that falls inside its range is a number a device reported, not a
// place a person was. Those words are chosen carefully because the fields they
// describe will be shown to an officer who may be about to act on them.
//
// EVERY FUNCTION RETURNS A RESULT, IT DOES NOT THROW. Invalid input is the
// normal case on a public upload path, and an exception for the normal case
// means a stack trace in a log for every malformed request. Callers receive
// { ok, code, message } and map the code to a status.
// ---------------------------------------------------------------------------

/** The only three image types this system will store or serve. */
export const ALLOWED_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp'])

/** File extension written on disk for each accepted type. Server-chosen. */
const EXTENSION_BY_MIME = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
})

/**
 * Largest file accepted, in bytes: 5 MiB.
 *
 * Stated in binary megabytes rather than 5,000,000 so the number a test asserts
 * and the number a user is told are the same quantity. A modern phone photo is
 * 2-4 MB, so this accepts an ordinary capture and refuses anything that is
 * really a video or an archive wearing a .jpg.
 */
export const MAX_FILE_BYTES = 5 * 1024 * 1024

/**
 * Smallest buffer that can be classified at all.
 *
 * WebP needs twelve bytes before its identity is known - 'RIFF', four bytes of
 * length, then 'WEBP' - so a shorter buffer cannot be accepted as any format,
 * whatever it claims.
 */
export const MIN_SNIFF_BYTES = 12

/** How many leading bytes a caller must retain for sniffing. */
export const SNIFF_BYTES = 16

/**
 * Longest display filename kept.
 *
 * This value is NEVER a path component - see sanitizeDisplayName - so the limit
 * is about what is readable in a table cell, not about any filesystem.
 */
export const MAX_DISPLAY_NAME_LENGTH = 120

/** Coordinate bounds, from the definition of latitude and longitude. */
export const MIN_LATITUDE = -90
export const MAX_LATITUDE = 90
export const MIN_LONGITUDE = -180
export const MAX_LONGITUDE = 180

/**
 * Largest accuracy radius worth recording, in metres.
 *
 * A 100 km radius is not a location; it is a device telling you it does not
 * know where it is. Storing it would put a number on a screen that an officer
 * could mistake for a measurement, so it is refused at the door.
 */
export const MAX_ACCURACY_METRES = 100_000

/** How the coordinates were obtained. Closed vocabulary. */
export const GPS_SOURCES = Object.freeze(['device', 'manual'])

/**
 * Tolerated clock skew for a device-reported capture time, in milliseconds.
 *
 * A phone whose clock is a few minutes fast is ordinary. A capture time hours
 * in the future is a wrong clock or a forged field, and recording it would put
 * an impossible timestamp beside a real one.
 */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

/** Reason codes. Callers map these to status codes; the text is for people. */
export const EVIDENCE_ERRORS = Object.freeze({
  MALFORMED_INPUT: 'MALFORMED_INPUT',
  EMPTY_FILE: 'EMPTY_FILE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  UNSUPPORTED_IMAGE_TYPE: 'UNSUPPORTED_IMAGE_TYPE',
  MIME_MISMATCH: 'MIME_MISMATCH',
  GPS_INCOMPLETE: 'GPS_INCOMPLETE',
  GPS_OUT_OF_RANGE: 'GPS_OUT_OF_RANGE',
  GPS_ACCURACY_INVALID: 'GPS_ACCURACY_INVALID',
  GPS_SOURCE_INVALID: 'GPS_SOURCE_INVALID',
  CAPTURED_AT_INVALID: 'CAPTURED_AT_INVALID',
  /** A JPEG arrived carrying an APP1 metadata segment - usually EXIF. */
  METADATA_PRESENT: 'METADATA_PRESENT',
  /** The metadata could not be read to the end, so it cannot be cleared. */
  METADATA_UNVERIFIED: 'METADATA_UNVERIFIED',
  /** A role outside complaint|before|after was supplied. */
  ROLE_INVALID: 'ROLE_INVALID',
  /** A task reference that is not shaped like a task identifier. */
  TASK_INVALID: 'TASK_INVALID',
  /**
   * The container's own structure does not hold together - a disguised file,
   * a truncated one, or an impossible declared size. See evidence/authenticity.js.
   */
  IMAGE_UNREADABLE: 'IMAGE_UNREADABLE',
  /**
   * The file's OWN METADATA says software generated it. Never inferred from
   * the absence of metadata; see evidence/authenticity.js for the rule.
   */
  IMAGE_SYNTHETIC: 'IMAGE_SYNTHETIC',
})

// ---------------------------------------------------------------------------
// JPEG METADATA, AND WHY THE SERVER REFUSES IT RATHER THAN TRUSTING THE CLIENT.
//
// A photograph from a phone normally carries an APP1 segment: EXIF, which
// routinely includes the exact GPS coordinates where the picture was taken,
// and sometimes XMP, which can carry the same. The browser client re-encodes
// every photo through a canvas before sending it, which destroys all of that -
// but THE SERVER CANNOT ASSUME ITS CLIENT. A curl command, a patched page or a
// future mobile app can post straight to the API with a valid session, and
// without this check the original file would be stored and served to an
// officer complete with a location the citizen never agreed to share.
//
// SO THE RULE IS STRUCTURAL: a JPEG whose header carries APP1 is refused. It is
// not stripped - stripping would mean rewriting image data this project has no
// library to rewrite safely - and it is not accepted with a warning nobody
// reads. The client is told to send a re-encoded photo, which it already does.
//
// ANY APP1 IS REFUSED, NOT ONLY ONES THAT SAY 'Exif'. XMP lives in APP1 too and
// can hold the same coordinates, and a segment this code cannot identify is not
// one it can clear. Refusing the whole marker class is both simpler to verify
// and stricter than matching a signature.
//
// FAIL CLOSED ON ANYTHING UNREADABLE. If the segment chain is malformed, or the
// scan runs out of bytes before reaching the start of image data, the file is
// refused: "I could not find metadata" and "there is no metadata" are different
// statements, and only the second one is safe to act on.
// ---------------------------------------------------------------------------

/**
 * How many leading bytes are kept to walk the JPEG segment chain.
 *
 * One JPEG segment cannot exceed 65,535 bytes, so this holds at least one
 * complete segment plus its header. A canvas-encoded photo reaches the start
 * of image data within roughly a kilobyte, so in practice the scan ends long
 * before this bound.
 */
export const JPEG_SCAN_BYTES = 65_536

/** Outcome codes from the raw segment walk. null means "clean". */
export const JPEG_SCAN = Object.freeze({
  CLEAN: null,
  APP1: 'APP1',
  MALFORMED: 'MALFORMED',
  TRUNCATED: 'TRUNCATED',
  NOT_JPEG: 'NOT_JPEG',
})

/**
 * Walk a JPEG's segment chain looking for APP1.
 *
 * Returns null when the chain was read to the start of image data (SOS) or to
 * the end of the image (EOI) with no APP1 seen. Anything else is a refusal
 * code; the caller decides the wording.
 *
 * @param {Uint8Array|ArrayBuffer|Buffer} input the leading bytes of the file
 */
export function scanJpegSegments(input) {
  const bytes = toBytes(input)
  if (!bytes || bytes.length < 4) return JPEG_SCAN.TRUNCATED
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return JPEG_SCAN.NOT_JPEG

  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return JPEG_SCAN.MALFORMED

    // 0xFF may be repeated as fill before the marker byte.
    let marker = bytes[offset + 1]
    while (marker === 0xff) {
      offset += 1
      if (offset + 1 >= bytes.length) return JPEG_SCAN.TRUNCATED
      marker = bytes[offset + 1]
    }

    // Start of scan, or end of image: every metadata segment has been seen.
    if (marker === 0xda || marker === 0xd9) return JPEG_SCAN.CLEAN

    // THE SEGMENT THIS CHECK EXISTS FOR.
    if (marker === 0xe1) return JPEG_SCAN.APP1

    // Standalone markers carry no length: SOI, TEM and the restart markers.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }

    if (offset + 3 >= bytes.length) return JPEG_SCAN.TRUNCATED
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
    // A segment length includes its own two bytes, so anything below two is
    // not a length at all.
    if (length < 2) return JPEG_SCAN.MALFORMED
    offset += 2 + length
  }

  // The chain did not reach image data within the bytes supplied. Unverified,
  // and therefore refused.
  return JPEG_SCAN.TRUNCATED
}

/**
 * Decide whether a stored file's metadata is acceptable.
 *
 * ONLY JPEG IS INSPECTED. PNG and WebP can carry metadata chunks of their own,
 * and that is a known gap recorded in the report rather than a silent one: the
 * browser client re-encodes everything to JPEG, so a PNG or WebP arriving here
 * came from a client this check cannot vouch for either way.
 *
 * @param {string} mimeType the SNIFFED type, not the declared one
 * @param {Uint8Array|Buffer} head the leading bytes, up to JPEG_SCAN_BYTES
 */
export function inspectImageMetadata(mimeType, head) {
  if (normalizeMimeType(mimeType) !== 'image/jpeg') return ok(null)

  const outcome = scanJpegSegments(head)
  if (outcome === JPEG_SCAN.CLEAN) return ok(null)

  if (outcome === JPEG_SCAN.APP1) {
    return fail(
      EVIDENCE_ERRORS.METADATA_PRESENT,
      'This photo still carries camera metadata, which can include the exact ' +
        'place it was taken. Please re-save it before attaching it.',
    )
  }

  return fail(
    EVIDENCE_ERRORS.METADATA_UNVERIFIED,
    'This photo could not be checked for hidden camera metadata, so it was not stored.',
  )
}

const ok = (value) => ({ ok: true, value })
const fail = (code, message) => ({ ok: false, code, message })

/** Bytes of a buffer-like input, or null when it is not byte-shaped. */
function toBytes(input) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  return null
}

/** True when `bytes` begins with every byte of `signature`. */
function startsWith(bytes, signature) {
  if (bytes.length < signature.length) return false
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return false
  }
  return true
}

/** ASCII codes for a short literal, so signatures read as text in this file. */
const ascii = (text) => Array.from(text, (char) => char.charCodeAt(0))

const SIGNATURE_JPEG = [0xff, 0xd8, 0xff]
const SIGNATURE_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const SIGNATURE_RIFF = ascii('RIFF')
const SIGNATURE_WEBP = ascii('WEBP')

/**
 * The type a buffer's own bytes identify it as, or null.
 *
 * ONLY THE THREE ACCEPTED FORMATS ARE RECOGNISED. This is not a general file
 * type detector and must not become one: everything it does not recognise is
 * refused, so an unknown format fails closed without this function having to
 * know what it was.
 *
 * @param {Uint8Array|ArrayBuffer|Buffer} input the first bytes of the file
 * @returns {'image/jpeg'|'image/png'|'image/webp'|null}
 */
export function sniffImageType(input) {
  const bytes = toBytes(input)
  if (!bytes || bytes.length < MIN_SNIFF_BYTES) return null

  if (startsWith(bytes, SIGNATURE_PNG)) return 'image/png'
  if (startsWith(bytes, SIGNATURE_JPEG)) return 'image/jpeg'

  // WebP is a RIFF container: 'RIFF', a four-byte length this does not trust,
  // then the form type at offset 8. Both literals must be present - a bare
  // RIFF file is an AVI or a WAV, not an image.
  if (startsWith(bytes, SIGNATURE_RIFF)) {
    const form = bytes.subarray(8, 12)
    if (form.length === 4 && startsWith(form, SIGNATURE_WEBP)) return 'image/webp'
  }

  return null
}

/** Is this one of the three types this system handles? */
export function isAllowedMimeType(value) {
  return typeof value === 'string' && ALLOWED_MIME_TYPES.includes(value.trim().toLowerCase())
}

/**
 * Normalise a claimed Content-Type: 'image/JPEG; charset=binary' -> 'image/jpeg'.
 * Returns null when the header is absent or unparseable rather than guessing.
 */
export function normalizeMimeType(value) {
  if (typeof value !== 'string') return null
  const base = value.split(';')[0].trim().toLowerCase()
  return base === '' ? null : base
}

/** The extension this server writes for an accepted type. */
export function extensionForMime(mimeType) {
  return EXTENSION_BY_MIME[normalizeMimeType(mimeType) ?? ''] ?? null
}

/**
 * Decide the stored type from the bytes, requiring the claim to agree.
 *
 * `declaredMimeType` may be null: a caller with no header at all is not lying,
 * it simply said nothing, and the bytes are authoritative either way. A caller
 * that DID say something and said something else is refused.
 *
 * @returns {{ok: true, value: string}|{ok: false, code: string, message: string}}
 */
export function resolveImageType(input, declaredMimeType = null) {
  const bytes = toBytes(input)
  if (!bytes) {
    return fail(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded data could not be read as bytes.')
  }
  if (bytes.length === 0) {
    return fail(EVIDENCE_ERRORS.EMPTY_FILE, 'The uploaded file is empty.')
  }

  const sniffed = sniffImageType(bytes)
  if (sniffed === null) {
    return fail(
      EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE,
      'Only JPEG, PNG and WebP photos can be attached.',
    )
  }

  const declared = normalizeMimeType(declaredMimeType)
  if (declared !== null && declared !== sniffed) {
    return fail(
      EVIDENCE_ERRORS.MIME_MISMATCH,
      'The file contents do not match the file type that was sent.',
    )
  }

  return ok(sniffed)
}

/**
 * Is this byte count acceptable?
 *
 * Separate from resolveImageType because the size is known - and must be
 * enforced - while a stream is still arriving, long before all the bytes exist
 * anywhere to be classified.
 */
export function validateByteSize(byteSize, maxBytes = MAX_FILE_BYTES) {
  if (!Number.isInteger(byteSize) || byteSize < 0) {
    return fail(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded size could not be determined.')
  }
  if (byteSize === 0) {
    return fail(EVIDENCE_ERRORS.EMPTY_FILE, 'The uploaded file is empty.')
  }
  if (byteSize > maxBytes) {
    const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10
    return fail(EVIDENCE_ERRORS.FILE_TOO_LARGE, `This photo is larger than the ${mb} MB limit.`)
  }
  return ok(byteSize)
}

/**
 * A filename safe to DISPLAY. It is never safe to use as a path, and this
 * module never returns one that is intended to be.
 *
 * WHAT IS REMOVED AND WHY. Directory separators and NUL first, because the
 * single most valuable thing an attacker can put in a filename is a path.
 * Control characters next: they are invisible in a table cell and can reorder
 * or truncate what a reviewer reads. A name consisting only of dots is dropped
 * entirely rather than returned as '..'.
 *
 * Returns null when nothing usable survives, which is not an error - the
 * original name is optional metadata and the file is identified by its id.
 */
export function sanitizeDisplayName(value) {
  if (typeof value !== 'string') return null

  // Control characters are removed by CODE POINT rather than by a regular
  // expression. A character class containing literal control characters is
  // itself a lint hazard and is easy to get subtly wrong; comparing numbers
  // states exactly what is dropped - the C0 set and DEL - and nothing else.
  let withoutControls = ''
  for (const char of value) {
    const code = char.codePointAt(0)
    if (code <= 0x1f || code === 0x7f) continue
    withoutControls += char
  }

  const stripped = withoutControls
    .replace(/[\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (stripped === '') return null
  // '.', '..' and any run of dots carry no information and look like a path.
  if (/^\.+$/.test(stripped)) return null

  return stripped.slice(0, MAX_DISPLAY_NAME_LENGTH)
}

/** A finite number from a number or a numeric string. Null for anything else. */
function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return null
    const parsed = Number(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Validate optional GPS metadata.
 *
 * ABSENT IS VALID, AND THAT IS THE POINT. Location is optional for the citizen,
 * so "no coordinates" is a correct answer that must flow through the whole
 * system as null rather than as a failure or as a zero. Only coordinates that
 * were OFFERED and are WRONG are refused.
 *
 * HALF A COORDINATE IS REFUSED. A latitude without a longitude is not a place,
 * and storing one would leave a row that cannot be read back meaningfully.
 *
 * ZERO ACCURACY IS ACCEPTED, 0,0 IS NOT SPECIAL-CASED. Null Island is a real
 * coordinate; refusing it here would be this module inventing a policy about
 * plausibility that it has no evidence for. Accuracy is what tells a reader how
 * much to trust the pair, and it is recorded rather than interpreted.
 *
 * @param {object|null|undefined} input { latitude, longitude, accuracyM, source }
 * @returns {{ok: true, value: object|null}|{ok: false, code: string, message: string}}
 */
export function validateGps(input) {
  if (input === null || input === undefined) return ok(null)
  if (typeof input !== 'object' || Array.isArray(input)) {
    return fail(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The location data could not be read.')
  }

  const rawLat = input.latitude ?? null
  const rawLng = input.longitude ?? null
  const rawAccuracy = input.accuracyM ?? input.accuracy ?? null
  const rawSource = input.source ?? null

  const latGiven = rawLat !== null && rawLat !== undefined && rawLat !== ''
  const lngGiven = rawLng !== null && rawLng !== undefined && rawLng !== ''

  if (!latGiven && !lngGiven) {
    // No coordinates at all. An accuracy or a source without a position is
    // meaningless on its own and is dropped with them rather than stored.
    return ok(null)
  }
  if (!latGiven || !lngGiven) {
    return fail(
      EVIDENCE_ERRORS.GPS_INCOMPLETE,
      'A location needs both a latitude and a longitude.',
    )
  }

  const latitude = toFiniteNumber(rawLat)
  const longitude = toFiniteNumber(rawLng)
  if (latitude === null || longitude === null) {
    return fail(EVIDENCE_ERRORS.GPS_OUT_OF_RANGE, 'The location coordinates are not valid numbers.')
  }
  if (latitude < MIN_LATITUDE || latitude > MAX_LATITUDE) {
    return fail(EVIDENCE_ERRORS.GPS_OUT_OF_RANGE, 'The latitude is outside the valid range.')
  }
  if (longitude < MIN_LONGITUDE || longitude > MAX_LONGITUDE) {
    return fail(EVIDENCE_ERRORS.GPS_OUT_OF_RANGE, 'The longitude is outside the valid range.')
  }

  let accuracyM = null
  if (rawAccuracy !== null && rawAccuracy !== undefined && rawAccuracy !== '') {
    accuracyM = toFiniteNumber(rawAccuracy)
    if (accuracyM === null || accuracyM < 0 || accuracyM > MAX_ACCURACY_METRES) {
      return fail(
        EVIDENCE_ERRORS.GPS_ACCURACY_INVALID,
        'The reported location accuracy is not usable.',
      )
    }
  }

  let source = null
  if (rawSource !== null && rawSource !== undefined && rawSource !== '') {
    const text = typeof rawSource === 'string' ? rawSource.trim().toLowerCase() : ''
    if (!GPS_SOURCES.includes(text)) {
      return fail(EVIDENCE_ERRORS.GPS_SOURCE_INVALID, 'The location source is not recognised.')
    }
    source = text
  }

  return ok({ latitude, longitude, accuracyM, source })
}

/**
 * Validate an optional device-reported capture time.
 *
 * THIS IS A CLAIM, NOT A RECORD. The authoritative timestamp is the server's
 * own clock at the moment the bytes were stored; this is what the uploading
 * device said about itself, and it is kept in a separate field for exactly
 * that reason. A caller must never present it as when the system received
 * something.
 *
 * @param {string|null|undefined} value an ISO 8601 instant
 * @param {Date} [now] injected so the test does not depend on the wall clock
 */
export function validateCapturedAt(value, now = new Date()) {
  if (value === null || value === undefined || value === '') return ok(null)
  if (typeof value !== 'string') {
    return fail(EVIDENCE_ERRORS.CAPTURED_AT_INVALID, 'The capture time could not be read.')
  }

  const parsed = new Date(value.trim())
  const time = parsed.getTime()
  if (Number.isNaN(time)) {
    return fail(EVIDENCE_ERRORS.CAPTURED_AT_INVALID, 'The capture time is not a valid date.')
  }
  if (time < 0) {
    return fail(EVIDENCE_ERRORS.CAPTURED_AT_INVALID, 'The capture time is implausibly old.')
  }
  if (time > now.getTime() + MAX_FUTURE_SKEW_MS) {
    return fail(EVIDENCE_ERRORS.CAPTURED_AT_INVALID, 'The capture time is in the future.')
  }

  return ok(parsed.toISOString())
}


/**
 * The roles a photograph may be given (HackFusion extension 04).
 *
 * EXACTLY THE DATABASE CHECK, repeated here so a bad value is refused with a
 * sentence a person can act on rather than as a constraint violation. The
 * column is
 *   CHECK (evidence_role IS NULL OR evidence_role IN ('complaint','before','after'))
 * and these three strings must stay identical to it.
 */
export const EVIDENCE_ROLES = Object.freeze(['complaint', 'before', 'after'])

/**
 * Validate an evidence role.
 *
 * ABSENT IS VALID AND MEANS NULL. Every photograph uploaded before this
 * existed has no role, and a citizen attaching a picture to their complaint
 * is not required to classify it. Only a value that is present and wrong is
 * refused.
 */
export function validateEvidenceRole(value) {
  if (value === null || value === undefined || value === '') return ok(null)
  if (typeof value !== 'string') {
    return fail(EVIDENCE_ERRORS.ROLE_INVALID, 'The evidence role could not be read.')
  }
  const role = value.trim().toLowerCase()
  if (!EVIDENCE_ROLES.includes(role)) {
    return fail(
      EVIDENCE_ERRORS.ROLE_INVALID,
      `The evidence role must be one of: ${EVIDENCE_ROLES.join(', ')}.`,
    )
  }
  return ok(role)
}

/**
 * Validate a task reference carried on an upload.
 *
 * SHAPE ONLY. That the task exists, belongs to this grievance and belongs to
 * this officer's department is decided by the ROUTE, from the database -
 * never from the request. This refuses an obviously malformed id early so the
 * route's lookup is not handed arbitrary text.
 */
export function validateEvidenceTaskId(value) {
  if (value === null || value === undefined || value === '') return ok(null)
  if (typeof value !== 'string') {
    return fail(EVIDENCE_ERRORS.TASK_INVALID, 'The task reference could not be read.')
  }
  const id = value.trim()
  if (!/^TSK-[0-9a-f]{6,64}$/i.test(id)) {
    return fail(EVIDENCE_ERRORS.TASK_INVALID, 'The task reference is not a task identifier.')
  }
  return ok(id)
}

/**
 * Validate everything about one upload that can be decided without touching a
 * disk: the bytes, the claimed type, the size, the display name and the
 * optional metadata.
 *
 * FAILS ON THE FIRST PROBLEM. Collecting every fault would be friendlier for a
 * form and is the wrong shape here: the first failure already means nothing is
 * stored, and the later checks would be run against input the earlier ones
 * have shown to be untrustworthy.
 *
 * @returns {{ok: true, value: object}|{ok: false, code: string, message: string}}
 */
export function validateEvidenceUpload(input = {}, options = {}) {
  const { maxBytes = MAX_FILE_BYTES, now = new Date() } = options

  if (typeof input !== 'object' || input === null) {
    return fail(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The upload could not be read.')
  }

  const bytes = toBytes(input.bytes)
  if (!bytes) {
    return fail(EVIDENCE_ERRORS.MALFORMED_INPUT, 'The uploaded data could not be read as bytes.')
  }

  const size = validateByteSize(bytes.byteLength, maxBytes)
  if (!size.ok) return size

  const type = resolveImageType(bytes, input.declaredMimeType ?? null)
  if (!type.ok) return type

  const gps = validateGps(input.gps ?? null)
  if (!gps.ok) return gps

  const capturedAt = validateCapturedAt(input.capturedAt ?? null, now)
  if (!capturedAt.ok) return capturedAt

  return ok({
    mimeType: type.value,
    byteSize: size.value,
    displayName: sanitizeDisplayName(input.originalName ?? null),
    gps: gps.value,
    capturedAt: capturedAt.value,
  })
}
