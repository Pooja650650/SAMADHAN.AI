// ---------------------------------------------------------------------------
// Privacy-safe agent decision events.
//
// WHAT THIS MODULE IS FOR
//   The official problem statement makes observability mandatory and names
//   precisely what a judge must be able to see:
//
//     "How the Intake Agent talked to the Policy Agent, which cases were
//      retrieved, and why auto-resolution was approved or rejected."
//
//   Before this module the exported trace carried the policy OUTCOME but not
//   the CONVERSATION. A span said `decision: HUMAN_REVIEW, ruleId: P4` and
//   nothing said who had called whom, which stage of the pipeline it belonged
//   to, or what P4 means to a reader without the rule table in front of them.
//
// THE CONSTRAINT THAT SHAPES EVERY DECISION HERE
//   observability/redact.js states the rule this module obeys:
//
//     "There is deliberately no free-text entry of any kind: if an attribute
//      cannot be expressed as a code or a number, it does not belong in an
//      external trace."
//
//   A "sanitised rationale" built as a sentence at a call site would break
//   that rule and reopen the hole the allowlist exists to close - one
//   interpolated variable is all it takes. So EVERY value this module produces
//   is one of:
//
//     * a fixed code drawn from a frozen vocabulary declared in this file;
//     * an integer; or
//     * an identifier list of digits and commas, nothing else.
//
//   No function here interpolates caller input into a string. No function here
//   reads a title, a description, a name, an e-mail, a phone number, a
//   location, a prompt or a model response. Those values are not parameters of
//   anything in this module, so there is no path by which one could become an
//   exported attribute.
//
// RAW CHAIN OF THOUGHT IS STILL NEVER EXPORTED, AND THIS MODULE DOES NOT
// CHANGE THAT
//   What a model "thought" is text produced by the model. It has no allowlist
//   entry, it is not an input to any function here, and nothing here can
//   produce it. What this module exports is the DECISION PATH - caller,
//   callee, stage, rule, outcome - which is the SYSTEM's own reasoning,
//   recorded by the system, from values the policy layer already validated.
//   The two are different things and the distinction is the whole point:
//   judges get an explanation; the complainant's words and the model's inner
//   monologue stay in this process.
//
// WHY A RATIONALE CODE AND NOT policy/audit.js's SUMMARY SENTENCE
//   audit.js renders a sentence per rule id, and two of its templates
//   interpolate a category id or a confidence number. That is correct for the
//   audit log, which is served to authenticated officers over the local API.
//   It is not correct for a third-party trace sink. Here the equivalent values
//   already travel as their OWN allowlisted attributes (`categoryId`,
//   `confidence`), so the rationale stays a bare code and nothing is
//   interpolated anywhere.
//
// This module is pure: no I/O, no network, no database, no clock, no state,
// and it never mutates an argument.
// ---------------------------------------------------------------------------

import { DECISIONS, RULE_IDS } from '../policy/rules.js'

/**
 * Participants in a recorded handoff.
 *
 * Deliberately a SMALL, CLOSED set. Every member below is either emitted by
 * agents/pipeline.js today or is required by an attribute this module already
 * validates (RETRIEVAL_SERVICE, for the retrieval provenance attributes). A
 * vocabulary padded with roles nothing emits would let a future call site
 * assert a handoff that never happened.
 *
 * These are ROLES, not people. No officer name, no assignee and no citizen
 * identity is a member of this set, and none can be: a value outside the set
 * is dropped by the allowlist.
 */
export const AGENTS = Object.freeze([
  'PIPELINE',
  'TRIAGE_AGENT',
  'POLICY_GATE',
  'ROUTING_AGENT',
  'ESCALATION_AGENT',
  'RETRIEVAL_SERVICE',
  'AUDIT_LOG',
  'LLM_PROVIDER',
  'RULE_ENGINE',
  // Drafts a resolution for an OFFICER to approve. It resolves nothing: see
  // agents/resolutionProposal.js, which holds no database handle.
  'RESOLUTION_AGENT',
  // Arithmetic over recorded history. It decides nothing and writes nothing:
  // see policy/riskModel.js.
  'RISK_MODEL',
])

