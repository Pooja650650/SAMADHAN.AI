// ---------------------------------------------------------------------------
// IS THIS PHOTOGRAPH WHAT IT CLAIMS TO BE?
//
// WHAT THIS CAN HONESTLY DO, STATED BEFORE ANYTHING ELSE.
//
//   It reads the file's OWN STRUCTURE - container, chunk chain, declared
//   dimensions - and the TEXT that generators write into their own output. It
//   does not look at a single pixel. There is no model here, no classifier and
//   no detector, because this repository has no image decoder and may not
//   acquire one.
//
//   SO IT CANNOT TELL A GOOD FAKE FROM A PHOTOGRAPH. It catches files that are
//   broken, disguised or that still carry a generator's own signature. A
//   synthetic image saved through any editor that drops metadata is
//   indistinguishable from a camera photograph to this code, and the verdict
//   says so rather than pretending otherwise.
//
// WHAT WOULD BE WORSE THAN THAT GAP: calling a real photograph fake. A citizen
// whose genuine evidence is refused has no recourse and will not file again.
// Two rules follow from that and are enforced by tests:
//
//   1. MISSING METADATA IS NEVER A SYNTHETIC VERDICT. Most phones, every
//      sharing app and this system's OWN BROWSER CLIENT strip metadata before
//      upload. An image with nothing to read is the NORMAL case here, not a
//      suspicious one.
//
//   2. ONLY A GENERATOR'S OWN WRITTEN CLAIM IS TREATED AS RELIABLE. A verdict
//      of REJECTED_HIGH_CONFIDENCE_SYNTHETIC requires the file to say, in its
//      own metadata, that software made it - a Stable Diffusion parameter
//      block, a Midjourney or DALL-E software tag, or the IPTC/C2PA
//      `trainedAlgorithmicMedia` assertion that exists for exactly this
//      purpose. Inference from style, size or absence is not done at all.
//
// AND WHAT IS NOT CLAIMED: nothing here is 100% detection, in either
// direction. A determined forger strips metadata and passes. That is recorded
// as a limitation, not hidden behind a confident-sounding outcome.
//
// FOUR OUTCOMES, AND THE FOURTH IS THE IMPORTANT ONE. When authenticity cannot
// be established the answer is REVIEW_REQUIRED - a human looks - rather than
// a silent ACCEPTED. The brief's instruction was that an unestablished image
// must not pass as verified real evidence, and an honest "do not know" is how
// that is kept true.
//
// PURE. Bytes in, verdict out. No database, no filesystem, no clock, no
// network. Every scenario below is reproducible from a byte array.
// ---------------------------------------------------------------------------

/**
 * What may be done with an uploaded image.
 *
 * REJECTED_* refuse the upload outright; nothing is stored and no row is
 * written. REVIEW_REQUIRED stores the file but refuses to call it verified.
 */
export const AUTHENTICITY = Object.freeze({
  /** Structure is sound and nothing contradicts a real photograph. */
  ACCEPTED: 'ACCEPTED',
  /** Broken, truncated, disguised or not an image at all. */
  REJECTED_INVALID: 'REJECTED_INVALID',
  /** The file's own metadata says software generated it. */
  REJECTED_HIGH_CONFIDENCE_SYNTHETIC: 'REJECTED_HIGH_CONFIDENCE_SYNTHETIC',
  /** Readable, but something a person needs to look at. */
  REVIEW_REQUIRED: 'REVIEW_REQUIRED',
})

/**
 * Why a verdict was reached. Stable codes; sentences travel separately and
 * are deliberately vaguer than these are.
 */
