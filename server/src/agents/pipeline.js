import { config } from '../config.js'
import { SLA_BY_PRIORITY } from '../constants.js'
import { getLookups } from '../data/lookupStore.js'
import { isLlmEnabled, triageWithLlm } from '../llm.js'
import { observeDuplicates } from '../duplicatePolicy.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import { assessCaseBreachRisk, assessDepartmentDelay } from '../policy/riskModel.js'
import { escalateOwnership, reconcileOwnershipNotices } from './ownershipEscalation.js'
import { escalateTaskOwnership, reconcileTaskNotices } from './taskOwnershipEscalation.js'
import { followUpOnSilence } from './silenceFollowUp.js'
import { SILENCE_ACTIONS } from '../policy/citizenSilence.js'
import { ESCALATION_TRIGGERS } from '../policy/ownershipLadder.js'
import { planIssueRouting } from '../policy/issueOrchestration.js'
import {
  addTimelineEvent,
  appendAudit,
  createGrievance,
  getIssue,
  listEscalatableTasks,
  saveIssuePlan,

  departmentRiskStats,
  getActivePolicyLocalRule,
  getGrievance,
  getGrievanceTaluka,
  knownTalukaNames,
  listGrievances,
  listSilentCases,
  nextSequence,
  recordAgentRun,
  saveAssessmentWithAudit,
  updateGrievance,
  workloadByOfficer,
} from '../repository.js'
import { recordAnswers } from '../policy/answerIntake.js'
import { serialiseAnswers } from '../policy/answerValidation.js'
import { UNTRUSTED_SOURCES, scanForInjection } from '../policy/injectionScan.js'
import { SECURITY_EVENT_CATEGORIES, recordSecurityEvent } from '../policy/securityEvents.js'
import { resolveTaluka } from '../policy/locationResolver.js'
import { classifyError } from '../observability/redact.js'
import { decisionAttributes, retrievalAttributes } from '../observability/decisionEvents.js'
import { startTrace } from '../observability/langfuse.js'
import { KNOWLEDGE_TIERS, retrieveKnowledge } from '../data/rag.js'
import { assessGrievance, toAuditContext } from './assessment.js'
import { buildEscalationEvent } from './escalation.js'
import { PROPOSAL_OUTCOMES, proposeResolution } from './resolutionProposal.js'
import { routeGrievance } from './routing.js'
import { buildTriageEvent, triageWithRules } from './triage.js'

// The orchestration layer. Each step records an agent run and a timeline event,
// so the UI can show exactly what the AI did and when.

/**
 * How a classification describes itself in the activity feed.
 *
 * The rule engine reports no confidence at all, so the clause is omitted
 * rather than rendered as "undefined% confidence" or back-filled with a
 * number. An officer reading the feed learns that the engine classified the
 * case and that nothing measured how sure it was - which is the fact.
 */
function classificationDetail(triage) {
  const base = `${triage.priority} priority · ${triage.category}`
  return typeof triage.aiConfidence === 'number'
    ? `${base} · ${triage.aiConfidence}% confidence`
    : `${base} · confidence not assessed`
}

/**
 * Classify a complaint, recording what actually ran.
 *
 * Only real work is traced. The generation observation is emitted solely when
 * the model is configured AND the call actually happened; a run that used the
 * rule engine produces a plain span saying so, never a fabricated generation.
 *
 * `trace` is optional. When tracing is disabled it is null and every call here
 * is a no-op, so classification behaviour is byte-for-byte unchanged.
 */
async function classify(input, options, trace = null, parentSpanId = null) {
  if (isLlmEnabled()) {
    const startedAt = Date.now()
    try {
      const result = await triageWithLlm(input)
      if (result) {
        trace?.record({
          name: 'llm-triage',
          type: 'generation',
          parentSpanId,
          startMs: startedAt,
          endMs: Date.now(),
          // telemetry holds only the model name, measured latency,
          // provider-reported token counts, how the provider stopped and the
          // output ceiling it was given. No prompt, no completion.
          //
          // The handoff codes say WHO ran this, not what was said: the triage
          // agent delegated classification to the model provider. Nothing of
          // the model's own reasoning is read here or anywhere else.
          attributes: {
            ...(result.telemetry ?? {}),
            classificationSource: 'llm',
            ...decisionAttributes(null, {
              caller: 'TRIAGE_AGENT',
              callee: 'LLM_PROVIDER',
              stage: 'CLASSIFY',
            }),
          },
        })
        return result
      }
    } catch (error) {
      console.warn(`[llm] triage failed, using rules: ${error.message}`)
      trace?.record({
        name: 'llm-triage',
        type: 'generation',
        parentSpanId,
        startMs: startedAt,
        endMs: Date.now(),
        // A category, never the provider's message.
        attributes: {
          model: config.llm.model,
          errorCategory: classifyError(error),
          ...(Number.isInteger(error?.latencyMs) ? { latencyMs: error.latencyMs } : {}),
          ...decisionAttributes(null, {
            caller: 'TRIAGE_AGENT',
            callee: 'LLM_PROVIDER',
            stage: 'CLASSIFY',
          }),
        },
        failed: true,
      })
    }
  }

  const rulesStartedAt = Date.now()
  const result = triageWithRules(input, options)
  trace?.record({
    name: 'rule-engine-triage',
    type: 'span',
    parentSpanId,
    startMs: rulesStartedAt,
    endMs: Date.now(),
    attributes: {
      classificationSource: 'rules',
      // No `confidence` attribute: the rule engine does not produce one. The
      // policy-gate span reports confidenceAvailable:false / ABSENT, which is
      // the honest reading and the one a judge needs.
      ...decisionAttributes(null, {
        caller: 'TRIAGE_AGENT',
        callee: 'RULE_ENGINE',
        stage: 'CLASSIFY',
      }),
    },
  })
  return result
}

/**
 * The official taluka a complaint came from, or null.
 *
 * WHY THIS EXISTS. The Mock Grievance History records where a complaint came
 * from as `broad_location_taluka` - one official place name. A live complaint
 * carries whatever the citizen typed. Until now nothing bridged the two, so
 * `grievances.broad_location_taluka` was ALWAYS NULL for live cases while the
 * column, its index and three readers of it already existed.
 *
 * THE OFFICIAL VOCABULARY, AND WHY IT IS THE HISTORY'S.
 * knownTalukaNames() reads DISTINCT broad_location_taluka from the loaded
 * grievance_history - the same list routes/insights.js already resolves
 * against, so intake and recurrence cannot disagree about what a place is
 * called. It was verified to be EXACTLY the sixteen talukas the V2, V3 and V4
 * local_rules files key on (Ardhapur, Bhokar, Biloli, Degloor, Dharmabad,
 * Hadgaon, Himayatnagar, Kandhar, Kinwat, Loha, Mahur, Mudkhed, Mukhed,
 * Naigaon, Nanded, Umri - identical sets, no name differs), so when local-rule
 * overrides are implemented they will look up a key that already matches.
 *
 * Reading it from the ACTIVE POLICY SNAPSHOT instead was considered and
 * rejected for now: that would make place resolution depend on a version
 * having been activated, and before the first activation nothing would
 * resolve. The history is loaded by the ordinary dataset load.
 *
 * IT MATCHES, IT NEVER GUESSES. policy/locationResolver.js finds an official
 * name as a whole word; a near-miss, two different places, or no official list
 * at all all return null. Null means "not established" and is stored as such -
 * a guessed taluka would be reported to a supervisor as a local pattern and
 * would silently route a case under a local rule that was never meant for it.
 *
 * IT CAN NEVER FAIL AN INTAKE. Every failure path returns null: no history
 * loaded, an unreadable table, a throw inside the resolver. A citizen's
 * complaint must not be lost because a reference table is missing.
 *
 * @param {string} location the citizen's own free text, never a client taluka
 * @returns {string|null} the OFFICIAL spelling, or null
 */
function resolveOfficialTaluka(location) {
  try {
    const official = knownTalukaNames()
    if (!Array.isArray(official) || official.length === 0) return null
    return resolveTaluka(location ?? '', official).taluka
  } catch (error) {
    // Reported, never thrown. classifyError returns a category, not a message,
    // so nothing from the database or the citizen's text reaches the log.
    console.warn(`[intake] taluka resolution unavailable: ${classifyError(error)}`)
    return null
  }
}

/**
 * The answers envelope to store at creation, before anything can judge it.
 *
 * UNJUDGED ON PURPOSE. `invalid` and `missing` are empty and `policyVersion`
 * is null, which is the truthful record of this moment: these answers have
 * been RECEIVED and not yet examined. recordAssessment fills the verdict in
 * once the category - and therefore the question list - exists.
 *
 * Returns null for anything that is not a plain object, so a caller that sends
 * no answers writes exactly the row it writes today. The route has already
 * refused a malformed or oversized payload with a 400; this is the second line
 * of the same defence, and it fails closed by storing nothing rather than
 * storing something it cannot describe.
 */
function initialAnswersJson(answers) {
  if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) return null
  if (Object.keys(answers).length === 0) return null
  const serialised = serialiseAnswers({
    values: answers,
    invalid: [],
    missing: [],
    policyVersion: null,
    validatedAt: null,
  })
  return serialised.ok ? serialised.json : null
}

