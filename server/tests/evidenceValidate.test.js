import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ALLOWED_MIME_TYPES,
  EVIDENCE_ERRORS,
  JPEG_SCAN,
  JPEG_SCAN_BYTES,
  MAX_ACCURACY_METRES,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_FILE_BYTES,
  MIN_SNIFF_BYTES,
  extensionForMime,
  inspectImageMetadata,
  isAllowedMimeType,
  normalizeMimeType,
  scanJpegSegments,
  resolveImageType,
  sanitizeDisplayName,
  sniffImageType,
  validateByteSize,
  validateCapturedAt,
  validateEvidenceUpload,
  validateGps,
} from '../src/evidence/validate.js'

// ---------------------------------------------------------------------------
// Batch 0: what the evidence validator will and will not accept.
//
// PURE, AND STATICALLY IMPORTED ON PURPOSE. validate.js reaches no database,
// opens no file and reads no environment variable, so it is outside the
// DB-reaching set that testArchitecture.test.js forbids a suite to import
// statically. Nothing here creates a file, a directory or a process.
//
// THE FIXTURES ARE REAL SIGNATURES, NOT PLACEHOLDERS. A test that fed the
// validator the string 'jpeg' would prove the validator can read a label,
// which is precisely the thing it exists not to do. Each buffer below begins
// with the bytes the format actually begins with.
//
// NO REAL PHOTOGRAPH AND NO REAL COORDINATE OF ANY PERSON APPEARS HERE.
// ---------------------------------------------------------------------------

/** Pad a signature out past MIN_SNIFF_BYTES so length is never the reason. */
function withBody(signature, totalBytes = 64) {
  const out = Buffer.alloc(Math.max(totalBytes, signature.length))
  Buffer.from(signature).copy(out, 0)
  return out
}

