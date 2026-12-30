import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'
import { png as pngFixture } from '../testing/imageFixtures.js'

// ---------------------------------------------------------------------------
// Batch 2: the evidence APIs, against the real middleware.
//
// THE CLAIMS THIS SUITE EXISTS TO DEFEND:
//
//   A CITIZEN REACHES THEIR OWN PHOTOS AND NOBODY ELSE'S.
//   AN OFFICER REACHES THEIR OWN DEPARTMENT'S AND NOBODY ELSE'S.
//   KNOWING AN IDENTIFIER IS NEVER ENOUGH.
//
// so the decisive tests here are the cross-account and cross-department ones:
// citizen B holding a valid evidence id belonging to citizen A, and an officer
// of D003 holding a valid id belonging to a D002 case.
//
// Routers are mounted exactly as index.js mounts them, with the same guards
// and the same security headers. index.js itself is never imported and no
// production server is started. The database is a temporary file and the
// evidence root is a temporary directory, both established before the first
// DB-dependent import and removed afterwards.
//
// NO REAL CITIZEN DATA AND NO REAL PHOTOGRAPH. Every name is invented, every
// address is a ward number, e-mail domains are .invalid, and each image is a
// correct file signature followed by zero bytes.
// ---------------------------------------------------------------------------

const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-evidence-route-'))

// A small ceiling and a small per-case cap, so the limits can be exercised
// without pushing megabytes through the loopback on every run.
const MAX_BYTES = 4096
const MAX_PER_COMPLAINT = 3

const { openDatabase } = await createTemporaryDatabase({
  label: 'evidence-route',
  env: {
    EVIDENCE_DIR: evidenceRoot,
    EVIDENCE_MAX_BYTES: String(MAX_BYTES),
    EVIDENCE_MAX_PER_COMPLAINT: String(MAX_PER_COMPLAINT),
  },
})

await openDatabase()
const { requireAuth, requireRole, hashPassword, createSessionForUser } = await import(
  '../src/auth.js'
)
const { authRouter } = await import('../src/routes/auth.js')
const { myRouter } = await import('../src/routes/my.js')
const { myDepartmentRouter } = await import('../src/routes/myDepartment.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { config } = await import('../src/config.js')
const { createUser, createGrievance, getEvidence, listEvidence } = await import(
  '../src/repository.js'
)
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

// ---------------------------------------------------------------------------
// THE OFFICIAL CATEGORY MASTER, in miniature.
//
// The sensitivity gate reads these flags, so the suite has to supply them. One
// ordinary category, one marked sensitive and one marked identity-hiding -
// which are the three branches an officer request can take.
// ---------------------------------------------------------------------------
const category = (id, over = {}) => ({
  category_id: id,
  category: 'Infrastructure',
  subcategory: 'Street lighting',
  responsible_department_id: 'D002',
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'MEDIUM',
  ...over,
})

const ORDINARY = 'C001'
const SENSITIVE = 'C900'
const IDENTITY_HIDDEN = 'C901'

const LOOKUPS = buildLookupsFromRows({
  categories: [
    category(ORDINARY),
    category(SENSITIVE, { sensitive: true }),
    category(IDENTITY_HIDDEN, { identity_hiding: true }),
  ],
  departments: [
    { department_id: 'D002', department_name: 'Public Works' },
    { department_id: 'D003', department_name: 'Water Supply' },
  ],
})

setLookups(LOOKUPS)

after(() => {
  resetLookups()
  fs.rmSync(evidenceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function makeApp() {
  const app = express()
  // Exactly what index.js mounts, in the same order.
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/auth', authRouter)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({ error: error.message })
  })
  return app
}

const openServers = new Set()
async function withServer(fn) {
  const server = makeApp().listen(0, '127.0.0.1')
  openServers.add(server)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}
after(async () => {
  for (const server of openServers) await new Promise((resolve) => server.close(resolve))
})

const send = (base, route, { method = 'GET', token, body, contentType } = {}) =>
  fetch(`${base}${route}`, {
    method,
    headers: {
      ...(contentType ? { 'content-type': contentType } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  })

// ---- fixtures -------------------------------------------------------------

let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-${role}-${seq}`,
    name: `${role} ${seq}`,
    email: `${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  // createSessionForUser returns the token itself, not a session object.
  return { user, token: createSessionForUser(user.id) }
}

let caseSeq = 0
/**
 * One complaint.
 *
 * `categoryId` defaults to the ordinary category: an officer may only be shown
 * evidence for a complaint that was actually assessed, so a case with no
 * category is the "never assessed" branch and is passed explicitly.
 */
function complaint(userId, departmentId = null, categoryId = ORDINARY) {
  caseSeq += 1
  const now = new Date().toISOString()
  const id = `GRV-2026-${String(1000 + caseSeq)}`
  createGrievance({
    categoryId,
    id,
    userId,
    title: `Street light out at ward ${caseSeq}`,
    description: 'The light has been out for three nights.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: `Ward ${caseSeq}`,
    status: 'open',
    priority: 'medium',
    channel: 'Citizen Portal',
    createdAt: now,
    updatedAt: now,
    slaHours: 48,
    dueAt: now,
    tags: [],
    departmentId,
  })
  return id
}

function withBody(signature, totalBytes = 64) {
  const out = Buffer.alloc(Math.max(totalBytes, signature.length))
  Buffer.from(signature).copy(out, 0)
  return out
}
// A well-formed minimal JPEG: start of image, start of scan. The server walks
// the segment chain looking for camera metadata, so a fixture must be a real
// chain rather than four plausible-looking bytes.
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]
const JPEG = withBody(JPEG_HEAD)
// A REAL PNG. The server walks the chunk chain now, so a bare signature with
// zeros behind it is a corrupt file rather than a minimal one.
const PNG = pngFixture()

/** The same JPEG, carrying an APP1 segment - what a real camera produces. */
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
const GIF = withBody(Buffer.from('GIF89a', 'ascii'))
const HTML = Buffer.from('<!DOCTYPE html><html><body>not an image at all</body></html>', 'utf8')

const upload = (base, token, grievanceId, body, { type = 'image/jpeg', query = '' } = {}) =>
  send(base, `/api/my/grievances/${grievanceId}/evidence${query}`, {
    method: 'POST',
    token,
    body,
    contentType: type,
  })

/** Every file currently under the evidence root. */
function storedFiles(dir = evidenceRoot, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) storedFiles(full, found)
    else found.push(full)
  }
  return found
}

// ===========================================================================
// Configuration is honoured
// ===========================================================================

describe('evidence API: the configured limits are the ones applied', () => {
  it('the storage root and both ceilings come from the environment', () => {
    assert.equal(config.evidence.dir, fs.realpathSync(evidenceRoot))
    assert.equal(config.evidence.maxBytes, MAX_BYTES)
    assert.equal(config.evidence.maxPerComplaint, MAX_PER_COMPLAINT)
  })
})

// ===========================================================================
// Anonymous and wrong-role callers
// ===========================================================================

describe('evidence API: anonymous and wrong-role callers are refused', () => {
  it('EVERY EVIDENCE ROUTE ANSWERS 401 WITHOUT A TOKEN', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      for (const [method, route] of [
        ['POST', `/api/my/grievances/${grievanceId}/evidence`],
        ['GET', `/api/my/grievances/${grievanceId}/evidence`],
        ['GET', '/api/my/evidence/EVD-0/file'],
        ['DELETE', '/api/my/evidence/EVD-0'],
        ['GET', `/api/my-department/grievances/${grievanceId}/evidence`],
        ['GET', '/api/my-department/evidence/EVD-0/file'],
      ]) {
        const r = await send(base, route, { method })
        assert.equal(r.status, 401, `${method} ${route}`)
      }
    })
  })

  it('AN OFFICER CANNOT REACH THE CITIZEN ROUTES, AND A CITIZEN CANNOT REACH THE OFFICER ONES', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const officerOnCitizen = await send(base, `/api/my/grievances/${grievanceId}/evidence`, {
        token: officer.token,
      })
      assert.equal(officerOnCitizen.status, 403)

      const citizenOnOfficer = await send(
        base,
        `/api/my-department/grievances/${grievanceId}/evidence`,
        { token: citizen.token },
      )
      assert.equal(citizenOnOfficer.status, 403)
    })
  })

  it('an admin is refused both, as every other mount already refuses them', async () => {
    const citizen = account('citizen')
    const admin = account('admin')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      for (const route of [
        `/api/my/grievances/${grievanceId}/evidence`,
        `/api/my-department/grievances/${grievanceId}/evidence`,
      ]) {
        const r = await send(base, route, { token: admin.token })
        assert.equal(r.status, 403, route)
      }
    })
  })
})

