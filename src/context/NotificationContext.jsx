import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { io } from 'socket.io-client'
import { api } from '../api/client'
import { useAuth } from './useAuth'
import { NotificationContext } from './notificationStore'

// ---------------------------------------------------------------------------
// Global real-time in-app notifications provider for citizen, officer, and
// admin sessions.
//
//   * Fetches persisted notifications from SQLite via GET /api/notifications.
//   * Opens one authenticated Socket.IO connection scoped to the signed-in
//     user's private room on the server.
//   * Deduplicates incoming events, syncs unread count across tabs, and
//     cleanly disconnects on logout or unmount.
// ---------------------------------------------------------------------------

function socketOrigin() {
  const configured = import.meta.env.VITE_API_URL
  if (typeof configured === 'string' && /^https?:\/\//i.test(configured)) {
    try {
      return new URL(configured).origin
    } catch {
      return undefined
    }
  }
  return undefined
}

export function NotificationProvider({ children }) {
  const { user, token } = useAuth()
  const [items, setItems] = useState([])
  const [unread, setUnread] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState(false)
  const [toast, setToast] = useState(null)
  const toastTimerRef = useRef(null)

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const dismissToast = useCallback(() => {
    clearToastTimer()
    setToast(null)
  }, [clearToastTimer])

  const refresh = useCallback(async () => {
    if (!token || !user) return
    setLoading(true)
    try {
      const result = await api.listNotifications(100)
      setItems(Array.isArray(result?.items) ? result.items : [])
      setUnread(Number(result?.unread ?? 0))
      setError('')
    } catch {
      setError('Could not load notifications.')
    } finally {
      setLoading(false)
    }
  }, [token, user])

  // Load persisted notifications whenever the signed-in user changes.
  useEffect(() => {
    if (!token || !user) {
      setItems([])
      setUnread(0)
      setError('')
      setConnected(false)
      dismissToast()
      return undefined
    }

    let cancelled = false
    setLoading(true)
    api
      .listNotifications(100)
      .then((result) => {
        if (cancelled) return
        setItems(Array.isArray(result?.items) ? result.items : [])
        setUnread(Number(result?.unread ?? 0))
        setError('')
      })
      .catch(() => {
        if (!cancelled) setError('Could not load notifications.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [token, user, dismissToast])

  // Open an authenticated Socket.IO connection for live updates.
  useEffect(() => {
    if (!token || !user) return undefined

    const origin = socketOrigin()
    const socket = io(origin, {
      path: '/socket.io',
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 8,
    })

    socket.on('connect', () => setConnected(true))
    socket.on('disconnect', () => setConnected(false))
    socket.on('connect_error', () => setConnected(false))

    socket.on('notification:new', (notification) => {
      if (!notification || notification.id === undefined) return
      setItems((current) => {
        if (current.some((row) => row.id === notification.id)) return current
        return [notification, ...current].slice(0, 100)
      })
      setUnread((current) => current + (notification.readAt ? 0 : 1))
      setToast(notification)
      clearToastTimer()
      toastTimerRef.current = window.setTimeout(() => setToast(null), 5000)
      window.dispatchEvent(new Event('samadhan:notifications-changed'))
    })

    socket.on('notification:unread', (payload) => {
      if (typeof payload?.unread === 'number') {
        setUnread(payload.unread)
        window.dispatchEvent(new Event('samadhan:notifications-changed'))
      }
    })

    return () => {
      clearToastTimer()
      socket.disconnect()
      setConnected(false)
    }
  }, [token, user, clearToastTimer])

  const markRead = useCallback(
    async (id) => {
      const target = items.find((item) => item.id === id)
      if (!target || target.readAt) return
      const now = new Date().toISOString()
      try {
        const result = await api.markUserNotificationRead(id)
        setItems((current) =>
          current.map((row) => (row.id === id ? { ...row, readAt: row.readAt ?? now } : row)),
        )
        setUnread(typeof result?.unread === 'number' ? result.unread : Math.max(0, unread - 1))
        window.dispatchEvent(new Event('samadhan:notifications-changed'))
      } catch {
        setError('Could not mark notification as read.')
      }
    },
    [items, unread],
  )

  const markAllRead = useCallback(async () => {
    try {
      await api.markAllUserNotificationsRead()
      const now = new Date().toISOString()
      setItems((current) => current.map((row) => ({ ...row, readAt: row.readAt ?? now })))
      setUnread(0)
      window.dispatchEvent(new Event('samadhan:notifications-changed'))
    } catch {
      setError('Could not update notifications.')
    }
  }, [])

  const value = useMemo(
    () => ({
      items,
      unread,
      loading,
      error,
      connected,
      toast,
      dismissToast,
      refresh,
      markRead,
      markAllRead,
    }),
    [items, unread, loading, error, connected, toast, dismissToast, refresh, markRead, markAllRead],
  )

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
}
