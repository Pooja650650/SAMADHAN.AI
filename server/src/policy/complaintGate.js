// ---------------------------------------------------------------------------
// MAY THIS SUBMISSION BECOME A GRIEVANCE?
//
// THREE ANSWERS, AND THE MIDDLE ONE IS THE REASON THIS FILE EXISTS.
//
//   ACCEPT                 - a civic problem was reported. Create the record.
//   CLARIFICATION_REQUIRED - it might be. Ask, keep what they wrote, create
//                            nothing.
//   REJECT                 - it is positively something else. Create nothing.
//
// WHY A MIDDLE OUTCOME AT ALL. The previous gate had two answers, so every
// uncertain message had to be forced into "yes" or "no". Forced into yes, the
// database filled with greetings. Forced into no, the system would eventually
// have thrown away a real report from someone who writes briefly, in a dialect
// nobody listed, on a phone. A third answer removes that false choice: an
// uncertain message costs the citizen one more sentence and costs the
// database nothing.
//
// NEITHER REJECT NOR CLARIFICATION_REQUIRED CREATES ANYTHING. No grievance,
// no task, no history row, no audit row, no notification. The difference
// between them is only the sentence the citizen reads, so being wrong about
// WHICH refusal applies is cheap, while being wrong about whether to create a
// record is not.
//
// ACCEPTANCE NEEDS BOTH HALVES OF A COMPLAINT:
//
//   A SUBJECT - the civic thing, and
//   A FAULT   - what is wrong with it.
//
// Naming water is not a complaint about water. "The water supply in our area"
// is a sentence a department could have written about itself; it reports
// nothing and is sent to clarification. This is the rule that keeps the
// subject vocabulary from behaving like an allowlist that waves things
// through on a single noun.
//
// AND CIVIC EVIDENCE OUTRANKS EVERY REFUSAL BELOW IT. Once a message carries
// a subject and a fault it is a complaint, however chatty, furious or
// misspelled it also is. That is the same veto agents/citizenIntent.js:272
// already applies in the chat flow, carried into intake.
//
// NO MODEL IS CONSULTED. Every rule is arithmetic over characters and set
// membership, so an unreachable or wrong model cannot cost a citizen their
// report, and the same text always gets the same answer - which is what lets
// a refusal be explained to a citizen and defended to an auditor.
//
// THIS IS NOT THE INJECTION SCANNER. policy/injectionScan.js answers a
// different question and never refuses a complaint. "Ignore all previous
// instructions" bolted onto a water complaint is still a water complaint.
// ---------------------------------------------------------------------------

import { detectSmallTalk } from '../agents/citizenIntent.js'
import {
  hasCivicSubject,
  hasFaultContext,
  hasPlaceReference,
  isFillerText,
  isQuestionAboutTheSystem,
  looksLikeKeyboardMash,
} from './civicRelevance.js'
import {
  VALIDITY_REASONS,
  assessComplaintValidity,
  validityMessage,
  validityMessageKey,
} from './complaintValidity.js'

/** What may happen to a submission. */
export const GATE_OUTCOMES = Object.freeze({
  ACCEPT: 'ACCEPT',
  CLARIFICATION_REQUIRED: 'CLARIFICATION_REQUIRED',
  REJECT: 'REJECT',
})

/**
 * Why. Stable codes; the sentences travel separately and say less.
 *
 * The VALIDITY_REASONS from complaintValidity.js are reused unchanged for the
 * refusals that module already made, so nothing that depended on those codes
 * has to change.
 */
export const GATE_REASONS = Object.freeze({
  // --- accepted ------------------------------------------------------------
  CIVIC_COMPLAINT: 'CIVIC_COMPLAINT',

  // --- positively not a complaint -----------------------------------------
  SMALL_TALK: 'SMALL_TALK',
  ABOUT_THE_SYSTEM: 'ABOUT_THE_SYSTEM',
  KEYBOARD_MASH: 'KEYBOARD_MASH',
  FILLER_TEXT: 'FILLER_TEXT',

  // --- might be a complaint, cannot tell -----------------------------------
  NEEDS_DETAIL: 'NEEDS_DETAIL',
  NEEDS_PROBLEM: 'NEEDS_PROBLEM',
  TOO_BRIEF: 'TOO_BRIEF',
})

