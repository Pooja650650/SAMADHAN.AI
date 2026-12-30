import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  AUTHENTICITY,
  AUTHENTICITY_REASONS,
  LOW_DETAIL_BYTES,
  assessImageAuthenticity,
  authenticityMessage,
  authenticityMessageKey,
  isAuthenticityRefusal,
} from '../src/evidence/authenticity.js'
import {
  jpeg,
  jpegCorrupt,
  jpegOf,
  jpegWithExif,
  png,
  pngCorrupt,
  pngFromImageGenerator,
  pngTruncated,
  pngWithHarmlessText,
  pngWithTrainedMediaAssertion,
  webp,
  webpLengthMismatch,
  zip,
} from '../testing/imageFixtures.js'

// ---------------------------------------------------------------------------
// THE IMAGE AUTHENTICITY GATE (objective 2).
//
// THE TWO CLAIMS, AND AGAIN THE SECOND MATTERS MORE:
//
//   1. BROKEN, DISGUISED AND SELF-DECLARED SYNTHETIC FILES DO NOT BECOME
//      EVIDENCE.
//
//   2. A REAL PHOTOGRAPH IS NEVER CALLED FAKE. A citizen whose genuine
//      evidence is refused has no appeal and will not come back. Most of this
//      file is about what must NOT be rejected - above all, that an image with
//      NO METADATA AT ALL is the normal case here and must pass, because this
//      system's own browser client strips metadata from every upload.
//
// PURE. Every fixture is built byte by byte in testing/imageFixtures.js. No
// photograph is committed to this repository, nothing is downloaded, and no
// pixel is decoded - by the tests or by the code under test.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))

const judge = (bytes, mimeType, over = {}) =>
  assessImageAuthenticity({
    mimeType,
    head: bytes,
    byteSize: bytes.byteLength,
    wholeFile: true,
    ...over,
  })

/**
 * Arguments for a REAL file of a realistic size.
 *
 * `byteSize` is the fixture's actual length, never a number invented to dodge
 * a threshold - a WebP's RIFF header declares its own length and a test that
 * lied about it would be testing the lie.
 */
const sizeable = (bytes) => ({ head: bytes, byteSize: bytes.byteLength, wholeFile: true })

/** Padding that puts a fixture comfortably past every size floor. */
const PAD = LOW_DETAIL_BYTES * 2

// ===========================================================================
// A. REAL-SHAPED IMAGES ARE ACCEPTED
// ===========================================================================

describe('A1. a sound image passes', () => {
  for (const [label, bytes, type] of [
    ['JPEG', jpeg({ padBytes: PAD }), 'image/jpeg'],
    ['PNG', png({ padBytes: PAD }), 'image/png'],
    ['WebP', webp({ padBytes: PAD }), 'image/webp'],
  ]) {
    it(`${label} with no metadata at all is ACCEPTED`, () => {
      // THE CASE THE BRIEF SINGLES OUT. The browser client re-encodes every
      // photo through a canvas, which destroys EXIF - so a camera photograph
      // arriving here has no metadata whatsoever. If that were treated as a
      // signal, this system would refuse almost everything it receives.
      const result = assessImageAuthenticity({ mimeType: type, ...sizeable(bytes) })
      assert.equal(result.outcome, AUTHENTICITY.ACCEPTED, result.reasons.join(','))
      assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.NO_GENERATOR_CLAIM))
    })
  }

  it('reads the dimensions the file declares', () => {
    for (const [bytes, type] of [
      [jpeg({ width: 1024, height: 768, padBytes: PAD }), 'image/jpeg'],
      [png({ width: 1024, height: 768, padBytes: PAD }), 'image/png'],
      [webp({ width: 1024, height: 768, padBytes: PAD }), 'image/webp'],
    ]) {
      const result = assessImageAuthenticity({ mimeType: type, ...sizeable(bytes) })
      assert.equal(result.width, 1024, type)
      assert.equal(result.height, 768, type)
    }
  })

  it('ORDINARY EDITING METADATA IS NOT A GENERATOR CLAIM', () => {
    // "Adobe Photoshop" in a Software tag means somebody cropped a photo.
    const result = assessImageAuthenticity({ mimeType: 'image/png', ...sizeable(pngWithHarmlessText({ padBytes: PAD })) })
    assert.notEqual(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC)
  })

  it('A JPEG CARRYING EXIF IS NOT A SYNTHETIC VERDICT EITHER', () => {
    // It is refused elsewhere, by the privacy control - but not by this file,
    // and not as a fake. The two refusals must not be confused.
    const result = assessImageAuthenticity({ mimeType: 'image/jpeg', ...sizeable(jpegWithExif()) })
    assert.notEqual(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC)
  })
})

