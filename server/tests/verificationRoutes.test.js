import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// FIELD VERIFICATION, OVER REAL HTTP (extension 04).
//
// WHAT IS REAL. Real requests, the real router, the real auth guards, the real
// transactional repository, against a temporary database with real evidence
// rows. The signals engine is exercised through the API rather than directly,
// so what is proved is the WIRING as well as the arithmetic.
//
// THE CLAIMS:
//
//   DEPARTMENT SCOPE IS RE-ESTABLISHED PER REQUEST.   403 for another dept.
//   A CITIZEN AND AN ADMIN CANNOT REACH THESE AT ALL. 403.
//   FINDINGS ARE APPENDED, NEVER REWRITTEN.           two runs, two rows.
//   A HUMAN DECIDES, AND ONLY ONCE.                   409 on a second review.
//   NO EVIDENCE BYTES TRAVEL THROUGH THESE ROUTES.    asserted on the body.
//   ASKING FOR MORE IS A FIRST-CLASS ACTION.          its own endpoint.
//
// Temporary database only. No real image is read or written - evidence rows
// are inserted directly, because this suite is about the comparison and the
// authorization, not about file storage.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'verification-routes' })
const { db } = await openDatabase()

const { requireAuth, requireRole, requireAdmin, hashPassword, createSessionForUser } =
  await import('../src/auth.js')
const { verificationRouter } = await import('../src/routes/verification.js')
const { grievancesRouter } = await import('../src/routes/grievances.js')
const { securityHeaders } = await import('../src/rateLimit.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, createGrievance, updateGrievance, getGrievance } = await import('../src/repository.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

const WATER = 'D002'
const ROADS = 'D001'

// ---------------------------------------------------------------------------
// THE OFFICIAL CATEGORY MASTER, in miniature.
//
// WHY THIS SUITE NEEDS ONE NOW. These routes were written without the
// protected-category gate and a pre-commit review found them answering for
// cases the evidence list refuses. The gate is applied now, and it FAILS
// CLOSED on an unassessed case - so a complaint with no category id is
// refused, which is exactly what every grievance in this file used to be.
//
// That is the gate working, not a regression: the fixtures below give these
// complaints a real, releasable category so the suite tests the verification
// behaviour, and the withholding section at the end tests the gate itself.
// ---------------------------------------------------------------------------
const ORDINARY = 'C003'
const SENSITIVE = 'C900'
const IDENTITY_HIDDEN = 'C901'
const UNKNOWN_TO_MASTER = 'C999'

const category = (id, over = {}) => ({
  category_id: id,
  category: 'Water Supply',
  subcategory: 'Pipeline leakage',
  responsible_department_id: WATER,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'MEDIUM',
  ...over,
})

const LOOKUPS = buildLookupsFromRows({
  categories: [
    category(ORDINARY),
    category(SENSITIVE, { sensitive: true, auto_resolution_allowed: false }),
    category(IDENTITY_HIDDEN, { identity_hiding: true, auto_resolution_allowed: false }),
  ],
  departments: [
    { department_id: WATER, department_name: 'Water Supply Department' },
    { department_id: ROADS, department_name: 'Public Works' },
  ],
})

setLookups(LOOKUPS)
after(() => resetLookups())

function makeApp() {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(securityHeaders)
  app.use('/api/my-department', requireAuth, requireRole('officer'), verificationRouter)
  app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message || 'Unexpected server error',
      ...(error.details?.code ? { code: error.details.code } : {}),
      ...(error.details ? { details: error.details } : {}),
    })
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

const now = new Date().toISOString()
let seq = 0
function account(role, departmentId = null) {
  seq += 1
  const user = createUser({
    id: `USR-ver-${seq}`,
    name: `${role} ${seq}`,
    email: `ver.${role}.${seq}@example.invalid`,
    phone: null,
    passwordHash: hashPassword('a-long-enough-password'),
    role,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })
  return { user, token: createSessionForUser(user.id) }
}

let caseSeq = 0
const COMPLAINT_AT = '2026-12-01T09:00:00.000Z'
/**
 * One complaint.
 *
 * `categoryId` defaults to an ORDINARY, releasable category. The protected
 * categories and the never-assessed case are passed explicitly by the
 * withholding section at the end of this file.
 */