const JPEG = withBody([0xff, 0xd8, 0xff, 0xe0])
const PNG = withBody([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** RIFF container: 'RIFF', a four-byte length, then the form type 'WEBP'. */
function webp(totalBytes = 64) {
  const out = Buffer.alloc(totalBytes)
  out.write('RIFF', 0, 'ascii')
  out.writeUInt32LE(totalBytes - 8, 4)
  out.write('WEBP', 8, 'ascii')
  return out
}
const WEBP = webp()

const GIF = withBody(Buffer.from('GIF89a', 'ascii'))
const PDF = withBody(Buffer.from('%PDF-1.7\n', 'ascii'))
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>', 'utf8')
const HTML = Buffer.from('<!DOCTYPE html><html><body>hello there</body></html>', 'utf8')
const ZIP = withBody([0x50, 0x4b, 0x03, 0x04])

describe('evidence validation: the bytes decide the type, never the label', () => {
  it('recognises exactly the three formats this system stores', () => {
    assert.equal(sniffImageType(JPEG), 'image/jpeg')
    assert.equal(sniffImageType(PNG), 'image/png')
    assert.equal(sniffImageType(WEBP), 'image/webp')
    assert.deepEqual([...ALLOWED_MIME_TYPES].sort(), ['image/jpeg', 'image/png', 'image/webp'])
  })

  it('REFUSES SVG, HTML, GIF, PDF AND ARCHIVES, whatever they are called', () => {
    // SVG is the dangerous one: it is an XML document that may carry script,
    // so storing one and serving it back is stored XSS against the officer who
    // opens it. The rest are refused because the allowlist is an allowlist.
    for (const [label, bytes] of [
      ['svg', SVG],
      ['html', HTML],
      ['gif', GIF],
      ['pdf', PDF],
      ['zip', ZIP],
    ]) {
      assert.equal(sniffImageType(bytes), null, `${label} must not be recognised`)
      const resolved = resolveImageType(bytes, 'image/png')
      assert.equal(resolved.ok, false)
      assert.equal(resolved.code, EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE)
    }
  })

  it('a renamed executable is still not an image', () => {
    const exe = withBody([0x4d, 0x5a, 0x90, 0x00]) // 'MZ', a Windows binary
    assert.equal(sniffImageType(exe), null)
    const resolved = resolveImageType(exe, 'image/jpeg')
    assert.equal(resolved.code, EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE)
  })

  it('a bare RIFF file is not a WebP', () => {
    // 'RIFF' alone is an AVI or a WAV. Both literals have to be present.
    const wav = Buffer.alloc(64)
    wav.write('RIFF', 0, 'ascii')
    wav.write('WAVE', 8, 'ascii')
    assert.equal(sniffImageType(wav), null)
  })

  it('a buffer too short to classify is refused rather than guessed at', () => {
    assert.equal(sniffImageType(Buffer.from([0xff, 0xd8, 0xff])), null)
    assert.equal(sniffImageType(Buffer.alloc(MIN_SNIFF_BYTES - 1)), null)
    assert.equal(sniffImageType(Buffer.alloc(0)), null)
  })

  it('malformed and empty input is reported, not thrown', () => {
    assert.equal(sniffImageType(null), null)
    assert.equal(sniffImageType('not bytes'), null)
    assert.equal(sniffImageType(42), null)

    assert.equal(resolveImageType(null).code, EVIDENCE_ERRORS.MALFORMED_INPUT)
    assert.equal(resolveImageType('image').code, EVIDENCE_ERRORS.MALFORMED_INPUT)
    assert.equal(resolveImageType(Buffer.alloc(0)).code, EVIDENCE_ERRORS.EMPTY_FILE)
  })

  it('A CLAIMED TYPE THAT DISAGREES WITH THE BYTES IS REFUSED', () => {
    // The whole point of sniffing. A caller that contradicts its own payload
    // is not corrected quietly; it is told.
    const mismatch = resolveImageType(JPEG, 'image/png')
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.code, EVIDENCE_ERRORS.MIME_MISMATCH)

    const agreed = resolveImageType(JPEG, 'image/jpeg')
    assert.equal(agreed.ok, true)
    assert.equal(agreed.value, 'image/jpeg')
  })

  it('a caller that claims nothing is believed about nothing', () => {
    // No Content-Type is not a lie, so the bytes simply decide.
    const resolved = resolveImageType(WEBP, null)
    assert.equal(resolved.ok, true)
    assert.equal(resolved.value, 'image/webp')
  })

  it('parameters and casing in a Content-Type header are tolerated', () => {
    assert.equal(normalizeMimeType('image/JPEG; charset=binary'), 'image/jpeg')
    assert.equal(normalizeMimeType('  image/PNG '), 'image/png')
    assert.equal(normalizeMimeType(''), null)
    assert.equal(normalizeMimeType(undefined), null)
    assert.equal(resolveImageType(PNG, 'IMAGE/PNG').value, 'image/png')
  })

  it('only the allowlisted types map to an extension', () => {
    assert.equal(extensionForMime('image/jpeg'), 'jpg')
    assert.equal(extensionForMime('image/png'), 'png')
    assert.equal(extensionForMime('image/webp'), 'webp')
    assert.equal(extensionForMime('image/svg+xml'), null)
    assert.equal(extensionForMime('image/gif'), null)
    assert.equal(isAllowedMimeType('image/gif'), false)
    assert.equal(isAllowedMimeType('image/webp'), true)
  })
})

describe('evidence validation: camera metadata is refused, never trusted away', () => {
  /** Build a JPEG header: SOI, then the segments given, then SOS. */
  function jpegWith(segments = [], { withSos = true } = {}) {
    const parts = [Buffer.from([0xff, 0xd8])]
    for (const [marker, payload] of segments) {
      const body = Buffer.from(payload)
      const header = Buffer.alloc(4)
      header[0] = 0xff
      header[1] = marker
      header.writeUInt16BE(body.length + 2, 2)
      parts.push(header, body)
    }
    if (withSos) parts.push(Buffer.from([0xff, 0xda, 0x00, 0x02]))
    return Buffer.concat(parts)
  }

  const JFIF = [0xe0, Buffer.from('JFIF\0\u0001\u0002\0\0\u0001\0\u0001\0\0', 'latin1')]
  const EXIF = [0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(40)])]
  const XMP = [0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>', 'latin1')]

  it('a canvas-style JPEG with only JFIF is clean', () => {
    assert.equal(scanJpegSegments(jpegWith([JFIF])), JPEG_SCAN.CLEAN)
    assert.equal(inspectImageMetadata('image/jpeg', jpegWith([JFIF])).ok, true)
  })

  it('a JPEG with no segments at all is clean', () => {
    assert.equal(scanJpegSegments(jpegWith([])), JPEG_SCAN.CLEAN)
  })

  it('AN APP1 SEGMENT IS REFUSED - this is the GPS leak being closed', () => {
    assert.equal(scanJpegSegments(jpegWith([EXIF])), JPEG_SCAN.APP1)
    const result = inspectImageMetadata('image/jpeg', jpegWith([EXIF]))
    assert.equal(result.ok, false)
    assert.equal(result.code, EVIDENCE_ERRORS.METADATA_PRESENT)
    assert.match(result.message, /re-save/i)
  })

  it('APP1 IS REFUSED WHEREVER IT APPEARS IN THE CHAIN', () => {
    assert.equal(scanJpegSegments(jpegWith([JFIF, EXIF])), JPEG_SCAN.APP1)
    assert.equal(scanJpegSegments(jpegWith([JFIF, [0xe2, Buffer.alloc(8)], EXIF])), JPEG_SCAN.APP1)
  })

  it('XMP is refused too, because it carries the same coordinates', () => {
    // Matching the literal 'Exif' would miss this one entirely.
    assert.equal(scanJpegSegments(jpegWith([XMP])), JPEG_SCAN.APP1)
  })

  it('OTHER METADATA-FREE SEGMENTS DO NOT TRIGGER A REFUSAL', () => {
    // APP2 holds colour profiles and DQT holds quantisation tables; neither is
    // camera metadata, and refusing them would reject ordinary photographs.
    assert.equal(scanJpegSegments(jpegWith([[0xe2, Buffer.alloc(16)]])), JPEG_SCAN.CLEAN)
    assert.equal(scanJpegSegments(jpegWith([[0xdb, Buffer.alloc(64)]])), JPEG_SCAN.CLEAN)
  })

  it('FAILS CLOSED when the chain cannot be read to the image data', () => {
    // "I could not find metadata" is not "there is no metadata".
    const truncated = jpegWith([[0xe0, Buffer.alloc(200)]], { withSos: false }).subarray(0, 40)
    assert.equal(scanJpegSegments(truncated), JPEG_SCAN.TRUNCATED)
    assert.equal(
      inspectImageMetadata('image/jpeg', truncated).code,
      EVIDENCE_ERRORS.METADATA_UNVERIFIED,
    )
  })

  it('fails closed on a malformed chain', () => {
    const malformed = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0x12, 0x34, 0x56, 0x78])])
    assert.equal(scanJpegSegments(malformed), JPEG_SCAN.MALFORMED)
    assert.equal(
      inspectImageMetadata('image/jpeg', malformed).code,
      EVIDENCE_ERRORS.METADATA_UNVERIFIED,
    )
  })

  it('a zero-length segment is malformed, not an infinite loop', () => {
    const zero = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xda])
    assert.equal(scanJpegSegments(zero), JPEG_SCAN.MALFORMED)
  })

  it('fill bytes before a marker are tolerated', () => {
    const padded = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xda, 0x00, 0x02])
    assert.equal(scanJpegSegments(padded), JPEG_SCAN.CLEAN)
  })

  it('something that is not a JPEG at all is reported as such', () => {
    assert.equal(scanJpegSegments(PNG), JPEG_SCAN.NOT_JPEG)
    assert.equal(scanJpegSegments(Buffer.alloc(2)), JPEG_SCAN.TRUNCATED)
    assert.equal(scanJpegSegments(null), JPEG_SCAN.TRUNCATED)
  })

  it('ONLY JPEG IS INSPECTED, and the gap is deliberate and recorded', () => {
    // PNG and WebP can carry metadata chunks of their own. The browser client
    // re-encodes everything to JPEG, so one arriving here came from a client
    // this check cannot vouch for either way - a gap named in the report
    // rather than a silent one.
    assert.equal(inspectImageMetadata('image/png', PNG).ok, true)
    assert.equal(inspectImageMetadata('image/webp', WEBP).ok, true)
  })

  it('the scan window holds at least one whole JPEG segment', () => {
    assert.ok(JPEG_SCAN_BYTES >= 65_535, 'a segment can be 65,535 bytes long')
  })
})

