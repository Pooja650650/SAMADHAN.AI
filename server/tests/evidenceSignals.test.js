import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  LOCATION_CONFLICT_METRES,
  LOW_DETAIL_BYTES,
  OUTCOMES,
  REASONS,
  assessEvidence,
  describeOutcome,
  describeReason,
  distanceMetres,
} from '../src/policy/evidenceSignals.js'
import { VERIFICATION_OUTCOME_VALUES } from '../src/data/verificationStore.js'

// ---------------------------------------------------------------------------
// FIELD VERIFICATION SIGNALS (extension 04) - the comparison, in isolation.
//
// THE SIX DEMO SCENARIOS FROM THE BRIEF:
//
//   1. valid before/after with consistent signals     -> MATCHED
//   2. the exact same image reused                    -> SUSPICIOUS
//   3. conflicting location metadata                  -> SUSPICIOUS
//   4. no EXIF metadata at all                        -> UNCERTAIN
//   5. unclear image / missing after photo            -> UNCERTAIN
//   6. officer asks for more evidence                 -> a route, tested there
//
// THE CEILING IS TESTED AS HARD AS THE DETECTION:
//
//   * MATCHED never means "the repair happened", and the sentence says so.
//   * SUSPICIOUS never means "someone cheated", and the sentence says so.
//   * MISSING METADATA IS NEVER SUSPICIOUS - most phones strip it.
//   * EVERY outcome still requires a human.
//
// Pure: no database, no clock, no filesystem.
// ---------------------------------------------------------------------------

const COMPLAINT_AT = '2026-12-01T09:00:00.000Z'

/** A plausible before photo, 2 MB, timed and located. */
const before = (over = {}) => ({
  id: 'EVD-before',
  sha256: 'a'.repeat(64),
  role: 'before',
  byteSize: 2_000_000,
  mimeType: 'image/jpeg',
  capturedAt: '2026-12-01T10:00:00.000Z',
  gpsLatitude: 19.1383,
  gpsLongitude: 77.321,
  gpsAccuracyM: 12,
  status: 'stored',
  createdAt: '2026-12-01T10:05:00.000Z',
  ...over,
})

/** The matching after photo, same place, two days later. */
const after = (over = {}) => ({
  id: 'EVD-after',
  sha256: 'b'.repeat(64),
  role: 'after',
  byteSize: 2_100_000,
  mimeType: 'image/jpeg',
  capturedAt: '2026-12-03T14:00:00.000Z',
  gpsLatitude: 19.1384,
  gpsLongitude: 77.3211,
  gpsAccuracyM: 10,
  status: 'stored',
  createdAt: '2026-12-03T14:05:00.000Z',
  ...over,
})

const codes = (result) => result.reasons.map((r) => r.code)

// ===========================================================================
// 1. The vocabulary ceiling
// ===========================================================================

describe('the outcome vocabulary cannot claim proof', () => {
  it('is exactly MATCHED, SUSPICIOUS, UNCERTAIN', () => {
    assert.deepEqual(Object.values(OUTCOMES).sort(), ['MATCHED', 'SUSPICIOUS', 'UNCERTAIN'])
  })

  it('AGREES WITH THE DATABASE CHECK CONSTRAINT', () => {
    assert.deepEqual([...VERIFICATION_OUTCOME_VALUES].sort(), Object.values(OUTCOMES).sort())
  })

  it('contains no VERIFIED, PROVEN or CONFIRMED', () => {
    for (const forbidden of ['VERIFIED', 'PROVEN', 'CONFIRMED', 'GENUINE', 'AUTHENTIC']) {
      assert.ok(!Object.values(OUTCOMES).includes(forbidden), forbidden)
    }
  })

  it('MATCHED SAYS IT IS NOT PROOF, in the sentence an officer reads', () => {
    const text = describeOutcome(OUTCOMES.MATCHED)
    assert.match(text, /not proof/i)
    assert.match(text, /a person still decides/i)
  })

  it('SUSPICIOUS SAYS IT IS NOT AN ACCUSATION', () => {
    assert.match(describeOutcome(OUTCOMES.SUSPICIOUS), /does not mean anyone acted dishonestly/i)
  })

  it('UNCERTAIN points at asking for more, not at blame', () => {
    assert.match(describeOutcome(OUTCOMES.UNCERTAIN), /asking for more evidence/i)
  })
})

