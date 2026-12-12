import { SLA_BY_PRIORITY } from '../constants.js'
import { isLlmEnabled, triageWithLlm } from '../llm.js'
import {
  addTimelineEvent,
  createGrievance,
  createNotification,
  getGrievance,
  listGrievances,
  nextSequence,
  recordAgentRun,
  updateGrievance,
  workloadByOfficer,
} from '../repository.js'
import { buildEscalationEvent, needsEscalation } from './escalation.js'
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

  return updated
}

export function runEscalationSweep(now = Date.now()) {
  const candidates = listGrievances().filter((grievance) => needsEscalation(grievance, now))
  const escalated = []

  for (const grievance of candidates) {
    const event = buildEscalationEvent(grievance, now)
    updateGrievance(grievance.id, {
      status: 'escalated',
      assignedAgent: 'Escalation Agent',
      updatedAt: event.at,
    })
    addTimelineEvent(grievance.id, event)
    recordAgentRun({
      agent: 'Escalation Agent',
      grievanceId: grievance.id,
      action: 'escalated',
      detail: event.note,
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
