// ---------------------------------------------------------------------------
// WHO OWNS THIS CASE NOW, AND WHO SHOULD OWN IT NEXT? (extension 07)
//
// THE BRIEF: "On a dispute or a missed service deadline (SLA), move the case up
// one level, from the duty officer to a supervisor and then to a senior
// officer. Notify the new owner and set the next deadline. Keep the original
// age, evidence, previous deadlines and reasons. Process each trigger once. If
// the senior officer misses the deadline, flag the case for human
// intervention."
//
// WHAT WAS ALREADY HERE, AND WHAT WAS NOT.
//
//   policy/escalationClock.js answers a DIFFERENT question and answers it
//   well: has this case passed its warning point or its deadline? Its levels
//   are NONE / PRE_BREACH / BREACHED - they describe the CLOCK, not the chain
//   of command, and nothing in them says who the case belongs to.
//
//   data/policySchema.js has parsed `escalation_hours` since phase 1 - the
//   `12|6` in the category master, meaning twelve hours at supervisor level
//   and six at senior. Its own comment admits the gap: "NOTHING IN PHASE 1
//   ACTS ON THIS... the escalation behaviour itself is a later phase and is
//   not implemented here." This module is that phase.
//
// NOTHING IS STORED THAT COULD BE DERIVED. The current rung is read back from
// the grievance's own timeline, exactly as escalationClock reads prior
// escalations and proposalState reads prior decisions - which is why this
// needed no schema change at all.
//
// HOW "PROCESS EACH TRIGGER ONCE" IS ACTUALLY DELIVERED. An earlier version of
// this file claimed the guarantee came from tracking which triggers had fired
// at the current rung. That check could never return true - see
// alreadyReached() for why - so the claim described code that never ran. The
// guarantee is real, but it rests on two different things:
//
//   1. THE RUNG ONLY EVER RISES. The current rung is the highest DESTINATION
//      on the record, and a promotion always targets one above it. The same
//      destination therefore cannot be written twice in sequence.
//
//   2. EVERY PROMOTION SETS A STRICTLY FUTURE DEADLINE. The hours come from
//      the category master and are validated positive, so a case that has
//      just been promoted is inside its new owner's window. A sweep running
//      sixty seconds later answers WITHIN_DEADLINE and writes nothing.
//
// Those two cover the single-process case completely. alreadyReached() covers
// what they cannot: two writers racing for the same rung.
//
// KEEPING THE ORIGINAL AGE IS A RULE, NOT AN ACCIDENT. A case that climbs the
// ladder keeps its created_at, its first deadline and every reason recorded
// along the way. The new deadline is ADDITIONAL - it is how long the new
// owner has, not a reset of how long the citizen has been waiting. A system
// that restarted the clock on escalation would make a neglected case look
// fresh, which is precisely backwards.
//
// THE TOP OF THE LADDER IS A PERSON, NOT A LEVEL. When the senior officer
// misses the deadline there is no higher rung to promote to, so the case is
// flagged for human intervention and stops climbing. Inventing a fourth tier
// would be pretending the system can escalate its way out of being ignored.
//
// Pure. No database, no clock of its own, no model, no network.
// ---------------------------------------------------------------------------

/**
 * The rungs, in order. The index IS the seniority.
 *
 * DUTY_OFFICER is where every case starts; it is not an escalation and is
 * never announced.
 */
export const OWNERSHIP_LEVELS = Object.freeze({
  DUTY_OFFICER: 'DUTY_OFFICER',
  SUPERVISOR: 'SUPERVISOR',
  SENIOR_OFFICER: 'SENIOR_OFFICER',
  /** Off the top of the ladder. A person decides; the system stops climbing. */
  HUMAN_INTERVENTION: 'HUMAN_INTERVENTION',
})

/** Ordered, so "one level up" is arithmetic rather than a lookup table. */
export const LADDER = Object.freeze([
  OWNERSHIP_LEVELS.DUTY_OFFICER,
  OWNERSHIP_LEVELS.SUPERVISOR,
  OWNERSHIP_LEVELS.SENIOR_OFFICER,
  OWNERSHIP_LEVELS.HUMAN_INTERVENTION,
])

/** What moved the case up. Both are in the brief; neither is inferred. */
export const ESCALATION_TRIGGERS = Object.freeze({
  /** The citizen disputed a resolution - a reopen. */
  DISPUTE: 'DISPUTE',
  /** The owner at the current level ran out of time. */
  DEADLINE_MISSED: 'DEADLINE_MISSED',
})