function grievanceFor(departmentId, categoryId = ORDINARY) {
  caseSeq += 1
  const id = `GRV-2026-${7000 + caseSeq}`
  createGrievance({
    id,
    categoryId,
    userId: null,
    title: 'Burst pipe flooding the road',
    description: 'Water is flooding the carriageway outside the market.',
    citizen: 'Test Citizen',
    category: 'Water Supply',
    department: 'Water Supply Department',
    location: 'Ward 7',
    status: 'open',
    priority: 'high',
    channel: 'Web',
    createdAt: COMPLAINT_AT,
    updatedAt: COMPLAINT_AT,
    slaHours: 48,
    dueAt: now,
    tags: [],
  })
  updateGrievance(id, { departmentId })
  return id
}

let evidenceSeq = 0
/** Insert an evidence row directly. No file is written. */
function addEvidence(grievanceId, uploaderId, over = {}) {
  evidenceSeq += 1
  const id = `EVD-${crypto.randomBytes(16).toString('hex')}`
  const row = {
    id,
    grievance_id: grievanceId,
    uploader_id: uploaderId,
    storage_key: `2026/12/${grievanceId}/${evidenceSeq}-photo.jpg`,
    mime_type: 'image/jpeg',
    byte_size: 2_000_000,
    sha256: crypto.randomBytes(32).toString('hex'),
    display_name: 'photo.jpg',
    created_at: '2026-12-03T14:05:00.000Z',
    captured_at: '2026-12-03T14:00:00.000Z',
    gps_latitude: 19.1383,
    gps_longitude: 77.321,
    gps_accuracy_m: 10,
    // 'device' or 'manual' are the only values the schema permits. This system
    // never parsed EXIF GPS - the client reports a fix, or a person types a
    // place - which is itself worth knowing when reading a location signal.
    gps_source: 'device',
    status: 'stored',
    evidence_role: null,
    task_id: null,
    ...over,
  }
  db.prepare(
    `INSERT INTO grievance_evidence
       (id, grievance_id, uploader_id, storage_key, mime_type, byte_size, sha256,
        display_name, created_at, captured_at, gps_latitude, gps_longitude,
        gps_accuracy_m, gps_source, status, evidence_role, task_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.id, row.grievance_id, row.uploader_id, row.storage_key, row.mime_type,
    row.byte_size, row.sha256, row.display_name, row.created_at, row.captured_at,
    row.gps_latitude, row.gps_longitude, row.gps_accuracy_m, row.gps_source,
    row.status, row.evidence_role, row.task_id,
  )
  return row
}

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } })
const post = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  })

/** A complete, plausible before/after pair. */
function plausiblePair(id, uploaderId) {
  const b = addEvidence(id, uploaderId, {
    evidence_role: 'before',
    captured_at: '2026-12-01T10:00:00.000Z',
    created_at: '2026-12-01T10:05:00.000Z',
  })
  const a = addEvidence(id, uploaderId, {
    evidence_role: 'after',
    captured_at: '2026-12-03T14:00:00.000Z',
    created_at: '2026-12-03T14:05:00.000Z',
  })
  return { before: b, after: a }
}

// ===========================================================================
// 1. Reading the preview
// ===========================================================================

describe('extension 04: the preview', () => {
  it('A PLAUSIBLE PAIR READS AS MATCHED, with the ceiling stated', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)

    await withServer(async (base) => {
      const response = await get(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      assert.equal(response.status, 200)
      const body = (await response.json()).data
      assert.equal(body.preview.outcome, 'MATCHED')
      assert.match(body.preview.summary, /not proof/i)
      assert.equal(body.preview.reviewerRequired, true, 'a person still decides')
      assert.equal(body.evidence.length, 2)
      assert.equal(body.pair.beforeId !== null && body.pair.afterId !== null, true)
    })
  })

  it('READING WRITES NOTHING - refreshing costs no history', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)
    await withServer(async (base) => {
      for (let i = 0; i < 3; i += 1) {
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      }
      const body = (await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(body.history.length, 0, 'four reads, no findings recorded')
    })
  })

  it('NO STORAGE KEY, UPLOADER OR FILE NAME IS EXPOSED', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)
    await withServer(async (base) => {
      const text = await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.text())
      for (const forbidden of ['storage_key', 'storageKey', 'uploader', 'photo.jpg', 'sha256']) {
        assert.equal(text.includes(forbidden), false, `must not expose ${forbidden}`)
      }
    })
  })

  it('reports WHETHER a location exists, never the coordinates', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)
    await withServer(async (base) => {
      const body = (await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(body.evidence[0].hasLocation, true)
      assert.equal(Object.hasOwn(body.evidence[0], 'gpsLatitude'), false)
      assert.equal(Object.hasOwn(body.evidence[0], 'gpsLongitude'), false)
    })
  })
})

// ===========================================================================
// 2. The scenarios, through the API
// ===========================================================================

describe('extension 04: the demo scenarios', () => {
  it('SCENARIO 2 — the same photograph submitted twice is SUSPICIOUS', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    const same = crypto.randomBytes(32).toString('hex')
    addEvidence(id, officer.user.id, { evidence_role: 'before', sha256: same, captured_at: '2026-12-01T10:00:00.000Z' })
    addEvidence(id, officer.user.id, { evidence_role: 'after', sha256: same })

    await withServer(async (base) => {
      const response = await post(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      assert.equal(response.status, 201)
      const body = (await response.json()).data
      assert.equal(body.outcome, 'SUSPICIOUS')
      assert.ok(body.findings.reasons.some((r) => r.code === 'IDENTICAL_TO_BEFORE'))
      assert.match(body.summary, /does not mean anyone acted dishonestly/i)
    })
  })

  it('CROSS-GRIEVANCE REUSE IS DETECTED, and only the COUNT is exposed', async () => {
    const officer = account('officer', WATER)
    const idA = grievanceFor(WATER)
    const idB = grievanceFor(WATER)
    const shared = crypto.randomBytes(32).toString('hex')
    addEvidence(idA, officer.user.id, { evidence_role: 'after', sha256: shared })
    addEvidence(idB, officer.user.id, { evidence_role: 'before', sha256: crypto.randomBytes(32).toString('hex'), captured_at: '2026-12-01T10:00:00.000Z' })
    addEvidence(idB, officer.user.id, { evidence_role: 'after', sha256: shared })

    await withServer(async (base) => {
      const preview = (await get(base, `/api/my-department/grievances/${idB}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(preview.preview.outcome, 'SUSPICIOUS')
      assert.ok(preview.preview.reasons.some((r) => r.code === 'REUSED_ACROSS_GRIEVANCES'))
      // The other grievance's id is NOT handed over.
      assert.ok(preview.reuse.length > 0)
      assert.equal(preview.reuse[0].otherGrievanceCount, 1)
      assert.equal(JSON.stringify(preview.reuse).includes(idA), false, 'the other case id stays private')
    })
  })

  it('SCENARIO 3 — a conflicting location is SUSPICIOUS', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    addEvidence(id, officer.user.id, { evidence_role: 'before', captured_at: '2026-12-01T10:00:00.000Z' })
    addEvidence(id, officer.user.id, { evidence_role: 'after', gps_latitude: 19.1483 })

    await withServer(async (base) => {
      const body = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(body.outcome, 'SUSPICIOUS')
      assert.ok(body.findings.reasons.some((r) => r.code === 'LOCATION_CONFLICT'))
    })
  })

  it('SCENARIO 4 — no metadata is UNCERTAIN, never SUSPICIOUS', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    const bare = { captured_at: null, gps_latitude: null, gps_longitude: null, gps_accuracy_m: null, gps_source: null }
    addEvidence(id, officer.user.id, { evidence_role: 'before', ...bare })
    addEvidence(id, officer.user.id, { evidence_role: 'after', ...bare })

    await withServer(async (base) => {
      const body = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(body.outcome, 'UNCERTAIN')
      assert.equal(body.findings.signals.conflicting.length, 0, 'missing data accuses nobody')
      assert.ok(body.findings.reasons.some((r) => r.code === 'NO_CAPTURE_TIME'))
    })
  })

  it('SCENARIO 5 — a missing after photo is UNCERTAIN', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    addEvidence(id, officer.user.id, { evidence_role: 'before', captured_at: '2026-12-01T10:00:00.000Z' })

    await withServer(async (base) => {
      const body = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(body.outcome, 'UNCERTAIN')
      assert.ok(body.findings.reasons.some((r) => r.code === 'MISSING_AFTER'))
    })
  })

  it('a complaint with no evidence at all is refused, not guessed at', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const response = await post(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      assert.equal(response.status, 409)
      assert.equal((await response.json()).code, 'NO_EVIDENCE')
    })
  })
})

