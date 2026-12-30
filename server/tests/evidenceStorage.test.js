import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { EVIDENCE_ERRORS, MAX_FILE_BYTES } from '../src/evidence/validate.js'
import {
  EVIDENCE_ID_PATTERN,
  EvidenceStorageError,
  PART_SUFFIX,
  STORAGE_ERRORS,
  buildStorageKey,
  isSafeSegment,
  isSafeStorageKey,
  newEvidenceId,
  openEvidence,
  removeEvidence,
  storeEvidence,
} from '../src/evidence/storage.js'
import { png as pngFixture, webp as webpFixture } from '../testing/imageFixtures.js'

// ---------------------------------------------------------------------------
// Batch 0: what actually lands on disk, and what never does.
//
// ISOLATION. Every test here works inside its own directory under the OS
// temporary root, created with mkdtemp and removed afterwards. No application
// database is opened, no DATABASE_PATH is set, no configuration is read and no
// path under server/data is touched - the storage root is a parameter, which
// is why these modules take one instead of importing config.
//
// WHAT THESE TESTS CAN SHOW. That a refused upload leaves nothing behind, that
// a traversal or a symlink cannot place bytes outside the root, that the hash
// and the size describe the file that was really written, and that an
// identifier cannot be guessed. They cannot show that a route is authorised -
// that is Batch 2, against real middleware.
//
// NO REAL PHOTOGRAPH IS USED. Each fixture is a correct file signature
// followed by zero bytes.
// ---------------------------------------------------------------------------

const roots = []

/** A fresh, isolated storage root. Never a path inside the repository. */
async function tempRoot(label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `samadhan-evidence-${label}-`))
  roots.push(root)
  return root
}

after(async () => {
  for (const root of roots) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

function withBody(signature, totalBytes = 64) {
  const out = Buffer.alloc(Math.max(totalBytes, signature.length))
  Buffer.from(signature).copy(out, 0)
  return out
}

// A MINIMAL, WELL-FORMED JPEG: start of image, then start of scan. The
// metadata check walks the segment chain, so a fixture has to be a real chain
// - an earlier version of this file used FFD8 FFE0 0000, an APP0 marker with
// an impossible length, and the fail-closed scan refused it exactly as it
// should have.
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]
const JPEG = withBody(JPEG_HEAD)
// A REAL PNG, not a signature with zeros behind it. The server now walks the
// chunk chain, and a chain that does not exist is a corrupt file by any
// reader's definition - so a stub here would be testing the corruption check
// rather than the storage behaviour these cases are about.
const PNG = pngFixture()
const ZIP = withBody([0x50, 0x4b, 0x03, 0x04])

/** The same, but carrying an APP1 segment - what a camera would produce. */
function jpegWithExif(totalBytes = 128) {
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(32)])
  const header = Buffer.alloc(4)
  header[0] = 0xff
  header[1] = 0xe1
  header.writeUInt16BE(exif.length + 2, 2)
  const out = Buffer.alloc(totalBytes)
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    header,
    exif,
    Buffer.from([0xff, 0xda, 0x00, 0x02]),
  ]).copy(out, 0)
  return out
}

/** A real WebP: RIFF, an agreeing length, and a VP8 keyframe header. */
function webp(totalBytes = 64) {
  const base = webpFixture({ padBytes: 0 })
  return webpFixture({ padBytes: Math.max(0, totalBytes - base.length) })
}

/** A jpeg of an exact size, so size limits can be tested at the boundary. */
function jpegOf(totalBytes) {
  return withBody(JPEG_HEAD, totalBytes)
}

const FIXED_NOW = new Date('2026-01-15T10:00:00.000Z')
const GRIEVANCE = 'GRV-2026-0042'

/** Every file under a directory, as paths relative to it. */
async function walk(dir, base = dir, found = []) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, base, found)
    else found.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return found
}

/** Reject with the expected code, or say which code actually came back. */
async function expectCode(code, run) {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof EvidenceStorageError, `expected a storage error, got ${error}`)
    assert.equal(error.code, code)
    return error
  }
  return assert.fail(`expected ${code}, but the call succeeded`)
}