// ===========================================================================
// The citizen's own evidence
// ===========================================================================

describe('evidence API: a citizen attaches, lists and reads their own photo', () => {
  it('a valid upload is stored, described and readable back byte for byte', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)

    await withServer(async (base) => {
      const created = await upload(base, citizen.token, grievanceId, JPEG, {
        query: '?filename=IMG_0042.jpg&capturedAt=2026-01-15T09:58:00Z&lat=19.1383&lng=77.321&accuracy=8&source=device',
      })
      assert.equal(created.status, 201)
      const { data } = await created.json()

      assert.match(data.id, /^EVD-[0-9a-f]{32}$/)
      assert.equal(data.grievanceId, grievanceId)
      assert.equal(data.mimeType, 'image/jpeg')
      assert.equal(data.byteSize, JPEG.byteLength)
      assert.equal(data.sha256, crypto.createHash('sha256').update(JPEG).digest('hex'))
      assert.equal(data.fileName, 'IMG_0042.jpg')
      assert.equal(data.capturedAt, '2026-01-15T09:58:00.000Z')
      assert.deepEqual(data.location, {
        latitude: 19.1383,
        longitude: 77.321,
        accuracyM: 8,
        source: 'device',
      })
      assert.equal(data.status, 'stored')

      const listed = await send(base, `/api/my/grievances/${grievanceId}/evidence`, {
        token: citizen.token,
      })
      assert.equal(listed.status, 200)
      const list = await listed.json()
      assert.equal(list.data.length, 1)
      assert.equal(list.data[0].id, data.id)

      const file = await send(base, `/api/my/evidence/${data.id}/file`, { token: citizen.token })
      assert.equal(file.status, 200)
      assert.equal(file.headers.get('content-type'), 'image/jpeg')
      assert.equal(file.headers.get('content-length'), String(JPEG.byteLength))
      assert.equal(file.headers.get('cache-control'), 'private, no-store')
      assert.equal(file.headers.get('x-content-type-options'), 'nosniff')
      assert.match(file.headers.get('content-disposition'), /^inline; filename="EVD-[0-9a-f]{32}\.jpg"$/)
      assert.ok(Buffer.from(await file.arrayBuffer()).equals(JPEG), 'the bytes must round-trip')
    })
  })

  it('an upload with no metadata at all is accepted', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const r = await upload(base, citizen.token, grievanceId, PNG, { type: 'image/png' })
      assert.equal(r.status, 201)
      const { data } = await r.json()
      assert.equal(data.location, null)
      assert.equal(data.capturedAt, null)
      assert.equal(data.fileName, null)
    })
  })

  it('THE RESPONSE NEVER CARRIES THE STORAGE LOCATION', async () => {
    // A client that learned the key would be one bug away from asking for it.
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const r = await upload(base, citizen.token, grievanceId, JPEG)
      const body = await r.text()
      assert.ok(!/storage_key|storageKey|absolutePath/.test(body), body)
      assert.ok(!body.includes(evidenceRoot.replace(/\\/g, '\\\\')), 'no filesystem path')
      const { data } = JSON.parse(body)
      // `role` and `taskId` were ADDED DELIBERATELY for field verification
      // (extension 04) and are named here on purpose. This list is the whole
      // point of the test: a field reaches a client only by being written down
      // in two places, the projection and this assertion.
      //
      // `imageCheck` was added for the image authenticity gate and is named
      // here for the same reason. It is checked field-by-field below, because
      // it is the one entry here that is NOT a column: it is a verdict, and a
      // verdict that leaked its reason codes would tell whoever is probing
      // precisely which check to defeat next.
      assert.deepEqual(Object.keys(data).sort(), [
        'byteSize',
        'capturedAt',
        'fileName',
        'grievanceId',
        'id',
        'imageCheck',
        'location',
        'mimeType',
        'role',
        'sha256',
        'status',
        'taskId',
        'uploadedAt',
      ])

      // THE VERDICT SAYS WHAT HAPPENED AND NOTHING ELSE.
      assert.deepEqual(Object.keys(data.imageCheck).sort(), ['message', 'messageKey', 'outcome'])
      assert.ok(!('reasons' in data.imageCheck), 'reason codes must not be published')
      assert.ok(!/\d/.test(data.imageCheck.message), 'no measurement reaches the citizen')
    })
  })

  it('NOTHING IN THE RESPONSE CLAIMS THE COMPLAINT IS GENUINE', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const body = await (await upload(base, citizen.token, grievanceId, JPEG)).text()
      for (const word of ['verified', 'trusted', 'authentic', 'confidence', 'genuine', 'proof']) {
        assert.ok(!new RegExp(word, 'i').test(body), `the response must not say ${word}`)
      }
    })
  })

  it('the upload is recorded on the complaint timeline, naming nothing private', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      await upload(base, citizen.token, grievanceId, JPEG)
      const detail = await send(base, `/api/my/grievances/${grievanceId}`, { token: citizen.token })
      const { data } = await detail.json()
      const entry = data.timeline.find((event) => event.action === 'Photo attached')
      assert.ok(entry, 'the citizen should see that a photo was attached')
      // No identifier, no filesystem path, no coordinates. The media type is
      // allowed to contain a slash; a path is what must not appear.
      for (const forbidden of ['EVD-', '..', '\\', evidenceRoot]) {
        assert.ok(!entry.note.includes(forbidden), `the note must not name ${forbidden}: ${entry.note}`)
      }
      assert.ok(!/\d+\.\d+/.test(entry.note), 'no coordinate may appear in the timeline')
    })
  })
})