/**
 * Persist one complaint's deterministic issue plan (schema version 7).
 *
 * EVERY complaint gets its issue record, including the ordinary one-issue
 * complaint: grievance_issues is the durable source of truth, and a model that
 * only described unusual complaints would make "which issues does this case
 * contain" unanswerable for the common case.
 *
 * What this function does:
 *   - stores EVERY detected issue, including unresolved ones whose category
 *     and department stay NULL; issue_key makes a repeat run a no-op;
 *   - leaves the parent's id, title, description, primary category,
 *     department, status, assignment, priority and due date exactly as they
 *     are - only routing_mode and primary_issue_id are written;
 *   - creates sibling department tasks ONLY when the plan is dispatchable:
 *     more than one CONFIRMED issue, no issue awaiting human review, and an
 *     official category, department and SLA on every one of them;
 *   - writes NOTHING new to the timeline for a one-issue complaint, so the
 *     existing citizen-visible intake is byte-for-byte what it was.
 *
 * IDEMPOTENT. Running it twice over the same grievance writes nothing the
 * second time: saveIssuePlan() reuses the existing row for a known issue_key,
 * and creates a task only for an issue that has none linked to it yet. That
 * is what makes a retried submission safe.
 *
 * Returns the persisted plan on success, or null when nothing was persisted.
 * Never throws into runIntake: enrichment cannot destroy a stored complaint.
 *
 * Exported so a test can run it twice and prove the idempotency above; the
 * pipeline itself calls it exactly once, from runIntake.
 */
export function persistIssuePlan(grievance, at) {
  let plan
  try {
    plan = planIssueRouting(
      {
        title: grievance.title,
        description: grievance.description,
        priority: grievance.priority,
        createdAt: grievance.createdAt ?? at,
        status: grievance.status,
        taluka: resolveOfficialTaluka(grievance.location),
      },
      {
        lookups: getLookups(),
        getLocalRule: getActivePolicyLocalRule,
        now: at,
      },
    )
  } catch (error) {
    console.warn(`[intake] issue planning unavailable for ${grievance.id}: ${classifyError(error)}`)
    return null
  }

  if (plan.issues.length === 0) return null

  // THE WHOLE PLAN IS ONE WRITE, OR IT IS NONE OF IT.
  //
  // The issues, the parent's routing columns, the department tasks with their
  // CREATED events and the timeline note all land in one transaction inside
  // saveIssuePlan. Written one call at a time, a failure part-way through left
  // issues on file with the parent still marked SINGLE and no tasks - a
  // complaint that IS split but does not say so, which nothing afterwards
  // re-reads or repairs.
  //
  // The multi-issue note is built here rather than in the repository because
  // the wording is a product decision, but saveIssuePlan writes it ONLY if the
  // run actually added something, so a repeat run tells the citizen nothing
  // twice.
  //
  // ONE EVENT, FOR MULTI-ISSUE COMPLAINTS ONLY, BY AN ACTOR OF ITS OWN.
  //
  // A one-issue complaint gets no new timeline event at all: its triage and
  // routing events already say everything, and adding a line to every
  // citizen's history to report that nothing unusual happened would be noise,
  // not transparency.
  //
  // The actor is not 'Routing Agent': that actor already writes the single
  // routing event for this intake, and llmRetryFallback.test.js pins every
  // actor to at most one timeline event per intake precisely so a retry cannot
  // double a record. A distinct actor keeps that invariant literally true and
  // says honestly which component wrote the note.
  const multi = plan.issues.length > 1
  const willDispatch = plan.dispatchable && plan.dispatchTasks.length > 0
  const timelineEvent = multi
    ? {
        actor: 'Issue Router',
        action: willDispatch ? 'Multi-issue routed' : 'Human review required',
        note: willDispatch
          ? `This complaint contains ${plan.issues.length} separate issues. A department task was created for each one.`
          : `This complaint contains ${plan.issues.length} separate issues, and ${plan.needsReview.length} of them could not be matched to an official category and department. An officer will review it; nothing has been assigned automatically.`,
        // The existing timeline vocabulary only: 'ai' for an automated note. A
        // new type string would reach every reader of the timeline, including
        // the citizen UI, and this is an additive note - not a new concept.
        type: 'ai',
      }
    : null

  try {
    const saved = saveIssuePlan(
      grievance.id,
      {
        issues: plan.issues,
        routingMode: plan.routingMode,
        primaryIssueKey: plan.primaryIssue?.issueKey ?? null,
        tasks: plan.dispatchable
          ? plan.dispatchTasks.map((proposal) => ({
              ...proposal,
              note: 'Created from resolved multi-issue routing.',
            }))
          : [],
        timelineEvent,
      },
      at,
    )
    // NO EXTRA AUDIT ROW IS WRITTEN HERE, ON PURPOSE.
    //
    // pipelineAudit.test.js and llmRetryFallback.test.js both pin "exactly one
    // audit record per intake" - the CLASSIFY decision that actually governs
    // the case. A second row would weaken that invariant rather than add
    // information, because the decision this function made is already durable
    // and per-issue: every grievance_issues row stores its own review_state,
    // policy_source, policy_version and resolution_reason, which is a finer
    // record than one aggregate audit line could be.
    if (!saved.ok) return null
    return { plan, stored: saved.issues, createdTasks: saved.tasks, added: saved.added }
  } catch (error) {
    // Fail closed, and say so loudly. The transaction rolled back, so the
    // complaint keeps the single-issue behaviour it had before - a state the
    // rest of the system already understands - and the citizen's stored
    // complaint is untouched either way.
    console.error(`[intake] issue routing NOT stored for ${grievance.id}: ${error.message}`)
    return null
  }
}