describe('evidence validation: size', () => {
  it('the ceiling is five binary megabytes', () => {
    assert.equal(MAX_FILE_BYTES, 5 * 1024 * 1024)
  })

  it('a file exactly at the limit is accepted and one byte more is not', () => {
    assert.equal(validateByteSize(MAX_FILE_BYTES).ok, true)
    const over = validateByteSize(MAX_FILE_BYTES + 1)
    assert.equal(over.ok, false)
    assert.equal(over.code, EVIDENCE_ERRORS.FILE_TOO_LARGE)
    assert.match(over.message, /5 MB/)
  })

  it('an empty file is refused as empty, not as too large', () => {
    assert.equal(validateByteSize(0).code, EVIDENCE_ERRORS.EMPTY_FILE)
  })

  it('a size that is not a whole count of bytes is malformed', () => {
    for (const bad of [-1, 1.5, Number.NaN, Infinity, '100', null, undefined]) {
      assert.equal(validateByteSize(bad).code, EVIDENCE_ERRORS.MALFORMED_INPUT, `size ${bad}`)
    }
  })

  it('a caller may impose a lower ceiling than the default', () => {
    assert.equal(validateByteSize(2048, 1024).code, EVIDENCE_ERRORS.FILE_TOO_LARGE)
    assert.equal(validateByteSize(512, 1024).ok, true)
  })
})

