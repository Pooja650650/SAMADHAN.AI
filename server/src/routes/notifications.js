import { Router } from 'express'
import { HttpError } from '../errors.js'
import { emitUnreadCount } from '../realtime.js'
import {
  getNotificationById,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  unreadNotificationCount,
} from '../repository.js'

// ---------------------------------------------------------------------------
// Authenticated in-app notifications router for ALL roles (citizen, officer,
// admin). Mounted behind `requireAuth` in index.js.
//
// OWNERSHIP:
//   Every query and update is strictly scoped to `req.user.id`. A user can
//   never read or mark another user's notification (returns 404, not 403).
// ---------------------------------------------------------------------------

export const notificationsRouter = Router()

// GET /api/notifications — list current user's notifications and unread count.
notificationsRouter.get('/', (req, res) => {
  const limitRaw = Number(req.query.limit)
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= 200 ? limitRaw : 100
  res.json({
    data: {
      items: listNotifications(req.user.id, limit),
      unread: unreadNotificationCount(req.user.id),
    },
  })
})

// PATCH /api/notifications/:id/read — mark one owned notification as read.
notificationsRouter.patch('/:id/read', (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'Invalid notification id.')
  }

  const changed = markNotificationRead(req.user.id, id, new Date().toISOString())
  if (!changed) {
    const existing = getNotificationById(req.user.id, id)
    if (!existing) throw new HttpError(404, 'Notification not found.')
  }

  const unread = unreadNotificationCount(req.user.id)
  emitUnreadCount(req.user.id, unread)
  res.json({ data: { unread } })
})

// POST /api/notifications/read-all — mark all of the caller's notifications read.
notificationsRouter.post('/read-all', (req, res) => {
  const changed = markAllNotificationsRead(req.user.id, new Date().toISOString())
  emitUnreadCount(req.user.id, 0)
  res.json({ data: { changed, unread: 0 } })
})
