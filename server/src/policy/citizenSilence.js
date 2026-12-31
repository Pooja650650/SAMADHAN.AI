// ---------------------------------------------------------------------------
// A CITIZEN WHO HAS NOT REPLIED (extension 05)
//
// THE BRIEF: "If a reply is missing, send a reminder and flag urgent cases for
// human attention. Silence never counts as agreement that a problem is fixed."
//
// THE SECOND SENTENCE IS THE WHOLE POINT, AND IT IS A PROHIBITION.
//
// Everything this module returns is about ASKING AGAIN or ASKING A PERSON TO
// LOOK. There is no output that closes, resolves, withdraws, downgrades or
// deprioritises a complaint, and there is no threshold after which silence
// becomes consent. A citizen who never replies has a complaint that stays
// open, at its original priority, with its original deadline.
//
// That is not only this module's promise. agents/resolutionProposal.js records
// the system-wide rule - "NO CODE PATH IN THIS SYSTEM CLOSES A CITIZEN'S
// GRIEVANCE WITHOUT A NAMED, AUTHENTICATED OFFICER ACTING" - and is pure for
// exactly that reason. This module is pure for the same one: it holds no
// database handle, so it CANNOT write a status however it is called, and an
// edit that tried would have to add an import the architecture suite fails on.
//
// WHAT "SILENT" MEANS HERE, PRECISELY. The case has required questions whose
// latest answer event is unsatisfied, and that event is older than the first
// reminder threshold. It does NOT mean "the citizen has not logged in" or "the
// citizen seems unhappy" - it means the system asked for something specific
// and has not been given it.
//
// A REVALIDATION RESTARTS THE CLOCK, DELIBERATELY. When an activated policy
// version adds a required question, data/answerStore.js writes a fresh
// unsatisfied event. The citizen has not ignored that question - nobody had
// asked it until that moment - so the silence is measured from when the
// system last asked, not from when the complaint was filed.
//
// REMINDERS STOP. Two, then the case goes to a person. A system that emails
// somebody every day until they answer is not being helpful, and the brief
// asks for "a reminder", singular, plus human attention for the urgent ones.
//
// Pure. No database, no clock of its own, no model, no network.
// ---------------------------------------------------------------------------

/** What should happen to a case whose citizen has not replied. */
export const SILENCE_ACTIONS = Object.freeze({
  /** Nothing to do. */
  NONE: 'NONE',
  /** Ask the citizen again. */
  REMIND: 'REMIND',
  /** Stop asking; put it in front of a person. */
  HUMAN_REVIEW: 'HUMAN_REVIEW',
})

/** Why an assessment reached its answer. A closed vocabulary; these are traced. */
export const SILENCE_REASONS = Object.freeze({
  /** The questions were answered. */
  ANSWERED: 'ANSWERED',
  /** Asked too recently for a reminder to be fair. */
  WITHIN_GRACE: 'WITHIN_GRACE',
  /** A reminder for this stage has already gone out. */
  ALREADY_REMINDED: 'ALREADY_REMINDED',
  /** A reminder is due now. */
  REMINDER_DUE: 'REMINDER_DUE',
  /** Reminders are exhausted; a person should look. */
  REMINDERS_EXHAUSTED: 'REMINDERS_EXHAUSTED',
  /** Urgent and unanswered: a person should look sooner. */
  URGENT_AND_SILENT: 'URGENT_AND_SILENT',
  /** Already handed to a person. */
  ALREADY_FLAGGED: 'ALREADY_FLAGGED',
  /**
   * There is no citizen to remind.
   *
   * An administrator-created complaint carries a NULL user_id, so nobody can
   * be sent a reminder for it. Saying so, and writing nothing, is the only
   * honest option: a timeline note reading "the citizen was asked again" on a
   * case with no citizen would be a false entry in the record, and it would
   * also spend a reminder that was never sent.
   */
  NO_CITIZEN_RECIPIENT: 'NO_CITIZEN_RECIPIENT',
  /** The case is finished. */
  TERMINAL_STATUS: 'TERMINAL_STATUS',
  /** Something required was unreadable. Nothing is guessed. */
  NOT_ASSESSABLE: 'NOT_ASSESSABLE',
})

/**
 * Days of silence at which each reminder falls due.
 *
 * THREE DAYS, THEN SEVEN. Three is long enough that somebody who files on a
 * Friday is not chased on Saturday, and short enough that a missing landmark
 * does not sit for a fortnight. Seven is one more try before a person takes
 * over. The list IS the count: two entries, two reminders, ever.
 */
export const REMINDER_DAYS = Object.freeze([3, 7])

/**
 * Days of silence after which an URGENT case goes to a person.
 *
 * Earlier than an ordinary case, because the cost of waiting is higher. It is
 * a flag for attention, NEVER a resolution and never a downgrade.
 */
export const URGENT_HUMAN_REVIEW_DAYS = 7

/** Days of silence after which any case goes to a person. */
export const HUMAN_REVIEW_DAYS = 14

/** Priorities treated as urgent. Matches constants.js PRIORITY_VALUES. */
export const URGENT_PRIORITIES = Object.freeze(['critical', 'high'])

