import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import express from 'express'
import { io as createClient } from 'socket.io-client'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

const { openDatabase } = await createTemporaryDatabase({ label: 'notifications-rt' })
await openDatabase()

const { createSessionForUser, hashPassword, requireAuth } = await import('../src/auth.js')
const { HttpError } = await import('../src/errors.js')
const { createUser, listNotifications, unreadNotificationCount } = await import('../src/repository.js')
const { notifyUsers, notifyWithPolicy, NOTIFY_PROVENANCE } = await import('../src/notifyPolicy.js')
const { attachSocketServer, closeSocketServer } = await import('../src/realtime.js')
const { notificationsRouter } = await import('../src/routes/notifications.js')

const now = new Date().toISOString()
const pwHash = hashPassword('StrongPass!123')

const citizen = createUser({
  id: `USR-${crypto.randomUUID()}`,
  name: 'Alice Citizen',
  email: 'alice.notif@example.com',
  passwordHash: pwHash,
  role: 'citizen',
  createdAt: now,
  updatedAt: now,
})
const otherCitizen = createUser({
  id: `USR-${crypto.randomUUID()}`,
  name: 'Bob Citizen',
  email: 'bob.notif@example.com',
  passwordHash: pwHash,
  role: 'citizen',
  createdAt: now,
  updatedAt: now,
})
const officer = createUser({
  id: `USR-${crypto.randomUUID()}`,
  name: 'Officer One',
  email: 'officer.notif@example.com',
  passwordHash: pwHash,
  role: 'officer',
  departmentId: 'D003',
  createdAt: now,
  updatedAt: now,
})
const admin = createUser({
  id: `USR-${crypto.randomUUID()}`,
  name: 'Admin One',
  email: 'admin.notif@example.com',
  passwordHash: pwHash,
  role: 'admin',
  createdAt: now,
  updatedAt: now,
})

const citizenToken = createSessionForUser(citizen.id)
const otherToken = createSessionForUser(otherCitizen.id)
const officerToken = createSessionForUser(officer.id)
const adminToken = createSessionForUser(admin.id)

const app = express()
app.use(express.json())
app.use('/api/notifications', requireAuth, notificationsRouter)
app.use((error, req, res, _next) => {
  const status = error instanceof HttpError ? error.status : 500
  res.status(status).json({ error: error.message || 'Unexpected error' })
})