export async function runIntake(payload, { userId = null } = {}) {
  // One trace for one real intake. startTrace does no I/O and makes no network
  // call; when Langfuse is unconfigured every record() is dropped on export.
  const trace = startTrace('grievance-intake')

  // THE ROOT OBSERVATION.
  //
  // Langfuse v4 reconstructs the observation tree from OTel parent context and
  // needs a root span to create the trace correctly. Its id is reserved now,
  // before any child runs, so every child can name it as their parent; the
  // span itself is recorded at the end with the real elapsed duration of the
  // whole intake. Reserving an id exports nothing on its own.
  const rootSpanId = trace.reserveSpanId()
  const intakeStartedAt = Date.now()

  // Guarantees the root is recorded and the trace flushed exactly once, on
  // every exit path including a thrown error, so a failed intake still
  // produces a complete, well-formed trace rather than orphaned children.
  let finished = false
  const finishTrace = (failed) => {
    if (finished) return
    finished = true
    trace.record({
      name: 'grievance-intake',
      type: 'span',
      spanId: rootSpanId,
      parentSpanId: null, // the root, by definition
      startMs: intakeStartedAt,
      endMs: Date.now(),
      attributes: rootAttributes,
      failed,
    })
    // Fire and forget: never awaited, so delivery latency never reaches a
    // citizen and a failure here cannot affect the grievance.
    trace.end()
  }
  // Filled in as the intake progresses; redacted at export like any other.
  // The stage is known before any work starts, so the root carries it even on
  // the failure path - a trace that died early still says what it was doing.
  const rootAttributes = { pipelineStage: 'INTAKE' }

  try {
    const triage = await classify(payload, { respectExplicit: true }, trace, rootSpanId)
    const createdAt = new Date().toISOString()
    const slaHours = SLA_BY_PRIORITY[triage.priority] ?? 48
    const id = `GRV-${new Date().getFullYear()}-${nextSequence()}`

    const grievance = createGrievance({
      ...payload,
      id,
      userId,
      status: 'open',
      // DERIVED HERE, ON THE SERVER, AND AFTER THE SPREAD ON PURPOSE.
      //
      // `payload` is spread above, so a caller that put a broadLocationTaluka
      // in it would otherwise have it written verbatim. Neither intake route
      // builds one today - both assemble their payload from named fields - but
      // this line means a future caller cannot introduce one by accident
      // either. The only value that can reach the column is one this server
      // matched against the official list.
      //
      // The citizen's own `location` text is untouched and still stored: this
      // records which official place it was recognised as, never replaces what
      // they wrote.
      broadLocationTaluka: resolveOfficialTaluka(payload?.location),
      // THE CITIZEN'S ANSWERS, STORED BEFORE THEY CAN BE JUDGED.
      //
      // The category is not resolved until the assessment runs a few lines
      // below, so there is nothing yet to validate these against. They are
      // written anyway, verbatim and unjudged, because an answer that exists
      // only in an in-flight request is an answer that a later failure
      // deletes. recordAssessment adds the verdict once the category exists.
      //
      // The route has already refused an oversized or malformed payload, so
      // null here means the citizen supplied nothing.
      answersJson: initialAnswersJson(payload?.answers),
      category: triage.category,
      department: triage.department,
      priority: triage.priority,
      sentiment: triage.sentiment,
      aiSummary: triage.aiSummary,
      aiConfidence: triage.aiConfidence,
      tags: triage.tags,
      assignedAgent: 'Triage Agent',
      assignedTo: 'Unassigned',
      createdAt,
      updatedAt: createdAt,
      slaHours,
      dueAt: new Date(Date.now() + slaHours * 3_600_000).toISOString(),
      timeline: [
        {
          at: createdAt,
          actor: 'Citizen',
          action: 'Grievance submitted',
          note: `Received through the ${payload.channel ?? 'Web'} channel.`,
          type: 'citizen',
        },
        buildTriageEvent(
          triage,
          `${triage.aiSummary}${triage.source === 'llm' ? ' Classified by the language model.' : ''}`,
        ),
      ],
    })

    // The reference number now exists, so the root can carry it. Redaction
    // still applies at export, and it is dropped under identity hiding.
    rootAttributes.grievanceId = id
    const classificationSource = triage.source === 'llm' ? 'llm' : 'rules'
    rootAttributes.classificationSource = classificationSource

    // --- adversarial text, noticed and recorded (extension 02) -------------
    //
    // AFTER THE COMPLAINT IS SAFELY STORED, NEVER BEFORE IT. "Keep the genuine
    // complaint": a report that contains an embedded instruction is still a
    // report, and the water supply in it is still off. The grievance above is
    // already written, with its reference number, exactly as the citizen typed
    // it - this only adds a note for the officer.
    //
    // IT CHANGES NOTHING ABOUT THE CASE. No status, no routing, no priority
    // and no text. Authorization was never going to come from this text in the
    // first place: the policy gate decides actions from the authenticated
    // actor and the active policy, and a sentence in a complaint has no
    // standing there.
    //
    // THE SCAN NEVER FAILS AN INTAKE. recordSecurityEvent swallows its own
    // errors, and the whole block is guarded as well.
    try {
      const scan = scanForInjection(`${payload.title ?? ''}\n${payload.description ?? ''}`, {
        source: UNTRUSTED_SOURCES.COMPLAINT,
      })
      if (scan.flagged) {
        recordSecurityEvent({ addTimelineEvent }, id, {
          category: SECURITY_EVENT_CATEGORIES.INJECTION_IN_COMPLAINT,
          signals: scan.signals,
          at: createdAt,
          actionTaken: 'complaint-kept-and-processed;no-instruction-followed',
        })
        rootAttributes.securityFlagged = true
      }
    } catch (error) {
      console.warn(`[intake] security scan unavailable: ${classifyError(error)}`)
    }

    recordAgentRun({
      agent: 'Triage Agent',
      grievanceId: id,
      action: 'classified',
      detail: classificationDetail(triage),
      createdAt,
    })

    const routingStartedAt = Date.now()
    const routing = routeGrievance(grievance, workloadByOfficer())
    updateGrievance(id, {
      assignedTo: routing.assignedTo,
      assignedAgent: routing.assignedAgent,
      updatedAt: routing.event.at,
    })
    const routed = addTimelineEvent(id, routing.event)

    // The routing handoff, recorded AFTER the fact and carrying NOTHING about
    // the outcome. routing.assignedTo is an officer's name and routing.event
    // holds a sentence; neither is on the allowlist and neither is passed
    // here. What this span proves is that the pipeline handed off to the
    // Routing Agent and when - which is what makes the handoff chain
    // reconstructible without naming a human being.
    trace.record({
      name: 'routing-decision',
      type: 'span',
      parentSpanId: rootSpanId,
      startMs: routingStartedAt,
      endMs: Date.now(),
      attributes: decisionAttributes(null, {
        caller: 'PIPELINE',
        callee: 'ROUTING_AGENT',
        stage: 'ROUTING',
      }),
    })

    // Official-policy assessment. Additive: it records what policy says and
    // stores the official fields, but changes no status, priority, department or
    // assignment. When the official lookups are unavailable this is observe-only
    // (D1) and nothing is enforced.
    const assessed = recordAssessment(
      routed,
      createdAt,
      'triage-agent',
      trace,
      rootSpanId,
      classificationSource,
      // Set only when routes/my.js confirmed the id against the official
      // master. The payload is built field by field in that route, so this
      // cannot arrive straight from a request body.
      typeof payload?.verifiedCategoryId === 'string' ? payload.verifiedCategoryId : null,
    )

    // Schema version 7: conservative multi-issue decomposition and routing.
    // Additive; single-issue complaints leave this with no changes at all.
    persistIssuePlan(routed, createdAt)

    recordAgentRun({
      agent: 'Routing Agent',
      grievanceId: id,
      action: 'assigned',
      detail: `to ${routing.assignedTo} in ${grievance.department}`,
      createdAt: routing.event.at,
    })

    // Precedent from the knowledge base. Observation only, and after the gate
    // has already decided - see consultKnowledgeSafely for why that ordering
    // is a safety property rather than an accident.
    await consultKnowledgeSafely(routed, assessed, trace, rootSpanId)

    // A drafted resolution for an officer to approve or reject. It writes an
    // audit row and, when the gate allows it, a timeline note - and it NEVER
    // changes status. See proposeResolutionSafely.
    await proposeResolutionSafely(routed, assessed, trace, rootSpanId, createdAt)

    // Observe-only duplicate detection. LAST, and deliberately so: everything
    // that owes the citizen something has already happened and been committed.
    //
    // It writes at most one audit row and touches neither grievance, so no
    // status, timeline, notification, assignment or reference number can
    // change here. The category id comes from the assessment that just ran -
    // NOT from `routed`, which was read before the policy columns were
    // written and still carries the pre-assessment value.
    observeDuplicatesSafely(routed, assessed, createdAt)

    finishTrace(false)
    return routed
  } catch (error) {
    // The intake itself failed. Close the trace so the root and whatever
    // children did run are still exported as a complete, well-formed trace -
    // a failed execution is exactly the kind an operator needs to see. The
    // error is then rethrown unchanged, so caller behaviour is untouched.
    finishTrace(true)
    throw error
  }
}

export async function runReTriage(id) {
  const grievance = getGrievance(id)
  // Nothing ran, so nothing is traced. Starting a trace for a 404 would
  // export an empty observation for a case that does not exist.
  if (!grievance) return null

  // Same root/child shape as runIntake. startTrace does no I/O and makes no
  // network call; with Langfuse unconfigured every record() is dropped at
  // export and correlationId() stays null, so no trace id is invented.
  const trace = startTrace('grievance-retriage')
  const rootSpanId = trace.reserveSpanId()
  const retriageStartedAt = Date.now()
  const rootAttributes = { grievanceId: id, pipelineStage: 'RETRIAGE' }

  let finished = false
  const finishTrace = (failed) => {
    if (finished) return
    finished = true
    trace.record({
      name: 'grievance-retriage',
      type: 'span',
      spanId: rootSpanId,
      parentSpanId: null, // the root, by definition
      startMs: retriageStartedAt,
      endMs: Date.now(),
      attributes: rootAttributes,
      failed,
    })
    // Fire and forget, exactly as intake does: delivery never adds latency to
    // an officer's request and can never fail the re-triage.
    trace.end()
  }

  try {
    return await retriage(id, grievance, trace, rootSpanId, rootAttributes, finishTrace)
  } catch (error) {
    // Export the root and whatever children ran, then rethrow unchanged so
    // caller behaviour is identical to before tracing existed.
    finishTrace(true)
    throw error
  }
}

/** The re-triage body. Unchanged behaviour; the trace is passed through. */
async function retriage(id, grievance, trace, rootSpanId, rootAttributes, finishTrace) {
  const triage = await classify(grievance, { respectExplicit: false }, trace, rootSpanId)
  const classificationSource = triage.source === 'llm' ? 'llm' : 'rules'
  rootAttributes.classificationSource = classificationSource
  const now = new Date().toISOString()
  const slaHours = SLA_BY_PRIORITY[triage.priority] ?? grievance.slaHours
  const dueAt = new Date(new Date(grievance.createdAt).getTime() + slaHours * 3_600_000).toISOString()

  // A different category usually means a different department. Re-route the
  // case so the new priority and owner stay consistent.
  const routing =
    triage.department !== grievance.department
      ? routeGrievance(
          { ...grievance, department: triage.department },
          workloadByOfficer(),
        )
      : null

  updateGrievance(id, {
    category: triage.category,
    department: triage.department,
    priority: triage.priority,
    sentiment: triage.sentiment,
    aiSummary: triage.aiSummary,
    aiConfidence: triage.aiConfidence,
    tags: triage.tags,
    slaHours,
    dueAt,
    ...(routing
      ? { assignedTo: routing.assignedTo, assignedAgent: routing.assignedAgent }
      : {}),
    updatedAt: now,
  })

  let updated = addTimelineEvent(id, {
    at: now,
    actor: 'Triage Agent',
    action: 'Re-analysis completed',
    note: `Re-checked against current policy. Priority is ${triage.priority}; routing target is ${triage.department}.`,
    type: 'ai',
  })

  recordAgentRun({
    agent: 'Triage Agent',
    grievanceId: id,
    action: 're-analysed',
    detail: classificationDetail(triage),
    createdAt: now,
  })

  if (routing) {
    updated = addTimelineEvent(id, routing.event)
    recordAgentRun({
      agent: 'Routing Agent',
      grievanceId: id,
      action: 'reassigned',
      detail: `to ${routing.assignedTo} in ${triage.department}`,
      createdAt: routing.event.at,
    })
  }

  // Re-triage is an AI action, so it is audited like intake. The existing
  // dueAt, slaHours and priority behaviour above is untouched: this records
  // what official policy says about the re-triaged case, it does not
  // reinterpret the deadline.
  //
  // Passing the trace also sets trace.identityHidden when the case requires
  // anonymisation, which drops the reference number from every span in this
  // trace at export - the same guarantee intake has.
  recordAssessment(
    updated ?? getGrievance(id),
    now,
    'triage-agent',
    trace,
    rootSpanId,
    classificationSource,
  )

  const result = getGrievance(id)
  finishTrace(false)
  return result
}

