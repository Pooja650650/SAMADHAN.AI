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

/**
 * Describe whether official policy data is usable, for operator-facing output.
 *
 * READ THE REAL FLAG. `lookups.ready` is the same value the policy gate, the
 * SLA resolver and the escalation sweep act on, so this cannot drift from
 * actual behaviour the way a re-derived condition would.
 *
 * Visibility only: nothing here changes a decision. Its purpose is that an
 * operator is told, in plain words, that SLA escalation is inert until the
 * Category Master and Department Directory are loaded. Before the policy
 * modules existed the legacy clock escalated regardless, so this dependency
 * is new and easy to miss in a log that only says "autoload disabled".
 *
 * @param {object} [lookups] defaults to the current snapshot
 * @returns {Readonly<{ready: boolean, warning: string|null}>}
 */
export function describeReadiness(lookups = current) {
  const ready = Boolean(lookups && lookups.ready === true)
  if (ready) return Object.freeze({ ready: true, warning: null })

  return Object.freeze({
    ready: false,
    warning:
      'Official policy data is NOT ready: the Category Master and Department ' +
      'Directory lookups are empty. Category-dependent policy enforcement and ' +
      'SLA escalation are OBSERVE-ONLY until they are loaded - no authoritative ' +
      'SLA escalation will occur. Boot once with DATASET_AUTOLOAD=true (and ' +
      'DATASET_DIR if the CSVs live elsewhere) to populate them. See the ' +
      '"Official policy data" section of README.md.',
  })
}