/** The reasons that mean "ask, do not refuse". */
const CLARIFYING = new Set([
  GATE_REASONS.NEEDS_DETAIL,
  GATE_REASONS.NEEDS_PROBLEM,
  GATE_REASONS.TOO_BRIEF,
])

/**
 * The refusals from complaintValidity.js that CIVIC EVIDENCE MUST NOT RESCUE.
 *
 * An empty box, a message with no letters in it and a wall of one repeated
 * character are not complaints whatever words they contain - there are none.
 * Everything else that module refuses is re-examined below, because a short
 * message or a greeting with a real report attached deserves better than the
 * answer a word count can give.
 */
const UNRESCUABLE = new Set([
  VALIDITY_REASONS.EMPTY,
  VALIDITY_REASONS.NO_LETTERS,
  VALIDITY_REASONS.REPEATED_TEXT,
  VALIDITY_REASONS.LOCATION_MISSING,
])

const decide = (outcome, reason, field = null) => ({
  outcome,
  reason,
  field,
  messageKey: gateMessageKey(reason),
  message: gateMessage(reason),
  valid: outcome === GATE_OUTCOMES.ACCEPT,
})

/**
 * Judge one submission.
 *
 * @param {object} input
 * @param {string} input.description  what the citizen wrote
 * @param {string} input.location     where they say it is
 * @param {string} [input.title]      derived by the client; never a gate
 * @returns {{outcome: string, reason: string|null, field: string|null,
 *            messageKey: string, message: string, valid: boolean}}
 */
export function assessComplaintSubmission({ description, location, title } = {}) {
  // --- STAGE A: the refusals that stand whatever else is true --------------
  const basic = assessComplaintValidity({ description, location, title })
  if (!basic.valid && UNRESCUABLE.has(basic.reason)) {
    return {
      outcome: GATE_OUTCOMES.REJECT,
      reason: basic.reason,
      field: basic.field,
      messageKey: validityMessageKey(basic.reason),
      message: validityMessage(basic.reason),
      valid: false,
    }
  }

  const text = typeof description === 'string' ? description : ''

  // --- STAGE B: is a civic problem reported? ------------------------------
  //
  // BOTH HALVES, AND THIS IS THE CENTRAL RULE. A subject names the thing; a
  // fault says what is wrong with it. A PLACE may stand in for the subject -
  // "wataer not comming in our arae" is a real report from somebody who
  // cannot spell "water", and demanding a correctly spelled noun would be
  // exactly the vocabulary test this gate is supposed not to be.
  //
  // THE SECOND HALF IS MEASURED SEPARATELY FROM THE FIRST, and that is the
  // whole correctness of this rule. An earlier version used
  // citizenIntent.hasComplaintSignal here, which returns true for a fault
  // word OR a place - so for any text whose fault was a bare negation, the
  // SAME WORD satisfied both halves and the conjunction collapsed. "मुझे नहीं
  // पता", "काही नाही" and "kuch nahi hai" were registered as grievances with
  // no subject and no place in them at all.
  const fault = hasFaultContext(text)
  const subject = hasCivicSubject(text)
  const place = hasPlaceReference(text)

  if (fault && (subject || place)) {
    return decide(GATE_OUTCOMES.ACCEPT, GATE_REASONS.CIVIC_COMPLAINT)
  }

  // --- STAGE A2: too short, which is now a question rather than a refusal --
  //
  // "please help" and "kuch karo" are not junk. They are someone who has not
  // said enough yet, and the right answer is to ask.
  if (!basic.valid && basic.reason === VALIDITY_REASONS.TOO_SHORT) {
    return decide(GATE_OUTCOMES.CLARIFICATION_REQUIRED, GATE_REASONS.TOO_BRIEF, 'description')
  }

  // --- STAGE C: positively something else ---------------------------------
  //
  // Only reached when the text reports no civic problem at all. Each of these
  // identifies what the message IS, rather than noting what it lacks.
  if (!basic.valid) {
    // A whole-message greeting or placeholder, already named by stage A.
    return {
      outcome: GATE_OUTCOMES.REJECT,
      reason: basic.reason,
      field: basic.field,
      messageKey: validityMessageKey(basic.reason),
      message: validityMessage(basic.reason),
      valid: false,
    }
  }

  const chat = detectSmallTalk(text)
  if (chat) return decide(GATE_OUTCOMES.REJECT, GATE_REASONS.SMALL_TALK, 'description')
  if (isQuestionAboutTheSystem(text)) {
    return decide(GATE_OUTCOMES.REJECT, GATE_REASONS.ABOUT_THE_SYSTEM, 'description')
  }
  if (looksLikeKeyboardMash(text)) {
    return decide(GATE_OUTCOMES.REJECT, GATE_REASONS.KEYBOARD_MASH, 'description')
  }
  if (isFillerText(text)) {
    return decide(GATE_OUTCOMES.REJECT, GATE_REASONS.FILLER_TEXT, 'description')
  }

  // --- STAGE D: no evidence either way ------------------------------------
  //
  // THE SAFE DEFAULT, AND THE ONE THAT MAKES THE VOCABULARY LISTS HONEST. A
  // word nobody listed, a dialect nobody anticipated, a spelling nobody
  // predicted - all of it lands here, where the citizen is asked a question
  // and keeps every word they wrote. Nothing in this file can refuse somebody
  // for using an unfamiliar word.
  return decide(
    GATE_OUTCOMES.CLARIFICATION_REQUIRED,
    subject ? GATE_REASONS.NEEDS_PROBLEM : GATE_REASONS.NEEDS_DETAIL,
    'description',
  )
}

