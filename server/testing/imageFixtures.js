// ---------------------------------------------------------------------------
// IMAGE FIXTURES - containers that are really containers.
//
// WHY THIS FILE EXISTS. The evidence pipeline now walks a file's whole chunk
// or segment chain rather than sniffing three magic bytes, so "a PNG
// signature followed by sixty bytes of zero" is no longer a PNG as far as the
// server is concerned - and it never was one as far as any image viewer is
// concerned either. These builders produce structures that genuinely hold
// together, so a test that means to exercise storage, streaming or
// authorization is not accidentally testing the corruption check.
//
// EVERY BYTE IS CONSTRUCTED HERE. Nothing is read from disk, nothing is
// downloaded, and no real photograph is committed to this repository. The
// pixel payloads are zeros: these are valid CONTAINERS, not valid pictures,
// and nothing in this system decodes pixels.
//
// THE DELIBERATELY BROKEN ONES ARE HERE TOO, next to the sound ones, so the
// difference between them is one readable line rather than a hex dump.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** CRC-32, so the PNG chunks are valid rather than merely plausible. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

/**
 * A structurally valid PNG.
 *
 * @param {object} [options]
 * @param {number} [options.width]   declared in IHDR
 * @param {number} [options.height]  declared in IHDR
 * @param {Array<[string,string]>} [options.text]  tEXt chunks, keyword + value
 * @param {number} [options.padBytes]  extra IDAT bytes, to reach a size
 */
export function png({ width = 640, height = 480, text = [], padBytes = 0 } = {}) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolour
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filtering
  ihdr[12] = 0 // no interlace

  const parts = [PNG_SIGNATURE, pngChunk('IHDR', ihdr)]
  for (const [keyword, value] of text) {
    parts.push(
      pngChunk('tEXt', Buffer.concat([Buffer.from(`${keyword}\0${value}`, 'latin1')])),
    )
  }
  parts.push(pngChunk('IDAT', Buffer.alloc(Math.max(8, padBytes))))
  parts.push(pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

/**
 * A PNG carrying a Stable-Diffusion-style parameter block.
 *
 * THIS IS WHAT A GENERATOR ACTUALLY WRITES - a tEXt chunk keyed `parameters`
 * holding the prompt and the sampler settings. It is the file saying what made
 * it, which is the only kind of claim the authenticity check treats as
 * reliable.
 */
export function pngFromImageGenerator({ padBytes = 0 } = {}) {
  return png({
    padBytes,
    text: [
      [
        'parameters',
        'a pothole in a street, photorealistic\n' +
          'Negative prompt: blurry\n' +
          'Steps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 12345',
      ],
    ],
  })
}

/** A PNG whose metadata carries the IPTC assertion for model-made media. */
export function pngWithTrainedMediaAssertion({ padBytes = 0 } = {}) {
  return png({
    padBytes,
    text: [['XML:com.adobe.xmp', '<Iptc4xmpExt:digitalSourceType>trainedAlgorithmicMedia</Iptc4xmpExt:digitalSourceType>']],
  })
}

/** A PNG with ordinary, innocent text chunks. Must NOT be called synthetic. */
export function pngWithHarmlessText({ padBytes = 0 } = {}) {
  return png({
    padBytes,
    text: [
      ['Software', 'Adobe Photoshop 25.0'],
      ['Comment', 'resized for upload'],
    ],
  })
}

/** The signature, then nothing that parses. Undecodable by any reader. */
export function pngCorrupt() {
  return Buffer.concat([PNG_SIGNATURE, Buffer.alloc(64)])
}

/** A real PNG cut off part-way through. */
export function pngTruncated() {
  return png().subarray(0, 30)
}

/**
 * A structurally valid lossy WebP.
 *
 * RIFF, a length that agrees with the file, then a VP8 keyframe whose header
 * carries the dimensions in the two 14-bit little-endian words the format
 * specifies.
 */
export function webp({ width = 640, height = 480, padBytes = 32 } = {}) {
  const payload = Buffer.alloc(10 + Math.max(0, padBytes))
  payload[0] = 0x00 // frame tag: keyframe
  payload[1] = 0x00
  payload[2] = 0x00
  payload[3] = 0x9d // start code
  payload[4] = 0x01
  payload[5] = 0x2a
  payload.writeUInt16LE(width & 0x3fff, 6)
  payload.writeUInt16LE(height & 0x3fff, 8)

  const chunkHeader = Buffer.alloc(8)
  chunkHeader.write('VP8 ', 0, 'ascii')
  chunkHeader.writeUInt32LE(payload.length, 4)

  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, payload])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

/** A WebP whose declared RIFF length disagrees with the bytes present. */
export function webpLengthMismatch() {
  const out = Buffer.from(webp())
  out.writeUInt32LE(out.length + 500, 4)
  return out
}

/**
 * A structurally valid JPEG.
 *
 * SOI, a baseline frame header carrying the dimensions, then start of scan.
 * NO APP1: the server refuses JPEGs carrying camera metadata as a privacy
 * control, so a fixture that had one would be testing that rule instead.
 */
export function jpeg({ width = 640, height = 480, padBytes = 32 } = {}) {
  const sof = Buffer.alloc(4 + 13)
  sof[0] = 0xff
  sof[1] = 0xc0 // baseline frame
  sof.writeUInt16BE(15, 2) // segment length, including these two bytes
  sof[4] = 8 // sample precision
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 3 // three components
  // Three component descriptors, three bytes each.
  for (let i = 0; i < 3; i += 1) {
    sof[10 + i * 3] = i + 1
    sof[11 + i * 3] = 0x11
    sof[12 + i * 3] = 0
  }

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    sof,
    Buffer.from([0xff, 0xda, 0x00, 0x02]),
    Buffer.alloc(Math.max(0, padBytes)),
    Buffer.from([0xff, 0xd9]),
  ])
}

/** The same, but carrying an APP1 segment - what a camera would produce. */
export function jpegWithExif() {
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(32)])
  const header = Buffer.alloc(4)
  header[0] = 0xff
  header[1] = 0xe1
  header.writeUInt16BE(exif.length + 2, 2)
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    header,
    exif,
    Buffer.from([0xff, 0xda, 0x00, 0x02]),
    Buffer.alloc(32),
  ])
}

/** A JPEG start-of-image followed by a segment length that cannot be one. */
export function jpegCorrupt() {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]), Buffer.alloc(64)])
}

/** A JPEG padded to an exact total size, for size-limit boundaries. */
export function jpegOf(totalBytes) {
  const base = jpeg({ padBytes: 0 })
  if (totalBytes <= base.length) return base.subarray(0, totalBytes)
  return jpeg({ padBytes: totalBytes - base.length })
}

/** A zip, for the disguised-extension case. Not an image by any reading. */
export function zip() {
  const out = Buffer.alloc(64)
  Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(out, 0)
  return out
}

/** A JPEG large enough that the structural walk cannot reach its end. */
export function jpegLargerThanInspection(totalBytes = 128 * 1024) {
  return jpegOf(totalBytes)
}