// ===========================================================================
// 3. Findings are appended, never rewritten
// ===========================================================================

describe('extension 04: the finding history', () => {
  it('RUNNING THE CHECK TWICE WRITES TWO ROWS', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)

    await withServer(async (base) => {
      const first = await post(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      const second = await post(base, `/api/my-department/grievances/${id}/verification`, officer.token)
      assert.equal(first.status, 201)
      assert.equal(second.status, 201)
      const a = (await first.json()).data
      const b = (await second.json()).data
      assert.notEqual(a.id, b.id, 'a re-check never overwrites what was concluded before')

      const history = (await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data.history
      assert.equal(history.length, 2)
    })
  })

  it('every finding carries reason codes and signals', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)
    await withServer(async (base) => {
      const body = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.ok(Array.isArray(body.findings.reasons))
      assert.ok(body.findings.reasons.every((r) => r.code && r.message && r.severity))
      assert.equal(body.reviewerRequired, true)
      assert.equal(body.reviewedBy, null)
    })
  })
})

// ===========================================================================
// 4. Human review
// ===========================================================================

describe('extension 04: a human decides', () => {
  it('AN OFFICER RECORDS A REVIEW, and a note is required', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, officer.user.id)

    await withServer(async (base) => {
      const finding = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data

      const noNote = await post(base, `/api/my-department/verification/${finding.id}/review`, officer.token, {})
      assert.equal(noNote.status, 400)
      assert.equal((await noNote.json()).code, 'REVIEW_NOTE_REQUIRED')

      const ok = await post(base, `/api/my-department/verification/${finding.id}/review`, officer.token, {
        note: 'Attended site; the pipe is sealed and the road is dry.',
      })
      assert.equal(ok.status, 200)
      const reviewed = (await ok.json()).data
      assert.equal(reviewed.reviewedBy, officer.user.id)
      assert.ok(reviewed.reviewedAt)
      assert.equal(reviewed.reviewerRequired, false)
    })
  })

  it('THE OUTCOME IS NOT REWRITTEN BY THE REVIEW', async () => {
    // Overwriting SUSPICIOUS with a reviewer's opinion would erase the very
    // observation that prompted the review.
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    const same = crypto.randomBytes(32).toString('hex')
    addEvidence(id, officer.user.id, { evidence_role: 'before', sha256: same, captured_at: '2026-12-01T10:00:00.000Z' })
    addEvidence(id, officer.user.id, { evidence_role: 'after', sha256: same })

    await withServer(async (base) => {
      const finding = (await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) => r.json())).data
      assert.equal(finding.outcome, 'SUSPICIOUS')
      const reviewed = (await post(base, `/api/my-department/verification/${finding.id}/review`, officer.token, {
        note: 'Checked with the crew; the same photo was uploaded twice by mistake.',
        outcome: 'MATCHED',
      }).then((r) => r.json())).data
      assert.equal(reviewed.outcome, 'SUSPICIOUS', 'the system’s observation stands')
    })
  })

  it('A SECOND REVIEW IS REFUSED', async () => {
    const one = account('officer', WATER)
    const two = account('officer', WATER)
    const id = grievanceFor(WATER)
    plausiblePair(id, one.user.id)

    await withServer(async (base) => {
      const finding = (await post(base, `/api/my-department/grievances/${id}/verification`, one.token).then((r) => r.json())).data
      await post(base, `/api/my-department/verification/${finding.id}/review`, one.token, { note: 'Looks right.' })
      const second = await post(base, `/api/my-department/verification/${finding.id}/review`, two.token, { note: 'Me too.' })
      assert.equal(second.status, 409)
      assert.equal((await second.json()).code, 'ALREADY_REVIEWED')
    })
  })

  it('SCENARIO 6 — an officer asks for more evidence', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER)
    addEvidence(id, officer.user.id, { evidence_role: 'before' })

    await withServer(async (base) => {
      const refused = await post(base, `/api/my-department/grievances/${id}/verification/request-evidence`, officer.token, {})
      assert.equal(refused.status, 400)
      assert.equal((await refused.json()).code, 'REQUEST_REASON_REQUIRED')

      const ok = await post(base, `/api/my-department/grievances/${id}/verification/request-evidence`, officer.token, {
        note: 'Please add an after photograph showing the repaired section.',
      })
      assert.equal(ok.status, 201)
      // It is recorded on the case, and the case is NOT closed by it.
      const timeline = getGrievance(id).timeline
      assert.ok(timeline.some((e) => e.action === 'More evidence requested'))
      assert.equal(getGrievance(id).status, 'open')
    })
  })
})

