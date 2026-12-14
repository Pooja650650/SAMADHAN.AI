import { Router } from 'express'
import { runIntake } from '../agents/pipeline.js'
import {
  toCitizenGrievance,
  toCitizenSummary,
} from '../citizen.js'
import { PRIORITY_VALUES } from '../constants.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import {
  addTimelineEvent,
  getGrievance,
  listGrievances,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotificationCount,
  updateGrievance,
} from '../repository.js'
import { clean, requireFields } from '../validation.js'

export const myRouter = Router()

function ownedGrievance(req) {
  const grievance = getGrievance(req.params.id)
  // Returning 404 (not 403) avoids revealing that another citizen's ticket exists.
  if (!grievance || grievance.userId !== req.user.id) {
    throw new HttpError(404, 'Complaint not found.')
  }
  return grievance
}

// GET /api/my/summary — counts for the citizen dashboard.
myRouter.get('/summary', (req, res) => {
  const grievances = listGrievances({ userId: req.user.id })
  const count = (status) => grievances.filter((item) => item.status === status).length

  res.json({
    data: {
      total: grievances.length,
      pending: count('open'),
      inProgress: count('in-progress'),
      resolved: count('resolved'),
      // Derived rather than status-based, so an escalation the citizen was
      // notified about is also visible on their dashboard.
      escalated: grievances.filter((item) => item.escalated).length,
      unreadNotifications: unreadNotificationCount(req.user.id),
      recent: grievances.slice(0, 5).map(toCitizenSummary),
    },
  })
})

// GET /api/my/grievances — the signed-in citizen's own complaints.
myRouter.get('/grievances', (req, res) => {
  const rows = listGrievances({
    userId: req.user.id,
    status: req.query.status,
    priority: req.query.priority,
    category: req.query.category,
    q: req.query.q,
  })
  const data = rows.map(toCitizenGrievance)
  res.json({ data, total: data.length })
})

// GET /api/my/grievances/:id — full citizen-safe detail.
myRouter.get('/grievances/:id', (req, res) => {
  res.json({ data: toCitizenGrievance(ownedGrievance(req)) })
})

// POST /api/my/grievances — submits through the existing agent intake pipeline.
myRouter.post('/grievances', async (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['title', 'description', 'location'])

  const payload = {
    title: clean(body.title, 160),
    description: clean(body.description),
    citizen: req.user.name,
    email: clean(body.email, 160) || req.user.email,
    phone: clean(body.phone, 40) || req.user.phone,
    category: clean(body.category, 60) || 'Infrastructure',
    location: clean(body.location, 200),
    priority: PRIORITY_VALUES.includes(body.priority) ? body.priority : 'medium',
    channel: clean(body.channel, 40) || 'Citizen Portal',
  }

  const grievance = await runIntake(payload, { userId: req.user.id })

  // The recipient is the authenticated caller, so the provenance is the
  // session. The actor is the pipeline: the citizen asked for a grievance, not
  // for a notification, and the system issues the acknowledgement itself.
  notifyWithPolicy(
    {
      userId: req.user.id,
      grievanceId: grievance.id,
      title: 'Complaint registered',
      message: `Your complaint ${grievance.id} has been registered and routed to ${grievance.department}.`,
      type: 'submitted',
      createdAt: grievance.createdAt,
    },
    {
      actor: 'AI_SYSTEM',
      provenance: NOTIFY_PROVENANCE.SESSION,
      categoryId: grievance.categoryId ?? null,
      grievanceId: grievance.id,
    },
  )

  res.status(201).json({ data: toCitizenGrievance(grievance) })
})

// POST /api/my/grievances/:id/reopen — appeal a resolved complaint.
myRouter.post('/grievances/:id/reopen', (req, res) => {
  const grievance = ownedGrievance(req)
  if (grievance.status !== 'resolved') {
    throw new HttpError(400, 'Only resolved complaints can be reopened.')
  }

  const reason = clean(req.body?.reason, 1000)
  const now = new Date().toISOString()
  updateGrievance(grievance.id, { status: 'open', updatedAt: now })

  const updated = addTimelineEvent(grievance.id, {
    at: now,
    actor: 'Citizen',
    action: 'Case reopened by citizen',
    note: reason || 'The citizen requested a review of the resolution.',
    type: 'human',
  })

  // Same shape: authenticated caller, system-issued acknowledgement.
  notifyWithPolicy(
    {
      userId: req.user.id,
      grievanceId: grievance.id,
      title: 'Complaint reopened',
      message: `Your complaint ${grievance.id} has been reopened for review.`,
      type: 'reopened',
      createdAt: now,
    },
    {
      actor: 'AI_SYSTEM',
      provenance: NOTIFY_PROVENANCE.SESSION,
      categoryId: grievance.categoryId ?? null,
      grievanceId: grievance.id,
    },
  )

  res.json({ data: toCitizenGrievance(updated) })
})

// GET /api/my/notifications
myRouter.get('/notifications', (req, res) => {
  res.json({
    data: {
      items: listNotifications(req.user.id, 100),
      unread: unreadNotificationCount(req.user.id),
    },
  })
})

// PATCH /api/my/notifications/:id/read
myRouter.patch('/notifications/:id/read', (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid notification id.')

  const changed = markNotificationRead(req.user.id, id, new Date().toISOString())
  if (!changed) {
    // Already-read notifications are not an error; only unknown ids are.
    const exists = listNotifications(req.user.id, 100).some((item) => item.id === id)
    if (!exists) throw new HttpError(404, 'Notification not found.')
  }

  res.json({ data: { unread: unreadNotificationCount(req.user.id) } })
})

// POST /api/my/notifications/read-all
myRouter.post('/notifications/read-all', (req, res) => {
  const changed = markAllNotificationsRead(req.user.id, new Date().toISOString())
  res.json({ data: { changed, unread: 0 } })
})