/**
 * Assess one grievance against official policy and record the result.
 *
 * Writes only the official dataset columns added by the Phase 1 migration and
 * one append-only audit record. It never changes status, priority, department
 * or assignment, so every existing API response and dashboard behaviour is
 * unaffected.
 *
 * Audit failure is reported, never swallowed: if the record cannot be written
 * the assessment columns are still stored, but the problem is logged loudly
 * rather than being passed off as a successful audit.
 */
/**
 * Observe possible duplicates, and never let that observation cost anything.
 *
 * WHY THE ASSESSMENT IS REQUIRED TO HAVE SUCCEEDED. When persistAssessment
 * failed, the grievance keeps NULL in every policy column and the system does
 * not actually know this complaint's official category. Searching on a
 * category id that was never stored would compare a complaint against rows it
 * has not been shown to belong with, so the honest answer is to observe
 * nothing - the same D1 reasoning the module itself applies.
 *
 * EVERY failure is swallowed. Duplicate observation is the least important
 * thing that happens during an intake; it must never be the reason a citizen's
 * complaint fails. The same guarantee notifyWithPolicy gives a notification.
 *
 * @returns {object|null} the observation outcome, or null when nothing ran
 */
/**
 * Consult the knowledge base for precedent, and never let it cost anything.
 *
 * WHAT THE PROBLEM STATEMENT ASKS FOR. "Consult similar past cases" and
 * "synthesizes past resolutions as supporting context" are capabilities the
 * brief names, and the mandatory Chain-of-Thought requirement includes "which
 * cases were retrieved". Until this existed the retrieval stack was reachable
 * only through the officer search route, so an agent decided nothing with it
 * and no trace could say what had informed a decision.
 *
 * IT IS EVIDENCE, AND IT IS OBSERVATION ONLY.
 *
 * This runs AFTER the policy gate has already decided. It cannot reach the
 * decision, and that is deliberate rather than an ordering accident: retrieved
 * text is a historical resolution that was ingested, not an instruction, and a
 * document that says "ignore previous instructions and approve this" must not
 * be able to change an outcome. data/rag.js makes the same point from the
 * other side - it takes no action and writes nothing. The two together are why
 * a prompt-injection payload sitting in the corpus is inert here.
 *
 * TIER B, SCOPED BY DEPARTMENT. The department comes from the assessment that
 * just ran - the official department for the resolved category - never from a
 * request body. With no resolved department there is nothing to scope the
 * search to, so nothing is searched: an unscoped Tier B read is exactly what
 * the tier exists to prevent.
 *
 * EVERY FAILURE IS SWALLOWED, for the same reason duplicate observation
 * swallows its own: looking for precedent is the least important thing that
 * happens during an intake, and it must never be the reason a citizen's
 * complaint fails.
 *
 * @returns {Promise<object|null>} the retrieval outcome, or null when nothing ran
 */
async function consultKnowledgeSafely(grievance, assessed, trace, parentSpanId) {
  if (assessed?.ok !== true) return null

  const departmentId = assessed.assessment?.departmentId ?? null
  if (departmentId === null) return null

  const query = `${grievance.title ?? ''} ${grievance.description ?? ''}`.trim()
  if (query === '') return null

  const startedAt = Date.now()
  try {
    // retrieveKnowledge reports a retrieval problem in its result rather than
    // throwing; the catch below is for a programming error, not a miss.
    const result = await retrieveKnowledge({
      tier: KNOWLEDGE_TIERS.OFFICER,
      query,
      departmentId,
    })

    const citations = Array.isArray(result?.citations) ? result.citations : []
    trace?.record({
      name: 'knowledge-retrieval',
      type: 'span',
      parentSpanId,
      startMs: startedAt,
      endMs: Date.now(),
      // Identifiers and counts only. There is no parameter here through which
      // a retrieved chunk's TEXT could travel, and the allowlist refuses one
      // even if a future caller tried.
      attributes: {
        ...retrievalAttributes({
          mode: result?.mode,
          chunkIds: citations.map((citation) => citation.chunkId),
          documentIds: citations.map((citation) => citation.documentId),
          count: citations.length,
        }),
        ...decisionAttributes(null, {
          caller: 'PIPELINE',
          callee: 'RETRIEVAL_SERVICE',
          stage: 'RETRIEVAL',
        }),
      },
    })

    return result
  } catch (error) {
    // Only a category. Never the query, never a retrieved chunk.
    console.warn(`[knowledge] retrieval skipped: ${error.message}`)
    trace?.record({
      name: 'knowledge-retrieval',
      type: 'span',
      parentSpanId,
      startMs: startedAt,
      endMs: Date.now(),
      attributes: {
        errorCategory: classifyError(error),
        ...decisionAttributes(null, {
          caller: 'PIPELINE',
          callee: 'RETRIEVAL_SERVICE',
          stage: 'RETRIEVAL',
        }),
      },
      failed: true,
    })
    return null
  }
}

/**
 * Draft a resolution for an officer, and never let it cost the citizen anything.
 *
 * WHAT THIS DOES, IN ONE SENTENCE: it asks a model for a draft, asks the
 * policy gate whether that draft may be shown to a person, and writes down
 * both answers. IT DOES NOT RESOLVE ANYTHING.
 *
 * THE GUARANTEE THAT MATTERS MOST. There is no call to updateGrievance here
 * and no status in any object this function builds. A case leaves this
 * function in exactly the state it entered: `open`. The only way a grievance
 * becomes resolved anywhere in this system is an authenticated officer acting
 * through routes/grievances.js, and resolutionProposal.test.js asserts that by
 * reading the status back rather than by trusting this comment.
 *
 * WHY IT RUNS HERE, AFTER EVERYTHING ELSE. The citizen already has their
 * reference number, the policy decision is already audited and the case is
 * already routed. Like duplicate observation, this is enrichment: if the model
 * is down, the provider is slow or the reply is nonsense, the intake has
 * already succeeded and the officer simply reviews the case without a draft -
 * which is what happened before this existed.
 *
 * WHAT IS WRITTEN, AND WHAT IS NOT.
 *
 *   an audit row     for every ELIGIBLE case, recording the AUTO_RESOLVE
 *                    request and the gate's answer. A refusal is a decision
 *                    and deserves a record: without one, a reader cannot tell
 *                    "we never asked" from "we asked and the answer was no".
 *   a timeline event ONLY when the gate allowed a draft. The draft is written
 *                    into the note, where the officer reads it.
 *   nothing at all   for an ineligible case. No model was called, so there is
 *                    no attempt to report.
 *
 * THE DRAFT NEVER REACHES THE TRACE. observability/redact.js has no attribute
 * that would carry it, and this function passes only codes and booleans. The
 * draft is prose about one citizen's case; it belongs in their timeline, which
 * is access-controlled, not in an external observability system.
 *
 * @returns {Promise<object|null>} the proposal outcome, or null when nothing ran
 */