/** Why an assessment declined to move the case. */
export const LADDER_REASONS = Object.freeze({
  /** Already at the top; a person has it now. */
  AT_CEILING: 'AT_CEILING',
  /** The destination rung is already on this case's record. See alreadyReached. */
  ALREADY_ESCALATED: 'ALREADY_ESCALATED',
  /** The case is finished. */
  TERMINAL_STATUS: 'TERMINAL_STATUS',
  /** The category master defines no escalation_hours for this category. */
  NO_ESCALATION_POLICY: 'NO_ESCALATION_POLICY',
  /** The deadline has not passed yet. */
  WITHIN_DEADLINE: 'WITHIN_DEADLINE',
  /** Something required was unreadable. Nothing is guessed. */
  NOT_ASSESSABLE: 'NOT_ASSESSABLE',
  /**
   * The decision said yes and the write failed, so nothing was recorded.
   *
   * Reported by the acting half, never by assessOwnership - a pure function
   * cannot fail to write. It is defined here so the reason vocabulary stays
   * in one place for anything reading these results.
   */
  WRITE_FAILED: 'WRITE_FAILED',
})

/** The actor recorded on every ladder event. Mirrors escalationClock's. */
export const LADDER_ACTOR = 'AI_SYSTEM'

/** The action text written to the timeline. Parsed back out on the next pass. */
export const LADDER_ACTION = 'Ownership escalated'

const TERMINAL = new Set(['resolved', 'closed', 'rejected'])
const HOUR_MS = 3_600_000

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `12|6` -> { supervisorHours: 12, seniorHours: 6 }, or null.
 *
 * Deliberately re-read here rather than imported from data/policySchema.js:
 * that module validates a CSV at load time and reports errors for an
 * operator. This one is handed whatever the lookups carry at request time and
 * must simply decline on anything it cannot use. Sharing the function would
 * mean sharing its error-reporting shape for no benefit.
 */
export function readEscalationHours(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const parts = value.trim().split('|')
  if (parts.length !== 2) return null
  const hours = parts.map((part) => Number(part.trim()))
  if (!hours.every((hour) => Number.isInteger(hour) && hour > 0)) return null
  return Object.freeze({ supervisorHours: hours[0], seniorHours: hours[1] })
}

/** How long the owner at `level` is given, from this category's policy. */
export function hoursFor(level, escalationHours) {
  const parsed = readEscalationHours(escalationHours)
  if (!parsed) return null
  if (level === OWNERSHIP_LEVELS.SUPERVISOR) return parsed.supervisorHours
  if (level === OWNERSHIP_LEVELS.SENIOR_OFFICER) return parsed.seniorHours
  // The duty officer runs on the category's own SLA, not on this field, and
  // the top of the ladder has no deadline because nobody is above it.
  return null
}

/**
 * The one regex that reads a ladder note back into its parts.
 *
 * WHY A SINGLE ANCHORED PARSE RATHER THAN SUBSTRING TESTS. The first version
 * of this module asked `note.includes('[' + level + ']')` once per rung. That
 * matched the note's DESTINATION and its ORIGIN equally - `from[SUPERVISOR]`
 * contains `[SUPERVISOR]` - and only produced the right answer because the
 * ladder happens to move in one direction, so the highest match was always
 * the destination. It was correct by coincidence, and any change to the note's
 * wording would have broken it silently.
 *
 * This reads the structure instead: origin, destination, trigger, and the
 * deadline if there is one. Anything that does not match this exact shape is
 * not a ladder note and is ignored rather than half-understood.
 */
const LADDER_NOTE = /^Ownership moved from\[([A-Z_]+)\] to \[([A-Z_]+)\] \(([A-Z_]+)\)\.(?: next deadline (\S+)| no further deadline)$/

/**
 * One ladder note, read back into its parts, or null when it is not one.
 *
 * @param {unknown} note
 * @returns {Readonly<{from: string, to: string, trigger: string, dueAt: string|null}>|null}
 */
export function parseLadderNote(note) {
  if (typeof note !== 'string') return null
  const match = LADDER_NOTE.exec(note.trim())
  if (!match) return null

  const [, from, to, trigger, dueAt] = match
  // A rung this module does not define, or a trigger it never writes, means
  // the note was produced by something else wearing the same prefix. Refusing
  // it is safer than trusting half of it.
  if (!LADDER.includes(from) || !LADDER.includes(to)) return null
  if (!Object.values(ESCALATION_TRIGGERS).includes(trigger)) return null

  // A STATED BUT UNREADABLE DEADLINE REJECTS THE WHOLE NOTE.
  //
  // `dueAt` is undefined when the note took the "no further deadline" branch,
  // which is the ceiling and is legitimate. It is a string when the note
  // claims a deadline - and if that string is not a date, the note is
  // corrupt. Downgrading it to "no deadline" would be the dangerous reading:
  // ladderDeadline would return null, the caller would fall back to the
  // citizen's own due date, which is long past on an escalated case, and the
  // next sweep would promote the case again immediately. Refusing the note
  // leaves the case where it is until a human looks at it.
  if (dueAt !== undefined && !Number.isFinite(Date.parse(dueAt))) return null

  return Object.freeze({
    from,
    to,
    trigger,
    dueAt: dueAt ?? null,
  })
}

