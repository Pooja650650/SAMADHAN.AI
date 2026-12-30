import { getGrievanceCategoryId } from '../repository.js'
import { getLookups } from '../data/lookupStore.js'

// ---------------------------------------------------------------------------
// WHETHER A COMPLAINT'S EVIDENCE MAY BE RELEASED TO AN OFFICER.
//
// WHY THIS LIVES IN policy/ AND NOT IN A ROUTE. It began inside
// routes/myDepartment.js, next to the one endpoint that needed it. Field
// verification (extension 04) then added a second surface that reads the same
// photographs - as metadata rather than as bytes - and a review found that the
// second surface was answering for cases the first one refuses. A gate that
// one of its callers cannot reach is not a gate.
//
// SO THERE IS ONE IMPLEMENTATION, HERE, AND BOTH ROUTERS IMPORT IT. Copying
// the rule into verification.js would have produced two gates that agreed on
// the day they were written and drifted afterwards, which is the failure this
// move exists to prevent.
//
// WHAT IT PROTECTS. A photograph discloses far more than the title an officer
// is given - a face, a house number, a document - and for a category the
// official master marks `sensitive` or `identity_hiding`, that disclosure can
// undo the very protection the marking exists to provide.
//
// AND SO DOES ITS METADATA. The capture time of a photograph on a protected
// case says when someone was somewhere, and whether a location was recorded
// says whether that is discoverable at all. Less than the image, and not
// nothing - which is why the verification surface is held to the same rule
// rather than to a weaker one invented for it.
//
// EVERY UNCERTAINTY IS A REFUSAL, never a default of "not sensitive":
//
//   - the complaint has no category id, so it was never assessed;
//   - the official lookups are not loaded, so nothing can be checked;
//   - getPolicyFlags has no row for that id, or throws.
//
// No policy has been approved for granting access to protected evidence, so
// none is granted.
// ---------------------------------------------------------------------------

/**
 * Why evidence was withheld. Three different facts, told apart.
 *
 * A protected category, a case nobody has assessed and a server whose official
 * data has not loaded are not the same situation, and an operator chasing a
 * missing photograph needs to know which one they are looking at.
 *
 * The codes are stable; the sentences are for people.
 */
export const EVIDENCE_WITHHELD = Object.freeze({
  /** The official master marks this category sensitive or identity-hiding. */
  RESTRICTED_CATEGORY: Object.freeze({
    code: 'RESTRICTED_CATEGORY',
    reason: 'This case is in a protected category, so its evidence is not released to officers.',
  }),
  /** The complaint carries no category id, so nothing is known about it. */
  UNASSESSED: Object.freeze({
    code: 'UNASSESSED',
    reason:
      'This case has not been assessed against the official category master, so its evidence is withheld until it has been.',
  }),
  /** The official master is not loaded in this process, so nothing can be checked. */
  DATA_UNAVAILABLE: Object.freeze({
    code: 'DATA_UNAVAILABLE',
    reason:
      'The official category data is not loaded on this server, so no evidence can be released until it is.',
  }),
})

/**
 * Why this complaint's evidence may not be shown, or null when it may.
 *
 * NULL MEANS RELEASABLE. Every other answer withholds, and each one withholds
 * for a reason the caller can report accurately.
 */
export function evidenceRelease(grievanceId) {
  const categoryId = getGrievanceCategoryId(grievanceId)
  // Never assessed against the official master: unknown, therefore withheld.
  if (typeof categoryId !== 'string' || categoryId === '') return EVIDENCE_WITHHELD.UNASSESSED

  const lookups = getLookups()
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') {
    return EVIDENCE_WITHHELD.DATA_UNAVAILABLE
  }

  let flags
  try {
    flags = lookups.getPolicyFlags(categoryId)
  } catch {
    // The lookups are loaded but this id could not be read from them. That is
    // a fact about the DATA, not about the category's markings.
    return EVIDENCE_WITHHELD.DATA_UNAVAILABLE
  }
  // A category id the loaded master does not carry: the case names a category
  // nothing can vouch for, which is the unassessed situation in substance.
  if (!flags || typeof flags !== 'object') return EVIDENCE_WITHHELD.UNASSESSED

  // The two markings this withholds for. Anything other than an explicit
  // `false` is treated as set, so a missing or malformed flag withholds too.
  if (flags.sensitive !== true && flags.identityHiding !== true) return null
  return EVIDENCE_WITHHELD.RESTRICTED_CATEGORY
}