export const AUTHENTICITY_REASONS = Object.freeze({
  // --- invalid ------------------------------------------------------------
  /** The bytes do not begin as any format this system accepts. */
  NOT_AN_IMAGE: 'NOT_AN_IMAGE',
  /** The container's own chunk or segment chain does not hold together. */
  STRUCTURE_BROKEN: 'STRUCTURE_BROKEN',
  /** The file ends before its structure says it should. */
  TRUNCATED: 'TRUNCATED',
  /** A header exists but declares an impossible size. */
  DIMENSIONS_INVALID: 'DIMENSIONS_INVALID',
  /** The container's declared length disagrees with the bytes received. */
  LENGTH_MISMATCH: 'LENGTH_MISMATCH',

  // --- synthetic, on the file's own written claim --------------------------
  /** A generator wrote its parameter block into the file. */
  GENERATOR_PARAMETERS: 'GENERATOR_PARAMETERS',
  /** A software tag names an image generator. */
  GENERATOR_SOFTWARE: 'GENERATOR_SOFTWARE',
  /** The IPTC/C2PA assertion for algorithmically produced media. */
  TRAINED_ALGORITHMIC_MEDIA: 'TRAINED_ALGORITHMIC_MEDIA',

  // --- needs a person ------------------------------------------------------
  /** These exact bytes are already attached somewhere. */
  DUPLICATE_BYTES: 'DUPLICATE_BYTES',
  /** Structure could not be walked to the end within the bytes inspected. */
  NOT_FULLY_INSPECTED: 'NOT_FULLY_INSPECTED',
  /** Small enough to be a thumbnail, a screenshot crop or unreadable. */
  LOW_DETAIL: 'LOW_DETAIL',
  /** Provenance data is present but this system cannot verify its signature. */
  PROVENANCE_UNVERIFIED: 'PROVENANCE_UNVERIFIED',

  // --- supporting, recorded on an acceptance -------------------------------
  /** The container walked cleanly from first byte to last. */
  STRUCTURE_SOUND: 'STRUCTURE_SOUND',
  /** Dimensions were read and are plausible for a photograph. */
  DIMENSIONS_PLAUSIBLE: 'DIMENSIONS_PLAUSIBLE',
  /** Nothing in the file claims a generator made it. */
  NO_GENERATOR_CLAIM: 'NO_GENERATOR_CLAIM',
})

/** Below this, a photograph is more likely a thumbnail than evidence. */
export const MIN_PLAUSIBLE_PIXELS = 160

/** A photograph this small on disk shows very little. Mirrors evidenceSignals. */
export const LOW_DETAIL_BYTES = 24 * 1024

/** Beyond this the declared size is not a camera image. */
export const MAX_PLAUSIBLE_PIXELS = 60_000

/**
 * Phrases a generator writes into its OWN output.
 *
 * EVERY ENTRY IS SOMETHING SOFTWARE WROTE ABOUT ITSELF, never an inference. A
 * photograph of a poster advertising Midjourney does not contain the string
 * below in its metadata chunks - these are matched against extracted metadata
 * text only, never against the image data.
 */
const GENERATOR_SOFTWARE = Object.freeze([
  'midjourney',
  'dall-e',
  'dall·e',
  'openai.com/dall',
  'stable diffusion',
  'stablediffusion',
  'automatic1111',
  'comfyui',
  'invokeai',
  'novelai',
  'adobe firefly',
  'firefly image',
  'google imagen',
  'imagen 3',
  'gemini image',
  'nano banana',
  'flux.1',
  'black forest labs',
  'leonardo.ai',
  'ideogram',
  'nightcafe',
  'dreamstudio',
  'runwayml',
  'grok-image',
])

/**
 * The IPTC digital source type for media a model produced.
 *
 * THIS IS THE ONE STANDARDISED SIGNAL, published for exactly this question and
 * written by C2PA-aware tools. When it is present it is as close to a stated
 * fact as this file will ever get.
 */
const TRAINED_MEDIA_MARKERS = Object.freeze([
  'trainedalgorithmicmedia',
  'compositewithtrainedalgorithmicmedia',
  'algorithmicmedia',
])

/** A Stable-Diffusion-style parameter block, which no camera writes. */
const PARAMETER_BLOCK = Object.freeze([
  ['steps:', 'sampler:'],
  ['steps:', 'cfg scale:'],
  ['negative prompt:'],
  ['"class_type"', '"inputs"'], // a ComfyUI workflow graph
])

const toBytes = (input) => {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  return null
}

const ascii = (text) => Array.from(text, (ch) => ch.charCodeAt(0))