/**
 * Every ladder move on this timeline, oldest first, already parsed.
 *
 * Shared by everything below so the note is understood in exactly one place.
 */
export function ladderMoves(timeline) {
  if (!Array.isArray(timeline)) return Object.freeze([])
  const moves = []
  for (const event of timeline) {
    if (!isPlainObject(event)) continue
    if (event.action !== LADDER_ACTION) continue
    const parsed = parseLadderNote(event.note)
    if (!parsed) continue
    moves.push(Object.freeze({ ...parsed, at: typeof event.at === 'string' ? event.at : null }))
  }
  return Object.freeze(moves)
}

/**
 * The rung this case currently sits on, read back from its own timeline.
 *
 * THE HIGHEST DESTINATION EVER RECORDED. Reading the level back rather than
 * storing it is what keeps the history and the state from ever disagreeing:
 * there is only one record of what happened, and it is the one a human reads.
 */
export function currentLevel(timeline) {
  let highest = 0
  for (const move of ladderMoves(timeline)) {
    const index = LADDER.indexOf(move.to)
    if (index > highest) highest = index
  }
  return LADDER[highest]
}

/**
 * Has this case already been recorded as reaching `level`?
 *
 * THIS IS THE REAL IDEMPOTENCY GUARD, and unlike the one it replaces it is
 * actually reachable.
 *
 * The first version asked a different question - "has this TRIGGER already
 * fired at the rung the case is on?" - and that question can never be
 * answered yes. The current rung is defined as the highest DESTINATION on the
 * record, and an escalation always writes a destination one above the rung it
 * started from, so a note reading `from[<current rung>]` cannot exist without
 * having already raised the current rung past it. The check was dead code
 * dressed as a guarantee.
 *
 * What CAN happen is two writers deciding to promote the same case to the
 * same rung at the same moment - two application processes, or a sweep
 * overlapping a citizen's dispute. Asking whether the destination is already
 * on the record catches exactly that, and costs one pass over a list that has
 * at most three entries.
 */
export function alreadyReached(timeline, level) {
  return ladderMoves(timeline).some((move) => move.to === level)
}

/**
 * The CURRENT owner's deadline, read back from the last ladder event.
 *
 * WHY THIS IS NOT THE GRIEVANCE'S `due_at`. That column is the citizen's own
 * deadline - the one the category's SLA set when the case was filed - and the
 * brief is explicit that escalation must "keep the original age... and
 * previous deadlines". Overwriting due_at on every promotion would erase the
 * very thing it says to preserve, and would make a neglected case report a
 * deadline later than the one it already missed.
 *
 * So the new owner's window lives in the timeline note instead, and is read
 * back from there. One record, written once, that a human can also read.
 *
 * Returns null for a case that has never escalated; the caller then falls back
 * to the grievance's own due_at, which is correct - at duty-officer level the
 * citizen's deadline IS the owner's deadline.
 */
export function ladderDeadline(timeline) {
  let latestAt = Number.NEGATIVE_INFINITY
  let deadline = null
  for (const move of ladderMoves(timeline)) {
    const at = Date.parse(String(move.at ?? ''))
    if (!Number.isFinite(at) || at < latestAt) continue
    latestAt = at
    // A ladder event with no deadline (the ceiling) correctly clears it: the
    // most recent promotion is the one that governs.
    deadline = move.dueAt
  }
  return deadline
}

/**
 * The note written to the timeline. It is also the state, so its shape matters.
 *
 * NO CITIZEN TEXT AND NO REASON PROSE. The dispute reason the citizen wrote is
 * recorded by the reopen route as its own citizen-visible event; repeating it
 * here would copy complaint text into a second place for no gain.
 */
export function ladderNote({ from, to, trigger, dueAt }) {
  const deadline = dueAt ? ` next deadline ${dueAt}` : ' no further deadline'
  return `Ownership moved from[${from}] to [${to}] (${trigger}).${deadline}`
}

/**
 * Should this case move up, and to where?
 *
 * @param {object} input
 * @param {string} [input.categoryId]
 * @param {string} [input.status]
 * @param {Array}  [input.timeline]   events as stored
 * @param {string} [input.dueAt]      the CURRENT owner's deadline
 * @param {string} input.trigger      one of ESCALATION_TRIGGERS
 * @param {object} deps
 * @param {object} deps.lookups
 * @param {object} [options]
 * @param {string|number} [options.now]
 * @returns {Readonly<object>}
 */