// ===========================================================================
// B. BROKEN AND DISGUISED FILES
// ===========================================================================

describe('B1. undecodable and disguised', () => {
  it('a PNG signature with nothing behind it is REJECTED_INVALID', () => {
    const result = judge(pngCorrupt(), 'image/png')
    assert.equal(result.outcome, AUTHENTICITY.REJECTED_INVALID)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.STRUCTURE_BROKEN))
  })

  it('a truncated PNG is REJECTED_INVALID', () => {
    assert.equal(judge(pngTruncated(), 'image/png').outcome, AUTHENTICITY.REJECTED_INVALID)
  })

  it('a JPEG with an impossible segment length is REJECTED_INVALID', () => {
    assert.equal(judge(jpegCorrupt(), 'image/jpeg').outcome, AUTHENTICITY.REJECTED_INVALID)
  })

  it('A ZIP CALLED A JPEG IS REJECTED - the extension and the type are both lies', () => {
    for (const claimed of ['image/jpeg', 'image/png', 'image/webp']) {
      assert.equal(judge(zip(), claimed).outcome, AUTHENTICITY.REJECTED_INVALID, claimed)
    }
  })

  it('A REAL PNG DECLARED AS A JPEG IS REJECTED', () => {
    assert.equal(judge(png(), 'image/jpeg').outcome, AUTHENTICITY.REJECTED_INVALID)
  })

  it('a WebP whose declared length disagrees with the bytes is REJECTED_INVALID', () => {
    const result = judge(webpLengthMismatch(), 'image/webp')
    assert.equal(result.outcome, AUTHENTICITY.REJECTED_INVALID)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.LENGTH_MISMATCH))
  })

  it('empty input is REJECTED_INVALID, never accepted by default', () => {
    for (const empty of [Buffer.alloc(0), null, undefined, 'not bytes', 42]) {
      const result = assessImageAuthenticity({ mimeType: 'image/jpeg', head: empty, byteSize: 0 })
      assert.equal(result.outcome, AUTHENTICITY.REJECTED_INVALID, String(empty))
    }
  })

  it('an unsupported media type is REJECTED_INVALID', () => {
    for (const type of ['image/gif', 'image/svg+xml', 'application/pdf', '', null]) {
      assert.equal(judge(png(), type).outcome, AUTHENTICITY.REJECTED_INVALID, String(type))
    }
  })

  it('IMPOSSIBLE DIMENSIONS ARE REJECTED', () => {
    const result = assessImageAuthenticity({
      mimeType: 'image/png',
      ...sizeable(png({ width: 200_000, height: 200_000 })),
    })
    assert.equal(result.outcome, AUTHENTICITY.REJECTED_INVALID)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.DIMENSIONS_INVALID))
  })
})

// ===========================================================================
// C. SYNTHETIC - ONLY ON THE FILE'S OWN WRITTEN CLAIM
// ===========================================================================

