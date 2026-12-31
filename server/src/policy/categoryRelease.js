import { getLookups } from '../data/lookupStore.js'

// ---------------------------------------------------------------------------
// WHETHER ONE CATEGORY'S MATERIAL MAY BE RELEASED TO AN OFFICER.
//
// THIS IS THE RULE policy/evidenceRelease.js ALREADY APPLIED; it has been
// lifted out so a second surface can ask the same question without copying it.
// evidenceRelease() now looks up the complaint's category and calls this, so
// there is still exactly ONE implementation of "is this category protected".
//
// WHY IT MOVED. evidenceRelease.js imports repository.js in order to read a
// grievance's category id, which makes it a module that reaches the database.
// Issue-level projection needs the same judgement about a category it has
// already been handed, and must stay free of the database. Splitting the
// category test from the grievance lookup gives both callers the same answer
// without either depending on the other's dependencies.
//
// EVERY UNCERTAINTY IS A REFUSAL, never a default of "not sensitive":
//
//   - no category id, so the thing was never assessed;
//   - the official lookups are not loaded, so nothing can be checked;
//   - getPolicyFlags has no row for that id, or throws.
//
// Anything other than an explicit `false` on either marking is treated as set,
// so a missing or malformed flag withholds too.
// ---------------------------------------------------------------------------

/**
 * Why a category's material may not be shown, or null when it may.
 *
 * The codes are the ones evidenceRelease.js has always reported, so a caller
 * that already understands them is unaffected.
 */
export const RELEASE_WITHHELD = Object.freeze({
  RESTRICTED_CATEGORY: 'RESTRICTED_CATEGORY',
  UNASSESSED: 'UNASSESSED',
  DATA_UNAVAILABLE: 'DATA_UNAVAILABLE',
})

/**
 * @param {unknown} categoryId  an official category id, or anything else
 * @param {object}  [deps]      {lookups} - defaults to the loaded snapshot
 * @returns {string|null} a RELEASE_WITHHELD code, or null when releasable
 */
export function categoryRelease(categoryId, deps = {}) {
  if (typeof categoryId !== 'string' || categoryId.trim() === '') {
    return RELEASE_WITHHELD.UNASSESSED
  }

  const lookups = deps.lookups ?? getLookups()
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') {
    return RELEASE_WITHHELD.DATA_UNAVAILABLE
  }

  let flags
  try {
    flags = lookups.getPolicyFlags(categoryId.trim())
  } catch {
    // The lookups are loaded but this id could not be read from them. That is
    // a fact about the DATA, not about the category's markings.
    return RELEASE_WITHHELD.DATA_UNAVAILABLE
  }
  // A category id the loaded master does not carry: the thing names a category
  // nothing can vouch for, which is the unassessed situation in substance.
  if (!flags || typeof flags !== 'object') return RELEASE_WITHHELD.UNASSESSED

  if (flags.sensitive !== true && flags.identityHiding !== true) return null
  return RELEASE_WITHHELD.RESTRICTED_CATEGORY
}