// ===========================================================================
// Cross-account access: the IDOR guard
// ===========================================================================

describe('evidence API: one citizen cannot reach another citizen', () => {
  it('A VALID EVIDENCE ID BELONGING TO SOMEONE ELSE IS STILL 404', async () => {
    const owner = account('citizen')
    const stranger = account('citizen')
    const grievanceId = complaint(owner.user.id)

    await withServer(async (base) => {
      const { data } = await (await upload(base, owner.token, grievanceId, JPEG)).json()

      // 404 and not 403: a citizen must not learn that another's ticket or
      // photo exists, which is the rule ownedGrievance already applies.
      for (const [method, route] of [
        ['GET', `/api/my/evidence/${data.id}/file`],
        ['DELETE', `/api/my/evidence/${data.id}`],
        ['GET', `/api/my/grievances/${grievanceId}/evidence`],
        ['POST', `/api/my/grievances/${grievanceId}/evidence`],
      ]) {
        const r = await send(base, route, {
          method,
          token: stranger.token,
          body: method === 'POST' ? JPEG : undefined,
          contentType: method === 'POST' ? 'image/jpeg' : undefined,
        })
        assert.equal(r.status, 404, `${method} ${route}`)
      }
    })
  })

  it('an unknown or crafted identifier is refused without touching the disk', async () => {
    const citizen = account('citizen')
    await withServer(async (base) => {
      for (const id of [
        'EVD-00000000000000000000000000000000',
        'not-an-id',
        '..%2F..%2Fetc%2Fpasswd',
        '%2E%2E%2F%2E%2E%2Fsecret.txt',
      ]) {
        const r = await send(base, `/api/my/evidence/${id}/file`, { token: citizen.token })
        assert.ok([400, 404].includes(r.status), `${id} answered ${r.status}`)
      }
    })
  })
})