/** The actor recorded on every event this feature writes. */
export const SILENCE_ACTOR = 'AI_SYSTEM'

/** Timeline actions. Written once, parsed back to stay idempotent. */
export const REMINDER_ACTION = 'Reminder sent to citizen'
export const HUMAN_REVIEW_ACTION = 'Flagged for human review'

/** Marks a human-review flag as being about silence rather than anything else. */
export const SILENCE_FLAG_TAG = 'CITIZEN_SILENT'

const TERMINAL = new Set(['resolved', 'closed', 'rejected'])
const MS_PER_DAY = 86_400_000

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function instant(value) {
  if (value === undefined || value === null || value === '') return null
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * How many reminders this case has already had, read from its own timeline.
 *
 * Counted, not stored, for the reason policy/ownershipLadder.js derives its
 * rung the same way: there is one record of what happened, a human reads it,
 * and a separate counter could disagree with it.
 *
 * Each reminder names its own number, so a duplicate write would be visible
 * rather than silently inflating a count.
 */
export function remindersSentSince(timeline, since) {
  if (!Array.isArray(timeline)) return 0
  const from = instant(since)
  const numbers = new Set()
  for (const event of timeline) {
    if (!isPlainObject(event)) continue
    if (event.action !== REMINDER_ACTION) continue
    // SCOPED TO THE CURRENT QUESTION CYCLE. A reminder sent about a question
    // the citizen has since answered must not count against a NEW question
    // nobody has ever chased them about - see cycleStartOf.
    if (from !== null) {
      const at = instant(event.at)
      if (at === null || at < from) continue
    }
    const match = /\[REMINDER (\d+)\]/.exec(typeof event.note === 'string' ? event.note : '')
    if (match) numbers.add(Number(match[1]))
  }
  return numbers.size
}

/**
 * When the CURRENT run of unanswered questions began.
 *
 * WHY THIS IS NOT SIMPLY THE LATEST ANSWER EVENT. Activating a policy version
 * re-judges every open case and writes a fresh answer event, even when the
 * verdict did not change. Measuring silence from that event would restart the
 * clock - and the reminder budget - every time an operator activated a
 * version, which would let one case be reminded indefinitely for a question it
 * has been ignoring since day one.
 *
 * WHY IT IS NOT THE FIRST EVENT EITHER. When a version adds a question nobody
 * has ever been asked, the citizen has not ignored it; they have not seen it.
 * Charging that question for reminders spent on a different one would mean a
 * genuinely new question was never chased at all.
 *
 * SO THE CYCLE IS THE RUN OF EVENTS ASKING FOR THE SAME THING. Walking back
 * from the latest event while the set of missing questions is unchanged gives
 * the moment that set was first outstanding. A revalidation that changes
 * nothing extends the run; one that adds a question starts a new one.
 *
 * @param {Array<{at: string, satisfied: boolean, missing: string[]}>} events oldest first
 * @returns {string|null} the ISO instant the current cycle began
 */
export function cycleStartOf(events) {
  if (!Array.isArray(events) || events.length === 0) return null

  const usable = events
    .filter((event) => isPlainObject(event) && instant(event.at) !== null)
    .sort((a, b) => instant(a.at) - instant(b.at))
  if (usable.length === 0) return null

  const latest = usable[usable.length - 1]
  if (latest.satisfied === true) return null // nothing outstanding

  const key = (event) =>
    [...(Array.isArray(event.missing) ? event.missing : [])].map(String).sort().join('\u0000')
  const want = key(latest)

  let start = latest
  for (let i = usable.length - 2; i >= 0; i -= 1) {
    const event = usable[i]
    if (event.satisfied === true) break // the run ends where it was answered
    if (key(event) !== want) break // a different question: a different cycle
    start = event
  }
  return start.at
}

/** Has this case already been put in front of a person FOR SILENCE? */
export function flaggedForSilence(timeline) {
  if (!Array.isArray(timeline)) return false
  return timeline.some(
    (event) =>
      isPlainObject(event) &&
      event.action === HUMAN_REVIEW_ACTION &&
      typeof event.note === 'string' &&
      event.note.includes(`(${SILENCE_FLAG_TAG})`),
  )
}

/** The note written when a reminder goes out. Also the state. */
export function reminderNote({ number, silentDays }) {
  return `[REMINDER ${number}] The citizen was asked again for the missing details. ${silentDays} day(s) without a reply. The complaint remains open.`
}

/** The note written when a case is handed to a person. */
export function humanReviewNote({ silentDays, urgent }) {
  return (
    `(${SILENCE_FLAG_TAG}) No reply after ${silentDays} day(s)` +
    `${urgent ? ', and this case is urgent' : ''}. ` +
    'Sent for human review. Silence is not agreement, and the complaint stays open.'
  )
}

/**
 * What to do about a case whose citizen has not replied.
 *
 * @param {object} input
 * @param {string} [input.status]
 * @param {string} [input.priority]
 * @param {boolean} [input.satisfied]   are the required questions answered?
 * @param {string} [input.cycleStartedAt] when THIS run of questions began; see cycleStartOf
 * @param {boolean} [input.citizenReachable] is there a citizen account to remind?
 * @param {Array}  [input.timeline]     events as stored
 * @param {object} [options]
 * @param {string|number} [options.now]
 * @returns {Readonly<object>}
 */
export function assessCitizenSilence(input = {}, options = {}) {
  const context = isPlainObject(input) ? input : {}
  const nowMs = instant(options.now ?? Date.now())
  const askedMs = instant(context.cycleStartedAt)

  const priority = String(context.priority ?? '').toLowerCase()
  const urgent = URGENT_PRIORITIES.includes(priority)
  // Counted WITHIN this cycle only, so a new question is chased on its own
  // merits rather than inheriting a spent budget.
  const alreadySent = remindersSentSince(context.timeline, context.cycleStartedAt)
  const alreadyFlagged = flaggedForSilence(context.timeline)

  const base = {
    action: SILENCE_ACTIONS.NONE,
    reason: SILENCE_REASONS.NOT_ASSESSABLE,
    silentDays: null,
    urgent,
    remindersSent: alreadySent,
    reminderNumber: null,
    // THE PROHIBITION, STATED IN THE RESULT ITSELF.
    //
    // A caller reading this object must find nothing that could be mistaken
    // for permission to finish the case. These two say so out loud, and the
    // suite asserts no key resembling a status or a resolution ever appears.
    preserveStatus: true,
    silenceIsNotConsent: true,
  }

  if (TERMINAL.has(String(context.status ?? '').toLowerCase())) {
    return Object.freeze({ ...base, reason: SILENCE_REASONS.TERMINAL_STATUS })
  }

  // NOTHING OWED, NOTHING TO CHASE.
  if (context.satisfied === true) {
    return Object.freeze({ ...base, reason: SILENCE_REASONS.ANSWERED })
  }

  if (askedMs === null || nowMs === null) {
    return Object.freeze({ ...base, reason: SILENCE_REASONS.NOT_ASSESSABLE })
  }

  // Floor at zero: a clock skew that puts the question in the future is not
  // negative silence, it is no silence.
  const silentDays = Math.max(0, Math.floor((nowMs - askedMs) / MS_PER_DAY))
  const withDays = { ...base, silentDays }

  if (alreadyFlagged) {
    // A person has it. Asking the citizen again behind their back would be
    // noise, and flagging twice would be a second queue entry for one case.
    return Object.freeze({ ...withDays, reason: SILENCE_REASONS.ALREADY_FLAGGED })
  }

  // --- HAND IT TO A PERSON ------------------------------------------------
  //
  // Checked BEFORE reminders, so an urgent case does not spend a fortnight
  // collecting reminders when the brief asks for human attention.
  // ONE THRESHOLD, NOT TWO.
  //
  // An earlier version also flagged as soon as both reminders had been sent
  // and the last reminder day had passed. That made the fourteen-day rule
  // dead: an ordinary case received its second reminder on day seven and was
  // handed to a person on day eight, a week early, for the crime of having
  // been reminded on schedule. Running out of reminders means STOP ASKING -
  // it is not itself a reason to take someone's time.
  const humanAfter = urgent ? URGENT_HUMAN_REVIEW_DAYS : HUMAN_REVIEW_DAYS

  if (silentDays >= humanAfter) {
    return Object.freeze({
      ...withDays,
      action: SILENCE_ACTIONS.HUMAN_REVIEW,
      reason: urgent ? SILENCE_REASONS.URGENT_AND_SILENT : SILENCE_REASONS.REMINDERS_EXHAUSTED,
    })
  }

  // --- OR ASK AGAIN -------------------------------------------------------
  if (alreadySent >= REMINDER_DAYS.length) {
    return Object.freeze({ ...withDays, reason: SILENCE_REASONS.ALREADY_REMINDED })
  }

  const dueAt = REMINDER_DAYS[alreadySent]
  if (silentDays < dueAt) {
    return Object.freeze({
      ...withDays,
      reason: alreadySent === 0 ? SILENCE_REASONS.WITHIN_GRACE : SILENCE_REASONS.ALREADY_REMINDED,
    })
  }

  // THERE MUST BE SOMEBODY TO REMIND.
  //
  // An administrator-created complaint has no citizen account behind it, so a
  // reminder has no recipient. Writing the timeline note anyway would put a
  // sentence in the record - "the citizen was asked again" - that nobody can
  // substantiate, and it would spend one of two reminders on a message that
  // was never sent. The case still reaches a person on the ordinary schedule
  // above; it simply is not chased in the meantime.
  //
  // Checked AFTER the clock so the result still reports an honest silentDays,
  // and after the human-review branch so an unreachable case is never denied
  // the one escalation that CAN help it.
  if (context.citizenReachable === false) {
    return Object.freeze({ ...withDays, reason: SILENCE_REASONS.NO_CITIZEN_RECIPIENT })
  }

  return Object.freeze({
    ...withDays,
    action: SILENCE_ACTIONS.REMIND,
    reason: SILENCE_REASONS.REMINDER_DUE,
    reminderNumber: alreadySent + 1,
  })
}