describe('C1. a generator that signed its own work', () => {
  it('a Stable-Diffusion parameter block is REJECTED_HIGH_CONFIDENCE_SYNTHETIC', () => {
    const result = assessImageAuthenticity({
      mimeType: 'image/png',
      ...sizeable(pngFromImageGenerator({ padBytes: PAD })),
    })
    assert.equal(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC)
    assert.ok(
      result.reasons.includes(AUTHENTICITY_REASONS.GENERATOR_PARAMETERS) ||
        result.reasons.includes(AUTHENTICITY_REASONS.GENERATOR_SOFTWARE),
    )
  })

  it('the IPTC trainedAlgorithmicMedia assertion is REJECTED_HIGH_CONFIDENCE_SYNTHETIC', () => {
    const result = assessImageAuthenticity({
      mimeType: 'image/png',
      ...sizeable(pngWithTrainedMediaAssertion({ padBytes: PAD })),
    })
    assert.equal(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.TRAINED_ALGORITHMIC_MEDIA))
  })

  it('a named generator in a software tag is caught', () => {
    for (const name of ['Midjourney v6', 'DALL-E 3', 'Adobe Firefly', 'ComfyUI']) {
      const bytes = png({ padBytes: PAD, text: [['Software', name]] })
      const result = assessImageAuthenticity({ mimeType: 'image/png', ...sizeable(bytes) })
      assert.equal(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC, name)
    }
  })
})

describe('C2. WHAT MUST NEVER PRODUCE A SYNTHETIC VERDICT', () => {
  it('ABSENCE OF METADATA, in any format - the rule the brief states twice', () => {
    for (const [bytes, type] of [
      [jpeg({ padBytes: PAD }), 'image/jpeg'],
      [png({ padBytes: PAD }), 'image/png'],
      [webp({ padBytes: PAD }), 'image/webp'],
    ]) {
      const result = assessImageAuthenticity({ mimeType: type, ...sizeable(bytes) })
      assert.notEqual(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC, type)
    }
  })

  it('a small image is sent for review, NOT called fake', () => {
    const result = judge(png({ width: 64, height: 64, padBytes: PAD }), 'image/png')
    assert.equal(result.outcome, AUTHENTICITY.REVIEW_REQUIRED)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.LOW_DETAIL))
  })

  it('A GENERATOR NAME IN THE PIXEL DATA IS IGNORED', () => {
    // A photograph of a poster, or a screenshot of a conversation. The name
    // appears in the file but not in any metadata chunk, and must not count.
    const bytes = Buffer.concat([png({ padBytes: PAD }), Buffer.from('midjourney stable diffusion', 'ascii')])
    const result = assessImageAuthenticity({ mimeType: 'image/png', ...sizeable(bytes) })
    assert.notEqual(result.outcome, AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC)
  })

  it('NO MESSAGE CLAIMS CERTAINTY, in either direction', () => {
    for (const outcome of Object.values(AUTHENTICITY)) {
      const text = authenticityMessage(outcome)
      assert.ok(!/100|certain|definitely|proven|guarantee/i.test(text), `${outcome}: ${text}`)
    }
    assert.match(
      authenticityMessage(AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC),
      /appears to have been created/,
      'the synthetic message must hedge, because a metadata tag is all it has',
    )
  })
})

// ===========================================================================
// D. REVIEW REQUIRED - the honest "do not know"
// ===========================================================================

