// ---------------------------------------------------------------------------
// WHAT THE EVIDENCE APPEARS TO SHOW (HackFusion extension 04).
//
// "When an officer reports a repair, compare the original complaint, the
//  before and after photos and any available location or time information.
//  Explain what appears to have changed... Check for a reused photograph, a
//  cropped copy or a different location. A missing timestamp or an unclear
//  image is a reason to ask for more evidence. It does not prove that someone
//  cheated... An AI assessment alone cannot prove that a repair happened."
//
// THE CEILING ON WHAT THIS MAY CONCLUDE IS THE WHOLE DESIGN.
//
//   MATCHED    the signals that exist line up. NOT "the repair happened".
//   SUSPICIOUS a concrete signal CONFLICTS - the same bytes twice, a location
//              far from the complaint. NOT "someone cheated".
//   UNCERTAIN  there is not enough to say. The ordinary outcome for a
//              photograph with no timestamp, and never an accusation.
//
// There is deliberately no fourth value meaning "verified". data/
// verificationStore.js refuses to store one, and tests assert the vocabulary.
//
// WHAT IS DELIBERATELY NOT ATTEMPTED. No perceptual hashing, no image
// similarity, no object recognition, no EXIF parsing beyond what the upload
// path already recorded. Those would produce confident-sounding numbers this
// system cannot justify. Everything below is a comparison of values the
// database already holds, and every outcome names the signals it rests on.
//
// MISSING DATA IS NOT EVIDENCE OF ANYTHING. Most phones strip location from
// shared images; a council worker's handset may have location off entirely.
// An absent GPS fix therefore contributes UNCERTAIN, never SUSPICIOUS.
//
// PURE. No database, no clock, no filesystem. It is handed rows and returns a
// finding, which is what makes every scenario below testable exactly.
// ---------------------------------------------------------------------------

/** The outcomes. Mirrors VERIFICATION_OUTCOME_VALUES in data/verificationStore.js. */
export const OUTCOMES = Object.freeze({
  MATCHED: 'MATCHED',
  SUSPICIOUS: 'SUSPICIOUS',
  UNCERTAIN: 'UNCERTAIN',
})

/**
 * Reason codes. Stable identifiers; the sentence travels separately.
 *
 * Grouped by what they do to the outcome, because that relationship is the
 * part a reader most needs to trust.
 */
export const REASONS = Object.freeze({
  // --- conflicting: these make a finding SUSPICIOUS -----------------------
  /** The after photo is byte-identical to the before photo. */
  IDENTICAL_TO_BEFORE: 'IDENTICAL_TO_BEFORE',
  /** The same bytes are already attached to a different grievance. */
  REUSED_ACROSS_GRIEVANCES: 'REUSED_ACROSS_GRIEVANCES',
  /** The same bytes appear twice on this grievance. */
  DUPLICATE_WITHIN_GRIEVANCE: 'DUPLICATE_WITHIN_GRIEVANCE',
  /** The after photo was taken before the complaint was filed. */
  CAPTURED_BEFORE_COMPLAINT: 'CAPTURED_BEFORE_COMPLAINT',
  /** The after photo is older than the before photo. */
  AFTER_OLDER_THAN_BEFORE: 'AFTER_OLDER_THAN_BEFORE',
  /** Before and after were taken far enough apart to be different places. */
  LOCATION_CONFLICT: 'LOCATION_CONFLICT',

  // --- consistent: these support MATCHED ----------------------------------
  /** Distinct bytes for before and after. */
  DISTINCT_IMAGES: 'DISTINCT_IMAGES',
  /** The after photo was taken after the complaint, in order. */
  TIMELINE_CONSISTENT: 'TIMELINE_CONSISTENT',
  /** Both photos carry a location and they agree. */
  LOCATION_CONSISTENT: 'LOCATION_CONSISTENT',
  /** Both a before and an after photo are present. */
  BEFORE_AND_AFTER_PRESENT: 'BEFORE_AND_AFTER_PRESENT',

  // --- insufficient: these make a finding UNCERTAIN -----------------------
  /** No photo marked `after`. */
  MISSING_AFTER: 'MISSING_AFTER',
  /** No photo marked `before`. */
  MISSING_BEFORE: 'MISSING_BEFORE',
  /** One or both photos carry no capture time. */
  NO_CAPTURE_TIME: 'NO_CAPTURE_TIME',
  /** One or both photos carry no location. */
  NO_LOCATION: 'NO_LOCATION',
  /** A location exists but is too imprecise to compare. */
  LOCATION_IMPRECISE: 'LOCATION_IMPRECISE',
  /** The file is small enough that it may be a thumbnail or unclear. */
  LOW_DETAIL_IMAGE: 'LOW_DETAIL_IMAGE',
  /** Evidence was withdrawn and is not being counted. */
  EVIDENCE_WITHDRAWN: 'EVIDENCE_WITHDRAWN',
})