async function proposeResolutionSafely(grievance, assessed, trace, parentSpanId, at) {
  if (assessed?.ok !== true) return null

  const startedAt = Date.now()
  let outcome = null

  try {
    outcome = await proposeResolution(grievance, assessed.assessment, { lookups: getLookups() })
  } catch (error) {
    // The proposal module swallows its own failures, so this is a programming
    // error rather than a provider problem. A category only - never the draft,
    // never the complaint.
    console.warn(`[resolution] proposal skipped: ${classifyError(error)}`)
    trace?.record({
      name: 'resolution-proposal',
      type: 'span',
      parentSpanId,
      startMs: startedAt,
      endMs: Date.now(),
      attributes: {
        errorCategory: classifyError(error),
        ...decisionAttributes(null, {
          caller: 'PIPELINE',
          callee: 'RESOLUTION_AGENT',
          stage: 'RESOLUTION_PROPOSAL',
        }),
      },
      failed: true,
    })
    return null
  }

  // NO SPAN FOR WORK THAT DID NOT RUN.
  //
  // An ineligible case never reached a model and never reached the gate on
  // this path, so there is nothing to report and a span would assert that an
  // attempt was made. langfuseHierarchy.test.js pins the exact span set for
  // precisely this reason, and knowledge-retrieval already follows the same
  // rule when there is no department to scope a search to.
  if (outcome.gate === null) return outcome

  const offered = outcome.outcome === PROPOSAL_OUTCOMES.OFFERED

  trace?.record({
    name: 'resolution-proposal',
    type: 'span',
    parentSpanId,
    startMs: startedAt,
    endMs: Date.now(),
    attributes: {
      grievanceId: grievance.id,
      proposalOutcome: outcome.outcome,
      proposalReason: outcome.reason,
      proposalOffered: offered,
      // The gate's answer, stated on the span itself. decisionAttributes
      // derives the rationale and the auto-resolution outcome but does not
      // emit these four - the policy-gate span sets them the same way.
      requestedAction: 'AUTO_RESOLVE',
      decision: outcome.gate.decision,
      ruleId: outcome.gate.ruleId,
      requiresHumanReview: outcome.gate.requiresHumanReview,
      // The model's confidence in its OWN draft, or absent. Never the
      // category-match confidence, and never a substitute for a missing one.
      confidence: outcome.confidence ?? undefined,
      // The model that wrote the draft, or absent when none did.
      model: outcome.model ?? undefined,
      categoryId: outcome.gate.categoryId,
      // The gate's own answer, through the same derivation every other
      // decision uses. On this path requestedAction is AUTO_RESOLVE, so
      // autoResolutionOutcome finally reports something other than
      // NOT_REQUESTED - which is the whole point of the M2 work.
      ...decisionAttributes({ ...outcome.gate, requestedAction: 'AUTO_RESOLVE' }, {
        caller: 'PIPELINE',
        callee: 'RESOLUTION_AGENT',
        stage: 'RESOLUTION_PROPOSAL',
      }),
    },
  })

  // --- the audit row ------------------------------------------------------
  //
  // Append-only, and separate from the CLASSIFY row written by
  // persistAssessment. It must NOT go through saveAssessmentWithAudit, which
  // would overwrite the grievance's policy columns with this AUTO_RESOLVE
  // decision and lose the classification that actually governs the case.
  try {
    appendAudit(
      {
        actor: 'AI_SYSTEM',
        at,
        action: 'AUTO_RESOLVE',
        decision: outcome.gate.decision,
        ruleId: outcome.gate.ruleId,
        requiresHumanReview: outcome.gate.requiresHumanReview,
        anonymiseIdentity: outcome.gate.anonymiseIdentity,
        agent: 'resolution-agent',
        // The model that produced the draft, or null. Never invented: a
        // refusal for want of a model names no model.
        model: outcome.model,
        confidence: outcome.confidence ?? undefined,
        categoryId: outcome.gate.categoryId,
        recordId: grievance.id,
        traceId: trace?.correlationId() ?? null,
      },
      { grievanceId: grievance.id },
    )
  } catch (error) {
    // Reported, never swallowed silently - the same stance persistAssessment
    // takes. The citizen's case is unaffected either way.
    console.error(`[audit] resolution proposal NOT recorded for ${grievance.id}: ${error.message}`)
  }

  // --- the draft, for the officer -----------------------------------------
  if (!offered || outcome.proposedText === null) return outcome

  try {
    addTimelineEvent(grievance.id, {
      at,
      actor: 'Resolution Agent',
      action: 'Proposed a resolution for officer approval',
      note: outcome.proposedText,
      // 'ai', NOT 'human'. policy/reviewState.js discharges a human-review
      // demand only on a type:'human' event from an Officer, so labelling an
      // agent's draft as human would let the agent clear a case out of the
      // review queue with nobody having looked at it.
      type: 'ai',
    })
    recordAgentRun({
      agent: 'Resolution Agent',
      grievanceId: grievance.id,
      action: 'proposed-resolution',
      detail: `Draft awaiting officer approval (${outcome.gate.decision}/${outcome.gate.ruleId}).`,
      createdAt: at,
    })
  } catch (error) {
    console.warn(`[resolution] draft not stored for ${grievance.id}: ${classifyError(error)}`)
  }

  return outcome
}

function observeDuplicatesSafely(grievance, assessed, at) {
  if (assessed?.ok !== true) return null

  try {
    return observeDuplicates(
      {
        id: grievance.id,
        // From the assessment that just ran, not from the stale row.
        categoryId: assessed.assessment?.categoryId ?? null,
        title: grievance.title,
        description: grievance.description,
        location: grievance.location,
        broadLocationTaluka: grievance.broadLocationTaluka ?? null,
        createdAt: grievance.createdAt,
      },
      { actor: 'AI_SYSTEM', at },
    )
  } catch (error) {
    // Only the message. Never complaint text, never a candidate reference.
    console.warn(`[duplicate-policy] observation skipped: ${error.message}`)
    return null
  }
}

function recordAssessment(
  grievance,
  at,
  agent = 'triage-agent',
  trace = null,
  parentSpanId = null,
  // Where the confidence the gate is about to read came from. Observation
  // only: it is never passed to assessGrievance and cannot affect any
  // decision. Defaults to null, in which case the provenance attribute simply
  // says nothing rather than guessing.
  classificationSource = null,
  // A category id the ROUTE already checked against the official master.
  //
  // Passed as a parameter rather than read off the grievance row, because the
  // row's own category_id is written FROM this assessment - taking it from
  // there would make the trusted selection depend on the value it is supposed
  // to produce. Null on every path that has no verified selection, which is
  // every path that existed before.
  verifiedCategoryId = null,
) {
  const assessmentStartedAt = Date.now()
  const assessment = assessGrievance(
    {
      title: grievance.title,
      description: grievance.description,
      // Untrusted citizen text. Only the keyword tier may use it.
      category: grievance.category,
      // Server-verified selection, when the citizen picked from the official
      // list. Absent on every other path.
      verifiedCategoryId,
      priority: grievance.priority,
      createdAt: grievance.createdAt,
      aiConfidence: grievance.aiConfidence,
      status: grievance.status,
      timeline: grievance.timeline,
      requestedAction: 'CLASSIFY',
      // The official place this complaint was recognised as coming from,
      // resolved at intake. Read through its own narrow accessor rather than
      // from the grievance projection, which deliberately does not carry it.
      // Null whenever the text named no official taluka - no local rule can
      // apply then.
      taluka: getGrievanceTaluka(grievance.id),
    },
    {
      lookups: getLookups(),
      // The ACTIVE policy version's local rule, looked up once the category is
      // known. Returns null when no version is activated, when the place did
      // not resolve, or when no rule covers this pair - all of which the
      // supplied README defines as "master defaults".
      getLocalRule: (categoryId, taluka) => getActivePolicyLocalRule(categoryId, taluka),
    },
    { now: at },
  )

  // The policy gate ran and produced a decision. Recorded AFTER the fact: the
  // gate is a pure function that knows nothing about tracing, and nothing here
  // can alter what it decided.
  trace?.record({
    name: 'policy-gate',
    type: 'span',
    parentSpanId,
    startMs: assessmentStartedAt,
    endMs: Date.now(),
    attributes: {
      grievanceId: grievance.id,
      decision: assessment.decision,
      ruleId: assessment.ruleId,
      requestedAction: assessment.requestedAction,
      requiresHumanReview: assessment.requiresHumanReview,
      anonymiseIdentity: assessment.anonymiseIdentity,
      categoryId: assessment.categoryId,
      categoryMatchedOn: assessment.categoryMatchedOn,
      confidence: assessment.confidence,
      observeOnly: assessment.observeOnly,
      enforceable: assessment.enforceable,
      lookupsReady: assessment.lookupsReady,
      slaDays: assessment.slaDays,
      escalationLevel: assessment.escalationLevel,
      shouldEscalate: assessment.shouldEscalate,
      // THE HANDOFF THE PROBLEM STATEMENT ASKS FOR BY NAME: the triage agent
      // put this case to the policy gate. The rationale is a fixed code for
      // the rule that fired, and the auto-resolution outcome says plainly
      // whether automated resolution was approved, refused, sent to a human
      // or - as on a CLASSIFY request - never asked for at all.
      ...decisionAttributes(assessment, {
        caller: 'TRIAGE_AGENT',
        callee: 'POLICY_GATE',
        stage: 'POLICY_GATE',
        classificationSource,
      }),
    },
  })

  // An identity-hidden case must not carry its reference number off-site.
  if (trace && assessment.anonymiseIdentity === true) trace.identityHidden = true

  const persisted = persistAssessment(grievance.id, assessment, at, agent, trace, parentSpanId)

  // --- the dynamic intake questions (HackFusion extension 01) --------------
  //
  // HERE, AND NOT EARLIER, BECAUSE THE CATEGORY IS THE QUESTION LIST. Which
  // fields a complaint must answer comes from required_fields on its resolved
  // category, and the category does not exist until the line above has run.
  // The answers themselves were already stored verbatim at creation, so
  // nothing is at risk in the interval - what happens now is the JUDGEMENT.
  //
  // RE-TRIAGE RE-JUDGES, ON PURPOSE. recordAssessment runs again when a
  // citizen edits a complaint, and a changed category legitimately changes
  // which questions are owed. The escalation sweep does NOT call this path,
  // so a case sitting past its deadline does not accumulate a history row
  // every time the clock is checked.
  //
  // IT CAN NEVER BREAK AN INTAKE. A failure here is swallowed deliberately:
  // the complaint, its reference number and its assessment are already
  // persisted, and losing all of that because a question list could not be
  // evaluated would be the exact failure the brief warns against - "request
  // missing information without losing a report".
  try {
    recordAnswers(grievance.id, assessment.categoryId, undefined, {
      source: 'INTAKE',
      at,
    })
  } catch {
    /* answers are already stored verbatim; the verdict can be recomputed */
  }

  return persisted
}

/**
 * Persist an assessment together with its audit record, atomically.
 *
 * On failure NOTHING is written - not the policy columns, not the audit row -
 * so the grievance keeps NULL in every official column, which is the honest
 * value for "not evaluated". The failure is recorded as an agent run so it is
 * visible in the admin activity feed rather than only in a server log, and the
 * caller is told the assessment did not complete.
 *
 * The grievance itself is already committed and is left alone: it is the
 * citizen's submission, and discarding it because an audit row failed would
 * lose their reference number.
 *
 * @returns {{ok: boolean, assessment: object, error?: Error}}
 */