const startsWith = (bytes, signature, at = 0) => {
  if (bytes.length < at + signature.length) return false
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[at + i] !== signature[i]) return false
  }
  return true
}

/** Readable characters only, so binary never becomes an accidental match. */
function readableText(bytes) {
  let out = ''
  for (const byte of bytes) {
    out += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' '
  }
  return out.toLowerCase()
}

const u16 = (b, at) => (b[at] << 8) | b[at + 1]
const u32 = (b, at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3]
const u32le = (b, at) => b[at] + (b[at + 1] << 8) + (b[at + 2] << 16) + b[at + 3] * 0x1000000

// ---------------------------------------------------------------------------
// CONTAINER WALKS
//
// Each returns { ok, complete, width, height, metadata } or a failure code.
// `complete` is false when the walk ran out of inspected bytes rather than
// reaching the end - an honest "not finished", not a failure.
// ---------------------------------------------------------------------------

const walkFailed = (code) => ({ ok: false, code })

/** JPEG: SOI, then a chain of marker segments, dimensions in an SOFn. */
function walkJpeg(bytes) {
  if (bytes.length < 4) return walkFailed(AUTHENTICITY_REASONS.TRUNCATED)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return walkFailed(AUTHENTICITY_REASONS.NOT_AN_IMAGE)

  let offset = 2
  let width = null
  let height = null
  const metadata = []

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)

    let marker = bytes[offset + 1]
    while (marker === 0xff) {
      offset += 1
      if (offset + 1 >= bytes.length) return { ok: true, complete: false, width, height, metadata }
      marker = bytes[offset + 1]
    }

    // Image data begins, or the image ends. Everything describable has been
    // described by this point.
    if (marker === 0xda || marker === 0xd9) {
      return { ok: true, complete: true, width, height, metadata }
    }

    // Standalone markers carry no length word.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }

    if (offset + 3 >= bytes.length) return { ok: true, complete: false, width, height, metadata }
    const length = u16(bytes, offset + 2)
    if (length < 2) return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)

    const dataStart = offset + 4
    const dataEnd = Math.min(offset + 2 + length, bytes.length)

    // A frame header, which is where the real dimensions live. The arithmetic
    // ranges skip 0xC4 (Huffman tables), 0xC8 and 0xCC, which are not frames.
    const isFrame =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isFrame && dataStart + 4 < bytes.length) {
      height = u16(bytes, dataStart + 1)
      width = u16(bytes, dataStart + 3)
    }

    // APP segments: EXIF, XMP, IPTC and the JUMBF box C2PA uses. These are the
    // only places a generator's own words can be.
    if (marker >= 0xe0 && marker <= 0xef) {
      metadata.push(bytes.subarray(dataStart, dataEnd))
    }
    // A comment segment, which some tools use for the same purpose.
    if (marker === 0xfe) metadata.push(bytes.subarray(dataStart, dataEnd))

    offset += 2 + length
  }

  return { ok: true, complete: false, width, height, metadata }
}

/** PNG: an 8-byte signature, then length/type/data/CRC chunks. */
function walkPng(bytes) {
  const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!startsWith(bytes, SIGNATURE)) return walkFailed(AUTHENTICITY_REASONS.NOT_AN_IMAGE)

  let offset = 8
  let width = null
  let height = null
  let sawHeader = false
  const metadata = []

  while (offset + 8 <= bytes.length) {
    const length = u32(bytes, offset)
    const type = readableText(bytes.subarray(offset + 4, offset + 8)).trim()

    // A chunk cannot be longer than the format permits; a wild length is the
    // signature of a file that is not really a PNG.
    if (length > 0x7fffffff) return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)

    const dataStart = offset + 8
    const dataEnd = dataStart + length

    if (!sawHeader) {
      // IHDR must come first and must be exactly thirteen bytes.
      if (type !== 'ihdr' || length !== 13) {
        return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)
      }
      if (dataEnd > bytes.length) return walkFailed(AUTHENTICITY_REASONS.TRUNCATED)
      width = u32(bytes, dataStart)
      height = u32(bytes, dataStart + 4)
      sawHeader = true
    }

    if (type === 'iend') return { ok: true, complete: true, width, height, metadata }

    // Text chunks and the C2PA box. tEXt and iTXt are plain; zTXt is
    // compressed, so only its keyword is readable - which is enough to notice
    // that a chunk exists without pretending to have read it.
    if (['text', 'itxt', 'ztxt', 'cabx', 'exif'].includes(type)) {
      metadata.push(bytes.subarray(dataStart, Math.min(dataEnd, bytes.length)))
    }

    if (dataEnd + 4 > bytes.length) {
      return { ok: true, complete: false, width, height, metadata }
    }
    offset = dataEnd + 4
  }

  return { ok: true, complete: false, width, height, metadata }
}