// ===========================================================================
// Officer access: department scope
// ===========================================================================

describe('evidence API: an officer sees their own department and no other', () => {
  it('an officer of the owning department may list and read', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, PNG, {
        type: 'image/png',
      })).json()

      const listed = await send(base, `/api/my-department/grievances/${grievanceId}/evidence`, {
        token: officer.token,
      })
      assert.equal(listed.status, 200)
      const body = await listed.json()
      assert.equal(body.data.length, 1)
      assert.equal(body.data[0].id, data.id)
      assert.equal(body.meta.grievanceId, grievanceId)

      const file = await send(base, `/api/my-department/evidence/${data.id}/file`, {
        token: officer.token,
      })
      assert.equal(file.status, 200)
      assert.equal(file.headers.get('content-type'), 'image/png')
      assert.equal(file.headers.get('cache-control'), 'private, no-store')
      assert.ok(Buffer.from(await file.arrayBuffer()).equals(PNG))
    })
  })

  it('AN OFFICER OF ANOTHER DEPARTMENT IS REFUSED, HOLDING A VALID IDENTIFIER', async () => {
    const citizen = account('citizen')
    const foreign = account('officer', 'D003')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG)).json()

      for (const route of [
        `/api/my-department/grievances/${grievanceId}/evidence`,
        `/api/my-department/evidence/${data.id}/file`,
      ]) {
        const r = await send(base, route, { token: foreign.token })
        assert.equal(r.status, 403, route)
        assert.ok(!(await r.text()).includes('EVD-'), 'a refusal must describe nothing')
      }
    })
  })

  it('A CASE WITH NO DEPARTMENT BELONGS TO NO QUEUE, so it is refused', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, null)

    await withServer(async (base) => {
      await upload(base, citizen.token, grievanceId, JPEG)
      const r = await send(base, `/api/my-department/grievances/${grievanceId}/evidence`, {
        token: officer.token,
      })
      assert.equal(r.status, 403)
    })
  })

  it('an officer with no department of their own is refused', async () => {
    const citizen = account('citizen')
    const unassigned = account('officer', null)
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const r = await send(base, `/api/my-department/grievances/${grievanceId}/evidence`, {
        token: unassigned.token,
      })
      assert.equal(r.status, 403)
    })
  })

  it('AN OFFICER CANNOT WITHDRAW ANYTHING, AND CANNOT SPEAK AS THE CITIZEN', async () => {
    // THIS TEST ONCE SAID AN OFFICER COULD NOT ATTACH ANYTHING EITHER, and
    // that was right until field verification (extension 04) needed an "after"
    // photograph - the claim that a repair was carried out, which belongs to
    // the department that carried it out and to nobody else. So the officer
    // router gained a POST, deliberately and narrowly.
    //
    // WHAT HAS NOT CHANGED, AND IS WHAT THIS TEST NOW DEFENDS:
    //   an officer may not withdraw a citizen's photograph, and
    //   an officer may not attach one AS the citizen's own complaint evidence.
    // Both would make the citizen's account of their problem editable by the
    // department the complaint is about.
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG)).json()

      const asComplaint = await send(
        base,
        `/api/my-department/grievances/${grievanceId}/evidence?role=complaint`,
        { method: 'POST', token: officer.token, body: JPEG, contentType: 'image/jpeg' },
      )
      assert.equal(asComplaint.status, 403, 'the complaint is the citizen’s statement')

      const deleted = await send(base, `/api/my-department/evidence/${data.id}`, {
        method: 'DELETE',
        token: officer.token,
      })
      assert.equal(deleted.status, 404, 'no withdraw route exists for an officer')
    })
  })
})

// ===========================================================================
// Malformed uploads
// ===========================================================================