/** Where in the pipeline an observation belongs. */
export const PIPELINE_STAGES = Object.freeze([
  'INTAKE',
  'RETRIAGE',
  'CLASSIFY',
  'ROUTING',
  'POLICY_GATE',
  'RETRIEVAL',
  'AUDIT_PERSIST',
  'ESCALATION_SWEEP',
  'ESCALATION_DECISION',
  'RESOLUTION_PROPOSAL',
  'RISK_ALERT',
])

/**
 * What became of an automated-resolution attempt, and why.
 *
 * DECLARED HERE rather than imported from agents/resolutionProposal.js, for
 * exactly the reason RETRIEVAL_MODES above is declared rather than imported:
 * that module reaches assessment.js and from there the whole policy stack, and
 * agents/pipeline.js loads this file on every intake. Drift is not left to
 * discipline - decisionEvents.test.js imports the real vocabularies and
 * asserts these lists equal them exactly.
 */
export const PROPOSAL_OUTCOME_VALUES = Object.freeze([
  'OFFERED',
  'NOT_ELIGIBLE',
  'BLOCKED',
  'HUMAN_REVIEW',
])

export const PROPOSAL_REASON_VALUES = Object.freeze([
  'POLICY_FORBIDS_AUTO_RESOLUTION',
  'SENSITIVE_CATEGORY',
  'POLICY_NOT_ENFORCEABLE',
  'MODEL_DISABLED',
  'MODEL_UNAVAILABLE',
  'MODEL_OUTPUT_INVALID',
  'CONFIDENCE_ABSENT',
  'CONFIDENCE_BELOW_THRESHOLD',
  'GATE_BLOCKED',
  'GATE_ALLOWED',
])

/**
 * One rationale code per rule id, exhaustively.
 *
 * EXHAUSTIVENESS IS TESTED. A rule added to policy/rules.js without an entry
 * here fails decisionEvents.test.js rather than silently exporting a decision
 * with no explanation - which is the failure mode that matters, because a
 * missing rationale is invisible in a trace UI.
 *
 * Codes describe the POLICY OUTCOME only. None of them reveals anything about
 * the complaint beyond what `decision` and `ruleId` - both already exported -
 * already say.
 */
const RATIONALE_BY_RULE = Object.freeze({
  G1: 'ACTION_NOT_RECOGNISED',
  G2: 'ACTOR_NOT_RECOGNISED',
  A1: 'ACTOR_NOT_PERMITTED_FOR_ACTION',
  A2: 'CITIZEN_ESCALATION_NEEDS_OFFICER',
  G3: 'CATEGORY_POLICY_MALFORMED',
  P5: 'DUPLICATE_MERGE_ALWAYS_HUMAN',
  G4a: 'ESCALATION_ALLOWED_WITHOUT_CATEGORY',
  G4c: 'CATEGORY_UNRESOLVED',
  G5a: 'RECIPIENT_NOT_VERIFIED',
  G5b: 'RECIPIENT_VERIFICATION_UNTRUSTED',
  P1: 'SENSITIVE_CATEGORY_AUTO_RESOLVE_BLOCKED',
  P2: 'CATEGORY_FORBIDS_AUTO_RESOLUTION',
  G6: 'CONFIDENCE_MISSING_OR_INVALID',
  P4: 'CONFIDENCE_BELOW_THRESHOLD',
  G8: 'NO_RULE_REQUIRED_INTERVENTION',
})

/** Every rationale code that may be exported. */
export const DECISION_RATIONALE_CODES = Object.freeze(
  [...new Set(Object.values(RATIONALE_BY_RULE))].sort(),
)