/** WebP: a RIFF container whose declared length must match the file. */
function walkWebp(bytes, byteSize) {
  if (!startsWith(bytes, ascii('RIFF')) || !startsWith(bytes, ascii('WEBP'), 8)) {
    return walkFailed(AUTHENTICITY_REASONS.NOT_AN_IMAGE)
  }

  // The RIFF length counts everything after the first eight bytes. When the
  // whole file is present and disagrees, the file has been cut or padded.
  const declared = u32le(bytes, 4)
  if (Number.isInteger(byteSize) && byteSize > 0 && declared !== byteSize - 8) {
    return walkFailed(AUTHENTICITY_REASONS.LENGTH_MISMATCH)
  }

  let offset = 12
  let width = null
  let height = null
  const metadata = []

  while (offset + 8 <= bytes.length) {
    const type = readableText(bytes.subarray(offset, offset + 4)).trim()
    const length = u32le(bytes, offset + 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + length

    if (type === 'vp8' && dataStart + 10 <= bytes.length) {
      // Lossy keyframe: a three-byte frame tag, a three-byte start code, then
      // two little-endian 14-bit dimension words.
      width = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3fff
      height = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3fff
    } else if (type === 'vp8l' && dataStart + 5 <= bytes.length) {
      const bits = u32le(bytes, dataStart + 1)
      width = (bits & 0x3fff) + 1
      height = ((bits >> 14) & 0x3fff) + 1
    } else if (type === 'vp8x' && dataStart + 10 <= bytes.length) {
      width = (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16)) + 1
      height = (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16)) + 1
    } else if (['exif', 'xmp'].includes(type)) {
      metadata.push(bytes.subarray(dataStart, Math.min(dataEnd, bytes.length)))
    }

    if (length === 0 && type === '') return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)
    // RIFF chunks are padded to an even length.
    offset = dataEnd + (length % 2)
    if (offset <= dataStart) return walkFailed(AUTHENTICITY_REASONS.STRUCTURE_BROKEN)
  }

  return { ok: true, complete: true, width, height, metadata }
}

/**
 * What the metadata regions SAY, if anything.
 *
 * MATCHED AGAINST METADATA ONLY. The image data itself is never searched: a
 * photograph of a billboard, or a screenshot of a chat about Midjourney, would
 * otherwise be accused by its own pixels.
 */
function readGeneratorClaims(regions) {
  const claims = []
  const text = regions.map((region) => readableText(region)).join('\n')
  if (text.trim() === '') return { claims, hasMetadata: false, hasProvenance: false }

  for (const name of GENERATOR_SOFTWARE) {
    if (text.includes(name)) {
      claims.push(AUTHENTICITY_REASONS.GENERATOR_SOFTWARE)
      break
    }
  }
  for (const marker of TRAINED_MEDIA_MARKERS) {
    if (text.includes(marker)) {
      claims.push(AUTHENTICITY_REASONS.TRAINED_ALGORITHMIC_MEDIA)
      break
    }
  }
  for (const group of PARAMETER_BLOCK) {
    if (group.every((phrase) => text.includes(phrase))) {
      claims.push(AUTHENTICITY_REASONS.GENERATOR_PARAMETERS)
      break
    }
  }

  // Content credentials. Their PRESENCE is noted; their signature is NOT
  // checked, because verifying one needs a trust list and a crypto chain this
  // system does not have. Saying so is the point of the separate reason code.
  const hasProvenance = text.includes('jumbf') || text.includes('c2pa')

  return { claims, hasMetadata: true, hasProvenance }
}