/** Can this platform create symlinks at all? Windows needs a privilege. */
const symlinksSupported = await (async () => {
  try {
    const probe = await tempRoot('symlink-probe')
    await fs.symlink(path.join(probe, 'target'), path.join(probe, 'link'), 'dir')
    return true
  } catch {
    return false
  }
})()

describe('evidence storage: a stored file is described exactly', () => {
  it('writes the bytes, and reports the hash and size of what was written', async () => {
    const root = await tempRoot('store')
    const result = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })

    assert.match(result.evidenceId, EVIDENCE_ID_PATTERN)
    assert.equal(result.storageKey, `2026/01/${GRIEVANCE}/${result.evidenceId}.jpg`)
    assert.equal(result.mimeType, 'image/jpeg')
    assert.equal(result.byteSize, JPEG.byteLength)
    assert.equal(result.sha256, crypto.createHash('sha256').update(JPEG).digest('hex'))

    const onDisk = await fs.readFile(result.absolutePath)
    assert.ok(onDisk.equals(JPEG), 'the stored bytes must be the bytes that were sent')
    assert.deepEqual(await walk(root), [result.storageKey])
  })

  it('THE FILE LIVES UNDER THE GIVEN ROOT AND NOWHERE ELSE', async () => {
    // The root is private storage chosen by the operator. Nothing in this
    // module may write outside it, and nothing serves it statically.
    const root = await tempRoot('contained')
    const result = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/png',
      source: PNG,
      now: FIXED_NOW,
    })

    const realRoot = await fs.realpath(root)
    const relative = path.relative(realRoot, result.absolutePath)
    assert.ok(!relative.startsWith('..'), 'the file escaped the storage root')
    assert.ok(!path.isAbsolute(relative))
    assert.equal(result.storageKey.endsWith('.png'), true)
  })

  it('accepts a chunked stream and hashes it as one file', async () => {
    const root = await tempRoot('stream')
    const whole = webp(128)
    const chunks = [whole.subarray(0, 4), whole.subarray(4, 50), whole.subarray(50)]

    async function* stream() {
      for (const chunk of chunks) yield chunk
    }

    const result = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/webp',
      source: stream(),
      now: FIXED_NOW,
    })

    assert.equal(result.byteSize, whole.byteLength)
    assert.equal(result.sha256, crypto.createHash('sha256').update(whole).digest('hex'))
    assert.ok((await fs.readFile(result.absolutePath)).equals(whole))
  })

  it('creates the storage root when it does not exist yet', async () => {
    const parent = await tempRoot('missing-root')
    const root = path.join(parent, 'nested', 'evidence')
    const result = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })
    assert.equal((await fs.stat(result.absolutePath)).isFile(), true)
  })

  it('a file exactly at the ceiling is stored', async () => {
    const root = await tempRoot('at-limit')
    const image = jpegOf(2048)
    const result = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: image,
      maxBytes: 2048,
      now: FIXED_NOW,
    })
    assert.equal(result.byteSize, 2048)
  })

  it('concurrent uploads for one complaint do not collide', async () => {
    const root = await tempRoot('concurrent')
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        storeEvidence({
          root,
          grievanceId: GRIEVANCE,
          mimeType: 'image/jpeg',
          source: JPEG,
          now: FIXED_NOW,
        }),
      ),
    )
    const keys = new Set(results.map((item) => item.storageKey))
    assert.equal(keys.size, 8)
    assert.equal((await walk(root)).length, 8)
  })
})