describe('D. uncertainty becomes review, never a silent acceptance', () => {
  it('a duplicate is REVIEW_REQUIRED, not refused', () => {
    // Nothing in this system prohibits attaching the same photo twice; the
    // verification engine already treats re-use as something for an officer.
    const result = assessImageAuthenticity({
      mimeType: 'image/png',
      ...sizeable(png({ padBytes: PAD })),
      duplicate: true,
    })
    assert.equal(result.outcome, AUTHENTICITY.REVIEW_REQUIRED)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.DUPLICATE_BYTES))
    assert.equal(isAuthenticityRefusal(result.outcome), false)
  })

  it('an image too large to walk to the end is REVIEW_REQUIRED, not refused', () => {
    const big = jpegOf(200 * 1024)
    const result = assessImageAuthenticity({
      mimeType: 'image/jpeg',
      // Only the leading bytes are ever held, exactly as storage does it.
      head: big.subarray(0, 65_536),
      byteSize: big.byteLength,
      wholeFile: false,
    })
    assert.notEqual(result.outcome, AUTHENTICITY.REJECTED_INVALID)
  })

  it('a tiny file WITH NO READABLE DIMENSIONS is REVIEW_REQUIRED', () => {
    // A JPEG carrying no frame header: the structure is sound but there is
    // nothing to measure, so size is the only signal left and a few hundred
    // bytes is not a photograph of anything.
    const noFrameHeader = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])
    const result = judge(noFrameHeader, 'image/jpeg')
    assert.equal(result.outcome, AUTHENTICITY.REVIEW_REQUIRED)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.LOW_DETAIL))
  })

  it('BUT A SMALL FILE WITH REAL DIMENSIONS IS ACCEPTED', () => {
    // A well-compressed photograph of a plain wall is small and entirely
    // genuine. Once the real pixel size has been read it is the better
    // signal, and the crude byte floor would only produce noise.
    const result = judge(jpeg({ width: 1280, height: 960, padBytes: 0 }), 'image/jpeg')
    assert.equal(result.outcome, AUTHENTICITY.ACCEPTED, result.reasons.join(','))
  })

  it('content credentials are noted as UNVERIFIED, because they are', () => {
    // This system has no trust list and no signature chain, so the presence of
    // a C2PA manifest is a fact to record, not a fact to believe.
    const bytes = png({ padBytes: PAD, text: [['Raw profile type c2pa', 'jumbf c2pa manifest']] })
    const result = assessImageAuthenticity({ mimeType: 'image/png', ...sizeable(bytes) })
    assert.equal(result.outcome, AUTHENTICITY.REVIEW_REQUIRED)
    assert.ok(result.reasons.includes(AUTHENTICITY_REASONS.PROVENANCE_UNVERIFIED))
  })
})

// ===========================================================================
// E. THE VERDICT ITSELF
// ===========================================================================

describe('E. the four outcomes', () => {
  it('EXACTLY FOUR, and they are the ones that were asked for', () => {
    assert.deepEqual(Object.values(AUTHENTICITY).sort(), [
      'ACCEPTED',
      'REJECTED_HIGH_CONFIDENCE_SYNTHETIC',
      'REJECTED_INVALID',
      'REVIEW_REQUIRED',
    ])
  })

  it('only the two REJECTED outcomes refuse an upload', () => {
    assert.equal(isAuthenticityRefusal(AUTHENTICITY.REJECTED_INVALID), true)
    assert.equal(isAuthenticityRefusal(AUTHENTICITY.REJECTED_HIGH_CONFIDENCE_SYNTHETIC), true)
    assert.equal(isAuthenticityRefusal(AUTHENTICITY.REVIEW_REQUIRED), false)
    assert.equal(isAuthenticityRefusal(AUTHENTICITY.ACCEPTED), false)
  })

  it('every outcome has a sentence and a key, and an unknown one degrades safely', () => {
    for (const outcome of Object.values(AUTHENTICITY)) {
      assert.match(authenticityMessageKey(outcome), /^evidence\.auth\./)
      assert.ok(authenticityMessage(outcome).length > 10)
    }
    // Not "accepted": a verdict nobody understands must not read as success.
    assert.equal(authenticityMessageKey('SOMETHING_NEW'), 'evidence.auth.review')
  })

  it('NO MESSAGE NAMES A RULE, A SCORE OR A THRESHOLD', () => {
    for (const outcome of Object.values(AUTHENTICITY)) {
      const text = authenticityMessage(outcome, Object.values(AUTHENTICITY_REASONS))
      assert.ok(!/\d/.test(text), `${outcome} exposes a number`)
      assert.ok(!/exif|metadata|chunk|segment|sha|hash|score/i.test(text), text)
    }
  })

  it('the verdict is deterministic', () => {
    const bytes = png()
    const first = JSON.stringify(judge(bytes, 'image/png'))
    for (let i = 0; i < 10; i += 1) assert.equal(JSON.stringify(judge(bytes, 'image/png')), first)
  })

  it('NO MODEL, NO NETWORK AND NO NEW DEPENDENCY', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'evidence', 'authenticity.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'authenticity must import nothing at all')
    for (const forbidden of ['fetch(', 'require(', 'http', 'llm', 'sharp', 'jimp', 'canvas']) {
      assert.ok(!code.includes(forbidden), `must not reference ${forbidden}`)
    }
  })
})