// ===========================================================================
// 5. Authorization
// ===========================================================================

describe('extension 04: who may do what', () => {
  it('ANOTHER DEPARTMENT IS REFUSED', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    plausiblePair(id, water.user.id)

    await withServer(async (base) => {
      assert.equal((await get(base, `/api/my-department/grievances/${id}/verification`, roads.token)).status, 403)
      assert.equal((await post(base, `/api/my-department/grievances/${id}/verification`, roads.token)).status, 403)
      assert.equal(
        (await post(base, `/api/my-department/grievances/${id}/verification/request-evidence`, roads.token, { note: 'x' })).status,
        403,
      )
    })
  })

  it('a review on another department’s finding is refused', async () => {
    const water = account('officer', WATER)
    const roads = account('officer', ROADS)
    const id = grievanceFor(WATER)
    plausiblePair(id, water.user.id)
    await withServer(async (base) => {
      const finding = (await post(base, `/api/my-department/grievances/${id}/verification`, water.token).then((r) => r.json())).data
      const response = await post(base, `/api/my-department/verification/${finding.id}/review`, roads.token, { note: 'x' })
      assert.equal(response.status, 403)
    })
  })

  it('A CITIZEN AND AN ADMIN CANNOT REACH THESE ROUTES', async () => {
    const water = account('officer', WATER)
    const citizen = account('citizen')
    const admin = account('admin')
    const id = grievanceFor(WATER)
    plausiblePair(id, water.user.id)

    await withServer(async (base) => {
      for (const who of [citizen, admin]) {
        assert.equal((await get(base, `/api/my-department/grievances/${id}/verification`, who.token)).status, 403)
        assert.equal((await post(base, `/api/my-department/grievances/${id}/verification`, who.token)).status, 403)
      }
    })
  })

  it('an officer with no department is refused', async () => {
    const orphan = account('officer', null)
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      const response = await get(base, `/api/my-department/grievances/${id}/verification`, orphan.token)
      assert.equal(response.status, 403)
      assert.match((await response.json()).error, /not assigned to a department/i)
    })
  })

  it('every route requires authentication', async () => {
    const id = grievanceFor(WATER)
    await withServer(async (base) => {
      assert.equal((await fetch(`${base}/api/my-department/grievances/${id}/verification`)).status, 401)
    })
  })

  it('an unknown complaint is 404 and an unknown finding is 404', async () => {
    const officer = account('officer', WATER)
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/my-department/grievances/GRV-nope/verification', officer.token)).status, 404)
      assert.equal((await post(base, '/api/my-department/verification/VER-nope/review', officer.token, { note: 'x' })).status, 404)
    })
  })
})

