// ---------------------------------------------------------------------------
// Prepare a photograph in the BROWSER, before anything is sent.
//
// WHY THIS EXISTS, AND IT IS A PRIVACY MEASURE FIRST.
//
// A photograph taken on a phone normally carries EXIF metadata: the camera,
// the moment, often the exact GPS coordinates where it was taken - and on many
// devices that is recorded whether or not the person ever agreed to share
// their location with this site. Uploading the original file would therefore
// publish a location the citizen never consented to give, silently, which is
// precisely what must not happen here.
//
// Drawing the image onto a canvas and re-encoding it produces a NEW file built
// from pixels alone. EXIF does not survive that, so the only location this
// system can ever receive is the one the citizen deliberately asked it to
// attach. The server cannot strip EXIF itself without an image library, and
// adding a dependency is not available to this project - so it happens here,
// where the file still belongs entirely to the person who took it.
//
// IF RE-ENCODING FAILS, THE FILE IS REFUSED, NOT SENT AS IT IS. Falling back
// to the original would be friendlier and would quietly reinstate exactly the
// leak this module exists to prevent. The caller is told why, and the citizen
// can submit without that photo - the complaint never depends on it.
//
// THE SECOND EFFECT IS SIZE. Re-encoding also brings a 12-megapixel capture
// under the upload limit, so an ordinary phone photo is accepted rather than
// rejected for being large. Quality is lowered, then dimensions, in that
// order: a slightly softer image is still evidence, a cropped one is not.
// ---------------------------------------------------------------------------

/** Everything leaves this module as JPEG, whatever arrived. */
export const PREPARED_MIME = 'image/jpeg'

/** Longest edge kept. Far above what any officer screen displays. */
export const MAX_DIMENSION = 2000

/** Quality steps, tried in order, before the image is scaled down instead. */
const QUALITY_STEPS = [0.85, 0.72, 0.6]

/** How many times the longest edge may be halved before giving up. */
const MAX_SCALE_STEPS = 3

/** Types a citizen may choose. Mirrors the server's allowlist. */
export const ACCEPTED_INPUT_TYPES = ['image/jpeg', 'image/png', 'image/webp']

/**
 * `code` is what a screen translates; `message` stays English for logs and for
 * anything that has no dictionary. Codes: read, fileRead, type, browser, size.
 */
export class ImagePreparationError extends Error {
  constructor(message, code = 'read') {
    super(message)
    this.name = 'ImagePreparationError'
    this.code = code
  }
}

/** Dictionary key for a preparation failure (src/i18n/messages). */
export function imageErrorKey(error) {
  const code = error instanceof ImagePreparationError ? error.code : ''
  return ['read', 'fileRead', 'type', 'browser', 'size'].includes(code)
    ? `image.error.${code}`
    : 'evidence.prepFailed'
}

/** canvas.toBlob, as a promise. Resolves null when the encoder refuses. */
function toBlob(canvas, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), PREPARED_MIME, quality)
  })
}

/**
 * Decode a file into something drawable.
 *
 * createImageBitmap is used where available because it decodes off the main
 * thread; the <img> path is the fallback for browsers without it. Both are
 * given the FILE, never a data URL, so a large photo is not turned into an
 * even larger base64 string first.
 */
async function decode(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file)
    } catch {
      // Fall through to the <img> path rather than failing outright: some
      // browsers refuse certain progressive JPEGs here but decode them below.
    }
  }

  const url = URL.createObjectURL(file)
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new ImagePreparationError('That image could not be read.', 'read'))
      image.src = url
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

function dimensionsOf(source) {
  const width = source.width ?? source.naturalWidth ?? 0
  const height = source.height ?? source.naturalHeight ?? 0
  return { width, height }
}

/**
 * Re-encode one photograph for upload.
 *
 * @param {File|Blob} file   what the citizen chose
 * @param {object} options
 * @param {number} options.maxBytes       the server's ceiling
 * @param {number} [options.maxDimension] longest edge, default 2000px
 * @returns {Promise<{blob: Blob, mimeType: string, width: number, height: number}>}
 * @throws {ImagePreparationError} when the file cannot be prepared SAFELY
 */
export async function prepareImage(file, { maxBytes, maxDimension = MAX_DIMENSION } = {}) {
  if (!file || typeof file.type !== 'string') {
    throw new ImagePreparationError('That file could not be read.', 'fileRead')
  }
  if (!ACCEPTED_INPUT_TYPES.includes(file.type)) {
    throw new ImagePreparationError('Please choose a JPEG, PNG or WebP photo.', 'type')
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new ImagePreparationError('This browser cannot prepare photos for upload.', 'browser')
  }

  const source = await decode(file)
  const original = dimensionsOf(source)
  if (!original.width || !original.height) {
    throw new ImagePreparationError('That image could not be read.', 'read')
  }

  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) {
    throw new ImagePreparationError('This browser cannot prepare photos for upload.', 'browser')
  }

  let scale = Math.min(1, maxDimension / Math.max(original.width, original.height))

  for (let step = 0; step <= MAX_SCALE_STEPS; step += 1) {
    const width = Math.max(1, Math.round(original.width * scale))
    const height = Math.max(1, Math.round(original.height * scale))
    canvas.width = width
    canvas.height = height
    // White underneath, so a transparent PNG does not become a black JPEG.
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(source, 0, 0, width, height)

    for (const quality of QUALITY_STEPS) {
      const blob = await toBlob(canvas, quality)
      if (!blob) continue
      if (!maxBytes || blob.size <= maxBytes) {
        if (typeof source.close === 'function') source.close()
        return { blob, mimeType: PREPARED_MIME, width, height }
      }
    }
    scale *= 0.7
  }

  if (typeof source.close === 'function') source.close()
  throw new ImagePreparationError(
    'That photo is too large to send even after being resized. Please choose another.',
    'size',
  )
}