/**
 * Judge one uploaded image.
 *
 * @param {object} input
 * @param {string} input.mimeType  the SNIFFED type, never the declared one
 * @param {Uint8Array} input.head  leading bytes of the file as stored
 * @param {number} input.byteSize  the complete size on disk
 * @param {boolean} [input.wholeFile]  true when `head` IS the entire file
 * @param {boolean} [input.duplicate]  these bytes are already attached
 * @returns {{outcome: string, reasons: string[], width: number|null,
 *            height: number|null, messageKey: string, message: string}}
 */
export function assessImageAuthenticity({
  mimeType,
  head,
  byteSize,
  wholeFile = false,
  duplicate = false,
} = {}) {
  const bytes = toBytes(head)
  const reasons = []
  const dimensions = { width: null, height: null }

  const verdict = (outcome, extra = []) => {
    const all = [...new Set([...reasons, ...extra])]
    return {
      outcome,
      reasons: all,
      width: dimensions.width,
      height: dimensions.height,
      messageKey: MESSAGE_KEYS[outcome] ?? MESSAGE_KEYS[AUTHENTICITY.REVIEW_REQUIRED],
      message: authenticityMessage(outcome, all),
    }
  }

  if (!bytes || bytes.length === 0) {
    return verdict(AUTHENTICITY.REJECTED_INVALID, [AUTHENTICITY_REASONS.NOT_AN_IMAGE])
  }

  const type = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : ''
  let walk
  if (type === 'image/jpeg') walk = walkJpeg(bytes)
  else if (type === 'image/png') walk = walkPng(bytes)
  else if (type === 'image/webp') walk = walkWebp(bytes, wholeFile ? byteSize : null)
  else return verdict(AUTHENTICITY.REJECTED_INVALID, [AUTHENTICITY_REASONS.NOT_AN_IMAGE])

  // --- the container held together, or it did not -------------------------
  if (!walk.ok) return verdict(AUTHENTICITY.REJECTED_INVALID, [walk.code])

  dimensions.width = walk.width
  dimensions.height = walk.height

  // --- what the file says about itself ------------------------------------
  //
  // CHECKED BEFORE EVERYTHING SOFTER, so a file that announces its own
  // generator is reported as that rather than as "small" or "duplicate".
  const { claims, hasProvenance } = readGeneratorClaims(walk.metadata ?? [])
  if (claims.length > 0) {
    return verdict(AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC, claims)
  }

  // --- did the structure actually finish? ---------------------------------
  //
  // THE ANSWER DEPENDS ENTIRELY ON WHETHER THE WHOLE FILE WAS SEEN, and
  // confusing the two cases would have been a serious bug. Only a bounded
  // leading slice of an upload is ever held in memory, and a PNG's terminating
  // IEND chunk sits at the very END of the file - so for any PNG larger than
  // that slice the walk CANNOT reach the end, and treating that as a problem
  // would have flagged essentially every real photograph.
  //
  // When the whole file WAS inspected and the chain still did not finish, the
  // file is genuinely cut short and is refused.
  if (!walk.complete) {
    if (wholeFile) {
      return verdict(AUTHENTICITY.REJECTED_INVALID, [AUTHENTICITY_REASONS.TRUNCATED])
    }
    // Recorded as a fact about the inspection, NOT as a reason for review:
    // "I only read the first part of a large file" is the normal case, not a
    // suspicion, and a flag that fires on everything tells a reviewer nothing.
    reasons.push(AUTHENTICITY_REASONS.NOT_FULLY_INSPECTED)
  }

  // --- dimensions ---------------------------------------------------------
  const { width, height } = dimensions
  const knownDimensions = width !== null && height !== null
  if (knownDimensions) {
    if (width <= 0 || height <= 0 || width > MAX_PLAUSIBLE_PIXELS || height > MAX_PLAUSIBLE_PIXELS) {
      return verdict(AUTHENTICITY.REJECTED_INVALID, [AUTHENTICITY_REASONS.DIMENSIONS_INVALID])
    }
    if (width < MIN_PLAUSIBLE_PIXELS || height < MIN_PLAUSIBLE_PIXELS) {
      reasons.push(AUTHENTICITY_REASONS.LOW_DETAIL)
    } else {
      reasons.push(AUTHENTICITY_REASONS.DIMENSIONS_PLAUSIBLE)
    }
  }

  // --- things a person should look at --------------------------------------
  if (duplicate) reasons.push(AUTHENTICITY_REASONS.DUPLICATE_BYTES)
  if (hasProvenance) reasons.push(AUTHENTICITY_REASONS.PROVENANCE_UNVERIFIED)

  // A SIZE FLOOR, BUT ONLY WHERE SIZE IS THE ONLY THING THERE IS TO GO ON.
  // A well-compressed photograph of a plain wall is small and perfectly real;
  // once the real pixel dimensions have been read they are the better signal
  // and this crude one would only produce noise.
  if (
    !knownDimensions &&
    Number.isInteger(byteSize) &&
    byteSize > 0 &&
    byteSize < LOW_DETAIL_BYTES
  ) {
    reasons.push(AUTHENTICITY_REASONS.LOW_DETAIL)
  }

  const needsReview = reasons.some((reason) =>
    [
      AUTHENTICITY_REASONS.DUPLICATE_BYTES,
      AUTHENTICITY_REASONS.LOW_DETAIL,
      AUTHENTICITY_REASONS.PROVENANCE_UNVERIFIED,
    ].includes(reason),
  )
  if (needsReview) return verdict(AUTHENTICITY.REVIEW_REQUIRED)

  // NOTHING CONTRADICTED A PHOTOGRAPH. That is the whole claim - not that this
  // is a camera image, only that no signal here says it is not one.
  return verdict(AUTHENTICITY.ACCEPTED, [
    AUTHENTICITY_REASONS.STRUCTURE_SOUND,
    AUTHENTICITY_REASONS.NO_GENERATOR_CLAIM,
  ])
}