/**
 * The fate of an AUTOMATED ACTION - never the fate of a grievance.
 *
 * REJECTED means "this automated action was refused", exactly as
 * policy/rules.js intends when it says there is deliberately no REJECT
 * decision because "rejecting a citizen's complaint is not an outcome this
 * system is allowed to produce". The responsible-AI rule in the problem
 * statement says the same thing. Nothing in this vocabulary can express the
 * rejection of a complaint, because no such outcome exists to express.
 *
 * NOT_REQUESTED is the honest answer when the evaluated action was not
 * AUTO_RESOLVE - which is the usual case on intake, where the requested action
 * is CLASSIFY. Reporting an approval there would invent one.
 */
export const AUTO_RESOLUTION_OUTCOMES = Object.freeze([
  'APPROVED',
  'REJECTED',
  'HUMAN_REVIEW',
  'NOT_REQUESTED',
])

/**
 * Where a confidence value came from, or that there was none.
 *
 * ABSENT is a first-class answer. A trace that omitted the attribute entirely
 * could mean "no confidence" or "nobody recorded it"; saying ABSENT out loud
 * distinguishes the two, and it is what rule G6 acted on.
 */
export const CONFIDENCE_SOURCES = Object.freeze(['MODEL', 'RULE_ENGINE', 'ABSENT'])

/**
 * Retrieval modes, DECLARED rather than imported.
 *
 * data/rag.js owns the canonical RETRIEVAL_MODES, but importing it here would
 * pull the whole retrieval stack - config, db, embeddings, the embedding
 * provider and the knowledge-base schema - into the observability layer, which
 * agents/pipeline.js loads on every intake. The privacy boundary must stay
 * cheap and dependency-free, for the same reason policy/priority.js declares
 * its own priority list instead of importing one.
 *
 * Drift is not left to discipline: decisionEvents.test.js imports rag.js and
 * asserts this list equals RETRIEVAL_MODES exactly.
 */
export const RETRIEVAL_MODES = Object.freeze([
  'HYBRID',
  'LEXICAL_ONLY',
  'SEMANTIC_ONLY',
  'NONE',
])

/** At most this many identifiers travel in one attribute. */
export const MAX_RETRIEVED_IDS = 16

/**
 * A retrieved-identifier list: each id a single lowercase letter followed by
 * digits, comma separated, bounded.
 *
 * WHY THE LETTER IS NOT DECORATION.
 *
 * The first version of this pattern was digits and commas only - and the
 * existing adversarial suite immediately broke it, because `9876543210` is a
 * perfectly good match for a bare run of digits AND a perfectly good Indian
 * mobile number. A bare number is also an Aadhaar number, an account number
 * and a card number. redact.js already learned this lesson once:
 * MODEL_NAME_PATTERN requires a leading letter for exactly this reason.
 *
 * So every id carries a one-letter kind marker - `c` for a chunk, `d` for a
 * document - and the pattern requires it. A phone number cannot match, because
 * a phone number does not begin with a letter. Nothing here has to recognise
 * personal data to refuse it; the shape does the work.
 *
 * The rest of the control is unchanged: the only characters admitted are one
 * lowercase letter, digits and commas, so no quantity of text in any language
 * or encoding can be carried by an attribute validated against it.
 */
export const RETRIEVED_IDS_PATTERN = /^[a-z]\d{1,9}(,[a-z]\d{1,9}){0,15}$/

/** Longest string the pattern above can match: 16 ids, 10 chars, 15 commas. */
export const RETRIEVED_IDS_MAX_LENGTH = 175

/** Kind markers. One lowercase letter each; validated, never interpolated raw. */
export const RETRIEVED_ID_KINDS = Object.freeze({ CHUNK: 'c', DOCUMENT: 'd' })

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The rationale code for a rule id.
 *
 * @param {unknown} ruleId
 * @returns {string|null} null for an unrecognised id, so an unknown rule
 *                        exports no rationale rather than a misleading one
 */