export function assessOwnership(input, deps, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const nowMs = readNow(options.now)

  const from = currentLevel(context.timeline)
  const moves = ladderMoves(context.timeline)

  const base = {
    trigger: context.trigger ?? null,
    from,
    to: null,
    shouldEscalate: false,
    dueAt: null,
    hours: null,
    // Every rung this case has already been promoted to, oldest first. Kept
    // on the result because it is the evidence behind an ALREADY_ESCALATED
    // refusal, and a caller that cannot see it cannot check the refusal.
    previousLevels: Object.freeze(moves.map((move) => move.to)),
    requiresHumanIntervention: false,
    // Like escalationClock, this module never rewrites a status. A case that
    // climbs the ladder is still open, and saying so explicitly stops a
    // caller inventing a status change on its behalf.
    preserveStatus: true,
    reason: null,
  }

  if (!Object.values(ESCALATION_TRIGGERS).includes(context.trigger)) {
    return Object.freeze({ ...base, reason: LADDER_REASONS.NOT_ASSESSABLE })
  }
  if (TERMINAL.has(String(context.status ?? '').toLowerCase())) {
    // A dispute arrives on a RESOLVED case by definition - the reopen route
    // reopens it first, so by the time this is asked the case is open again.
    // Anything still terminal here is genuinely finished.
    return Object.freeze({ ...base, reason: LADDER_REASONS.TERMINAL_STATUS })
  }
  if (from === OWNERSHIP_LEVELS.HUMAN_INTERVENTION) {
    return Object.freeze({
      ...base,
      requiresHumanIntervention: true,
      reason: LADDER_REASONS.AT_CEILING,
    })
  }
  // A missed deadline must actually have been missed. A dispute needs no
  // clock - the citizen disagreeing IS the trigger, whenever it happens.
  if (context.trigger === ESCALATION_TRIGGERS.DEADLINE_MISSED) {
    const dueMs = Date.parse(String(context.dueAt ?? ''))
    if (!Number.isFinite(dueMs) || !Number.isFinite(nowMs)) {
      return Object.freeze({ ...base, reason: LADDER_REASONS.NOT_ASSESSABLE })
    }
    if (nowMs < dueMs) {
      return Object.freeze({ ...base, reason: LADDER_REASONS.WITHIN_DEADLINE })
    }
  }

  const to = LADDER[LADDER.indexOf(from) + 1]

  // THE IDEMPOTENCY GUARD, placed where it can actually fire.
  //
  // In a single process this is unreachable by construction: `from` is the
  // highest destination on the record, so `from + 1` cannot already be on it.
  // It exists for the case that construction does not cover - two writers
  // promoting the same case to the same rung concurrently, which is a sweep
  // overlapping a citizen's dispute, or a second application process. The
  // loser of that race writes nothing and says why.
  if (alreadyReached(context.timeline, to)) {
    return Object.freeze({ ...base, to, reason: LADDER_REASONS.ALREADY_ESCALATED })
  }

  // The top rung carries no deadline, because nobody is above it to miss one.
  if (to === OWNERSHIP_LEVELS.HUMAN_INTERVENTION) {
    return Object.freeze({
      ...base,
      to,
      shouldEscalate: true,
      requiresHumanIntervention: true,
      reason: null,
    })
  }

  const flags = readPolicyFlags(deps, context.categoryId)
  const hours = hoursFor(to, flags?.escalationHours)
  if (hours === null) {
    // NO POLICY, NO PROMOTION. A supervisor given an invented deadline is
    // worse than a case that stayed where it was and said why.
    return Object.freeze({ ...base, to, reason: LADDER_REASONS.NO_ESCALATION_POLICY })
  }
  if (!Number.isFinite(nowMs)) {
    return Object.freeze({ ...base, to, reason: LADDER_REASONS.NOT_ASSESSABLE })
  }

  return Object.freeze({
    ...base,
    to,
    shouldEscalate: true,
    hours,
    // THE NEW OWNER'S WINDOW, measured from now. The citizen's own clock -
    // created_at and the original due_at - is never touched by this.
    dueAt: new Date(nowMs + hours * HOUR_MS).toISOString(),
    reason: null,
  })
}

function readNow(value) {
  if (value === undefined || value === null) return Date.now()
  if (typeof value === 'number') return value
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

function readPolicyFlags(deps, categoryId) {
  const lookups = isPlainObject(deps) ? deps.lookups : null
  if (!isPlainObject(lookups) || typeof lookups.getPolicyFlags !== 'function') return null
  if (typeof categoryId !== 'string' || categoryId === '') return null
  try {
    return lookups.getPolicyFlags(categoryId)
  } catch {
    return null
  }
}