/** Human sentences. The officer reads these, never the codes. */
const SENTENCES = Object.freeze({
  [REASONS.IDENTICAL_TO_BEFORE]:
    'The after photograph is byte-for-byte the same file as the before photograph.',
  [REASONS.REUSED_ACROSS_GRIEVANCES]:
    'This exact file is already attached to a different complaint.',
  [REASONS.DUPLICATE_WITHIN_GRIEVANCE]:
    'This exact file appears more than once on this complaint.',
  [REASONS.CAPTURED_BEFORE_COMPLAINT]:
    'The after photograph was taken before the complaint was filed.',
  [REASONS.AFTER_OLDER_THAN_BEFORE]:
    'The after photograph is older than the before photograph.',
  [REASONS.LOCATION_CONFLICT]:
    'The two photographs record locations far enough apart to be different places.',
  [REASONS.DISTINCT_IMAGES]: 'The before and after photographs are different files.',
  [REASONS.TIMELINE_CONSISTENT]:
    'The capture times run in the expected order: complaint, then before, then after.',
  [REASONS.LOCATION_CONSISTENT]: 'Both photographs record locations close to each other.',
  [REASONS.BEFORE_AND_AFTER_PRESENT]: 'Both a before and an after photograph were supplied.',
  [REASONS.MISSING_AFTER]: 'No photograph is marked as the after image.',
  [REASONS.MISSING_BEFORE]: 'No photograph is marked as the before image.',
  [REASONS.NO_CAPTURE_TIME]:
    'At least one photograph carries no capture time, so the order cannot be checked.',
  [REASONS.NO_LOCATION]:
    'At least one photograph carries no location, so the place cannot be compared.',
  [REASONS.LOCATION_IMPRECISE]:
    'A recorded location is too imprecise to compare meaningfully.',
  [REASONS.LOW_DETAIL_IMAGE]:
    'A photograph is small enough that it may be a thumbnail or hard to read.',
  [REASONS.EVIDENCE_WITHDRAWN]: 'Some evidence on this complaint was withdrawn.',
})

export const describeReason = (code) => SENTENCES[code] ?? code

/**
 * How far apart two locations may be before they are different places.
 *
 * 250 m is chosen to be FORGIVING. A phone fix drifts, a street is long, and
 * a repair crew may photograph from the other end of it. The cost of being
 * wrong in the strict direction - accusing an honest officer - is far higher
 * than the cost of letting a genuine mismatch reach a human as UNCERTAIN.
 */
export const LOCATION_CONFLICT_METRES = 250

/** A fix vaguer than this cannot support a conflict claim either way. */
export const LOCATION_PRECISION_LIMIT_M = 200

/** Below this, a JPEG is likely a thumbnail rather than a usable photograph. */
export const LOW_DETAIL_BYTES = 24 * 1024