describe('evidence validation: the display name is never a path', () => {
  it('directory separators and NUL bytes do not survive', () => {
    assert.equal(sanitizeDisplayName('../../etc/passwd'), '.. .. etc passwd')
    assert.equal(sanitizeDisplayName('C:\\Windows\\system32\\drivers'), 'C: Windows system32 drivers')
    assert.ok(!sanitizeDisplayName('a/b\\c\u0000d').includes('/'))
    assert.ok(!sanitizeDisplayName('a/b\\c\u0000d').includes('\\'))
    assert.ok(!sanitizeDisplayName('a/b\\c\u0000d').includes('\u0000'))
  })

  it('control characters are removed, because they are invisible to a reviewer', () => {
    assert.equal(sanitizeDisplayName('photo\u0007\u001b[31m.jpg'), 'photo[31m.jpg')
    // The newline is removed outright rather than turned into a space: it is a
    // control character, and the two halves of the name were never separate.
    assert.equal(sanitizeDisplayName('line\nbreak.png'), 'linebreak.png')
  })

  it('a name made only of dots carries nothing and is dropped', () => {
    assert.equal(sanitizeDisplayName('.'), null)
    assert.equal(sanitizeDisplayName('..'), null)
    assert.equal(sanitizeDisplayName('....'), null)
  })

  it('an absent, empty or non-string name is simply absent', () => {
    assert.equal(sanitizeDisplayName(null), null)
    assert.equal(sanitizeDisplayName(undefined), null)
    assert.equal(sanitizeDisplayName('   '), null)
    assert.equal(sanitizeDisplayName(12345), null)
    assert.equal(sanitizeDisplayName({}), null)
  })

  it('a very long name is truncated rather than refused', () => {
    const long = `${'a'.repeat(400)}.jpg`
    const cleaned = sanitizeDisplayName(long)
    assert.equal(cleaned.length, MAX_DISPLAY_NAME_LENGTH)
  })

  it('an ordinary camera filename is left recognisable', () => {
    assert.equal(sanitizeDisplayName('IMG_20260115_104233.jpg'), 'IMG_20260115_104233.jpg')
  })
})