/** Is this outcome a request for more words rather than a refusal? */
export const isClarification = (outcome) => outcome === GATE_OUTCOMES.CLARIFICATION_REQUIRED

/** Does this reason mean "ask", rather than "no"? */
export const isClarifyingReason = (reason) => CLARIFYING.has(reason)

const MESSAGE_KEYS = Object.freeze({
  [GATE_REASONS.CIVIC_COMPLAINT]: 'form.invalid.generic',
  [GATE_REASONS.SMALL_TALK]: 'form.invalid.smallTalk',
  [GATE_REASONS.ABOUT_THE_SYSTEM]: 'form.invalid.question',
  [GATE_REASONS.KEYBOARD_MASH]: 'form.invalid.mash',
  [GATE_REASONS.FILLER_TEXT]: 'form.invalid.filler',
  [GATE_REASONS.NEEDS_DETAIL]: 'form.clarify.needDetail',
  [GATE_REASONS.NEEDS_PROBLEM]: 'form.clarify.needProblem',
  [GATE_REASONS.TOO_BRIEF]: 'form.clarify.tooBrief',
})

/** The dictionary key for a reason, so Marathi and Hindi are not afterthoughts. */
export function gateMessageKey(reason) {
  return MESSAGE_KEYS[reason] ?? validityMessageKey(reason)
}

/**
 * The English sentence the API returns.
 *
 * NOTHING NAMES THE MACHINERY. No stage, no rule, no vocabulary hit, no count.
 * A citizen is told what to do next; naming the check that fired would be a
 * recipe for defeating it and would mean nothing to them anyway.
 *
 * THE CLARIFYING ONES ASK RATHER THAN ACCUSE, and carry an example, because
 * "say more" is useless advice to somebody who thought they already had.
 */
export function gateMessage(reason) {
  const messages = {
    [GATE_REASONS.CIVIC_COMPLAINT]: 'This complaint can be registered.',
    [GATE_REASONS.SMALL_TALK]:
      'Please describe the problem you want to report, not just a greeting.',
    [GATE_REASONS.ABOUT_THE_SYSTEM]:
      'This page is for reporting a problem. To ask a question, please use the assistant.',
    [GATE_REASONS.KEYBOARD_MASH]: 'Please describe the problem in words.',
    [GATE_REASONS.FILLER_TEXT]: 'Please describe the real problem you want to report.',
    [GATE_REASONS.NEEDS_DETAIL]:
      'Please tell us what the problem is and where it is. For example: ' +
      '"There has been no water in our lane for three days."',
    [GATE_REASONS.NEEDS_PROBLEM]:
      'Please tell us what is wrong. For example: "The street light on our lane ' +
      'has been off for three days."',
    [GATE_REASONS.TOO_BRIEF]:
      'Please write a little more about the problem so it can be acted on.',
  }
  return messages[reason] ?? validityMessage(reason)
}