describe('evidence API: a malformed upload is refused and stores nothing', () => {
  it('a type outside the allowlist is refused with 415', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const before = storedFiles().length
      for (const [type, body] of [
        ['image/gif', GIF],
        ['image/svg+xml', HTML],
        ['text/html', HTML],
      ]) {
        const r = await upload(base, citizen.token, grievanceId, body, { type })
        assert.equal(r.status, 415, type)
      }

      // DECLARING application/json NEVER REACHES THIS ROUTE AT ALL. The global
      // express.json parser claims that media type, fails to parse the binary
      // and the request is rejected before any handler runs. It is refused and
      // nothing is stored, which is what matters here; the exact status is the
      // existing parser's, not this route's.
      const asJson = await upload(base, citizen.token, grievanceId, JPEG, {
        type: 'application/json',
      })
      assert.ok(asJson.status >= 400, `a binary JSON body must be refused: ${asJson.status}`)
      // No Content-Type at all. `upload` cannot express this - a default
      // parameter fills in for undefined - so the request is sent directly.
      const missing = await send(base, `/api/my/grievances/${grievanceId}/evidence`, {
        method: 'POST',
        token: citizen.token,
        body: JPEG,
      })
      assert.equal(missing.status, 415, 'a type must be stated, never inferred')
      assert.equal(storedFiles().length, before, 'nothing may be written')
    })
  })

  it('CONTENT THAT DISAGREES WITH THE DECLARED TYPE IS REFUSED', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const before = storedFiles().length
      // Declared png, actually jpeg; and declared jpeg, actually HTML.
      assert.equal((await upload(base, citizen.token, grievanceId, JPEG, { type: 'image/png' })).status, 415)
      assert.equal((await upload(base, citizen.token, grievanceId, HTML)).status, 415)
      assert.equal(storedFiles().length, before, 'no partial file may survive')
      assert.equal(listEvidence(grievanceId).length, 0, 'and no row')
    })
  })

  it('an empty body is refused', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const r = await upload(base, citizen.token, grievanceId, Buffer.alloc(0))
      assert.equal(r.status, 400)
      assert.equal(listEvidence(grievanceId).length, 0)
    })
  })

  it('A PHOTO STILL CARRYING CAMERA METADATA IS REFUSED BY THE SERVER', async () => {
    // The browser strips it by re-encoding, but the server cannot assume its
    // client: a curl command with a valid session would otherwise store a file
    // carrying the exact place the photo was taken.
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const before = storedFiles().length
      const r = await upload(base, citizen.token, grievanceId, jpegWithExif())
      assert.equal(r.status, 415)
      assert.match((await r.json()).error, /metadata/i)
      assert.equal(storedFiles().length, before, 'nothing may be written')
      assert.equal(listEvidence(grievanceId).length, 0, 'and no row')
    })
  })

  it('a JPEG whose metadata cannot be verified is refused, failing closed', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const malformed = Buffer.alloc(64)
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]).copy(malformed, 0)
      const r = await upload(base, citizen.token, grievanceId, malformed)
      assert.equal(r.status, 415)
      assert.equal(listEvidence(grievanceId).length, 0)
    })
  })

  it('A FILE OVER THE CEILING IS REFUSED WITH 413 AND LEAVES NOTHING BEHIND', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const before = storedFiles().length
      const oversize = withBody(JPEG_HEAD, MAX_BYTES + 512)
      const r = await upload(base, citizen.token, grievanceId, oversize)
      assert.equal(r.status, 413)
      assert.equal(storedFiles().length, before)
      assert.equal(listEvidence(grievanceId).length, 0)
    })
  })

  it('bad metadata is refused BEFORE the bytes are read', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const before = storedFiles().length
      for (const query of [
        '?lat=99&lng=0',
        '?lat=0&lng=200',
        '?lat=19.1',
        '?lat=0&lng=0&accuracy=-5',
        '?lat=0&lng=0&source=satellite',
        '?capturedAt=someday',
        '?capturedAt=2099-01-01T00:00:00Z',
      ]) {
        const r = await upload(base, citizen.token, grievanceId, JPEG, { query })
        assert.equal(r.status, 400, query)
      }
      assert.equal(storedFiles().length, before, 'nothing may be written for bad metadata')
    })
  })

  it('THE PER-COMPLAINT CEILING IS ENFORCED', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      for (let i = 0; i < MAX_PER_COMPLAINT; i += 1) {
        assert.equal((await upload(base, citizen.token, grievanceId, JPEG)).status, 201)
      }
      const over = await upload(base, citizen.token, grievanceId, JPEG)
      assert.equal(over.status, 409)
      assert.match((await over.json()).error, /maximum/i)
      assert.equal(listEvidence(grievanceId).length, MAX_PER_COMPLAINT)
    })
  })
})

// ===========================================================================
// H1: sensitive and identity-hidden cases, and every uncertainty
// ===========================================================================

