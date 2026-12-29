import { Server } from 'socket.io'
import { findSessionWithUser } from './repository.js'

// ---------------------------------------------------------------------------
// Real-time in-app notification hub powered by Socket.IO.
//
// SECURITY:
//   * Every socket handshake is authenticated against the existing SQLite
//     `sessions` table via findSessionWithUser().
//   * Expired or unknown tokens are rejected before any room is joined.
//   * Each socket joins ONLY its own private room (`user:<id>`), so events
//     can never cross user boundaries.
//
// SAFE IN TESTS:
//   * Calling emitNotification / emitUnreadCount when no Socket.IO server is
//     attached is a silent no-op, so unit tests and CLI scripts need no change.
// ---------------------------------------------------------------------------

let io = null

function extractToken(socket) {
  const authToken = socket.handshake?.auth?.token
  if (typeof authToken === 'string' && authToken.trim()) return authToken.trim()

  const header = socket.handshake?.headers?.authorization ?? ''
  const match = String(header).match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

function userRoom(userId) {
  return `user:${userId}`
}

/**
 * Attach Socket.IO to an existing Node HTTP server.
 *
 * @param {import('node:http').Server} httpServer
 * @param {{ clientOrigins?: string[] }} [options]
 */
export function attachSocketServer(httpServer, { clientOrigins = [] } = {}) {
  if (io) return io

  io = new Server(httpServer, {
    path: '/socket.io',
    cors: {
      origin(origin, callback) {
        if (!origin || clientOrigins.includes(origin)) return callback(null, true)
        return callback(new Error('Origin not allowed'), false)
      },
      credentials: true,
    },
  })

  io.use((socket, next) => {
    try {
      const token = extractToken(socket)
      if (!token) return next(new Error('UNAUTHORIZED'))

      const session = findSessionWithUser(token)
      if (!session) return next(new Error('UNAUTHORIZED'))
      if (Date.parse(session.expiresAt) <= Date.now()) return next(new Error('UNAUTHORIZED'))

      socket.data.user = {
        id: session.user.id,
        role: session.user.role,
        departmentId: session.user.departmentId ?? null,
      }
      return next()
    } catch {
      return next(new Error('UNAUTHORIZED'))
    }
  })

  io.on('connection', (socket) => {
    const userId = socket.data.user?.id
    if (userId) {
      socket.join(userRoom(userId))
    }
  })

  return io
}

/** Deliver one newly persisted notification to its owner in real time. */
export function emitNotification(userId, notification) {
  if (!io || !userId || !notification) return
  io.to(userRoom(userId)).emit('notification:new', notification)
}

/** Sync the owner's unread notification count across all open tabs. */
export function emitUnreadCount(userId, unread) {
  if (!io || !userId) return
  io.to(userRoom(userId)).emit('notification:unread', { unread: Number(unread) || 0 })
}

/** Close the Socket.IO server during graceful shutdown. */
export function closeSocketServer() {
  if (!io) return
  const instance = io
  io = null
  instance.close()
}
