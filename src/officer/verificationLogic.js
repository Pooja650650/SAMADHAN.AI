// ---------------------------------------------------------------------------
// WHAT THE VERIFICATION PANEL IS ALLOWED TO SAY (extension 04).
//
// PURE. No React, no fetch, no clock. Everything here is a function of what the
// server sent, which is what makes the wording testable without a browser.
//
// THE ONE RULE THIS FILE EXISTS TO HOLD. The server answers MATCHED,
// SUSPICIOUS or UNCERTAIN - never VERIFIED, PROVEN or GENUINE - and the screen
// must not quietly upgrade that. It is very easy for a green tick and the word
// "verified" to appear next to a finding that means "the metadata does not
// contradict itself", and for an officer, a citizen or an auditor to read it as
// "this repair was confirmed by the system". Nothing here has looked at a
// photograph. Nothing here can confirm a repair.
//
// SO: three outcomes, three honest sentences, and a human review control that
// is present for ALL THREE - including MATCHED, because a tidy comparison is
// not proof and the officer who signs it off is the one taking responsibility.
// ---------------------------------------------------------------------------

/** Exactly the server's vocabulary. Adding a fourth value here would be a lie. */
export const OUTCOMES = Object.freeze({
  MATCHED: 'MATCHED',
  SUSPICIOUS: 'SUSPICIOUS',
  UNCERTAIN: 'UNCERTAIN',
})

/**
 * How each outcome is presented.
 *
 * `tone` drives colour only. It is deliberately NOT 'success' for MATCHED and
 * NOT 'danger' for SUSPICIOUS: the first would read as a pass mark and the
 * second as an accusation, and the screen is entitled to neither.
 */
const PRESENTATION = Object.freeze({
  [OUTCOMES.MATCHED]: {
    label: 'Signals consistent',
    tone: 'neutral',
    headline: 'The evidence on this case does not contradict itself.',
    caution: 'This is not proof that the repair happened. A person still decides.',
  },
  [OUTCOMES.SUSPICIOUS]: {
    label: 'Signals conflict',
    tone: 'warning',
    headline: 'Something in the evidence does not line up.',
    caution:
      'This does not mean anyone acted dishonestly. There are ordinary explanations for every signal below - please check before drawing a conclusion.',
  },
  [OUTCOMES.UNCERTAIN]: {
    label: 'Not enough to compare',
    tone: 'muted',
    headline: 'There is not enough here to compare.',
    caution:
      'Missing information is not a sign of anything. Most phones remove photo metadata. Asking for more evidence is usually the right next step.',
  },
})

/** The presentation for an outcome, with a safe answer for an unknown one. */
export function outcomePresentation(outcome) {
  return (
    PRESENTATION[outcome] ?? {
      label: 'No assessment',
      tone: 'muted',
      headline: 'No assessment has been made.',
      caution: 'Nothing has been compared on this case yet.',
    }
  )
}

/** The three buckets the server groups its reasons into, in reading order. */
export const SEVERITY_ORDER = Object.freeze(['CONFLICTING', 'INSUFFICIENT', 'CONSISTENT'])

const SEVERITY_HEADING = Object.freeze({
  CONFLICTING: 'What does not line up',
  INSUFFICIENT: 'What could not be checked',
  CONSISTENT: 'What does line up',
})

export const severityHeading = (severity) => SEVERITY_HEADING[severity] ?? 'Other observations'

/**
 * Group the server's reasons for display, conflicts first.
 *
 * CONFLICTS FIRST AND CONSISTENT LAST, on purpose. An officer skimming a panel
 * reads the top; the thing that needs their attention belongs there. Empty
 * groups are dropped rather than rendered as reassuring blanks.
 */
export function groupReasons(reasons) {
  const list = Array.isArray(reasons) ? reasons : []
  return SEVERITY_ORDER.map((severity) => ({
    severity,
    heading: severityHeading(severity),
    reasons: list.filter((reason) => reason?.severity === severity),
  })).filter((group) => group.reasons.length > 0)
}

/**
 * Should the "a person must still look at this" line be shown?
 *
 * TRUE FOR EVERY OUTCOME THE SERVER HAS NOT RECORDED A REVIEW FOR, INCLUDING
 * MATCHED. The server sets `reviewerRequired` and this follows it rather than
 * second-guessing; the `?? true` is the fail-closed default for a payload that
 * somehow lacks the field.
 */