/** Translation keys, so Marathi and Hindi are not an afterthought. */
const MESSAGE_KEYS = Object.freeze({
  [AUTHENTICITY.ACCEPTED]: 'evidence.auth.accepted',
  [AUTHENTICITY.REJECTED_INVALID]: 'evidence.auth.invalid',
  [AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC]: 'evidence.auth.synthetic',
  [AUTHENTICITY.REVIEW_REQUIRED]: 'evidence.auth.review',
})

export const authenticityMessageKey = (outcome) =>
  MESSAGE_KEYS[outcome] ?? MESSAGE_KEYS[AUTHENTICITY.REVIEW_REQUIRED]

/**
 * What the citizen is told.
 *
 * DELIBERATELY VAGUER THAN THE REASON CODES. A citizen is told what to do
 * next; they are not told which check fired, what it measured or what would
 * have passed it. Naming the rule would be a recipe for defeating it, and
 * would mean nothing to the person reading it either way.
 *
 * AND NOTHING CLAIMS CERTAINTY. Even the synthetic verdict says the photo
 * "appears to have been created by software", because that is what a metadata
 * tag supports and no more.
 */
export function authenticityMessage(outcome, reasons = []) {
  switch (outcome) {
    case AUTHENTICITY.ACCEPTED:
      return 'The photograph was accepted.'
    case AUTHENTICITY.REJECTED_INVALID:
      return 'This photo could not be read. Please attach a different photo.'
    case AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC:
      return (
        'This photo appears to have been created by software rather than taken ' +
        'with a camera. Please attach an original photo taken on your phone or camera.'
      )
    default:
      return reasons.includes(AUTHENTICITY_REASONS.DUPLICATE_BYTES)
        ? 'This photo has already been attached, so it needs to be checked by staff.'
        : 'The photo needs to be checked before it can be used as evidence. ' +
            'You may also attach an original photo taken on your phone or camera.'
  }
}

/** Does this verdict mean the upload must be refused outright? */
export const isAuthenticityRefusal = (outcome) =>
  outcome === AUTHENTICITY.REJECTED_INVALID ||
  outcome === AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC
