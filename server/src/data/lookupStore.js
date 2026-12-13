import { DATASET_STATE } from './loader.js'
import { buildLookups, emptyLookups } from './lookup.js'

// ---------------------------------------------------------------------------
// Holder for the current lookup snapshot.
//
// WHY THIS MODULE EXISTS. index.js imports every router, so a router importing
// the lookups back from index.js would close an import cycle. This module
// imports nothing from the application layer, so routes can read from it and
// index.js can write to it without any cycle being possible.
//
// REFRESH RULE. The snapshot is replaced only after a load that actually
// COMMITTED. A failed load - whether it failed while reading, validating or
// writing - leaves the previous snapshot exactly as it was, so the policy data
// served to the rest of the system can never reflect a rolled-back transaction.
// ---------------------------------------------------------------------------

let current = emptyLookups()

/** The current snapshot. Never null: before any load this is the empty lookup. */
export function getLookups() {
  return current
}

/** Replaces the snapshot outright. Used by boot code and tests. */
export function setLookups(next) {
  current = next
  return current
}

/** Rebuilds the snapshot from the committed contents of an injected database. */
export function refreshFromDatabase(db) {
  current = buildLookups(db)
  return current
}

/**
 * Refreshes the snapshot ONLY when a load committed.
 *
 *   LOADED  -> rebuild from the database
 *   SKIPPED -> keep; nothing changed, the snapshot is already correct
 *   FAILED  -> keep; the previous dataset is still what the database holds
 *
 * @returns the snapshot now in effect
 */
export function refreshAfterLoad(db, loadResult) {
  if (loadResult?.ok === true && loadResult.state === DATASET_STATE.LOADED) {
    return refreshFromDatabase(db)
  }
  return current
}

/** Restores the empty snapshot. Intended for test isolation. */
export function resetLookups() {
  current = emptyLookups()
  return current
}