describe('evidence storage: a refused upload leaves NOTHING behind', () => {
  it('a file over the limit is aborted mid-stream and removed', async () => {
    const root = await tempRoot('too-large')

    // Arrives in pieces, so the limit has to be enforced while bytes are
    // landing rather than from a Content-Length the client could have lied in.
    async function* oversize() {
      yield jpegOf(600)
      yield Buffer.alloc(600)
      yield Buffer.alloc(600)
    }

    const error = await expectCode(EVIDENCE_ERRORS.FILE_TOO_LARGE, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: oversize(),
        maxBytes: 1024,
        now: FIXED_NOW,
      }),
    )
    assert.match(error.message, /larger than/i)
    assert.deepEqual(await walk(root), [], 'no partial file may survive a refusal')
  })

  it('an empty upload is refused and leaves no empty file', async () => {
    const root = await tempRoot('empty')
    await expectCode(EVIDENCE_ERRORS.EMPTY_FILE, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: Buffer.alloc(0),
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })

  it('BYTES THAT DISAGREE WITH THE DECLARED TYPE ARE REFUSED AFTER WRITING', async () => {
    // The caller said png; what actually arrived was a jpeg. The file was
    // already on disk as a .part when this was discovered, which is exactly
    // the case the cleanup exists for.
    const root = await tempRoot('mismatch')
    await expectCode(EVIDENCE_ERRORS.MIME_MISMATCH, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/png',
        source: JPEG,
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })

  it('A JPEG CARRYING CAMERA METADATA IS REFUSED AND REMOVED', async () => {
    // The browser client re-encodes every photo, which destroys EXIF - but the
    // server cannot assume its client, and an original file would carry the
    // exact place the photo was taken.
    const root = await tempRoot('exif')
    await expectCode(EVIDENCE_ERRORS.METADATA_PRESENT, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: jpegWithExif(),
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [], 'nothing may survive the refusal')
  })

  it('a JPEG whose segment chain cannot be read is refused, failing closed', async () => {
    const root = await tempRoot('unverified')
    // An APP0 marker claiming an impossible length: unreadable, so unverified.
    const malformed = Buffer.alloc(64)
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]).copy(malformed, 0)
    await expectCode(EVIDENCE_ERRORS.METADATA_UNVERIFIED, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: malformed,
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })

  it('PNG and WebP are stored without a metadata scan, as documented', async () => {
    const root = await tempRoot('other-formats')
    await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/png',
      source: PNG,
      now: FIXED_NOW,
    })
    await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/webp',
      source: webp(96),
      now: FIXED_NOW,
    })
    assert.equal((await walk(root)).length, 2)
  })

  it('content that is no image at all is refused', async () => {
    const root = await tempRoot('not-an-image')
    await expectCode(EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: ZIP,
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })

  it('a type outside the allowlist is refused before anything is created', async () => {
    const root = await tempRoot('bad-type')
    for (const mime of ['image/gif', 'image/svg+xml', 'application/pdf', 'text/html', '', null]) {
      await expectCode(EVIDENCE_ERRORS.UNSUPPORTED_IMAGE_TYPE, () =>
        storeEvidence({
          root,
          grievanceId: GRIEVANCE,
          mimeType: mime,
          source: JPEG,
          now: FIXED_NOW,
        }),
      )
    }
    assert.deepEqual(await walk(root), [])
  })

  it('a source that is not bytes is refused', async () => {
    const root = await tempRoot('not-bytes')
    await expectCode(EVIDENCE_ERRORS.MALFORMED_INPUT, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: null,
        now: FIXED_NOW,
      }),
    )
    await expectCode(EVIDENCE_ERRORS.MALFORMED_INPUT, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: ['a string chunk'],
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })

  it('no .part file is ever left in a successful or a failed directory', async () => {
    const root = await tempRoot('no-parts')
    await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })
    await expectCode(EVIDENCE_ERRORS.EMPTY_FILE, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: Buffer.alloc(0),
        now: FIXED_NOW,
      }),
    )
    const files = await walk(root)
    assert.equal(files.length, 1)
    assert.ok(!files.some((file) => file.endsWith(PART_SUFFIX)), files.join(', '))
  })
})

