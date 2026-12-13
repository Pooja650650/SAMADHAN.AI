import { SLA_BY_PRIORITY } from '../constants.js'
import { getLookups } from '../data/lookupStore.js'
import { isLlmEnabled, triageWithLlm } from '../llm.js'
import {
  addTimelineEvent,
  createGrievance,
  createNotification,
  getGrievance,
  listGrievances,
  nextSequence,
  recordAgentRun,
  saveAssessmentWithAudit,
  updateGrievance,
  workloadByOfficer,
} from '../repository.js'
import { assessGrievance, toAuditContext } from './assessment.js'
import { buildEscalationEvent } from './escalation.js'
import { routeGrievance } from './routing.js'
import { buildTriageEvent, triageWithRules } from './triage.js'

// The orchestration layer. Each step records an agent run and a timeline event,
// so the UI can show exactly what the AI did and when.

async function classify(input, options) {
  if (isLlmEnabled()) {
    try {
      const result = await triageWithLlm(input)
      if (result) return result
    } catch (error) {
      console.warn(`[llm] triage failed, using rules: ${error.message}`)
    }
  }

  return triageWithRules(input, options)
}

export async function runIntake(payload, { userId = null } = {}) {
  const triage = await classify(payload, { respectExplicit: true })
  const createdAt = new Date().toISOString()
  const slaHours = SLA_BY_PRIORITY[triage.priority] ?? 48
  const id = `GRV-${new Date().getFullYear()}-${nextSequence()}`

  const grievance = createGrievance({
    ...payload,
    id,
    userId,
    status: 'open',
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

  recordAgentRun({
    agent: 'Triage Agent',
    grievanceId: id,
    action: 'classified',
    detail: `${triage.priority} priority · ${triage.category} · ${triage.aiConfidence}% confidence`,
    createdAt,
  })

  const routing = routeGrievance(grievance, workloadByOfficer())
  updateGrievance(id, {
    assignedTo: routing.assignedTo,
    assignedAgent: routing.assignedAgent,
    updatedAt: routing.event.at,
  })
  const routed = addTimelineEvent(id, routing.event)

  // Official-policy assessment. Additive: it records what policy says and
  // stores the official fields, but changes no status, priority, department or
  // assignment. When the official lookups are unavailable this is observe-only
  // (D1) and nothing is enforced.
  recordAssessment(routed, createdAt)

  recordAgentRun({
    agent: 'Routing Agent',
    grievanceId: id,
    action: 'assigned',
    detail: `to ${routing.assignedTo} in ${grievance.department}`,
    createdAt: routing.event.at,
  })

  return routed
}

export async function runReTriage(id) {
  const grievance = getGrievance(id)
  if (!grievance) return null

  const triage = await classify(grievance, { respectExplicit: false })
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
    detail: `${triage.priority} priority · ${triage.category} · ${triage.aiConfidence}% confidence`,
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
  recordAssessment(updated ?? getGrievance(id), now, 'triage-agent')

  return getGrievance(id)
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
function recordAssessment(grievance, at, agent = 'triage-agent') {
  const assessment = assessGrievance(
    {
      title: grievance.title,
      description: grievance.description,
      // Untrusted citizen text. Only the keyword tier may use it.
      category: grievance.category,
      priority: grievance.priority,
      createdAt: grievance.createdAt,
      aiConfidence: grievance.aiConfidence,
      status: grievance.status,
      timeline: grievance.timeline,
      requestedAction: 'CLASSIFY',
    },
    { lookups: getLookups() },
    { now: at },
  )

  return persistAssessment(grievance.id, assessment, at, agent)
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
function persistAssessment(grievanceId, assessment, at, agent) {
  const fields = {
    categoryId: assessment.categoryId,
    subcategory: assessment.subcategory,
    departmentId: assessment.departmentId,
    slaDays: assessment.slaDays,
    policyDecision: assessment.decision,
    policyReason: assessment.ruleId,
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
      }),
      { grievanceId },
    )
    return { ok: true, assessment }
  } catch (error) {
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
  const nowIso = new Date(now).toISOString()
  const lookups = getLookups()
  const escalated = []

  for (const grievance of listGrievances()) {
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

    if (!assessment.shouldEscalate) continue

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

    persistAssessment(grievance.id, assessment, event.at, 'escalation-agent')
    recordAgentRun({
      agent: 'Escalation Agent',
      grievanceId: grievance.id,
      action: 'escalated',
      detail: `${assessment.escalationLevel}: ${event.note}`,
      createdAt: event.at,
    })
    if (grievance.userId) {
      createNotification({
        userId: grievance.userId,
        grievanceId: grievance.id,
        title: 'Complaint escalated',
        message: `Your complaint ${grievance.id} has been escalated for priority review.`,
        type: 'escalated',
        createdAt: event.at,
      })
    }
    escalated.push(grievance.id)
  }

  return escalated
}