const server = http.createServer(app)
attachSocketServer(server, { clientOrigins: ['http://localhost:5173'] })
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}`

after(() => {
  closeSocketServer()
  server.close()
})

async function request(path, { method = 'GET', token } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const response = await fetch(`${baseUrl}${path}`, { method, headers })
  const body = await response.json().catch(() => null)
  return { status: response.status, body }
}

function connectSocket(token) {
  return createClient(baseUrl, {
    path: '/socket.io',
    auth: token ? { token } : undefined,
    transports: ['websocket'],
    reconnection: false,
  })
}

function waitForEvent(socket, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs)
    socket.once(event, (payload) => {
      clearTimeout(timer)
      resolve(payload)
    })
  })
}

describe('in-app notifications REST API', () => {
  it('refuses unauthenticated access with 401', async () => {
    const res = await request('/api/notifications')
    assert.equal(res.status, 401)
  })

  it('persists and scopes notifications strictly per user', async () => {
    const submittedId = notifyWithPolicy(
      {
        userId: citizen.id,
        grievanceId: 'GRV-2026-2001',
        title: 'Complaint registered',
        message: 'Your complaint GRV-2026-2001 has been registered.',
        type: 'submitted',
        createdAt: now,
      },
      { actor: 'AI_SYSTEM', provenance: NOTIFY_PROVENANCE.SESSION },
    )
    assert.ok(submittedId > 0)

    notifyUsers(
      [officer.id, admin.id],
      {
        grievanceId: 'GRV-2026-2001',
        title: 'New complaint assigned',
        message: 'GRV-2026-2001 has been assigned.',
        type: 'assigned',
        createdAt: now,
      },
      { actor: 'AI_SYSTEM' },
    )

    const aliceList = await request('/api/notifications', { token: citizenToken })
    assert.equal(aliceList.status, 200)
    assert.equal(aliceList.body.data.unread, 1)
    assert.equal(aliceList.body.data.items[0].id, submittedId)

    const bobList = await request('/api/notifications', { token: otherToken })
    assert.equal(bobList.status, 200)
    assert.equal(bobList.body.data.unread, 0)
    assert.deepEqual(bobList.body.data.items, [])

    const officerList = await request('/api/notifications', { token: officerToken })
    assert.equal(officerList.status, 200)
    assert.equal(officerList.body.data.items[0].type, 'assigned')

    const adminList = await request('/api/notifications', { token: adminToken })
    assert.equal(adminList.status, 200)
    assert.equal(adminList.body.data.items.length, 1)

    // Bob cannot mark Alice's notification read (404, not 403).
    const crossRead = await request(`/api/notifications/${submittedId}/read`, {
      method: 'PATCH',
      token: otherToken,
    })
    assert.equal(crossRead.status, 404)
    assert.equal(unreadNotificationCount(citizen.id), 1)

    // Alice marks her own notification read.
    const ownRead = await request(`/api/notifications/${submittedId}/read`, {
      method: 'PATCH',
      token: citizenToken,
    })
    assert.equal(ownRead.status, 200)
    assert.equal(ownRead.body.data.unread, 0)
    assert.ok(listNotifications(citizen.id)[0].readAt)

    // Read-all clears remaining unread notifications for officer.
    const readAll = await request('/api/notifications/read-all', {
      method: 'POST',
      token: officerToken,
    })
    assert.equal(readAll.status, 200)
    assert.equal(readAll.body.data.unread, 0)
    assert.equal(unreadNotificationCount(officer.id), 0)
    // Admin's notification stays unread.
    assert.equal(unreadNotificationCount(admin.id), 1)
  })
})

describe('Socket.IO real-time notifications', () => {
  it('rejects unauthenticated and invalid socket tokens', async () => {
    const anon = connectSocket(null)
    const anonErr = await waitForEvent(anon, 'connect_error')
    assert.equal(anonErr.message, 'UNAUTHORIZED')
    anon.disconnect()

    const bad = connectSocket('invalid-token')
    const badErr = await waitForEvent(bad, 'connect_error')
    assert.equal(badErr.message, 'UNAUTHORIZED')
    bad.disconnect()
  })

  it('delivers real-time notifications only to the recipient room', async () => {
    const aliceSocket = connectSocket(citizenToken)
    const bobSocket = connectSocket(otherToken)

    await Promise.all([waitForEvent(aliceSocket, 'connect'), waitForEvent(bobSocket, 'connect')])

    let bobGotEvent = false
    bobSocket.on('notification:new', () => {
      bobGotEvent = true
    })

    const receivedPromise = waitForEvent(aliceSocket, 'notification:new')
    const unreadPromise = waitForEvent(aliceSocket, 'notification:unread')

    notifyWithPolicy(
      {
        userId: citizen.id,
        grievanceId: 'GRV-2026-2002',
        title: 'Complaint resolved',
        message: 'Your complaint GRV-2026-2002 has been resolved.',
        type: 'resolved',
        createdAt: new Date().toISOString(),
      },
      { actor: 'HUMAN_OFFICER', provenance: NOTIFY_PROVENANCE.DIRECTORY },
    )

    const [payload, unreadPayload] = await Promise.all([receivedPromise, unreadPromise])
    assert.equal(payload.grievanceId, 'GRV-2026-2002')
    assert.equal(payload.type, 'resolved')
    assert.equal(payload.readAt, null)
    assert.equal(unreadPayload.unread, 1)

    // Brief wait to confirm Bob never received Alice's private notification.
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(bobGotEvent, false)

    // Marking read pushes updated unread count over Socket.IO.
    const afterReadPromise = waitForEvent(aliceSocket, 'notification:unread')
    await request(`/api/notifications/${payload.id}/read`, {
      method: 'PATCH',
      token: citizenToken,
    })
    const afterRead = await afterReadPromise
    assert.equal(afterRead.unread, 0)

    aliceSocket.disconnect()
    bobSocket.disconnect()
  })
})