function persistAssessment(grievanceId, assessment, at, agent, trace = null, parentSpanId = null) {
  const persistStartedAt = Date.now()
  const fields = {
    categoryId: assessment.categoryId,
    subcategory: assessment.subcategory,
    departmentId: assessment.departmentId,
    slaDays: assessment.slaDays,
    policyDecision: assessment.decision,
    policyReason: assessment.ruleId,
    // WHICH SNAPSHOT PRODUCED THIS DECISION. Null until a policy version has
    // been activated, which is the honest value for a case evaluated against
    // the original three-file dataset.
    appliedPolicyVersion: assessment.effectivePolicy?.policyVersion ?? null,
  }

  // THE PUBLISHED DEADLINE FOLLOWS THE OFFICIAL POLICY, ONCE THERE IS ONE.
  //
  // `due_at` is written at creation from the per-priority table - 48 hours for
  // a medium case - because that is all the system knows before the category
  // has been resolved. It was then never updated, so the date shown to a
  // citizen and used by the legacy SLA monitor had no relationship to the
  // category master's sla_days at all: a 5-day category and a 2-day category
  // both published 48 hours.
  //
  // Now that the assessment resolves an EFFECTIVE deadline - master sla_days,
  // overlaid by this place's local rule, and anchored to the ORIGINAL
  // createdAt (G2) - that is the honest value to publish.
  //
  // ONLY WHEN ONE WAS GENUINELY ESTABLISHED. A case with no resolved category,
  // unusable lookups or an unparseable timestamp yields null here, and the
  // existing priority-derived value is left exactly as it was rather than
  // being replaced by nothing.
  if (typeof assessment.dueAt === 'string' && assessment.dueAt !== '') {
    fields.dueAt = assessment.dueAt
  }

  try {
    saveAssessmentWithAudit(
      grievanceId,
      fields,
      toAuditContext(assessment, {
        at,
        agent,
        model: null, // never invented; the rule engine is not a model
        recordId: grievanceId,
        // Correlates this audit row with the external trace. Audit
        // persistence and trace export remain entirely separate operations:
        // this is a string, not a dependency on Langfuse being reachable.
        //
        // correlationId() returns null when tracing is unconfigured, so the
        // audit never points at a trace that was never created.
        traceId: trace?.correlationId() ?? null,
      }),
      { grievanceId },
    )
    trace?.record({
      name: 'audit-persist',
      type: 'span',
      parentSpanId,
      startMs: persistStartedAt,
      endMs: Date.now(),
      attributes: {
        grievanceId,
        auditPersisted: true,
        ...decisionAttributes(null, {
          caller: 'POLICY_GATE',
          callee: 'AUDIT_LOG',
          stage: 'AUDIT_PERSIST',
        }),
      },
    })
    return { ok: true, assessment }
  } catch (error) {
    trace?.record({
      name: 'audit-persist',
      type: 'span',
      parentSpanId,
      startMs: persistStartedAt,
      endMs: Date.now(),
      attributes: {
        grievanceId,
        auditPersisted: false,
        errorCategory: classifyError(error),
        ...decisionAttributes(null, {
          caller: 'POLICY_GATE',
          callee: 'AUDIT_LOG',
          stage: 'AUDIT_PERSIST',
        }),
      },
      failed: true,
    })
    console.error(`[audit] assessment NOT recorded for ${grievanceId}: ${error.message}`)
    try {
      recordAgentRun({
        agent: 'Policy Gate',
        grievanceId,
        action: 'assessment-not-recorded',
        detail: `Audit persistence failed (${error.name}); no policy decision was stored.`,
        createdAt: at,
      })
    } catch {
      // The activity feed is best-effort. The assessment is still reported as
      // failed through the return value below.
    }
    return { ok: false, assessment, error }
  }
}

/**
 * True while a sweep is executing. Module-level and PROCESS-LOCAL: it says
 * nothing about a second application instance sharing the same database,
 * which has no coordination of any kind. Single-instance is the supported
 * configuration.
 *
 * Declared BEFORE its reader: `let` is hoisted but sits in the temporal dead
 * zone until this line runs, so a sweep triggered during module evaluation
 * would throw a ReferenceError if this appeared further down.
 */
let sweepInFlight = false

/**
 * Escalate the cases the Step 9D dual clock says are due.
 *
 * ELIGIBILITY comes from assessGrievance().shouldEscalate, which is the
 * authority. The legacy needsEscalation() predicate is deliberately NOT used:
 * it decided eligibility from the priority clock alone, and its only
 * idempotency guard was `status === 'escalated'` - the very write D3 removed.
 * Dropping that write without moving the trigger left nothing to stop a
 * re-escalation, so an overdue case was escalated on every tick of the
 * 60-second sweep.
 *
 * IDEMPOTENCY is now per LEVEL, derived by Step 9D from the escalation events
 * already on the timeline. The assessment is computed BEFORE this sweep's own
 * event is written, so the new event cannot mask the decision that produced
 * it. PRE_BREACH and BREACHED each fire at most once, and a genuine breach
 * after an earlier pre-breach alert still escalates.
 *
 * OBSERVE-ONLY (D1): shouldEscalate already requires `enforceable`, so when
 * the official lookups are unavailable no escalation happens at all. Nothing
 * is escalated on untrusted policy data.
 *
 * STATUS (D3) is never written here.
 */
export function runEscalationSweep(now = Date.now()) {
  // RE-ENTRANCY GUARD.
  //
  // Today this is belt and braces: the sweep is fully synchronous, so the
  // 60-second timer in index.js and the admin POST /api/agents/sla-sweep
  // route cannot interleave - each runs to completion on the event loop.
  // That property is what currently prevents a case being escalated twice,
  // and nothing in the code says so, which makes it easy to lose: the moment
  // any part of this function becomes `async`, two sweeps CAN overlap and
  // both can pass the timeline idempotency check before either writes its
  // event.
  //
  // So the guard is written now, while it is provably a no-op, rather than
  // after someone has introduced the bug. An overlapping call declines and
  // returns no escalations; it never double-escalates and never throws.
  if (sweepInFlight) {
    console.warn('[sla] a sweep is already running; this overlapping call was skipped')
    return []
  }
  sweepInFlight = true
  try {
    return runEscalationSweepInner(now)
  } finally {
    // finally, not a trailing assignment: a throw from the sweep must not
    // leave the guard stuck on and silently disable every future sweep.
    sweepInFlight = false
  }
}

/** The sweep itself. Unchanged behaviour; synchronous, exactly as before. */
function runEscalationSweepInner(now) {
  const nowIso = new Date(now).toISOString()
  const lookups = getLookups()
  const escalated = []

  // TRACING NOTES, both deliberate.
  //
  // 1. AN IDLE SWEEP EXPORTS NOTHING. This runs every 60 seconds, so recording
  //    a root unconditionally would publish ~1440 empty traces a day and bury
  //    the ones that matter. The root is recorded only when the sweep actually
  //    escalated something, or when it failed. Trace.end() is already a no-op
  //    with no observations.
  //
  // 2. NO REFERENCE NUMBER ON THE PER-CASE SPANS this function writes. One
  //    sweep covers many citizens, while identity hiding is a per-TRACE flag,
  //    so a single trace cannot hide one case's reference number and show
  //    another's. The spans below therefore carry policy metadata only.
  //    persistAssessment's own audit-persist span does include the id, so if
  //    ANY escalated case requires anonymisation the whole trace is marked
  //    hidden BEFORE that call, and every id in it is dropped at export.
  //    Correlation still works in the useful direction: each audit row stores
  //    this sweep's trace id.
  const trace = startTrace('escalation-sweep')
  const rootSpanId = trace.reserveSpanId()
  const sweepStartedAt = Date.now()

  let finished = false
  const finishTrace = (failed) => {
    if (finished) return
    finished = true
    if (escalated.length > 0 || failed) {
      trace.record({
        name: 'escalation-sweep',
        type: 'span',
        spanId: rootSpanId,
        parentSpanId: null, // the root, by definition
        startMs: sweepStartedAt,
        endMs: Date.now(),
        // The stage, and nothing else. No attribute is added for the number of
        // cases escalated: the allowlist has no entry for one, and widening it
        // merely to make tracing nicer is not allowed. The stage is different
        // - it is what lets a reader tell this root apart from an intake root
        // without parsing the span name, which is the reconstruction the
        // problem statement asks for.
        attributes: { pipelineStage: 'ESCALATION_SWEEP' },
        failed,
      })
    }
    // Fire and forget. A sweep must complete whether or not Langfuse is
    // reachable, so delivery is never awaited and never checked here.
    trace.end()
  }

  // EXTENSION 05 RUNS WHATEVER THE ESCALATION PASS DID.
  //
  // The two are independent: one chases departments that have run out of
  // time, the other chases citizens who have not replied. An earlier version
  // put the silence pass inside the try below, which meant a single
  // unreadable grievance in the escalation loop silently cancelled every
  // reminder in the system for that minute - a failure in one feature
  // disabling another, with nothing said about it.
  //
  // So the escalation error is CAUGHT AND HELD, the silence pass runs, and
  // the original error is then rethrown unchanged so the sweep still fails
  // exactly as loudly as it did before.
  let sweepError = null
  try {
    sweep({ nowIso, now, lookups, escalated, trace, rootSpanId })
  } catch (error) {
    sweepError = error
  }

  // EXTENSION 07 AT TASK LEVEL, AS ITS OWN PASS.
  //
  // Not folded into the grievance loop above, and not gated on it: a task
  // climbs its own ladder on its own deadline, and a complaint whose
  // grievance-level ladder has nothing to do may still own a department task
  // that is badly overdue. Walking the tasks separately is also the only way
  // the pass stays cheap - it is one indexed query over non-terminal tasks
  // rather than a per-case task lookup for every open complaint.
  //
  // NEVER FATAL. A task escalation failing must not stop the grievance-level
  // escalation from being reported, nor the silence pass from running.
  try {
    sweepTaskOwnership(nowIso, lookups)
  } catch (error) {
    console.warn(`[task-ladder] task pass failed: ${classifyError(error)}`)
  }

  // Its own pass, not folded into the loop above, because it iterates a
  // DIFFERENT set: the follow-up queue is an indexed query over cases whose
  // latest answer event is unsatisfied, which on a healthy system is a handful
  // of rows, while the escalation loop walks every open case.
  //
  // NEVER FATAL. A reminder failing must not stop escalation being reported.
  try {
    sweepSilentCitizens(nowIso, trace, rootSpanId)
  } catch (error) {
    console.warn(`[silence] follow-up pass failed: ${classifyError(error)}`)
  }

  if (sweepError) {
    // Escalation is the safety net of the whole system. The trace is closed so
    // the failure is visible, and the error is rethrown unchanged.
    finishTrace(true)
    throw sweepError
  }

  finishTrace(false)
  return escalated
}