/** Metres between two coordinates. Haversine, on a spherical earth. */
export function distanceMetres(a, b) {
  if (!a || !b) return null
  const toRad = (d) => (d * Math.PI) / 180
  const R = 6_371_000
  const dLat = toRad(b.lat - a.lat)
  const dLon = toRad(b.lon - a.lon)
  const lat1 = toRad(a.lat)
  const lat2 = toRad(b.lat)
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

const coordsOf = (row) =>
  typeof row?.gpsLatitude === 'number' && typeof row?.gpsLongitude === 'number'
    ? { lat: row.gpsLatitude, lon: row.gpsLongitude, accuracy: row.gpsAccuracyM ?? null }
    : null

const timeOf = (row) => {
  const value = row?.capturedAt
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Compare the evidence on one grievance and say what it appears to show.
 *
 * @param {object} input
 * @param {object} input.before      the before evidence row, or null
 * @param {object} input.after       the after evidence row, or null
 * @param {string} [input.complaintCreatedAt]  ISO, to order the timeline
 * @param {Array}  [input.reusedHashes]  [{sha256, grievanceIds:[...]}] from an
 *                                       AUTHORISED cross-grievance lookup
 * @param {Array}  [input.allEvidence]   every row on this grievance
 *
 * @returns {{
 *   outcome: string, reviewerRequired: boolean,
 *   reasons: Array<{code, severity, message}>,
 *   signals: {...},
 * }}
 */
export function assessEvidence({
  before = null,
  after = null,
  complaintCreatedAt = null,
  reusedHashes = [],
  allEvidence = [],
} = {}) {
  const conflicting = []
  const consistent = []
  const insufficient = []

  const add = (bucket, code) => {
    if (!bucket.includes(code)) bucket.push(code)
  }

  // --- presence ----------------------------------------------------------
  if (!after) add(insufficient, REASONS.MISSING_AFTER)
  if (!before) add(insufficient, REASONS.MISSING_BEFORE)
  if (before && after) add(consistent, REASONS.BEFORE_AND_AFTER_PRESENT)

  if ((allEvidence ?? []).some((row) => row?.status === 'withdrawn')) {
    add(insufficient, REASONS.EVIDENCE_WITHDRAWN)
  }

  // --- the bytes ---------------------------------------------------------
  //
  // THE ONE CHECK THAT IS GENUINELY CONCLUSIVE about what it measures: two
  // identical SHA-256 digests are the same file. It still says nothing about
  // whether a repair happened - only that the same photograph was submitted
  // twice, which a person must look at.
  if (before && after && before.sha256 && before.sha256 === after.sha256) {
    add(conflicting, REASONS.IDENTICAL_TO_BEFORE)
  } else if (before && after) {
    add(consistent, REASONS.DISTINCT_IMAGES)
  }

  const hashCounts = new Map()
  for (const row of allEvidence ?? []) {
    if (!row?.sha256 || row.status === 'withdrawn') continue
    hashCounts.set(row.sha256, (hashCounts.get(row.sha256) ?? 0) + 1)
  }
  if ([...hashCounts.values()].some((n) => n > 1)) {
    add(conflicting, REASONS.DUPLICATE_WITHIN_GRIEVANCE)
  }

  for (const entry of reusedHashes ?? []) {
    if (!entry?.sha256) continue
    const others = (entry.grievanceIds ?? []).filter(Boolean)
    if (others.length > 0) add(conflicting, REASONS.REUSED_ACROSS_GRIEVANCES)
  }

  // --- time --------------------------------------------------------------
  const beforeAt = timeOf(before)
  const afterAt = timeOf(after)
  const complaintAt = complaintCreatedAt ? Date.parse(complaintCreatedAt) : null

  if ((before && beforeAt === null) || (after && afterAt === null)) {
    // MISSING, NOT SUSPICIOUS. Most phones strip this.
    add(insufficient, REASONS.NO_CAPTURE_TIME)
  }

  if (afterAt !== null && Number.isFinite(complaintAt) && afterAt < complaintAt) {
    add(conflicting, REASONS.CAPTURED_BEFORE_COMPLAINT)
  }
  if (afterAt !== null && beforeAt !== null && afterAt < beforeAt) {
    add(conflicting, REASONS.AFTER_OLDER_THAN_BEFORE)
  }
  if (
    afterAt !== null &&
    beforeAt !== null &&
    afterAt >= beforeAt &&
    (!Number.isFinite(complaintAt) || afterAt >= complaintAt)
  ) {
    add(consistent, REASONS.TIMELINE_CONSISTENT)
  }

  // --- place -------------------------------------------------------------
  const beforeAtCoords = coordsOf(before)
  const afterAtCoords = coordsOf(after)

  if ((before && !beforeAtCoords) || (after && !afterAtCoords)) {
    add(insufficient, REASONS.NO_LOCATION)
  }

  if (beforeAtCoords && afterAtCoords) {
    const worstAccuracy = Math.max(
      beforeAtCoords.accuracy ?? 0,
      afterAtCoords.accuracy ?? 0,
    )
    const metres = distanceMetres(beforeAtCoords, afterAtCoords)
    if (worstAccuracy > LOCATION_PRECISION_LIMIT_M) {
      // A fix this vague cannot support a conflict OR a match.
      add(insufficient, REASONS.LOCATION_IMPRECISE)
    } else if (metres !== null && metres > LOCATION_CONFLICT_METRES + worstAccuracy) {
      add(conflicting, REASONS.LOCATION_CONFLICT)
    } else {
      add(consistent, REASONS.LOCATION_CONSISTENT)
    }
  }

  // --- legibility --------------------------------------------------------
  for (const row of [before, after]) {
    if (row && typeof row.byteSize === 'number' && row.byteSize > 0 && row.byteSize < LOW_DETAIL_BYTES) {
      add(insufficient, REASONS.LOW_DETAIL_IMAGE)
    }
  }

  // --- the verdict -------------------------------------------------------
  //
  // ORDER MATTERS, AND IT FAILS TOWARDS A HUMAN. Any conflicting signal makes
  // the finding SUSPICIOUS even if other things look fine, because one reused
  // photograph is not cancelled out by a tidy timestamp. Otherwise, anything
  // insufficient makes it UNCERTAIN. Only a finding with at least one positive
  // signal and nothing missing or conflicting can be MATCHED.
  let outcome
  if (conflicting.length > 0) outcome = OUTCOMES.SUSPICIOUS
  else if (insufficient.length > 0 || consistent.length === 0) outcome = OUTCOMES.UNCERTAIN
  else outcome = OUTCOMES.MATCHED

  const reasons = [
    ...conflicting.map((code) => ({ code, severity: 'CONFLICTING', message: describeReason(code) })),
    ...insufficient.map((code) => ({ code, severity: 'INSUFFICIENT', message: describeReason(code) })),
    ...consistent.map((code) => ({ code, severity: 'CONSISTENT', message: describeReason(code) })),
  ]

  return {
    outcome,
    // A PERSON DECIDES, ALWAYS. Even MATCHED asks for review, because the
    // brief is explicit that an AI assessment alone cannot prove a repair
    // happened. What changes with the outcome is how urgent that look is,
    // never whether it occurs.
    reviewerRequired: true,
    reasons,
    signals: {
      conflicting: Object.freeze([...conflicting]),
      insufficient: Object.freeze([...insufficient]),
      consistent: Object.freeze([...consistent]),
      hasBefore: Boolean(before),
      hasAfter: Boolean(after),
      captureTimesKnown: beforeAt !== null && afterAt !== null,
      locationsKnown: Boolean(beforeAtCoords && afterAtCoords),
      distanceMetres:
        beforeAtCoords && afterAtCoords ? Math.round(distanceMetres(beforeAtCoords, afterAtCoords)) : null,
    },
  }
}

/**
 * The sentence shown beside the outcome. States the ceiling every time.
 *
 * The qualifier is not decoration: an officer who reads "MATCHED" without it
 * will reasonably hear "verified", and the whole point of this extension is
 * that the system is not entitled to say so.
 */
export function describeOutcome(outcome) {
  switch (outcome) {
    case OUTCOMES.MATCHED:
      return 'The available signals are consistent. This is not proof that the repair was completed — a person still decides.'
    case OUTCOMES.SUSPICIOUS:
      return 'At least one signal conflicts and needs investigation. This does not mean anyone acted dishonestly.'
    case OUTCOMES.UNCERTAIN:
      return 'There is not enough information to compare. Asking for more evidence is the normal next step.'
    default:
      return 'No assessment is available.'
  }
}
