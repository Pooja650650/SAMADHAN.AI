import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// PROTECTED DATABASE PATH - the single definition, shared by production and
// tests.
//
// WHY THIS MODULE EXISTS. The Phase 1 guard in db.js and the test isolation
// helper both have to answer the same question: "is this path the protected
// application database?" Two copies of that comparison would drift, and a
// drifted guard is a guard that quietly stops guarding. They now share one.
//
// This module is PURE. It resolves and compares strings, touches no
// filesystem, opens nothing and reads no environment variable. Importing it
// is always safe - which is what makes it usable from a test helper.
//
// WHAT THE COMPARISON IS. Path equality, NOT filesystem identity. It defeats
// the ACCIDENTAL shapes - a relative path, `.` and `..` segments, mixed
// separators, a trailing separator, and letter case on Windows. It does NOT
// detect a symlink, junction, hard link, 8.3 short name, UNC alias or bind
// mount pointing at the same file. Nothing here should be described as
// protection against a deliberate alias.
// ---------------------------------------------------------------------------

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The single database the Phase 1 guard protects. */
export const PROTECTED_DB_PATH = path.join(serverRoot, 'data', 'samadhan.db')

/** The opt-in src/boot.js sets before importing the application. */
export const ALLOW_APP_DB_ENV = 'SAMADHAN_ALLOW_APP_DB'

/**
 * Normalise a path for an EQUALITY comparison.
 *
 * Windows file names are case-insensitive, so a comparison there must be too.
 * On a case-sensitive platform the case is preserved, because two paths
 * differing only in case are genuinely two different files.
 */
export function normaliseDbPath(candidate) {
  const resolved = path.resolve(candidate)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Are these two paths the same database file?
 *
 * Equality - never startsWith. A prefix test would also match an unrelated
 * sibling such as data/samadhan.db.backup.
 */
export function isSameDbPath(a, b) {
  return normaliseDbPath(a) === normaliseDbPath(b)
}

/** Is this path the protected application database? */
export function isProtectedDbPath(candidate) {
  return isSameDbPath(candidate, PROTECTED_DB_PATH)
}