export function rationaleForRule(ruleId) {
  if (typeof ruleId !== 'string') return null
  if (!Object.hasOwn(RATIONALE_BY_RULE, ruleId)) return null
  return RATIONALE_BY_RULE[ruleId]
}

/**
 * What happened to automated resolution for this assessment.
 *
 * Reads two fields and nothing else. An assessment whose requested action was
 * not AUTO_RESOLVE did not ask for automated resolution, so the answer is
 * NOT_REQUESTED however the gate decided the action it WAS asked about.
 *
 * @param {object} assessment
 * @returns {string|null}
 */
export function autoResolutionOutcomeFor(assessment) {
  if (!isPlainObject(assessment)) return null
  if (assessment.requestedAction !== 'AUTO_RESOLVE') return 'NOT_REQUESTED'

  switch (assessment.decision) {
    case DECISIONS.ALLOW:
      return 'APPROVED'
    case DECISIONS.BLOCK:
      return 'REJECTED'
    case DECISIONS.HUMAN_REVIEW:
      return 'HUMAN_REVIEW'
    default:
      // An unrecognised decision is not translated into a guess.
      return null
  }
}

/**
 * Whether a usable confidence existed, and where it came from.
 *
 * `confidenceSource` is OMITTED - not defaulted - when a usable value exists
 * but its origin was not supplied by the call site. An invented origin would
 * be a claim about provenance, which is the one thing a provenance attribute
 * must never be.
 *
 * @param {object} [input]
 * @param {unknown} [input.confidence]          the normalised 0-100 value
 * @param {unknown} [input.confidenceRejected]  true when it was unusable
 * @param {unknown} [input.classificationSource] 'llm' | 'rules'
 * @returns {Readonly<{confidenceAvailable: boolean, confidenceSource?: string}>}
 */
export function confidenceProvenanceFor(input = {}) {
  const source = isPlainObject(input) ? input : {}

  const available =
    typeof source.confidence === 'number' &&
    Number.isFinite(source.confidence) &&
    source.confidenceRejected !== true

  if (!available) return Object.freeze({ confidenceAvailable: false, confidenceSource: 'ABSENT' })

  if (source.classificationSource === 'llm') {
    return Object.freeze({ confidenceAvailable: true, confidenceSource: 'MODEL' })
  }
  if (source.classificationSource === 'rules') {
    return Object.freeze({ confidenceAvailable: true, confidenceSource: 'RULE_ENGINE' })
  }
  // Origin genuinely unknown at this call site: say nothing about it.
  return Object.freeze({ confidenceAvailable: true })
}

/**
 * Render retrieved identifiers as one bounded, kind-marked list.
 *
 * Non-integers, negatives, zero, floats, strings and anything else are dropped
 * rather than coerced - a coerced value is a value nobody validated. Order is
 * preserved, duplicates are collapsed, and the list is truncated to
 * MAX_RETRIEVED_IDS.
 *
 * @param {unknown} ids     array of positive integers
 * @param {string} [kind]   a RETRIEVED_ID_KINDS marker; anything else is refused
 * @returns {string|null} null when nothing usable remains, so the attribute is
 *                        simply absent instead of being an empty string
 */
export function formatRetrievedIds(ids, kind = RETRIEVED_ID_KINDS.CHUNK) {
  if (!Array.isArray(ids)) return null
  // The marker is validated, never trusted: a caller cannot smuggle a prefix.
  if (!Object.values(RETRIEVED_ID_KINDS).includes(kind)) return null

  const seen = new Set()
  for (const id of ids) {
    if (typeof id !== 'number' || !Number.isInteger(id)) continue
    if (id <= 0 || id > 999_999_999) continue
    seen.add(id)
    if (seen.size >= MAX_RETRIEVED_IDS) break
  }

  if (seen.size === 0) return null
  const rendered = [...seen].map((id) => `${kind}${id}`).join(',')

  // Belt and braces: the value is checked against the same pattern the
  // allowlist will apply, so this function cannot be the one that produces
  // something the boundary would have to reject.
  return RETRIEVED_IDS_PATTERN.test(rendered) ? rendered : null
}