// ===========================================================================
// 6. THE PROTECTED-CATEGORY GATE
//
// These routes shipped without it. The evidence LIST route in myDepartment.js
// withholds for a sensitive or identity-hiding category, for a case nobody
// assessed, and for a server whose official master is not loaded - and this
// router answered anyway, returning capture times, whether a location was
// recorded, the GPS source, file sizes, roles and a full comparison for
// exactly those cases.
//
// IT IS THE SAME FUNCTION NOW, policy/evidenceRelease.js, imported by both.
// ===========================================================================

describe('evidence that may not be released', () => {
  const withEvidence = (id, uploaderId) => plausiblePair(id, uploaderId)

  for (const [label, categoryId, code] of [
    ['a sensitive category', SENSITIVE, 'RESTRICTED_CATEGORY'],
    ['an identity-hiding category', IDENTITY_HIDDEN, 'RESTRICTED_CATEGORY'],
    ['a category the master does not carry', UNKNOWN_TO_MASTER, 'UNASSESSED'],
    ['a case that was never assessed', null, 'UNASSESSED'],
  ]) {
    describe(label, () => {
      it('THE PREVIEW IS REFUSED, with the policy’s own reason', async () => {
        const officer = account('officer', WATER)
        const id = grievanceFor(WATER, categoryId)
        withEvidence(id, officer.user.id)
        await withServer(async (base) => {
          const response = await get(
            base,
            `/api/my-department/grievances/${id}/verification`,
            officer.token,
          )
          assert.equal(response.status, 403)
          assert.equal((await response.json()).code, code)
        })
      })

      it('NO EVIDENCE METADATA LEAKS IN THE REFUSAL', async () => {
        const officer = account('officer', WATER)
        const id = grievanceFor(WATER, categoryId)
        withEvidence(id, officer.user.id)
        await withServer(async (base) => {
          const body = await get(
            base,
            `/api/my-department/grievances/${id}/verification`,
            officer.token,
          ).then((r) => r.text())
          for (const forbidden of [
            'capturedAt',
            'hasLocation',
            'gpsSource',
            'byteSize',
            'outcome',
            'MATCHED',
            'reasons',
            'beforeId',
            'afterId',
            '2026-12-01T10:00:00',
          ]) {
            assert.equal(body.includes(forbidden), false, `must not expose ${forbidden}`)
          }
        })
      })

      it('RECORDING A FINDING IS REFUSED', async () => {
        const officer = account('officer', WATER)
        const id = grievanceFor(WATER, categoryId)
        withEvidence(id, officer.user.id)
        await withServer(async (base) => {
          const response = await post(
            base,
            `/api/my-department/grievances/${id}/verification`,
            officer.token,
          )
          assert.equal(response.status, 403)
          assert.equal((await response.json()).code, code)
        })
      })

      it('ASKING FOR MORE EVIDENCE IS REFUSED', async () => {
        const officer = account('officer', WATER)
        const id = grievanceFor(WATER, categoryId)
        await withServer(async (base) => {
          const response = await post(
            base,
            `/api/my-department/grievances/${id}/verification/request-evidence`,
            officer.token,
            { note: 'Please send a clearer photograph.' },
          )
          assert.equal(response.status, 403)
        })
      })
    })
  }

  it('A CASE THAT BECOMES PROTECTED LOCKS THE REVIEW ROUTE TOO', async () => {
    // The review route resolves a complaint through a FINDING id rather than
    // through departmentGrievance(), so it carries the gate separately. A
    // category correction after a finding was recorded is an ordinary thing,
    // and the review surface has to follow the case as it is now.
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER, ORDINARY)
    plausiblePair(id, officer.user.id)

    await withServer(async (base) => {
      const finding = (
        await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data
      assert.ok(finding.id, 'precondition: a finding was recorded while releasable')

      updateGrievance(id, { categoryId: SENSITIVE })

      const response = await post(
        base,
        `/api/my-department/verification/${finding.id}/review`,
        officer.token,
        { note: 'Attended site.' },
      )
      assert.equal(response.status, 403)
      assert.equal((await response.json()).code, 'RESTRICTED_CATEGORY')
    })
  })

  it('WHEN THE OFFICIAL MASTER IS NOT LOADED, EVERYTHING IS WITHHELD', async () => {
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER, ORDINARY)
    plausiblePair(id, officer.user.id)
    resetLookups()
    try {
      await withServer(async (base) => {
        const response = await get(
          base,
          `/api/my-department/grievances/${id}/verification`,
          officer.token,
        )
        assert.equal(response.status, 403)
        assert.equal((await response.json()).code, 'DATA_UNAVAILABLE')
      })
    } finally {
      setLookups(LOOKUPS)
    }
  })

  it('AND AN ORDINARY, ASSESSED CASE IS COMPLETELY UNAFFECTED', async () => {
    // The gate must not be a blanket refusal. Normal authorized access, all
    // the way through to a recorded human review.
    const officer = account('officer', WATER)
    const id = grievanceFor(WATER, ORDINARY)
    plausiblePair(id, officer.user.id)

    await withServer(async (base) => {
      const preview = (
        await get(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data
      assert.equal(preview.preview.outcome, 'MATCHED')
      assert.equal(preview.evidence.length, 2)

      const finding = (
        await post(base, `/api/my-department/grievances/${id}/verification`, officer.token).then((r) =>
          r.json(),
        )
      ).data
      assert.equal(finding.outcome, 'MATCHED')

      const reviewed = await post(
        base,
        `/api/my-department/verification/${finding.id}/review`,
        officer.token,
        { note: 'Attended site; the pipe is sealed.' },
      )
      assert.equal(reviewed.status, 200)
      assert.equal((await reviewed.json()).data.reviewedBy, officer.user.id)

      const asked = await post(
        base,
        `/api/my-department/grievances/${id}/verification/request-evidence`,
        officer.token,
        { note: 'One more photograph of the joint, please.' },
      )
      assert.equal(asked.status, 201)
    })
  })

  it('THE GATE IS NOT A SECOND IMPLEMENTATION - both routers import one function', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const verification = fs.readFileSync(path.join(root, 'routes', 'verification.js'), 'utf8')
    const department = fs.readFileSync(path.join(root, 'routes', 'myDepartment.js'), 'utf8')
    for (const [name, source] of [['verification.js', verification], ['myDepartment.js', department]]) {
      assert.match(source, /from '\.\.\/policy\/evidenceRelease\.js'/, `${name} imports the gate`)
      assert.ok(
        !/function evidenceRelease\s*\(/.test(source),
        `${name} must not define its own copy`,
      )
    }
  })
})