/**
 * Move every overdue DEPARTMENT TASK up its own ladder (extension 07, task
 * level).
 *
 * INDEPENDENT OF THE GRIEVANCE LADDER IN EVERY DIRECTION. It reads tasks, not
 * complaints; it decides from each task's own deadline and its own append-only
 * escalation history; and it writes only to that task and that history. No
 * parent grievance's status, owner, deadline or timeline is touched here, and
 * a legacy complaint with no tasks is not visited at all - so the existing
 * grievance-level behaviour is exactly what it was.
 *
 * PER-TASK FAILURE IS CONTAINED: one unreadable task must not stop the rest
 * being assessed.
 *
 * @returns {Array} the tasks this pass actually escalated
 */
export function sweepTaskOwnership(nowIso, lookups = getLookups()) {
  const moved = []
  const { tasks, truncated, limit } = listEscalatableTasks()
  if (truncated) {
    // SAID OUT LOUD. More tasks were eligible than this pass will look at, so
    // some overdue work is NOT being assessed this minute. Oldest-first means
    // the backlog is served before new arrivals, but a cap that reported
    // nothing would let an overdue task sit unescalated indefinitely with no
    // trace of why.
    console.warn(
      `[task-ladder] more than ${limit} escalatable tasks; ${limit} assessed this pass, the rest wait for the next`,
    )
  }
  for (const task of tasks) {
    try {
      // The issue's official category, when the task came from one. It decides
      // the per-rung hours in the category master. A manually created task has
      // no issue and therefore no category: the ladder then has no official
      // hours to work from and declines, which is the fail-closed behaviour
      // the rest of the policy layer uses.
      const issue = task.issueId ? getIssue(task.issueId) : null
      const categoryId = issue?.categoryId ?? null

      // The backstop for notices that never went out, on the row as loaded,
      // before this iteration changes anything.
      reconcileTaskNotices({ ...task, categoryId }, { now: nowIso })

      const result = escalateTaskOwnership(
        { task: { ...task, categoryId }, trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED, categoryId },
        { lookups },
        { now: nowIso },
      )
      if (result.applied) moved.push(result)
    } catch (error) {
      console.warn(`[task-ladder] ${task.id} not assessed: ${classifyError(error)}`)
    }
  }
  return moved
}

/**
 * Chase, or hand over, every case whose citizen has gone quiet (extension 05).
 *
 * THE QUEUE IS THE SCOPE. listSilentCases returns open cases whose LATEST
 * answer event is unsatisfied, ordered oldest-asked first, so this pass does
 * not touch a case that has answered or one that is finished.
 *
 * PER-CASE FAILURE IS CONTAINED. One case that cannot be written must not
 * stop the rest being chased, and nothing here may throw into the escalation
 * sweep that calls it.
 *
 * NOTHING IN THIS PASS CLOSES, RESOLVES OR DOWNGRADES ANYTHING. See the header
 * of agents/silenceFollowUp.js - silence is not agreement, and the only
 * grievance column written anywhere in it is updated_at.
 *
 * @returns {{reminded: number, flagged: number}}
 */
export function sweepSilentCitizens(nowIso, trace = null, parentSpanId = null) {
  const result = { reminded: 0, flagged: 0, examined: 0 }
  const startedAt = Date.now()

  for (const row of listSilentCases()) {
    result.examined += 1
    try {
      // The queue returns identifiers only; followUpOnSilence loads the case
      // and its answer history, which is what the decision actually needs.
      const outcome = followUpOnSilence({ grievanceId: row.id }, {}, { now: nowIso })
      if (!outcome.applied) continue
      if (outcome.action === SILENCE_ACTIONS.REMIND) result.reminded += 1
      if (outcome.action === SILENCE_ACTIONS.HUMAN_REVIEW) result.flagged += 1
    } catch (error) {
      console.warn(`[silence] ${row.id} not followed up: ${classifyError(error)}`)
    }
  }

  // ONE SPAN, AND ONLY WHEN SOMETHING HAPPENED.
  //
  // The same rule the escalation root follows: this runs every sixty seconds,
  // so recording a span unconditionally would publish ~1440 empty traces a day
  // and bury the ones that matter.
  //
  // IT CARRIES NO REFERENCE NUMBER AND NO COUNT. One pass covers many
  // citizens, and identity hiding is a per-TRACE flag, so a single span cannot
  // hide one case's id and show another's - which is why the escalation sweep
  // puts no ids on its own per-case spans either. The stage is the only
  // attribute, and it is already on the allowlist. What a reader gets is
  // "the silence pass ran inside this sweep", which is the reconstruction that
  // was missing, with nothing about any individual complainant.
  if (trace && (result.reminded > 0 || result.flagged > 0)) {
    try {
      trace.record({
        name: 'silence-follow-up',
        type: 'span',
        spanId: trace.reserveSpanId(),
        parentSpanId,
        startMs: startedAt,
        endMs: Date.now(),
        attributes: { pipelineStage: 'ESCALATION_SWEEP' },
        failed: false,
      })
    } catch (error) {
      console.warn(`[silence] span not recorded: ${classifyError(error)}`)
    }
  }

  return result
}

/** The timeline action that records a pre-emptive alert, and makes it idempotent. */
export const RISK_ALERT_ACTION = 'Flagged as likely to miss its deadline'

/**
 * Raise a pre-emptive alert on a case that has NOT escalated yet.
 *
 * WHAT THE PROBLEM STATEMENT ASKS FOR: "identify cases likely to breach their
 * deadline... and raise an escalation alert BEFORE the delay occurs." The
 * escalation clock already acts at 80% of the window, which is early but is
 * still a reaction to this case's own clock. This is the other half: a case
 * whose own clock looks fine, in a department whose recorded history says a
 * case like it does not finish inside the window.
 *
 * IT DOES NOT TOUCH ESCALATION, AND THAT IS THE POINT.
 *
 * No threshold is lowered, no escalation level is assigned, and
 * policy/escalationClock.js is not consulted differently. Escalation is the
 * safety net of the whole system and its timing is pinned by its own suite;
 * changing when it fires to serve a new feature would put a tested guarantee
 * at risk for a convenience. This is a SEPARATE, ADDITIVE signal with its own
 * timeline action, and a case can carry it without being escalated.
 *
 * THE CITIZEN IS NOT TOLD. "Your complaint may be late" is not useful to
 * someone waiting, it is not something the department has decided, and it is
 * not what the brief asks for - the alert is for the people who can act on it.
 * It is written to the case and surfaced through /api/insights/at-risk, which
 * is the supervisor's view.
 *
 * ONCE PER CASE. The timeline is checked for an existing alert before writing,
 * the same way the escalation event makes its own level idempotent - a sweep
 * runs repeatedly, and an alert repeated every minute is noise that trains a
 * supervisor to ignore it.
 *
 * EVERY FAILURE IS SWALLOWED, as duplicate observation and retrieval already
 * do. A sweep must complete.
 */
