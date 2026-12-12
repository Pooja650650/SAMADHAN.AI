import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { config } from './config.js'
import { applyPhase1Migration } from './data/migrations.js'

// Make sure the data/ folder exists before SQLite tries to create the file.
fs.mkdirSync(path.dirname(config.dbPath), { recursive: true })

export const db = new DatabaseSync(config.dbPath)

db.exec('PRAGMA journal_mode = WAL;')
db.exec('PRAGMA foreign_keys = ON;')

// The schema is created on every boot with IF NOT EXISTS, so running the
// server twice is safe and existing data is preserved.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL COLLATE NOCASE UNIQUE,
    phone         TEXT,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'citizen',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions (expires_at);

  CREATE TABLE IF NOT EXISTS grievances (
    id             TEXT PRIMARY KEY,
    user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
    title          TEXT NOT NULL,
    description    TEXT NOT NULL,
    citizen        TEXT NOT NULL,
    email          TEXT,
    phone          TEXT,
    category       TEXT NOT NULL,
    department     TEXT NOT NULL,
    location       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open',
    priority       TEXT NOT NULL DEFAULT 'medium',
    channel        TEXT NOT NULL DEFAULT 'Web',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    sla_hours      INTEGER NOT NULL,
    due_at         TEXT NOT NULL,
    sentiment      TEXT,
    ai_summary     TEXT,
    ai_confidence  INTEGER,
    assigned_agent TEXT,
    assigned_to    TEXT,
    tags           TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS timeline_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    grievance_id TEXT NOT NULL REFERENCES grievances(id) ON DELETE CASCADE,
    at           TEXT NOT NULL,
    actor        TEXT NOT NULL,
    action       TEXT NOT NULL,
    note         TEXT,
    type         TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_timeline_grievance
    ON timeline_events (grievance_id, at);

  CREATE TABLE IF NOT EXISTS agent_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    agent        TEXT NOT NULL,
    grievance_id TEXT,
    action       TEXT NOT NULL,
    detail       TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    grievance_id TEXT,
    title        TEXT NOT NULL,
    message      TEXT NOT NULL,
    type         TEXT NOT NULL DEFAULT 'update',
    read_at      TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_user
    ON notifications (user_id, read_at, created_at);
`)

// Databases created before the citizen portal do not have grievances.user_id.
// Adding the column in place preserves every existing admin record.
function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all()
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

ensureColumn('grievances', 'user_id', 'TEXT REFERENCES users(id) ON DELETE SET NULL')
db.exec('CREATE INDEX IF NOT EXISTS idx_grievances_user ON grievances (user_id, created_at);')

// Phase 1 (official dataset foundation): reference tables for the HackFusion
// category master, department directory and grievance history, plus the policy
// columns on `grievances`. Strictly additive and idempotent, so running it on
// every boot is safe and keeps a fresh clone consistent with a migrated one.
applyPhase1Migration(db)

export function closeDatabase() {
  db.close()
}