/**
 * The decision-event attributes for one recorded handoff.
 *
 * Returns ONLY the attributes this module owns. Call sites spread it alongside
 * the policy attributes they already pass, so nothing existing is duplicated
 * or restated here.
 *
 * Unrecognised or missing values are omitted rather than defaulted, so a span
 * never claims a handoff, a stage or a rationale that the caller did not
 * actually have.
 *
 * @param {object} [assessment]  an assessGrievance() result, or null
 * @param {object} [context]
 * @param {string} [context.caller]   AGENTS member
 * @param {string} [context.callee]   AGENTS member
 * @param {string} [context.stage]    PIPELINE_STAGES member
 * @param {string} [context.classificationSource] 'llm' | 'rules'
 * @returns {Readonly<object>}
 */
export function decisionAttributes(assessment = null, context = {}) {
  const ctx = isPlainObject(context) ? context : {}
  const out = {}

  if (AGENTS.includes(ctx.caller)) out.agentCaller = ctx.caller
  if (AGENTS.includes(ctx.callee)) out.agentCallee = ctx.callee
  if (PIPELINE_STAGES.includes(ctx.stage)) out.pipelineStage = ctx.stage

  if (isPlainObject(assessment)) {
    const rationale = rationaleForRule(assessment.ruleId)
    if (rationale !== null) out.decisionRationale = rationale

    const outcome = autoResolutionOutcomeFor(assessment)
    if (outcome !== null) out.autoResolutionOutcome = outcome

    Object.assign(
      out,
      confidenceProvenanceFor({
        confidence: assessment.confidence,
        confidenceRejected: assessment.confidenceRejected,
        classificationSource: ctx.classificationSource,
      }),
    )
  }

  return Object.freeze(out)
}

/**
 * The retrieval-provenance attributes for one retrieval.
 *
 * IDS AND COUNTS ONLY. There is no parameter for retrieved text, no parameter
 * for a snippet and no parameter for a title, so no call site can supply one.
 *
 * @param {object} [input]
 * @param {unknown} [input.mode]         a RETRIEVAL_MODES member
 * @param {unknown} [input.chunkIds]     array of positive integers
 * @param {unknown} [input.documentIds]  array of positive integers
 * @param {unknown} [input.count]        how many results the caller actually used
 * @returns {Readonly<object>}
 */
export function retrievalAttributes(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const out = {}

  if (RETRIEVAL_MODES.includes(source.mode)) out.retrievalMode = source.mode

  const chunkIds = formatRetrievedIds(source.chunkIds, RETRIEVED_ID_KINDS.CHUNK)
  if (chunkIds !== null) out.retrievedChunkIds = chunkIds

  const documentIds = formatRetrievedIds(source.documentIds, RETRIEVED_ID_KINDS.DOCUMENT)
  if (documentIds !== null) out.retrievedDocumentIds = documentIds

  const count = source.count
  if (typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 1000) {
    out.retrievedCount = count
  } else if (Array.isArray(source.chunkIds)) {
    // No explicit count: the number of ids offered is a fact, not a guess.
    const total = source.chunkIds.length
    if (Number.isInteger(total) && total <= 1000) out.retrievedCount = total
  }

  return Object.freeze(out)
}

/** Exposed so a test can prove the rationale map covers policy/rules.js. */
export const RATIONALE_RULE_IDS = Object.freeze(Object.keys(RATIONALE_BY_RULE).sort())

/** The rule ids policy/rules.js can actually return, sorted. For tests. */
export const POLICY_RULE_IDS = Object.freeze([...RULE_IDS].sort())