export const needsReview = (finding) =>
  finding ? (finding.reviewerRequired ?? true) && !finding.reviewedBy : false

/** Has a person already recorded a decision on this finding? */
export const isReviewed = (finding) => Boolean(finding?.reviewedBy)

/**
 * What a photograph's role should be called on screen.
 *
 * NULL IS NOT AN ERROR AND IS NOT CALLED ONE. Every photograph attached before
 * roles existed has none, and a citizen attaching a picture to their complaint
 * is never required to classify it.
 */
export function roleLabel(role) {
  if (role === 'before') return 'Before'
  if (role === 'after') return 'After'
  if (role === 'complaint') return 'Complaint photo'
  return 'Unlabelled'
}

/**
 * The one-line description of what IS and IS NOT known about a photograph.
 *
 * It reports AVAILABILITY, never a coordinate: the server sends `hasLocation`
 * rather than a latitude for exactly this reason, and repeating a position on
 * screen would put a citizen's doorstep in a department's screenshot.
 */
export function metadataSummary(item) {
  if (!item) return 'Nothing is known about this photograph.'
  const known = []
  const missing = []
  ;(item.capturedAt ? known : missing).push('capture time')
  ;(item.hasLocation ? known : missing).push('location')
  if (known.length === 0) return 'No capture time or location was recorded.'
  if (missing.length === 0) return 'Capture time and location were recorded.'
  return `${known.join(' and ')} recorded; no ${missing.join(' or ')}.`
}

/**
 * The reuse warning, or null.
 *
 * COUNT ONLY. The server deliberately does not send the other complaints'
 * identifiers, so this cannot name them even by accident - an officer learns
 * THAT a photograph appears elsewhere without being handed a case they have no
 * business reading.
 */
export function reuseWarning(reuse) {
  const entries = Array.isArray(reuse) ? reuse : []
  const total = entries.reduce((sum, entry) => sum + (entry?.otherGrievanceCount ?? 0), 0)
  if (total === 0) return null
  return {
    count: total,
    text:
      total === 1
        ? 'A photograph on this case is byte-for-byte identical to one on another complaint.'
        : `Photographs on this case are byte-for-byte identical to ones on ${total} other complaints.`,
    caution:
      'The same photograph can legitimately appear twice - a resident reporting one problem on two streets, or a duplicate complaint. This is a reason to look, not a conclusion.',
  }
}

/** Which photographs the comparison actually used. */
export function pairSummary(pair, evidence) {
  const list = Array.isArray(evidence) ? evidence : []
  const find = (id) => (id ? (list.find((item) => item.id === id) ?? null) : null)
  return { before: find(pair?.beforeId), after: find(pair?.afterId) }
}

/**
 * What the officer should be nudged to do next, in plain words.
 *
 * NEVER "REJECT", NEVER "CLOSE". This panel has no such power and offering a
 * word for it would misdescribe the screen. Asking for more evidence is the
 * one action it genuinely offers.
 */
export function nextStepText(preview) {
  if (!preview) return 'Run the check to see what the evidence shows.'
  if (preview.outcome === OUTCOMES.UNCERTAIN) {
    return 'Consider asking the citizen for a clearer photograph, or attach the after photograph yourself once the work is done.'
  }
  if (preview.outcome === OUTCOMES.SUSPICIOUS) {
    return 'Read the signals below and check with whoever did the work before deciding anything.'
  }
  return 'Record your own review when you have satisfied yourself the work was done.'
}

/** The sentence a failed request puts on screen. Mirrors officer/taskLogic.js. */
export function refusalText(error) {
  if (error?.message) return error.message
  if (error?.status === 403) return 'That case is not in your department.'
  if (error?.status === 404) return 'That case could not be found.'
  return 'That could not be completed. Please try again.'
}

/** A refusal the screen should recover from by re-reading the server. */
export const shouldReload = (error) => error?.status === 409 || error?.status === 403

/** The roles an officer may attach. 'complaint' is the citizen's, not theirs. */
export const OFFICER_UPLOAD_ROLES = Object.freeze([
  { value: 'after', label: 'After - the work is done' },
  { value: 'before', label: 'Before - the state I found' },
])
