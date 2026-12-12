import { db } from './db.js'

// All SQL lives here. Routes and agents call these functions instead of
// writing queries themselves, which keeps the data access in one place.

const FIELD_TO_COLUMN = {
  userId: 'user_id',
  title: 'title',
  description: 'description',
  citizen: 'citizen',
  email: 'email',
  phone: 'phone',
  category: 'category',
  department: 'department',
  location: 'location',
  status: 'status',
  priority: 'priority',
  channel: 'channel',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  slaHours: 'sla_hours',
  dueAt: 'due_at',
  sentiment: 'sentiment',
  aiSummary: 'ai_summary',
  aiConfidence: 'ai_confidence',
  assignedAgent: 'assigned_agent',
  assignedTo: 'assigned_to',
  tags: 'tags',
}

function mapRow(row) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id ?? null,
    title: row.title,
    description: row.description,
    citizen: row.citizen,
    email: row.email,
    phone: row.phone,
    category: row.category,
    department: row.department,
    location: row.location,
    status: row.status,
    priority: row.priority,
    channel: row.channel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    slaHours: row.sla_hours,
    dueAt: row.due_at,
    sentiment: row.sentiment,
    aiSummary: row.ai_summary,
    aiConfidence: row.ai_confidence,
    assignedAgent: row.assigned_agent,
    assignedTo: row.assigned_to,
    tags: JSON.parse(row.tags || '[]'),
    timeline: [],
  }
}

const selectOne = db.prepare('SELECT * FROM grievances WHERE id = ?')
const selectTimeline = db.prepare(
  'SELECT at, actor, action, note, type FROM timeline_events WHERE grievance_id = ? ORDER BY at ASC, id ASC',
)
const insertTimeline = db.prepare(`
  INSERT INTO timeline_events (grievance_id, at, actor, action, note, type)
  VALUES (?, ?, ?, ?, ?, ?)
`)

function attachTimeline(grievance) {
  if (!grievance) return null
  grievance.timeline = selectTimeline.all(grievance.id)
  return grievance
}

export function listGrievances(filters = {}) {
  const clauses = []
  const params = []
  const { status, priority, category, q, userId } = filters

  if (userId) {
    clauses.push('user_id = ?')
    params.push(userId)
  }
  if (status) {
    clauses.push('status = ?')
    params.push(status)
  }
  if (priority) {
    clauses.push('priority = ?')
    params.push(priority)
  }
  if (category) {
    clauses.push('category = ?')
    params.push(category)
  }
  if (q) {
    clauses.push(
      '(LOWER(title) LIKE ? OR LOWER(citizen) LIKE ? OR LOWER(id) LIKE ? OR LOWER(location) LIKE ?)',
    )
    const term = `%${String(q).toLowerCase()}%`
    params.push(term, term, term, term)
  }

  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
  const rows = db.prepare(`SELECT * FROM grievances${where} ORDER BY created_at DESC`).all(...params)
  return rows.map((row) => attachTimeline(mapRow(row)))
}

export function getGrievance(id) {
  return attachTimeline(mapRow(selectOne.get(id)))
}

export function countGrievances() {
  return db.prepare('SELECT COUNT(*) AS count FROM grievances').get().count
}

export function nextSequence() {
  const row = db
    .prepare('SELECT MAX(CAST(substr(id, 10) AS INTEGER)) AS max FROM grievances')
    .get()
  return Number(row.max ?? 1048) + 1
}