describe('evidence storage: the client never names a path', () => {
  it('A COMPLAINT REFERENCE THAT IS NOT A PLAIN SEGMENT IS REFUSED', async () => {
    const root = await tempRoot('traversal')
    for (const id of [
      '../../etc',
      '..',
      '.',
      'a/b',
      'a\\b',
      '/absolute',
      'C:\\Windows',
      '',
      '   ',
      '-leading-dash',
      'has space',
      'nul\u0000byte',
      'x'.repeat(200),
      null,
      undefined,
      42,
    ]) {
      await expectCode(STORAGE_ERRORS.INVALID_GRIEVANCE_ID, () =>
        storeEvidence({
          root,
          grievanceId: id,
          mimeType: 'image/jpeg',
          source: JPEG,
          now: FIXED_NOW,
        }),
      )
    }
    assert.deepEqual(await walk(root), [], 'nothing may be written for a refused reference')
  })

  it('the segment rule accepts ordinary references and nothing clever', () => {
    assert.equal(isSafeSegment('GRV-2026-0042'), true)
    assert.equal(isSafeSegment('a.b_c-d'), true)
    assert.equal(isSafeSegment('..'), false)
    assert.equal(isSafeSegment('a/b'), false)
    assert.equal(isSafeSegment('.hidden'), false)
  })

  it('the key is built from the server clock, the reference and a generated id', () => {
    const evidenceId = newEvidenceId()
    const key = buildStorageKey({
      grievanceId: GRIEVANCE,
      evidenceId,
      mimeType: 'image/webp',
      now: new Date('2026-09-05T23:30:00.000Z'),
    })
    // UTC, zero padded, so keys sort in date order whatever the server's zone.
    assert.equal(key, `2026/09/${GRIEVANCE}/${evidenceId}.webp`)
  })

  it('a key that this module could not have produced is refused', () => {
    const id = newEvidenceId()
    assert.equal(isSafeStorageKey(`2026/01/${GRIEVANCE}/${id}.jpg`), true)

    for (const bad of [
      `../2026/01/${GRIEVANCE}/${id}.jpg`,
      `2026/01/../../${GRIEVANCE}/${id}.jpg`,
      `/2026/01/${GRIEVANCE}/${id}.jpg`,
      `2026\\01\\${GRIEVANCE}\\${id}.jpg`,
      `2026/01/${GRIEVANCE}/${id}.svg`,
      `2026/01/${GRIEVANCE}/${id}.exe`,
      `2026/01/${GRIEVANCE}/not-an-id.jpg`,
      `2026/01/${GRIEVANCE}/${id}.jpg${PART_SUFFIX}`,
      `26/01/${GRIEVANCE}/${id}.jpg`,
      `2026/1/${GRIEVANCE}/${id}.jpg`,
      `2026/01/${id}.jpg`,
      `2026/01/${GRIEVANCE}/sub/${id}.jpg`,
      `2026/01/${GRIEVANCE}/${id}.jpg\u0000.txt`,
      '',
      null,
      42,
    ]) {
      assert.equal(isSafeStorageKey(bad), false, `key accepted: ${String(bad)}`)
    }
  })

  it('reading and removing refuse a crafted key before touching the disk', async () => {
    const root = await tempRoot('crafted-key')
    for (const bad of ['../outside.jpg', '/etc/passwd', '2026/01/GRV/../../x.jpg', '']) {
      await expectCode(STORAGE_ERRORS.INVALID_STORAGE_KEY, () =>
        openEvidence({ root, storageKey: bad }),
      )
      await expectCode(STORAGE_ERRORS.INVALID_STORAGE_KEY, () =>
        removeEvidence({ root, storageKey: bad }),
      )
    }
  })

  it(
    'A SYMLINKED DIRECTORY INSIDE THE ROOT IS AN ESCAPE, NOT A SHORTCUT',
    { skip: symlinksSupported ? false : 'this platform does not permit symlink creation' },
    async () => {
      const root = await tempRoot('symlink-store')
      const outside = await tempRoot('symlink-outside')

      // Plant a link where the complaint's directory would be created.
      await fs.mkdir(path.join(root, '2026', '01'), { recursive: true })
      await fs.symlink(outside, path.join(root, '2026', '01', GRIEVANCE), 'dir')

      await expectCode(STORAGE_ERRORS.PATH_ESCAPE, () =>
        storeEvidence({
          root,
          grievanceId: GRIEVANCE,
          mimeType: 'image/jpeg',
          source: JPEG,
          now: FIXED_NOW,
        }),
      )
      assert.deepEqual(await walk(outside), [], 'nothing may be written through the link')
    },
  )

  it(
    'a symlink standing in for a stored file is refused on read',
    { skip: symlinksSupported ? false : 'this platform does not permit symlink creation' },
    async () => {
      const root = await tempRoot('symlink-read')
      const outside = await tempRoot('symlink-read-outside')
      const secret = path.join(outside, 'secret.txt')
      await fs.writeFile(secret, 'not for anyone')

      const id = newEvidenceId()
      const key = `2026/01/${GRIEVANCE}/${id}.jpg`
      await fs.mkdir(path.join(root, '2026', '01', GRIEVANCE), { recursive: true })
      await fs.symlink(secret, path.join(root, key), 'file')

      await expectCode(STORAGE_ERRORS.PATH_ESCAPE, () => openEvidence({ root, storageKey: key }))
      await expectCode(STORAGE_ERRORS.PATH_ESCAPE, () => removeEvidence({ root, storageKey: key }))
      assert.equal(await fs.readFile(secret, 'utf8'), 'not for anyone')
    },
  )
})

