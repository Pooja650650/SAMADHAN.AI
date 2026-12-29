import {
  createNotification,
  appendAudit,
  unreadNotificationCount,
} from './repository.js'
import { getLookups } from './data/lookupStore.js'
import { evaluatePolicy } from './policy/gate.js'
import { emitNotification, emitUnreadCount } from './realtime.js'

// ---------------------------------------------------------------------------
// NOTIFY policy evaluation — OBSERVE ONLY.
//
// THE ONE RULE THIS MODULE EXISTS TO KEEP: a notification is NEVER suppressed,
// delayed or altered by the policy gate. The gate's answer is recorded as
// evidence; it does not decide whether a citizen hears from us.
//
// WHY OBSERVE-ONLY, AND NOT ENFORCEMENT
//
// These four notifications - registration, status change, reopen, escalation -
// are the citizen's only feedback channel in this system. Suppressing on a
// non-ALLOW decision would silence them exactly when a case is unclassified,
// which is when communication matters most, and the citizen would never learn
// that a message had been withheld. Delivery is also entirely in-app: the
// recipient is a user_id foreign key, never an address, so there is no
// external disclosure for the gate to prevent. The gate's value here is
// provenance and auditability, not interception.
//
// D1 — NO INVENTED DECISION WHEN LOOKUPS ARE UNAVAILABLE
//
// The gate needs the official category policy to reason at all. When the
// lookups are not loaded, or the grievance has no resolved category id, or the
// id does not resolve to policy flags, this module evaluates NOTHING: no gate
// call, no audit row, no review demand. Evaluating anyway would return G4c
// HUMAN_REVIEW for every notification and put every grievance into the Needs
// Attention queue, which would make that queue useless. Observing nothing is
// honest; observing a decision the system could not actually make is not.
//
// ORDER AND TRANSACTION SEMANTICS
//
// The notification is written FIRST, by the existing createNotification, as a
// single INSERT exactly as before. The audit row is a SECOND, independent
// INSERT afterwards, inside a try/catch. Nothing is wrapped in a new
// transaction, so the write semantics of the existing path are unchanged, and
// an audit failure can never cost a citizen their notification - the same
// direction as the existing rule that an audit failure must never lose a
// grievance.
// ---------------------------------------------------------------------------

/**
 * Where a recipient came from. Both are TRUSTED_RECIPIENT_SOURCES members.
 *
 *   SESSION   the recipient is the authenticated caller (req.user.id)
 *   DIRECTORY the recipient is the stored owner of the grievance record
 *             (grievance.userId), resolved server-side from the system of
 *             record and never from a request body
 */
export const NOTIFY_PROVENANCE = Object.freeze({
  SESSION: 'SERVER_SESSION',
  DIRECTORY: 'SERVER_RECIPIENT_DIRECTORY',
})

/**
 * The official policy flags for a category, or null when the gate cannot be
 * asked. Never throws: a broken lookup is "unavailable", not an error that
 * reaches a citizen.
 */
function readPolicySource(categoryId, lookups) {
  if (typeof categoryId !== 'string' || categoryId === '') return null
  if (!lookups || lookups.ready !== true || typeof lookups.getPolicyFlags !== 'function') return null
  try {
    const flags = lookups.getPolicyFlags(categoryId)
    return flags && typeof flags === 'object' ? flags : null
  } catch {
    return null
  }
}

/**
 * Evaluate a proposed notification, or return null when policy cannot be
 * applied. Pure apart from reading the injected lookups.
 *
 * `recipientVerified` is asserted true only because the caller has already
 * established the recipient from the session or the stored record - the two
 * provenances above. The gate cannot verify this (see policy/rules.js); it can
 * only demand strictness and record what was asserted.
 *
 * @returns {object|null} the gate result, or null when evaluation was skipped
 */
export function evaluateNotifyPolicy({ actor, categoryId, recipientVerificationSource, lookups }) {
  const policySource = readPolicySource(categoryId, lookups)
  if (policySource === null) return null // D1: unavailable, so nothing is claimed

  return evaluatePolicy({
    actor,
    requestedAction: 'NOTIFY',
    categoryId,
    policySource,
    recipientVerified: true,
    recipientVerificationSource,
  })
}

/**
 * Create a notification and, when policy can be applied, record what the gate
 * said about it.
 *
 * The return value is the notification id from createNotification, unchanged,
 * so every existing caller keeps its contract.
 *
 * @param {object} notification  exactly as createNotification expects
 * @param {object} context
 * @param {string} context.actor        ACTORS member for the principal that
 *                                      caused this notification
 * @param {string} context.provenance   NOTIFY_PROVENANCE member
 * @param {string|null} [context.categoryId] official category id, when resolved
 * @param {string|null} [context.grievanceId] for audit correlation
 */
export function notifyWithPolicy(notification, { actor, provenance, categoryId = null, grievanceId = null }) {
  // ALWAYS FIRST, ALWAYS UNCONDITIONAL. Everything below is observation.
  const notificationId = createNotification(notification)

  // Real-time push to the recipient's private Socket.IO room. Failure here
  // must never undo or delay the persisted SQLite notification.
  try {
    emitNotification(notification.userId, {
      id: notificationId,
      grievanceId: notification.grievanceId ?? null,
      title: notification.title,
      message: notification.message,
      type: notification.type ?? 'update',
      readAt: null,
      createdAt: notification.createdAt,
    })
    emitUnreadCount(notification.userId, unreadNotificationCount(notification.userId))
  } catch (error) {
    console.warn(`[realtime] notification not pushed: ${error.message}`)
  }

  try {
    const decision = evaluateNotifyPolicy({
      actor,
      categoryId,
      recipientVerificationSource: provenance,
      lookups: getLookups(),
    })
    // D1: nothing to record. No audit row, so no review demand, so the Needs
    // Attention queue stays empty of notifications the gate never judged.
    if (decision === null) return notificationId

    appendAudit(
      {
        actor,
        at: notification.createdAt,
        action: 'NOTIFY',
        decision: decision.decision,
        ruleId: decision.ruleId,
        requiresHumanReview: decision.requiresHumanReview,
        anonymiseIdentity: decision.anonymiseIdentity,
        categoryId,
        recordId: grievanceId ?? notification.grievanceId ?? null,
        // Asserted, and recorded as an assertion. The gate did not verify it.
        recipientVerifiedAsserted: true,
        recipientVerificationSource: provenance,
      },
      { grievanceId: grievanceId ?? notification.grievanceId ?? null },
    )
  } catch (error) {
    // Observation must never cost a citizen their notification. The message is
    // already written; this only loses the evidence, which is logged.
    console.warn(`[notify-policy] decision not recorded: ${error.message}`)
  }

  return notificationId
}

/**
 * Deliver the same in-app notification to a deduplicated list of user IDs
 * (for example, all admins or every officer in a routed department).
 * Never throws: notification delivery is best-effort and must not fail the
 * underlying complaint action.
 */
export function notifyUsers(userIds, payload, { actor, excludeUserId = null, categoryId = null } = {}) {
  const unique = [...new Set((Array.isArray(userIds) ? userIds : []).filter(Boolean))]
  for (const userId of unique) {
    if (excludeUserId && userId === excludeUserId) continue
    try {
      notifyWithPolicy(
        {
          ...payload,
          userId,
        },
        {
          actor: actor ?? 'AI_SYSTEM',
          provenance: NOTIFY_PROVENANCE.DIRECTORY,
          categoryId,
          grievanceId: payload.grievanceId ?? null,
        },
      )
    } catch (error) {
      console.warn(`[notify] failed for user ${userId}: ${error.message}`)
    }
  }
}
