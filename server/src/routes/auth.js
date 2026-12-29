import crypto from 'node:crypto'
import { Router } from 'express'
import {
  buildSessionForUser,
  createSessionForUser,
  hashPassword,
  publicUser,
  requireAuth,
  verifyPassword,
} from '../auth.js'
import { HttpError } from '../errors.js'
import {
  changePasswordAndRotateSessions,
  createUser,
  deleteSession,
  findUserByEmail,
  findUserById,
  updateUser,
} from '../repository.js'
import { clean, isValidEmail, normalizeEmail, requireFields } from '../validation.js'

export const authRouter = Router()

// Compared when no account matches, so a missing email costs the same scrypt
// work as a wrong password. This string is not a password for any account.
const LOGIN_EQUALIZER = hashPassword('samadhan-login-timing-equalizer')

// POST /api/auth/register — public citizen registration.
authRouter.post('/register', (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['name', 'email', 'password'])

  const name = clean(body.name, 120)
  const email = normalizeEmail(body.email)
  const phone = clean(body.phone, 40) || null
  const password = String(body.password ?? '')

  if (!isValidEmail(email)) throw new HttpError(400, 'Please enter a valid email address.')
  if (password.length < 8) {
    throw new HttpError(400, 'Password must be at least 8 characters long.')
  }
  if (password.length > 200) throw new HttpError(400, 'Password is too long.')
  if (findUserByEmail(email)) {
    throw new HttpError(409, 'An account with this email already exists.')
  }

  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-${crypto.randomUUID()}`,
    name,
    email,
    phone,
    passwordHash: hashPassword(password),
    role: 'citizen',
    createdAt: now,
    updatedAt: now,
  })

  const token = createSessionForUser(user.id)
  res.status(201).json({ data: { token, user: publicUser(user) } })
})

// POST /api/auth/login — returns a bearer token and the user profile.
authRouter.post('/login', (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['email', 'password'])

  const email = normalizeEmail(body.email)
  const password = String(body.password ?? '')
  // Same ceiling as registration. A megabyte of text must not reach scrypt.
  if (password.length > 200) throw new HttpError(400, 'Password is too long.')

  const user = findUserByEmail(email)
  const matches = verifyPassword(password, user ? user.passwordHash : LOGIN_EQUALIZER)
  if (!user || !matches) {
    throw new HttpError(401, 'Invalid email or password.')
  }

  const token = createSessionForUser(user.id)
  res.json({ data: { token, user: publicUser(user) } })
})

// POST /api/auth/logout — deletes the current session token.
authRouter.post('/logout', requireAuth, (req, res) => {
  deleteSession(req.sessionToken)
  res.json({ data: { ok: true } })
})

// GET /api/auth/me — validates the stored token on page load.
authRouter.get('/me', requireAuth, (req, res) => {
  const user = findUserById(req.user.id)
  if (!user) throw new HttpError(401, 'Account not found.')
  res.json({ data: publicUser(user) })
})

// PATCH /api/auth/profile — update the signed-in citizen's display details.
authRouter.patch('/profile', requireAuth, (req, res) => {
  const body = req.body ?? {}
  const fields = {}
  let changed = false

  if (body.name !== undefined) {
    const name = clean(body.name, 120)
    if (!name) throw new HttpError(400, 'Name cannot be empty.')
    fields.name = name
    changed = true
  }

  if (body.phone !== undefined) {
    fields.phone = clean(body.phone, 40) || null
    changed = true
  }

  if (!changed) throw new HttpError(400, 'Nothing to update.')

  const updated = updateUser(req.user.id, {
    ...fields,
    updatedAt: new Date().toISOString(),
  })
  res.json({ data: publicUser(updated) })
})

// PATCH /api/auth/password — change password after checking the current one.
authRouter.patch('/password', requireAuth, (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['currentPassword', 'newPassword'])

  const user = findUserById(req.user.id)
  if (!user || !verifyPassword(body.currentPassword, user.passwordHash)) {
    throw new HttpError(400, 'Your current password is incorrect.')
  }

  const nextPassword = String(body.newPassword ?? '')
  if (nextPassword.length < 8) {
    throw new HttpError(400, 'New password must be at least 8 characters long.')
  }
  if (nextPassword.length > 200) throw new HttpError(400, 'Password is too long.')

  // Every previously issued token for this account dies with the old password,
  // including the one that made this request. Changing a password is how
  // someone locks out an intruder, so leaving the intruder's session alive
  // until its TTL lapsed would defeat the purpose.
  //
  // A replacement session is issued in the same transaction, so the caller is
  // not signed out by their own password change. Both validation failures
  // above return before this point, which is what keeps a failed attempt from
  // revoking anything.
  const session = buildSessionForUser(user.id)
  const { revoked } = changePasswordAndRotateSessions(user.id, {
    passwordHash: hashPassword(nextPassword),
    updatedAt: new Date().toISOString(),
    session,
  })

  // `ok` is unchanged for existing callers; `token` is additive. A client that
  // ignores it simply finds its old token rejected on the next request, which
  // is the correct, safe outcome rather than a silent continuation.
  res.json({ data: { ok: true, token: session.token, revokedSessions: revoked } })
})
