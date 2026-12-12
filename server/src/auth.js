import crypto from 'node:crypto'
import { config } from './config.js'
import { HttpError } from './errors.js'
import {
  createSession,
  createUser,
  deleteSession,
  findSessionWithUser,
  findUserByEmail,
  purgeExpiredSessions,
} from './repository.js'

// Passwords are stored as "salt:hash" using Node's built-in scrypt.
// No external authentication dependency is required.
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return `${salt}:${hash}`
}

export function verifyPassword(password, stored) {
  const [salt, expected] = String(stored ?? '').split(':')
  if (!salt || !expected) return false
  try {
    const actual = crypto.scryptSync(String(password), salt, 64)
    const expectedBuffer = Buffer.from(expected, 'hex')
    return (
      actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer)
    )
  } catch {
    return false
  }
}

export function publicUser(user) {
  if (!user) return null
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    createdAt: user.createdAt,
  }
}

export function createSessionForUser(userId) {
  const now = Date.now()
  purgeExpiredSessions(new Date(now).toISOString())

  const token = crypto.randomBytes(32).toString('hex')
  createSession({
    token,
    userId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + config.sessionTtlMs).toISOString(),
  })
  return token
}

export function getBearerToken(req) {
  const header = String(req.headers.authorization ?? '')
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

export function requireAuth(req, res, next) {
  const token = getBearerToken(req)
  if (!token) throw new HttpError(401, 'Please sign in to continue.')

  const session = findSessionWithUser(token)
  if (!session) throw new HttpError(401, 'Your session has expired. Please sign in again.')

  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    deleteSession(token)
    throw new HttpError(401, 'Your session has expired. Please sign in again.')
  }

  req.user = publicUser(session.user)
  req.sessionToken = token
  next()
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) throw new HttpError(401, 'Please sign in to continue.')
    if (!roles.includes(req.user.role)) {
      throw new HttpError(403, 'You do not have permission to access this resource.')
    }
    next()
  }
}

export const requireAdmin = requireRole('admin')

// Creates the first admin account so the existing admin dashboard remains usable.
// Set ADMIN_EMAIL / ADMIN_PASSWORD in server/.env to control the credentials.
// With no ADMIN_PASSWORD a random one is generated, so no known password ships.
export function ensureAdminUser() {
  const existing = findUserByEmail(config.admin.email)
  if (existing) return { created: false, user: existing }

  // Generated only when creating a brand-new admin, never on later boots.
  const generatedPassword = config.admin.password
    ? null
    : crypto.randomBytes(12).toString('base64url')
  const password = config.admin.password || generatedPassword

  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-${crypto.randomUUID()}`,
    name: config.admin.name,
    email: config.admin.email,
    phone: null,
    passwordHash: hashPassword(password),
    role: 'admin',
    createdAt: now,
    updatedAt: now,
  })
  return { created: true, user, generatedPassword }
}