// ===========================================================================
// 2. Scenario 1 — a plausible repair
// ===========================================================================

describe('scenario 1: valid before/after with consistent signals', () => {
  const result = assessEvidence({
    before: before(),
    after: after(),
    complaintCreatedAt: COMPLAINT_AT,
    allEvidence: [before(), after()],
  })

  it('is MATCHED', () => {
    assert.equal(result.outcome, OUTCOMES.MATCHED)
  })

  it('names the signals it rests on', () => {
    assert.ok(codes(result).includes(REASONS.DISTINCT_IMAGES))
    assert.ok(codes(result).includes(REASONS.TIMELINE_CONSISTENT))
    assert.ok(codes(result).includes(REASONS.LOCATION_CONSISTENT))
    assert.ok(codes(result).includes(REASONS.BEFORE_AND_AFTER_PRESENT))
  })

  it('STILL REQUIRES A HUMAN - an AI assessment cannot prove a repair', () => {
    assert.equal(result.reviewerRequired, true)
  })

  it('every reason carries a readable sentence', () => {
    for (const reason of result.reasons) {
      assert.equal(typeof reason.message, 'string')
      assert.ok(reason.message.length > 10, reason.code)
      assert.ok(['CONSISTENT', 'CONFLICTING', 'INSUFFICIENT'].includes(reason.severity))
    }
  })
})

// ===========================================================================
// 3. Scenario 2 — the reused photograph
// ===========================================================================

describe('scenario 2: the exact same image submitted twice', () => {
  const same = 'c'.repeat(64)
  const result = assessEvidence({
    before: before({ sha256: same }),
    after: after({ sha256: same }),
    complaintCreatedAt: COMPLAINT_AT,
    allEvidence: [before({ sha256: same }), after({ sha256: same })],
  })

  it('IS SUSPICIOUS', () => {
    assert.equal(result.outcome, OUTCOMES.SUSPICIOUS)
  })

  it('says the after photo is the before photo', () => {
    assert.ok(codes(result).includes(REASONS.IDENTICAL_TO_BEFORE))
    assert.match(describeReason(REASONS.IDENTICAL_TO_BEFORE), /byte-for-byte/)
  })

  it('a duplicate within the same complaint is also caught', () => {
    assert.ok(codes(result).includes(REASONS.DUPLICATE_WITHIN_GRIEVANCE))
  })

  it('CROSS-GRIEVANCE REUSE IS SUSPICIOUS', () => {
    const reused = assessEvidence({
      before: before(),
      after: after(),
      complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [before(), after()],
      reusedHashes: [{ sha256: 'b'.repeat(64), grievanceIds: ['GRV-2026-999'] }],
    })
    assert.equal(reused.outcome, OUTCOMES.SUSPICIOUS)
    assert.ok(codes(reused).includes(REASONS.REUSED_ACROSS_GRIEVANCES))
  })

  it('an empty reuse list changes nothing', () => {
    const clean = assessEvidence({
      before: before(), after: after(), complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [before(), after()], reusedHashes: [],
    })
    assert.equal(clean.outcome, OUTCOMES.MATCHED)
  })

  it('ONE CONFLICT IS NOT CANCELLED OUT by tidy timestamps', () => {
    // The timeline and the location both line up; the reuse still decides.
    const result2 = assessEvidence({
      before: before(), after: after(), complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [before(), after()],
      reusedHashes: [{ sha256: 'b'.repeat(64), grievanceIds: ['GRV-X'] }],
    })
    assert.equal(result2.outcome, OUTCOMES.SUSPICIOUS)
    assert.ok(codes(result2).includes(REASONS.TIMELINE_CONSISTENT), 'the good signal is still reported')
  })
})