describe('evidence API: evidence is withheld for restricted categories', () => {
  /** Set the scene: one citizen's complaint in D002, with one photo on it. */
  async function caseWithPhoto(categoryId) {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, 'D002', categoryId)
    let evidenceId = null
    await withServer(async (base) => {
      const r = await upload(base, citizen.token, grievanceId, JPEG)
      assert.equal(r.status, 201, 'the citizen may always attach')
      evidenceId = (await r.json()).data.id
    })
    return { citizen, officer, grievanceId, evidenceId }
  }

  for (const [label, categoryId] of [
    ['a SENSITIVE category', SENSITIVE],
    ['an IDENTITY-HIDDEN category', IDENTITY_HIDDEN],
  ]) {
    it(`${label} is listed as restricted, with no photographs`, async () => {
      const scene = await caseWithPhoto(categoryId)
      await withServer(async (base) => {
        const r = await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
          token: scene.officer.token,
        })
        assert.equal(r.status, 200, 'the case itself is still theirs to work on')
        const body = await r.json()
        assert.deepEqual(body.data, [], 'no photograph may be described')
        assert.equal(body.meta.restricted, true)
        assert.match(body.meta.reason, /not released to officers/i)
        // An empty list with no explanation would read as "nothing attached",
        // which is a different and untrue statement.
        assert.ok(!JSON.stringify(body).includes('EVD-'), 'no identifier may leak')
      })
    })

    it(`${label} refuses the file itself`, async () => {
      const scene = await caseWithPhoto(categoryId)
      await withServer(async (base) => {
        const r = await send(base, `/api/my-department/evidence/${scene.evidenceId}/file`, {
          token: scene.officer.token,
        })
        assert.equal(r.status, 403)
      })
    })

    it(`${label} does NOT restrict the citizen who owns it`, async () => {
      // The restriction protects them; it must never lock them out.
      const scene = await caseWithPhoto(categoryId)
      await withServer(async (base) => {
        const listed = await send(base, `/api/my/grievances/${scene.grievanceId}/evidence`, {
          token: scene.citizen.token,
        })
        assert.equal(listed.status, 200)
        assert.equal((await listed.json()).data.length, 1)

        const file = await send(base, `/api/my/evidence/${scene.evidenceId}/file`, {
          token: scene.citizen.token,
        })
        assert.equal(file.status, 200)
        assert.ok(Buffer.from(await file.arrayBuffer()).equals(JPEG))
      })
    })
  }

  it('AN UNASSESSED COMPLAINT IS WITHHELD: no category means nothing is known', async () => {
    const scene = await caseWithPhoto(null)
    await withServer(async (base) => {
      const listed = await send(
        base,
        `/api/my-department/grievances/${scene.grievanceId}/evidence`,
        { token: scene.officer.token },
      )
      assert.equal((await listed.json()).meta.restricted, true)

      const file = await send(base, `/api/my-department/evidence/${scene.evidenceId}/file`, {
        token: scene.officer.token,
      })
      assert.equal(file.status, 403)
    })
  })

  it('A CATEGORY THE OFFICIAL MASTER DOES NOT CARRY IS WITHHELD', async () => {
    const scene = await caseWithPhoto('C-UNKNOWN')
    await withServer(async (base) => {
      const listed = await send(
        base,
        `/api/my-department/grievances/${scene.grievanceId}/evidence`,
        { token: scene.officer.token },
      )
      assert.equal((await listed.json()).meta.restricted, true)
    })
  })

  it('UNLOADED OFFICIAL DATA WITHHOLDS EVERYTHING, rather than defaulting to open', async () => {
    const scene = await caseWithPhoto(ORDINARY)
    setLookups(null)
    try {
      await withServer(async (base) => {
        const listed = await send(
          base,
          `/api/my-department/grievances/${scene.grievanceId}/evidence`,
          { token: scene.officer.token },
        )
        assert.equal((await listed.json()).meta.restricted, true)

        const file = await send(base, `/api/my-department/evidence/${scene.evidenceId}/file`, {
          token: scene.officer.token,
        })
        assert.equal(file.status, 403)
      })
    } finally {
      setLookups(LOOKUPS)
    }
  })

  // =========================================================================
  // WHY it was withheld, told apart. Three facts, three answers.
  // =========================================================================

  it('A PROTECTED CATEGORY SAYS SO, and names itself as the reason', async () => {
    const scene = await caseWithPhoto(SENSITIVE)
    await withServer(async (base) => {
      const body = await (
        await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
          token: scene.officer.token,
        })
      ).json()
      assert.equal(body.meta.restricted, true)
      assert.equal(body.meta.restrictedCode, 'RESTRICTED_CATEGORY')
      assert.match(body.meta.reason, /protected category/i)
      assert.deepEqual(body.data, [], 'nothing may be released')
    })
  })

  it('AN UNASSESSED CASE SAYS SO, and does NOT claim to be a protected category', async () => {
    // The single shared message used to say "this category is restricted",
    // which is simply untrue here: the case is in no category at all, and an
    // operator chasing a missing photograph was sent to look at the wrong
    // thing entirely.
    const scene = await caseWithPhoto(null)
    await withServer(async (base) => {
      const body = await (
        await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
          token: scene.officer.token,
        })
      ).json()
      assert.equal(body.meta.restricted, true)
      assert.equal(body.meta.restrictedCode, 'UNASSESSED')
      assert.match(body.meta.reason, /not been assessed against the official category master/i)
      assert.ok(
        !/protected category/i.test(body.meta.reason),
        'an unassessed case must not be described as a protected one',
      )
      assert.deepEqual(body.data, [])
    })
  })

  it('A CATEGORY THE MASTER DOES NOT CARRY reads as unassessed, not as protected', async () => {
    const scene = await caseWithPhoto('C-UNKNOWN')
    await withServer(async (base) => {
      const body = await (
        await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
          token: scene.officer.token,
        })
      ).json()
      assert.equal(body.meta.restrictedCode, 'UNASSESSED')
      assert.deepEqual(body.data, [])
    })
  })

  it('UNLOADED OFFICIAL DATA SAYS SO, and blames the server rather than the case', async () => {
    const scene = await caseWithPhoto(ORDINARY)
    setLookups(null)
    try {
      await withServer(async (base) => {
        const body = await (
          await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
            token: scene.officer.token,
          })
        ).json()
        assert.equal(body.meta.restricted, true)
        assert.equal(body.meta.restrictedCode, 'DATA_UNAVAILABLE')
        assert.match(body.meta.reason, /official category data is not loaded/i)
        assert.ok(
          !/protected category/i.test(body.meta.reason),
          'a loading problem must not be described as a policy decision',
        )
        assert.deepEqual(body.data, [])
      })
    } finally {
      setLookups(LOOKUPS)
    }
  })

  it('A RELEASABLE CASE CARRIES NO REASON AT ALL', async () => {
    const scene = await caseWithPhoto(ORDINARY)
    await withServer(async (base) => {
      const body = await (
        await send(base, `/api/my-department/grievances/${scene.grievanceId}/evidence`, {
          token: scene.officer.token,
        })
      ).json()
      assert.equal(body.meta.restricted, false)
      assert.equal(body.meta.restrictedCode, undefined)
      assert.equal(body.meta.reason, undefined)
    })
  })

  it('THE FILE ROUTE STILL EXPLAINS NOTHING, whatever the branch', async () => {
    // The list route answers about a case the officer already holds. This one
    // answers a bare identifier, so three different refusals would let an
    // officer sort identifiers by asking. One sentence, one status.
    const restrictedScene = await caseWithPhoto(SENSITIVE)
    const unassessedScene = await caseWithPhoto(null)

    await withServer(async (base) => {
      const answers = []
      for (const id of [restrictedScene.evidenceId, unassessedScene.evidenceId]) {
        const r = await send(base, `/api/my-department/evidence/${id}/file`, {
          token: restrictedScene.officer.token,
        })
        answers.push({ status: r.status, body: await r.text() })
      }
      assert.equal(answers[0].status, 403)
      assert.deepEqual(answers[1], answers[0], 'the two refusals must be identical')
      for (const answer of answers) {
        for (const leak of ['RESTRICTED_CATEGORY', 'UNASSESSED', 'DATA_UNAVAILABLE', 'EVD-']) {
          assert.ok(!answer.body.includes(leak), `the refusal must not leak ${leak}`)
        }
      }
    })
  })

  it('NOTHING WITHHELD BEFORE IS RELEASED NOW', async () => {
    // The whole point of this change is that only the EXPLANATION moved.
    for (const categoryId of [SENSITIVE, IDENTITY_HIDDEN, null, 'C-UNKNOWN']) {
      const scene = await caseWithPhoto(categoryId)
      await withServer(async (base) => {
        const list = await send(
          base,
          `/api/my-department/grievances/${scene.grievanceId}/evidence`,
          { token: scene.officer.token },
        )
        assert.deepEqual((await list.json()).data, [], `released for ${categoryId}`)

        const file = await send(base, `/api/my-department/evidence/${scene.evidenceId}/file`, {
          token: scene.officer.token,
        })
        assert.equal(file.status, 403, `file served for ${categoryId}`)
      })
    }
  })

  it('an ordinary category is released as before', async () => {
    const scene = await caseWithPhoto(ORDINARY)
    await withServer(async (base) => {
      const listed = await send(
        base,
        `/api/my-department/grievances/${scene.grievanceId}/evidence`,
        { token: scene.officer.token },
      )
      const body = await listed.json()
      assert.equal(body.meta.restricted, false)
      assert.equal(body.data.length, 1)

      const file = await send(base, `/api/my-department/evidence/${scene.evidenceId}/file`, {
        token: scene.officer.token,
      })
      assert.equal(file.status, 200)
    })
  })
})

