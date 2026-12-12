// Small formatting helpers. No external date library is needed.

export function formatDate(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date)
}

export function formatDateTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function timeAgo(iso) {
  if (!iso) return '—'
  const diffMs = Date.now() - new Date(iso).getTime()
  const minutes = Math.round(diffMs / 60000)

  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`

  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`

  const days = Math.round(hours / 24)
  return `${days}d ago`
}

export function getInitials(name = '') {
  return (
    name
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0])
      .join('')
      .toUpperCase() || '?'
  )
}

export function formatNumber(value) {
  return new Intl.NumberFormat('en-IN').format(value)
}

function humanDuration(hours) {
  if (hours >= 48) return `${Math.round(hours / 24)}d`
  if (hours >= 1) return `${Math.round(hours)}h`
  return '<1h'
}

// Returns a short SLA string plus a tone used for colouring.
export function slaInfo(dueAt) {
  if (!dueAt) return { text: 'No SLA', tone: 'ok' }

  const diffMs = new Date(dueAt).getTime() - Date.now()
  const hours = Math.abs(diffMs) / 3600000

  if (diffMs < 0) {
    return { text: `${humanDuration(hours)} overdue`, tone: 'danger' }
  }

  if (hours <= 8) {
    return { text: `${humanDuration(hours)} left`, tone: 'warning' }
  }

  return { text: `${humanDuration(hours)} left`, tone: 'ok' }
}

// Percentage of the SLA window still remaining (0 to 100).
export function slaRemainingPercent(createdAt, dueAt) {
  const created = new Date(createdAt).getTime()
  const due = new Date(dueAt).getTime()
  const total = due - created

  if (!Number.isFinite(total) || total <= 0) return 0

  const remaining = due - Date.now()
  return Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
}