// ===========================================================================
// 4. Scenario 3 — conflicting location
// ===========================================================================

describe('scenario 3: the photographs are from different places', () => {
  it('IS SUSPICIOUS when the gap is far beyond the fix accuracy', () => {
    const result = assessEvidence({
      before: before(),
      // ~1.1 km away
      after: after({ gpsLatitude: 19.1483, gpsLongitude: 77.321 }),
      complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [],
    })
    assert.equal(result.outcome, OUTCOMES.SUSPICIOUS)
    assert.ok(codes(result).includes(REASONS.LOCATION_CONFLICT))
    assert.ok(result.signals.distanceMetres > LOCATION_CONFLICT_METRES)
  })

  it('A SHORT WALK DOWN THE SAME STREET IS NOT A CONFLICT', () => {
    const result = assessEvidence({
      before: before(),
      after: after({ gpsLatitude: 19.1392, gpsLongitude: 77.3215 }), // ~120 m
      complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [],
    })
    assert.equal(result.outcome, OUTCOMES.MATCHED)
    assert.ok(codes(result).includes(REASONS.LOCATION_CONSISTENT))
  })

  it('A VAGUE FIX CANNOT SUPPORT A CONFLICT - it is UNCERTAIN instead', () => {
    const result = assessEvidence({
      before: before({ gpsAccuracyM: 900 }),
      after: after({ gpsLatitude: 19.1483, gpsAccuracyM: 900 }),
      complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [],
    })
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.ok(codes(result).includes(REASONS.LOCATION_IMPRECISE))
    assert.ok(!codes(result).includes(REASONS.LOCATION_CONFLICT), 'no accusation from a vague fix')
  })

  it('the distance helper is sane', () => {
    assert.equal(Math.round(distanceMetres({ lat: 0, lon: 0 }, { lat: 0, lon: 0 })), 0)
    const km = distanceMetres({ lat: 19.1383, lon: 77.321 }, { lat: 19.1483, lon: 77.321 })
    assert.ok(km > 1000 && km < 1200, `expected ~1.1 km, got ${km}`)
    assert.equal(distanceMetres(null, { lat: 1, lon: 1 }), null)
  })
})

// ===========================================================================
// 5. Scenarios 4 and 5 — missing and unclear
// ===========================================================================

describe('scenario 4: no metadata at all', () => {
  const result = assessEvidence({
    before: before({ capturedAt: null, gpsLatitude: null, gpsLongitude: null }),
    after: after({ capturedAt: null, gpsLatitude: null, gpsLongitude: null }),
    complaintCreatedAt: COMPLAINT_AT,
    allEvidence: [],
  })

  it('IS UNCERTAIN, NOT SUSPICIOUS — most phones strip this', () => {
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.equal(result.signals.conflicting.length, 0, 'missing data accuses nobody')
  })

  it('says what is missing', () => {
    assert.ok(codes(result).includes(REASONS.NO_CAPTURE_TIME))
    assert.ok(codes(result).includes(REASONS.NO_LOCATION))
  })

  it('still reports what IS known', () => {
    assert.ok(codes(result).includes(REASONS.DISTINCT_IMAGES))
  })
})

describe('scenario 5: a missing or unclear photograph', () => {
  it('a missing after photo is UNCERTAIN', () => {
    const result = assessEvidence({ before: before(), after: null, complaintCreatedAt: COMPLAINT_AT })
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.ok(codes(result).includes(REASONS.MISSING_AFTER))
  })

  it('a missing before photo is UNCERTAIN', () => {
    const result = assessEvidence({ before: null, after: after(), complaintCreatedAt: COMPLAINT_AT })
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.ok(codes(result).includes(REASONS.MISSING_BEFORE))
  })

  it('no evidence at all is UNCERTAIN, never MATCHED', () => {
    const result = assessEvidence({})
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
  })

  it('A THUMBNAIL-SIZED IMAGE IS UNCERTAIN, not an accusation', () => {
    const result = assessEvidence({
      before: before(),
      after: after({ byteSize: LOW_DETAIL_BYTES - 1 }),
      complaintCreatedAt: COMPLAINT_AT,
    })
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.ok(codes(result).includes(REASONS.LOW_DETAIL_IMAGE))
    assert.equal(result.signals.conflicting.length, 0)
  })

  it('withdrawn evidence is noted and not counted', () => {
    const result = assessEvidence({
      before: before(), after: after(), complaintCreatedAt: COMPLAINT_AT,
      allEvidence: [before(), after(), { sha256: 'z'.repeat(64), status: 'withdrawn' }],
    })
    assert.ok(codes(result).includes(REASONS.EVIDENCE_WITHDRAWN))
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
  })
})

