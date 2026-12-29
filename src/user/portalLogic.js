import { isKnownKey } from '../i18n/translate.js'
import { CATEGORY_OPTIONS } from '../utils/constants.js'

// ---------------------------------------------------------------------------
// Small pure decisions the citizen screens share. No React, no network, so each
// can be tested under plain Node.
// ---------------------------------------------------------------------------

/** Is this complaint still pending (anything but resolved)? */
export function isPending(complaint) {
  return complaint?.status !== 'resolved'
}

/**
 * The status to SHOW for a complaint.
 *
 * Automatic escalation preserves the real status, so an escalated case can
 * still read 'open' or 'in-progress'. The citizen is shown 'escalated' (priority
 * review) while it is unresolved, because that is the more useful truth - and
 * 'resolved' always wins, since a resolved case is no longer under review.
 */
export function displayStatus(complaint) {
  if (complaint?.status === 'resolved') return 'resolved'
  if (complaint?.escalated === true || complaint?.status === 'escalated') return 'escalated'
  return complaint?.status ?? 'open'
}

/**
 * The numbers on the home screen, counted from the citizen's own complaints.
 *
 * ONE LIST, ONE DEFINITION. These are worked out from the same list My
 * complaints shows (GET /api/my/grievances), with the same displayStatus() the
 * badges use, so the panel, the list and the assistant can never disagree.
 *
 * GET /api/my/summary was the old source and it could not be used as it stood:
 * its `pending` is the count of status 'open' ALONE, and its `escalated` is a
 * flag that OVERLAPS open and in-progress - adding the two columns up gave
 * numbers that did not sum to the total.
 *
 * Every complaint falls into exactly ONE of open / inProgress / escalated /
 * resolved, so those four add up to `total`, and `pending` - everything not yet
 * resolved - is the first three together.
 */
export function complaintCounts(complaints) {
  const list = Array.isArray(complaints) ? complaints : []
  const counts = { total: list.length, pending: 0, open: 0, inProgress: 0, escalated: 0, resolved: 0 }

  for (const complaint of list) {
    switch (displayStatus(complaint)) {
      case 'resolved':
        counts.resolved += 1
        break
      case 'escalated':
        counts.escalated += 1
        break
      case 'in-progress':
        counts.inProgress += 1
        break
      default:
        // 'open', and anything unrecognised: still waiting, so still pending.
        counts.open += 1
    }
  }

  counts.pending = counts.open + counts.inProgress + counts.escalated
  return counts
}

/** The newest few complaints, newest first. Does not change its argument. */
export function recentComplaints(complaints, limit = 3) {
  const time = (item) => {
    const value = Date.parse(item?.createdAt)
    return Number.isNaN(value) ? 0 : value
  }
  return (Array.isArray(complaints) ? [...complaints] : [])
    .sort((a, b) => time(b) - time(a))
    .slice(0, Math.max(0, limit))
}

/**
 * A one-line title made from the description.
 *
 * The server requires a title, and asking a citizen to write one as well as a
 * description is two answers to one question. The first sentence is kept, cut
 * at a word boundary and marked with an ellipsis when it has to be shortened.
 */
export function deriveTitle(description, max = 100) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''

  const sentence = text.match(/^(.+?[.!?।])(?:\s|$)/)
  const first = sentence ? sentence[1] : text
  if (first.length <= max) return first

  const cut = first.slice(0, max - 1)
  const lastSpace = cut.lastIndexOf(' ')
  const body = lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut
  return `${body.trimEnd()}…`
}

/** The five problem types the server's classifier and policy gate recognise. */
export const KIND_VALUES = Object.freeze(CATEGORY_OPTIONS.map((option) => option.value))

/** Is this one of the labels the server accepts as an explicit category? */
export function isKnownKind(value) {
  return KIND_VALUES.includes(value)
}

/**
 * A label from the dictionary, or the value itself when there is none.
 *
 * Department and category names arrive from the server in English. The five
 * legacy ones have translations; anything else (an official master name, say)
 * is shown as the server sent it rather than guessed at.
 */
export function labelFor(prefix, value, t) {
  if (typeof value !== 'string' || value === '') return value ?? ''
  const key = `${prefix}.${value}`
  return isKnownKey(key) ? t(key) : value
}