// ===========================================================================
// M4: an officer cannot sort identifiers by asking
// ===========================================================================

describe('evidence API: unknown, foreign and restricted answer identically', () => {
  it('THE STATUS AND THE BODY ARE THE SAME FOR ALL THREE', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')

    const foreign = complaint(citizen.user.id, 'D003', ORDINARY)
    const restricted = complaint(citizen.user.id, 'D002', SENSITIVE)

    let foreignId = null
    let restrictedId = null
    await withServer(async (base) => {
      foreignId = (await (await upload(base, citizen.token, foreign, JPEG)).json()).data.id
      restrictedId = (await (await upload(base, citizen.token, restricted, JPEG)).json()).data.id
    })

    await withServer(async (base) => {
      const answers = []
      for (const id of ['EVD-' + 'a'.repeat(32), foreignId, restrictedId]) {
        const r = await send(base, `/api/my-department/evidence/${id}/file`, {
          token: officer.token,
        })
        answers.push({ status: r.status, body: await r.text() })
      }

      // Three different answers would let an officer sort identifiers into
      // "nothing here", "someone else's" and "restricted" just by asking.
      assert.equal(answers[0].status, 403)
      assert.deepEqual(answers[1], answers[0], 'a foreign id must look like an unknown one')
      assert.deepEqual(answers[2], answers[0], 'a restricted id must look like an unknown one')
      assert.ok(!answers[0].body.includes('EVD-'))
    })
  })

  it('an officer with no department is refused before any lookup happens', async () => {
    const citizen = account('citizen')
    const unassigned = account('officer', null)
    const grievanceId = complaint(citizen.user.id, 'D002', ORDINARY)
    let evidenceId = null
    await withServer(async (base) => {
      evidenceId = (await (await upload(base, citizen.token, grievanceId, JPEG)).json()).data.id
    })

    await withServer(async (base) => {
      const r = await send(base, `/api/my-department/evidence/${evidenceId}/file`, {
        token: unassigned.token,
      })
      assert.equal(r.status, 403)
    })
  })
})

// ===========================================================================
// M1: the per-complaint ceiling under concurrency
// ===========================================================================