// ===========================================================================
// 6. Time ordering
// ===========================================================================

describe('time ordering', () => {
  it('an after photo taken BEFORE the complaint is SUSPICIOUS', () => {
    const result = assessEvidence({
      before: before(),
      after: after({ capturedAt: '2026-11-01T10:00:00.000Z' }),
      complaintCreatedAt: COMPLAINT_AT,
    })
    assert.equal(result.outcome, OUTCOMES.SUSPICIOUS)
    assert.ok(codes(result).includes(REASONS.CAPTURED_BEFORE_COMPLAINT))
  })

  it('an after photo older than the before photo is SUSPICIOUS', () => {
    const result = assessEvidence({
      before: before({ capturedAt: '2026-12-05T10:00:00.000Z' }),
      after: after({ capturedAt: '2026-12-04T10:00:00.000Z' }),
      complaintCreatedAt: COMPLAINT_AT,
    })
    assert.equal(result.outcome, OUTCOMES.SUSPICIOUS)
    assert.ok(codes(result).includes(REASONS.AFTER_OLDER_THAN_BEFORE))
  })

  it('an unparseable timestamp counts as missing, not as a conflict', () => {
    const result = assessEvidence({
      before: before({ capturedAt: 'not a date' }),
      after: after(),
      complaintCreatedAt: COMPLAINT_AT,
    })
    assert.equal(result.outcome, OUTCOMES.UNCERTAIN)
    assert.ok(codes(result).includes(REASONS.NO_CAPTURE_TIME))
    assert.equal(result.signals.conflicting.length, 0)
  })
})

// ===========================================================================
// 7. The shape of the finding
// ===========================================================================

describe('every finding is explainable', () => {
  const result = assessEvidence({
    before: before(), after: after(), complaintCreatedAt: COMPLAINT_AT, allEvidence: [before(), after()],
  })

  it('carries signals grouped by what they mean', () => {
    assert.ok(Array.isArray(result.signals.consistent))
    assert.ok(Array.isArray(result.signals.conflicting))
    assert.ok(Array.isArray(result.signals.insufficient))
  })

  it('reports what was and was not known', () => {
    assert.equal(result.signals.hasBefore, true)
    assert.equal(result.signals.hasAfter, true)
    assert.equal(result.signals.captureTimesKnown, true)
    assert.equal(result.signals.locationsKnown, true)
    assert.equal(typeof result.signals.distanceMetres, 'number')
  })

  it('CARRIES NO IMAGE BYTES, STORAGE KEY OR UPLOADER', () => {
    const serialised = JSON.stringify(result)
    for (const forbidden of ['storage_key', 'storageKey', 'uploader', 'EVD-before']) {
      assert.ok(!serialised.includes(forbidden), `must not contain ${forbidden}`)
    }
  })

  it('EVERY outcome requires a human reviewer', () => {
    for (const input of [
      { before: before(), after: after(), complaintCreatedAt: COMPLAINT_AT },
      { before: before({ sha256: 'q'.repeat(64) }), after: after({ sha256: 'q'.repeat(64) }) },
      {},
    ]) {
      assert.equal(assessEvidence(input).reviewerRequired, true)
    }
  })

  it('an unknown reason code degrades to itself rather than throwing', () => {
    assert.equal(describeReason('NOT_A_REAL_CODE'), 'NOT_A_REAL_CODE')
    assert.match(describeOutcome('NONSENSE'), /No assessment/)
  })
})
