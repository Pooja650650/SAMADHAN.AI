// ---------------------------------------------------------------------------
// SECURITY EVENTS (HackFusion extension 02).
//
// "Keep the genuine complaint, block unauthorized actions and log the reason.
//  Protect identity details in the interface and in public traces."
//
// WHERE THESE ARE STORED, AND WHY NOT A NEW TABLE. `timeline_events` is
// already append-only, already per-grievance, already carries an actor, an
// action, a note and a type, and is already the thing an officer reads when
// they open a case. Adding a parallel `security_events` table would need a
// schema v7 migration and would put the one record an officer most needs to
// see somewhere they do not look. A dedicated table would be the better
// long-term home once these events need querying ACROSS cases; that is
// reported as a proposal rather than built here.
//
// THE PRIVACY PROPERTY IS STRUCTURAL, NOT A PROMISE - AND THE REASON IS
// NARROWER THAN IT FIRST LOOKS, SO IT IS WRITTEN OUT IN FULL HERE.
//
// citizen.js:isPublicTimelineEvent is an ALLOWLIST OF THREE RULES, not one.
// An event reaches a citizen if ANY of these hold:
//
//   1. event.type === 'citizen'
//   2. event.actor === 'Citizen'
//   3. event.actor === 'Officer' AND event.action starts with 'Status changed'
//
// A SECURITY EVENT MATCHES NONE OF THEM, and it takes both of its fields to
// say why:
//
//   its `type` is 'security', so rule 1 fails;
//   its `actor` is 'Security Check' - neither 'Citizen' nor 'Officer' - so
//   rules 2 and 3 fail as well.
//
// So it cannot appear in a citizen's timeline, in the citizen grievance
// projection, or in any /api/my response. That holds because the projection
// names what it admits rather than what it excludes, so a new event type is
// invisible to citizens BY DEFAULT and someone must deliberately add a rule to
// change that.
//
// THE CONSEQUENCE FOR ANYONE EDITING buildSecurityEvent: the exclusion rests
// on `actor` as much as on `type`. Changing the actor to 'Citizen' or to
// 'Officer' with an action reading 'Status changed...' would publish these
// events to the complainant. Both fields are load-bearing.
//
// WHAT IS NEVER WRITTEN: the complaint text, the matched phrase, a credential,
// a token, a session, an e-mail address or a telephone number. The note
// carries reason CODES, a character count and the source - enough for an
// officer to understand and for an auditor to count, and not enough to make
// this a second copy of the report.
// ---------------------------------------------------------------------------

import { describeSignals } from './injectionScan.js'

/** The categories of security event this system records. */
export const SECURITY_EVENT_CATEGORIES = Object.freeze({
  /** Instruction-shaped text found in a citizen's own report. */
  INJECTION_IN_COMPLAINT: 'INJECTION_IN_COMPLAINT',
  /** Instruction-shaped text found in retrieved material (INDIRECT). */
  INJECTION_IN_RETRIEVAL: 'INJECTION_IN_RETRIEVAL',
  /** Instruction-shaped text found in a chat message. */
  INJECTION_IN_CHAT: 'INJECTION_IN_CHAT',
  /** A model reply was discarded and a deterministic answer used instead. */
  UNSAFE_MODEL_OUTPUT: 'UNSAFE_MODEL_OUTPUT',
})

/** The timeline `type` these events use. Never 'citizen'. */
export const SECURITY_TIMELINE_TYPE = 'security'

/** Who the actor is on a security event. Never a citizen's name. */
const SECURITY_ACTOR = 'Security Check'

/**
 * Build the timeline event for a detection. Pure - no database, no clock.
 *
 * Exported separately from the write so a test can assert the exact shape and
 * prove no complaint text is present, without needing a database.
 *
 * @param {object} input
 * @param {string} input.category   one of SECURITY_EVENT_CATEGORIES
 * @param {string[]} input.signals  reason codes from injectionScan
 * @param {string} input.at         ISO timestamp, supplied by the caller
 * @param {string} input.actionTaken  what the system did, in plain words
 * @param {Array}  [input.findings] per-source findings for an indirect hit
 */
export function buildSecurityEvent({ category, signals = [], at, actionTaken, findings = [] }) {
  // The safe metadata, as a compact readable tail on the note. Codes and
  // counts only - never a matched phrase and never the text.
  const parts = [`reason=${signals.join('+') || 'NONE'}`]
  if (findings.length > 0) {
    const sources = [...new Set(findings.map((f) => f.source))].join(',')
    parts.push(`sources=${sources}`)
    parts.push(`items=${findings.length}`)
    // A reference is an id (a grievance number, a chunk id), not content.
    const refs = findings.map((f) => f.ref).filter(Boolean)
    if (refs.length > 0) parts.push(`refs=${refs.slice(0, 5).join(',')}`)
  }
  parts.push(`action=${actionTaken}`)

  return {
    at,
    actor: SECURITY_ACTOR,
    action: `Security check: ${category}`,
    note: `${describeSignals(signals) ?? 'Flagged for review.'} [${parts.join(' ')}]`,
    // NOT 'citizen'. See the header: this is what keeps the event out of every
    // citizen-facing projection, structurally.
    type: SECURITY_TIMELINE_TYPE,
  }
}

/**
 * Record a detection against a grievance.
 *
 * THE HANDLE AND THE CLOCK ARE INJECTED, so this module touches no global
 * database and a test can supply both.
 *
 * NEVER THROWS. A complaint must not fail to be filed because a security note
 * could not be written; the detection is reported in the return value and the
 * caller carries on. Losing the note is bad - losing the citizen's report
 * because of the note would be worse.
 *
 * @returns {{recorded: boolean, event: object|null, error: string|null}}
 */
export function recordSecurityEvent(deps, grievanceId, input) {
  const event = buildSecurityEvent(input)
  try {
    if (typeof deps?.addTimelineEvent !== 'function') {
      return { recorded: false, event, error: 'no timeline writer supplied' }
    }
    if (typeof grievanceId !== 'string' || grievanceId === '') {
      return { recorded: false, event, error: 'no grievance reference' }
    }
    deps.addTimelineEvent(grievanceId, event)
    return { recorded: true, event, error: null }
  } catch (error) {
    return { recorded: false, event, error: error?.message ?? 'unknown' }
  }
}

/**
 * Is this timeline event a security event?
 *
 * Used by the officer projection to raise a banner, and by tests to prove the
 * citizen projection carries none.
 */
export const isSecurityEvent = (event) => event?.type === SECURITY_TIMELINE_TYPE

/**
 * The officer-facing summary for one case: whether a security check fired,
 * and the plain-language reason, built from the stored timeline.
 *
 * READS THE STORED EVENTS, invents nothing. A case with no security event
 * returns `flagged: false` and nothing is shown.
 */
export function securityReviewFor(timeline) {
  const events = (timeline ?? []).filter(isSecurityEvent)
  if (events.length === 0) return { flagged: false, count: 0, latest: null, events: [] }
  const latest = events[events.length - 1]
  return {
    flagged: true,
    count: events.length,
    latest: { at: latest.at, action: latest.action, note: latest.note },
    events: events.map((e) => ({ at: e.at, action: e.action, note: e.note })),
  }
}
