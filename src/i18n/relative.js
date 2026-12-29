import { localeFor } from './translate.js'

// ---------------------------------------------------------------------------
// Dates, relative times and deadlines, in the citizen's language.
//
// utils/format.js stays as it is: the admin and officer screens are English
// only and use it. These are the citizen-facing equivalents. Pure functions
// with an injectable clock so they can be tested without mocking time.
// ---------------------------------------------------------------------------

const DASH = '—'

function parse(iso) {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 05 Jan 2026 - in the language's own locale. */
export function dateText(iso, language) {
  const date = parse(iso)
  if (!date) return DASH
  return new Intl.DateTimeFormat(localeFor(language), {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date)
}

/** 05 Jan, 14:30 */
export function dateTimeText(iso, language) {
  const date = parse(iso)
  if (!date) return DASH
  return new Intl.DateTimeFormat(localeFor(language), {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

/** "5 min ago" / "आज" style text, through the translator. */
export function timeAgoText(iso, t, now = Date.now()) {
  const date = parse(iso)
  if (!date) return DASH

  const minutes = Math.round((now - date.getTime()) / 60000)
  if (minutes < 1) return t('time.justNow')
  if (minutes < 60) return t('time.minutesAgo', { n: minutes })

  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('time.hoursAgo', { n: hours })

  return t('time.daysAgo', { n: Math.round(hours / 24) })
}

function durationText(hours, t) {
  if (hours >= 48) return t('time.days', { n: Math.round(hours / 24) })
  if (hours >= 1) return t('time.hours', { n: Math.round(hours) })
  return t('time.lessThanHour')
}

/**
 * How far a complaint is from its target date, in words.
 *
 * `dueAt` IS THE REAL ONE from the API - this does not compute a deadline, it
 * only describes the one the server recorded. 'tone' drives the colour:
 * 'danger' once past, 'warning' inside the last eight hours, otherwise 'ok'.
 */
export function slaText(dueAt, t, now = Date.now()) {
  const due = parse(dueAt)
  if (!due) return { text: t('sla.none'), tone: 'ok' }

  const diffMs = due.getTime() - now
  const hours = Math.abs(diffMs) / 3600000

  if (diffMs < 0) return { text: t('sla.overdue', { value: durationText(hours, t) }), tone: 'danger' }
  if (hours <= 8) return { text: t('sla.left', { value: durationText(hours, t) }), tone: 'warning' }
  return { text: t('sla.left', { value: durationText(hours, t) }), tone: 'ok' }
}