describe('evidence validation: optional GPS', () => {
  it('NO LOCATION IS A VALID ANSWER, and stays null all the way through', () => {
    // Location is optional for the citizen. "Not provided" must never become
    // a failure, and must never become a zero either.
    for (const absent of [null, undefined, {}, { source: 'device' }, { accuracyM: 10 }]) {
      const result = validateGps(absent)
      assert.equal(result.ok, true)
      assert.equal(result.value, null)
    }
  })

  it('a well-formed reading is accepted and normalised to numbers', () => {
    const result = validateGps({
      latitude: '19.1383',
      longitude: '77.3210',
      accuracyM: '12.5',
      source: 'DEVICE',
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, {
      latitude: 19.1383,
      longitude: 77.321,
      accuracyM: 12.5,
      source: 'device',
    })
  })

  it('the bounds are the definition of latitude and longitude', () => {
    assert.equal(validateGps({ latitude: 90, longitude: 180 }).ok, true)
    assert.equal(validateGps({ latitude: -90, longitude: -180 }).ok, true)
    for (const bad of [
      { latitude: 90.1, longitude: 0 },
      { latitude: -90.1, longitude: 0 },
      { latitude: 0, longitude: 180.1 },
      { latitude: 0, longitude: -180.1 },
    ]) {
      assert.equal(validateGps(bad).code, EVIDENCE_ERRORS.GPS_OUT_OF_RANGE, JSON.stringify(bad))
    }
  })

  it('HALF A COORDINATE IS NOT A PLACE', () => {
    assert.equal(validateGps({ latitude: 19.1 }).code, EVIDENCE_ERRORS.GPS_INCOMPLETE)
    assert.equal(validateGps({ longitude: 77.3 }).code, EVIDENCE_ERRORS.GPS_INCOMPLETE)
  })

  it('a coordinate that is not a finite number is refused', () => {
    for (const bad of [
      { latitude: 'north', longitude: '77' },
      { latitude: Number.NaN, longitude: 0 },
      { latitude: Infinity, longitude: 0 },
      { latitude: {}, longitude: 0 },
    ]) {
      assert.equal(validateGps(bad).code, EVIDENCE_ERRORS.GPS_OUT_OF_RANGE)
    }
  })

  it('accuracy must be finite, non-negative and below the usable ceiling', () => {
    assert.equal(validateGps({ latitude: 0, longitude: 0, accuracyM: 0 }).value.accuracyM, 0)
    assert.equal(
      validateGps({ latitude: 0, longitude: 0, accuracyM: MAX_ACCURACY_METRES }).ok,
      true,
    )
    for (const bad of [-1, Number.NaN, Infinity, MAX_ACCURACY_METRES + 1, 'about ten']) {
      assert.equal(
        validateGps({ latitude: 0, longitude: 0, accuracyM: bad }).code,
        EVIDENCE_ERRORS.GPS_ACCURACY_INVALID,
        `accuracy ${bad}`,
      )
    }
  })

  it('a reading with no accuracy is still a reading', () => {
    const result = validateGps({ latitude: 19.1, longitude: 77.3 })
    assert.equal(result.ok, true)
    assert.equal(result.value.accuracyM, null)
    assert.equal(result.value.source, null)
  })

  it('the source is a closed vocabulary', () => {
    assert.equal(validateGps({ latitude: 0, longitude: 0, source: 'manual' }).value.source, 'manual')
    assert.equal(
      validateGps({ latitude: 0, longitude: 0, source: 'satellite' }).code,
      EVIDENCE_ERRORS.GPS_SOURCE_INVALID,
    )
  })

  it('an array or a scalar is not a location object', () => {
    assert.equal(validateGps([19.1, 77.3]).code, EVIDENCE_ERRORS.MALFORMED_INPUT)
    assert.equal(validateGps('19.1,77.3').code, EVIDENCE_ERRORS.MALFORMED_INPUT)
  })
})

describe('evidence validation: the device-claimed capture time', () => {
  const now = new Date('2026-01-15T10:00:00.000Z')

  it('absent is valid', () => {
    assert.deepEqual(validateCapturedAt(null, now), { ok: true, value: null })
    assert.deepEqual(validateCapturedAt(undefined, now), { ok: true, value: null })
    assert.deepEqual(validateCapturedAt('', now), { ok: true, value: null })
  })

  it('a valid instant is normalised to ISO 8601', () => {
    const result = validateCapturedAt('2026-01-15T09:30:00Z', now)
    assert.equal(result.ok, true)
    assert.equal(result.value, '2026-01-15T09:30:00.000Z')
  })

  it('an unparseable or non-string value is refused', () => {
    for (const bad of ['yesterday', 'not-a-date', 42, {}]) {
      assert.equal(validateCapturedAt(bad, now).code, EVIDENCE_ERRORS.CAPTURED_AT_INVALID)
    }
  })

  it('A TIME IN THE FUTURE IS A WRONG CLOCK OR A FORGED FIELD', () => {
    // Small skew is ordinary and tolerated; hours ahead is not.
    assert.equal(validateCapturedAt('2026-01-15T10:02:00Z', now).ok, true)
    assert.equal(
      validateCapturedAt('2026-01-15T18:00:00Z', now).code,
      EVIDENCE_ERRORS.CAPTURED_AT_INVALID,
    )
  })

  it('a time before the epoch is implausible', () => {
    assert.equal(
      validateCapturedAt('1960-05-01T00:00:00Z', now).code,
      EVIDENCE_ERRORS.CAPTURED_AT_INVALID,
    )
  })
})

describe('evidence validation: one upload, checked end to end', () => {
  const now = new Date('2026-01-15T10:00:00.000Z')

  it('accepts a well-formed upload and reports what it decided', () => {
    const result = validateEvidenceUpload(
      {
        bytes: JPEG,
        declaredMimeType: 'image/jpeg',
        originalName: 'IMG_0042.jpg',
        gps: { latitude: 19.1383, longitude: 77.321, accuracyM: 8, source: 'device' },
        capturedAt: '2026-01-15T09:58:00Z',
      },
      { now },
    )

    assert.equal(result.ok, true)
    assert.equal(result.value.mimeType, 'image/jpeg')
    assert.equal(result.value.byteSize, JPEG.byteLength)
    assert.equal(result.value.displayName, 'IMG_0042.jpg')
    assert.equal(result.value.capturedAt, '2026-01-15T09:58:00.000Z')
    assert.equal(result.value.gps.source, 'device')
  })

  it('accepts an upload with no metadata at all', () => {
    const result = validateEvidenceUpload({ bytes: PNG }, { now })
    assert.equal(result.ok, true)
    assert.equal(result.value.gps, null)
    assert.equal(result.value.capturedAt, null)
    assert.equal(result.value.displayName, null)
  })

  it('reports the FIRST problem and stops', () => {
    // Oversize AND a bad type AND bad coordinates: the size is checked first,
    // and nothing after it is run against input already shown to be wrong.
    const result = validateEvidenceUpload(
      { bytes: SVG, declaredMimeType: 'image/png', gps: { latitude: 999, longitude: 999 } },
      { now, maxBytes: 4 },
    )
    assert.equal(result.code, EVIDENCE_ERRORS.FILE_TOO_LARGE)
  })

  it('refuses a disguised file before any metadata is considered', () => {
    const result = validateEvidenceUpload(
      { bytes: HTML, declaredMimeType: 'image/jpeg', originalName: 'photo.jpg' },
      { now },
    )
    assert.equal(result.code, EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE)
  })

  it('refuses bad metadata on an otherwise valid image', () => {
    assert.equal(
      validateEvidenceUpload({ bytes: WEBP, gps: { latitude: 19.1 } }, { now }).code,
      EVIDENCE_ERRORS.GPS_INCOMPLETE,
    )
    assert.equal(
      validateEvidenceUpload({ bytes: WEBP, capturedAt: 'soon' }, { now }).code,
      EVIDENCE_ERRORS.CAPTURED_AT_INVALID,
    )
  })

  it('a non-object or byte-less upload is malformed', () => {
    assert.equal(validateEvidenceUpload(null).code, EVIDENCE_ERRORS.MALFORMED_INPUT)
    assert.equal(validateEvidenceUpload({}).code, EVIDENCE_ERRORS.MALFORMED_INPUT)
    assert.equal(validateEvidenceUpload({ bytes: 'image' }).code, EVIDENCE_ERRORS.MALFORMED_INPUT)
  })

  it('NOTHING HERE CLAIMS A COMPLAINT IS GENUINE', () => {
    // A validated photo is well-formed and small enough. The result carries no
    // verification, trust, confidence or authenticity field, and must not grow
    // one: that would be read as corroboration it cannot provide.
    const result = validateEvidenceUpload({ bytes: JPEG }, { now })
    const keys = Object.keys(result.value).sort()
    assert.deepEqual(keys, ['byteSize', 'capturedAt', 'displayName', 'gps', 'mimeType'])
  })
})