describe('evidence API: the ceiling holds when uploads race', () => {
  it('CONCURRENT UPLOADS CANNOT EXCEED THE CONFIGURED CAP', async () => {
    // The early check happens before the bytes arrive, so without the guard
    // inside the INSERT every one of these would pass it.
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)

    await withServer(async (base) => {
      const attempts = MAX_PER_COMPLAINT + 4
      const results = await Promise.all(
        Array.from({ length: attempts }, () => upload(base, citizen.token, grievanceId, JPEG)),
      )
      const statuses = results.map((r) => r.status)
      const created = statuses.filter((status) => status === 201).length
      const refused = statuses.filter((status) => status === 409).length

      assert.equal(created, MAX_PER_COMPLAINT, `created ${created} of a cap of ${MAX_PER_COMPLAINT}`)
      assert.equal(created + refused, attempts, `unexpected statuses: ${statuses.join(',')}`)
      assert.equal(listEvidence(grievanceId).length, MAX_PER_COMPLAINT)
    })
  })

  it('AND NO ORPHAN FILE IS LEFT BY A LOST RACE', async () => {
    // A request that loses the race has already written its file. The row is
    // refused, so the file must go with it.
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)

    await withServer(async (base) => {
      await Promise.all(
        Array.from({ length: MAX_PER_COMPLAINT + 4 }, () =>
          upload(base, citizen.token, grievanceId, JPEG),
        ),
      )
      const rows = listEvidence(grievanceId)
      const keys = new Set(rows.map((row) => row.storage_key))
      const onDisk = storedFiles().filter((file) => file.includes(grievanceId))

      assert.equal(rows.length, MAX_PER_COMPLAINT)
      assert.equal(onDisk.length, MAX_PER_COMPLAINT, 'every file on disk must have a row')
      assert.equal(keys.size, MAX_PER_COMPLAINT)
      assert.deepEqual(
        storedFiles().filter((file) => file.endsWith('.part')),
        [],
      )
    })
  })
})

// ===========================================================================
// Withdrawal
// ===========================================================================

describe('evidence API: withdrawal is a status change, never a deletion', () => {
  it('the row survives, the complaint survives, and the file is kept', async () => {
    const citizen = account('citizen')
    const officer = account('officer', 'D002')
    const grievanceId = complaint(citizen.user.id, 'D002')

    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG)).json()
      const filesBefore = storedFiles().length

      const withdrawn = await send(base, `/api/my/evidence/${data.id}`, {
        method: 'DELETE',
        token: citizen.token,
      })
      assert.equal(withdrawn.status, 200)
      assert.equal((await withdrawn.json()).data.status, 'withdrawn')

      // The row is still there, and so is the file.
      const row = getEvidence(data.id)
      assert.ok(row, 'the row must survive')
      assert.equal(row.status, 'withdrawn')
      assert.ok(row.withdrawn_at, 'a withdrawal carries its time')
      assert.equal(storedFiles().length, filesBefore, 'the file is deliberately retained')

      // The complaint is untouched.
      const detail = await send(base, `/api/my/grievances/${grievanceId}`, { token: citizen.token })
      assert.equal(detail.status, 200)

      // And nobody is shown it any more.
      const citizenList = await (
        await send(base, `/api/my/grievances/${grievanceId}/evidence`, { token: citizen.token })
      ).json()
      assert.equal(citizenList.data.length, 0)

      const officerList = await (
        await send(base, `/api/my-department/grievances/${grievanceId}/evidence`, {
          token: officer.token,
        })
      ).json()
      assert.equal(officerList.data.length, 0)

      for (const route of [
        `/api/my/evidence/${data.id}/file`,
        `/api/my-department/evidence/${data.id}/file`,
      ]) {
        const r = await send(base, route, {
          token: route.startsWith('/api/my-department') ? officer.token : citizen.token,
        })
        assert.equal(r.status, 404, route)
      }
    })
  })

  it('withdrawing twice changes nothing the second time', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG)).json()
      const first = await send(base, `/api/my/evidence/${data.id}`, {
        method: 'DELETE',
        token: citizen.token,
      })
      assert.equal(first.status, 200)
      const second = await send(base, `/api/my/evidence/${data.id}`, {
        method: 'DELETE',
        token: citizen.token,
      })
      assert.equal(second.status, 404)
    })
  })

  it('the withdrawal is recorded on the complaint timeline', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG)).json()
      await send(base, `/api/my/evidence/${data.id}`, { method: 'DELETE', token: citizen.token })

      const detail = await send(base, `/api/my/grievances/${grievanceId}`, { token: citizen.token })
      const body = await detail.json()
      assert.ok(body.data.timeline.some((event) => event.action === 'Photo withdrawn'))
    })
  })
})

// ===========================================================================
// What landed on disk
// ===========================================================================

describe('evidence API: the files themselves', () => {
  it('a stored file sits under the configured root, under a server-made name', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      const { data } = await (await upload(base, citizen.token, grievanceId, JPEG, {
        query: '?filename=../../escape.jpg',
      })).json()

      const row = getEvidence(data.id)
      const full = path.join(fs.realpathSync(evidenceRoot), row.storage_key)
      assert.equal(fs.existsSync(full), true, 'the file must be where the row says')
      assert.ok(fs.readFileSync(full).equals(JPEG))

      // The citizen's filename is display text and never a path component.
      assert.equal(data.fileName, '.. .. escape.jpg')
      assert.ok(!row.storage_key.includes('escape'), row.storage_key)
      assert.ok(!row.storage_key.includes('..'), row.storage_key)
      assert.match(row.storage_key, /^\d{4}\/\d{2}\/GRV-[\w-]+\/EVD-[0-9a-f]{32}\.jpg$/)
    })
  })

  it('no .part file is ever left behind, after successes or refusals', async () => {
    const citizen = account('citizen')
    const grievanceId = complaint(citizen.user.id)
    await withServer(async (base) => {
      await upload(base, citizen.token, grievanceId, JPEG)
      await upload(base, citizen.token, grievanceId, HTML)
      await upload(base, citizen.token, grievanceId, Buffer.alloc(0))
      const parts = storedFiles().filter((file) => file.endsWith('.part'))
      assert.deepEqual(parts, [])
    })
  })
})