export function createGrievance(data) {
  db.exec('BEGIN')
  try {
    db.prepare(`
      INSERT INTO grievances (
        id, user_id, title, description, citizen, email, phone, category, department,
        location, status, priority, channel, created_at, updated_at, sla_hours,
        due_at, sentiment, ai_summary, ai_confidence, assigned_agent, assigned_to, tags
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.id,
      data.userId ?? null,
      data.title,
      data.description,
      data.citizen,
      data.email ?? null,
      data.phone ?? null,
      data.category,
      data.department,
      data.location,
      data.status,
      data.priority,
      data.channel,
      data.createdAt,
      data.updatedAt,
      data.slaHours,
      data.dueAt,
      data.sentiment ?? null,
      data.aiSummary ?? null,
      data.aiConfidence ?? null,
      data.assignedAgent ?? null,
      data.assignedTo ?? null,
      JSON.stringify(data.tags ?? []),
    )

    for (const event of data.timeline ?? []) {
      insertTimeline.run(data.id, event.at, event.actor, event.action, event.note ?? null, event.type)
    }

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getGrievance(data.id)
}

export function updateGrievance(id, fields) {
  const keys = Object.keys(fields).filter((key) => FIELD_TO_COLUMN[key])
  if (keys.length === 0) return getGrievance(id)

  const assignments = keys.map((key) => `${FIELD_TO_COLUMN[key]} = ?`).join(', ')
  const values = keys.map((key) => (key === 'tags' ? JSON.stringify(fields.tags ?? []) : fields[key]))
  db.prepare(`UPDATE grievances SET ${assignments} WHERE id = ?`).run(...values, id)
  return getGrievance(id)
}

export function addTimelineEvent(grievanceId, event) {
  insertTimeline.run(
    grievanceId,
    event.at,
    event.actor,
    event.action,
    event.note ?? null,
    event.type,
  )
  return getGrievance(grievanceId)
}

export function recordAgentRun(run) {
  db.prepare(
    'INSERT INTO agent_runs (agent, grievance_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(run.agent, run.grievanceId ?? null, run.action, run.detail ?? null, run.createdAt)
}

export function listAgentRuns(limit = 25) {
  return db
    .prepare('SELECT * FROM agent_runs ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit)
    .map((row) => ({
      id: row.id,
      agent: row.agent,
      grievanceId: row.grievance_id,
      action: row.action,
      detail: row.detail,
      createdAt: row.created_at,
    }))
}

export function agentRunCounts() {
  const rows = db
    .prepare('SELECT agent, COUNT(*) AS count FROM agent_runs GROUP BY agent')
    .all()
  const counts = {}
  for (const row of rows) counts[row.agent] = row.count
  return counts
}

export function workloadByOfficer() {
  const rows = db
    .prepare(
      `SELECT assigned_to AS officer, COUNT(*) AS count
       FROM grievances
       WHERE status IN ('open', 'in-progress', 'escalated')
       GROUP BY assigned_to`,
    )
    .all()

  const workload = {}
  for (const row of rows) workload[row.officer] = row.count
  return workload
}

// ---------------------------------------------------------------------------
// Users, sessions and citizen notifications
// ---------------------------------------------------------------------------

function mapUser(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    passwordHash: row.password_hash,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createUser(user) {
  db.prepare(`
    INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    user.id,
    user.name,
    user.email,
    user.phone ?? null,
    user.passwordHash,
    user.role ?? 'citizen',
    user.createdAt,
    user.updatedAt ?? user.createdAt,
  )
  return findUserById(user.id)
}

export function findUserByEmail(email) {
  return mapUser(
    db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(String(email)),
  )
}

export function findUserById(id) {
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id))
}

export function updateUser(id, fields) {
  const columns = []
  const values = []
  if (fields.name !== undefined) {
    columns.push('name = ?')
    values.push(fields.name)
  }
  if (fields.phone !== undefined) {
    columns.push('phone = ?')
    values.push(fields.phone)
  }
  if (fields.passwordHash !== undefined) {
    columns.push('password_hash = ?')
    values.push(fields.passwordHash)
  }
  if (fields.updatedAt !== undefined) {
    columns.push('updated_at = ?')
    values.push(fields.updatedAt)
  }
  if (columns.length === 0) return findUserById(id)
  db.prepare(`UPDATE users SET ${columns.join(', ')} WHERE id = ?`).run(...values, id)
  return findUserById(id)
}

export function createSession(session) {
  db.prepare(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(session.token, session.userId, session.createdAt, session.expiresAt)
}

export function findSessionWithUser(token) {
  const row = db
    .prepare(
      `SELECT s.expires_at, u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
    )
    .get(token)
  if (!row) return null
  return { expiresAt: row.expires_at, user: mapUser(row) }
}

export function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
}

export function purgeExpiredSessions(nowIso) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso)
}

export function createNotification(notification) {
  const result = db
    .prepare(
      `INSERT INTO notifications
        (user_id, grievance_id, title, message, type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      notification.userId,
      notification.grievanceId ?? null,
      notification.title,
      notification.message,
      notification.type ?? 'update',
      notification.createdAt,
    )
  return Number(result.lastInsertRowid)
}

export function listNotifications(userId, limit = 50) {
  return db
    .prepare(
      `SELECT * FROM notifications
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(userId, limit)
    .map((row) => ({
      id: row.id,
      grievanceId: row.grievance_id,
      title: row.title,
      message: row.message,
      type: row.type,
      readAt: row.read_at,
      createdAt: row.created_at,
    }))
}

export function unreadNotificationCount(userId) {
  return db
    .prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(userId).count
}

export function markNotificationRead(userId, id, readAt) {
  const result = db
    .prepare(
      'UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL',
    )
    .run(readAt, id, userId)
  return result.changes > 0
}

export function markAllNotificationsRead(userId, readAt) {
  return db
    .prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
    .run(readAt, userId).changes
}