describe('evidence storage: identifiers cannot be guessed', () => {
  it('every id is unique, and carries 128 bits of randomness', () => {
    const ids = new Set()
    for (let i = 0; i < 500; i += 1) {
      const id = newEvidenceId()
      assert.match(id, EVIDENCE_ID_PATTERN)
      assert.equal(id.length, 'EVD-'.length + 32)
      ids.add(id)
    }
    assert.equal(ids.size, 500)
  })

  it('the id is not derived from the complaint, the clock or the order', async () => {
    const root = await tempRoot('unpredictable')
    const first = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })
    const second = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })
    assert.notEqual(first.evidenceId, second.evidenceId)
    assert.ok(!first.evidenceId.includes(GRIEVANCE))
    assert.ok(!first.evidenceId.includes('2026'))
  })
})

describe('evidence storage: reading and removing', () => {
  it('a stored file can be located with its size', async () => {
    const root = await tempRoot('open')
    const stored = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/png',
      source: PNG,
      now: FIXED_NOW,
    })

    const opened = await openEvidence({ root, storageKey: stored.storageKey })
    assert.equal(opened.absolutePath, stored.absolutePath)
    assert.equal(opened.byteSize, PNG.byteLength)
  })

  it('a key with no file behind it is NOT_FOUND, not an unhandled error', async () => {
    const root = await tempRoot('not-found')
    const key = `2026/01/${GRIEVANCE}/${newEvidenceId()}.jpg`
    await expectCode(STORAGE_ERRORS.NOT_FOUND, () => openEvidence({ root, storageKey: key }))

    const missingRoot = path.join(root, 'does', 'not', 'exist')
    await expectCode(STORAGE_ERRORS.NOT_FOUND, () =>
      openEvidence({ root: missingRoot, storageKey: key }),
    )
  })

  it('a directory in a file position is refused', async () => {
    const root = await tempRoot('directory')
    const key = `2026/01/${GRIEVANCE}/${newEvidenceId()}.jpg`
    await fs.mkdir(path.join(root, key), { recursive: true })
    await expectCode(STORAGE_ERRORS.NOT_A_REGULAR_FILE, () =>
      openEvidence({ root, storageKey: key }),
    )
  })

  it('removal is idempotent, so a retry after a partial failure is safe', async () => {
    const root = await tempRoot('remove')
    const stored = await storeEvidence({
      root,
      grievanceId: GRIEVANCE,
      mimeType: 'image/jpeg',
      source: JPEG,
      now: FIXED_NOW,
    })

    assert.equal(await removeEvidence({ root, storageKey: stored.storageKey }), true)
    assert.equal(await removeEvidence({ root, storageKey: stored.storageKey }), false)
    assert.deepEqual(await walk(root), [])
  })

  it('removing from a root that does not exist is false, not a crash', async () => {
    const root = await tempRoot('remove-missing')
    const key = `2026/01/${GRIEVANCE}/${newEvidenceId()}.jpg`
    assert.equal(
      await removeEvidence({ root: path.join(root, 'gone'), storageKey: key }),
      false,
    )
  })
})

describe('evidence storage: the default ceiling is the validator’s ceiling', () => {
  it('both modules agree on five binary megabytes', async () => {
    // One number, in one place. A storage limit that drifted above the
    // validated one would be a hole; below it would reject what the API said
    // it would accept.
    assert.equal(MAX_FILE_BYTES, 5 * 1024 * 1024)

    const root = await tempRoot('default-limit')
    async function* justOver() {
      yield jpegOf(1024)
      yield Buffer.alloc(MAX_FILE_BYTES)
    }
    await expectCode(EVIDENCE_ERRORS.FILE_TOO_LARGE, () =>
      storeEvidence({
        root,
        grievanceId: GRIEVANCE,
        mimeType: 'image/jpeg',
        source: justOver(),
        now: FIXED_NOW,
      }),
    )
    assert.deepEqual(await walk(root), [])
  })
})