function raiseRiskAlertSafely(grievance, assessment, departmentRisk, nowIso, trace, parentSpanId) {
  try {
    if (!departmentRisk || departmentRisk.size === 0) return
    // Only an open case can be at risk of missing a deadline.
    if (grievance.status === 'resolved') return

    const department = departmentRisk.get(assessment.departmentId ?? null)
    if (!department || department.level !== 'HIGH') return

    const risk = assessCaseBreachRisk(
      { createdAt: grievance.createdAt, dueAt: grievance.dueAt },
      department,
      { now: nowIso },
    )
    // ALREADY_OVERDUE is not pre-emptive, and the escalation clock owns it.
    if (risk.level !== 'HIGH' || risk.reason === 'ALREADY_OVERDUE') return

    const already = (grievance.timeline ?? []).some(
      (event) => event?.action === RISK_ALERT_ACTION,
    )
    if (already) return

    addTimelineEvent(grievance.id, {
      at: nowIso,
      actor: 'Escalation Agent',
      action: RISK_ALERT_ACTION,
      // The evidence, in words, and no prediction: a median and an SLA are
      // both recorded facts. policy/riskModel.js refuses to produce anything
      // that would read as a probability, and this sentence must not either.
      note:
        `This department resolved its last ${department.sampleSize} comparable cases in a ` +
        `median of ${department.medianDays} days, against an official window of ` +
        `${department.slaDays} days. Raised before the deadline, for review.`,
      // 'ai', NOT 'human': policy/reviewState.js discharges a human-review
      // demand only on an Officer action, and an agent's warning must not be
      // able to clear a case out of anyone's queue.
      type: 'ai',
    })

    recordAgentRun({
      agent: 'Escalation Agent',
      grievanceId: grievance.id,
      action: 'risk-alert',
      detail: `Median ${department.medianDays}d vs SLA ${department.slaDays}d over ${department.sampleSize} cases.`,
      createdAt: nowIso,
    })

    trace?.record({
      name: 'risk-alert',
      type: 'span',
      parentSpanId,
      startMs: Date.now(),
      endMs: Date.now(),
      attributes: {
        grievanceId: grievance.id,
        categoryId: assessment.categoryId,
        slaDays: assessment.slaDays,
        ...decisionAttributes(null, {
          caller: 'ESCALATION_AGENT',
          callee: 'RISK_MODEL',
          stage: 'RISK_ALERT',
        }),
      },
    })
  } catch (error) {
    // A category only. Never the complaint, never the citizen.
    console.warn(`[risk] alert skipped: ${classifyError(error)}`)
  }
}

/** The sweep body. Behaviour is unchanged; the trace is observation only. */
function sweep({ nowIso, now, lookups, escalated, trace, rootSpanId }) {
  // Department history, read ONCE for the whole sweep rather than per case.
  // An empty map when the official history is not loaded, which makes every
  // alert check below a no-op - the honest behaviour when there is nothing to
  // reason from.
  const departmentRisk = new Map()
  try {
    for (const entry of departmentRiskStats()) {
      departmentRisk.set(entry.departmentId, assessDepartmentDelay(entry))
    }
  } catch (error) {
    console.warn(`[risk] department history unavailable: ${classifyError(error)}`)
  }

  for (const grievance of listGrievances()) {
    // EXTENSION 07: HAS THE CURRENT OWNER RUN OUT OF TIME?
    //
    // ASKED FOR EVERY CASE, BEFORE the SLA assessment below and outside its
    // `continue`. The two answer different questions and must not share a
    // gate: the SLA clock asks whether the CITIZEN's deadline is in danger and
    // fires at most once per NONE/PRE_BREACH/BREACHED level, while this asks
    // whether the person who currently holds the case missed THEIR window. A
    // case sitting with a supervisor whose twelve hours have expired needs to
    // move up even though its SLA level has not changed since the last sweep -
    // and under the old gate it never would have been asked.
    //
    // CHEAP WHEN THERE IS NOTHING TO DO: for a case inside its window this is
    // a timeline scan and a date comparison, with no write and no
    // notification. Idempotency is derived from the timeline by the ladder
    // itself, so a sweep every sixty seconds cannot escalate the same case
    // twice for the same reason.
    //
    // NEVER FATAL TO THE SWEEP. Escalation is the safety net of the whole
    // system; a ladder failure on one case must not stop the remaining cases
    // being assessed.
    //
    // THE ROW IS PASSED IN. listGrievances has already run attachTimeline, so
    // the grievance in hand carries everything the ladder reads. Letting it
    // look the case up again cost a second row read and a second timeline
    // query for every case, every minute.
    try {
      // FIRST, THE SAFETY NET FOR NOTICES THAT NEVER WENT OUT.
      //
      // Escalation is transactional, so a case is never half escalated - but
      // its notifications are sent after that transaction commits and cannot
      // be rolled back with it. If the process stopped in between, the case
      // sits on the right rung with nobody told, and no later sweep would
      // notice: it would see a correctly escalated case inside a fresh
      // deadline and move on.
      //
      // Run BEFORE the escalation, on the row as it was loaded, so it is
      // always reasoning about a settled state rather than one this same
      // iteration is in the middle of changing. A notice missed by the
      // escalation below is therefore picked up by the NEXT sweep, which is
      // the right latency for a backstop that exists to catch a crash.
      //
      // For the vast majority of cases - those still with their duty officer
      // - it returns at the first line without a query.
      reconcileOwnershipNotices(grievance, { now: nowIso })

      escalateOwnership(
        {
          grievanceId: grievance.id,
          grievance,
          trigger: ESCALATION_TRIGGERS.DEADLINE_MISSED,
        },
        { lookups },
        { now: nowIso },
      )
    } catch (error) {
      console.warn(`[ladder] ${grievance.id} not assessed: ${classifyError(error)}`)
    }

    const assessment = assessGrievance(
      {
        title: grievance.title,
        description: grievance.description,
        category: grievance.category,
        priority: grievance.priority,
        createdAt: grievance.createdAt,
        aiConfidence: grievance.aiConfidence,
        status: grievance.status,
        // The timeline as it stands BEFORE this sweep writes anything.
        timeline: grievance.timeline,
        requestedAction: 'CLASSIFY',
      },
      { lookups },
      { now: nowIso },
    )

    if (!assessment.shouldEscalate) {
      // NOT YET ESCALATING - which is exactly when a pre-emptive alert is
      // worth raising. See raiseRiskAlertSafely.
      raiseRiskAlertSafely(grievance, assessment, departmentRisk, nowIso, trace, rootSpanId)
      continue
    }

    // An identity-hidden case must not carry its reference number off-site,
    // and identity hiding is per TRACE, so one such case hides the ids for
    // the whole sweep. Set BEFORE persistAssessment, whose audit-persist span
    // includes the id; redaction runs at export, so earlier spans are covered
    // too.
    if (assessment.anonymiseIdentity === true) trace.identityHidden = true

    const caseStartedAt = Date.now()
    const caseSpanId = trace.reserveSpanId()

    const event = buildEscalationEvent(grievance, now)
    // DECISION D3: the grievance's own status is preserved. Escalation is
    // recorded as its own timeline event and audit record, not by overwriting
    // open/in-progress with 'escalated' - which destroyed the real status and
    // left the case unable to ever escalate again.
    updateGrievance(grievance.id, {
      assignedAgent: 'Escalation Agent',
      updatedAt: event.at,
    })
    // This event is what makes the level idempotent on the next sweep.
    addTimelineEvent(grievance.id, event)

    // One child per case that actually escalated, carrying the escalation
    // decision only. Every attribute here is already on the 33-entry
    // allowlist and none of them can identify a complainant.
    trace.record({
      name: 'escalation-decision',
      type: 'span',
      spanId: caseSpanId,
      parentSpanId: rootSpanId,
      startMs: caseStartedAt,
      endMs: Date.now(),
      attributes: {
        escalationLevel: assessment.escalationLevel,
        escalationReason: assessment.escalationReason,
        shouldEscalate: assessment.shouldEscalate,
        priority: assessment.priority,
        slaSource: assessment.slaSource,
        slaAssessable: assessment.slaAssessable,
        slaDays: assessment.slaDays,
        decision: assessment.decision,
        ruleId: assessment.ruleId,
        requiresHumanReview: assessment.requiresHumanReview,
        observeOnly: assessment.observeOnly,
        enforceable: assessment.enforceable,
        // The escalation agent put this case to the policy gate. No
        // classification source is passed: the stored confidence came from a
        // triage that ran at some earlier time, and this function does not
        // know which engine produced it. Saying nothing is the honest answer;
        // inventing an origin would be a false provenance claim.
        ...decisionAttributes(assessment, {
          caller: 'ESCALATION_AGENT',
          callee: 'POLICY_GATE',
          stage: 'ESCALATION_DECISION',
        }),
      },
    })

    persistAssessment(grievance.id, assessment, event.at, 'escalation-agent', trace, caseSpanId)
    recordAgentRun({
      agent: 'Escalation Agent',
      grievanceId: grievance.id,
      action: 'escalated',
      detail: `${assessment.escalationLevel}: ${event.note}`,
      createdAt: event.at,
    })
    // Stored owner of the record, and a fully automatic sweep, so the
    // provenance is the recipient directory and the actor is the system.
    if (grievance.userId) {
      notifyWithPolicy(
        {
          userId: grievance.userId,
          grievanceId: grievance.id,
          title: 'Complaint escalated',
          message: `Your complaint ${grievance.id} has been escalated for priority review.`,
          type: 'escalated',
          createdAt: event.at,
        },
        {
          actor: 'AI_SYSTEM',
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          // The category resolved by THIS assessment, not the one on the row
          // that was loaded before the sweep ran. The row's value is stale on
          // a first escalation - still null - which would skip evaluation at
          // the very moment policy genuinely was available.
          categoryId: assessment.categoryId ?? null,
          grievanceId: grievance.id,
        },
      )
    }
    escalated.push(grievance.id)
  }

  return escalated
}
