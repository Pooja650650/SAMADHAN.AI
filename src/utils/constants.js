// Human-readable labels used across badges, filters, and detail pages.
// Keeping them in one place means we only edit text once.

export const STATUS_LABELS = {
  open: 'Open',
  'in-progress': 'In progress',
  resolved: 'Resolved',
  escalated: 'Escalated',
}

export const PRIORITY_LABELS = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

export const STATUS_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'in-progress', label: 'In progress' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'escalated', label: 'Escalated' },
]

export const PRIORITY_OPTIONS = [
  { value: 'all', label: 'All priorities' },
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

export const CHANNEL_OPTIONS = ['Web', 'Mobile app', 'Phone', 'Email', 'WhatsApp']

export const CATEGORY_OPTIONS = [
  { value: 'Infrastructure', department: 'Public Works' },
  { value: 'Water Supply', department: 'Water Board' },
  { value: 'Sanitation', department: 'Municipal Sanitation' },
  { value: 'Electricity', department: 'State Electricity Board' },
  { value: 'Public Safety', department: 'Public Safety Cell' },
]

// SLA targets (in hours) applied to newly submitted grievances.
export const SLA_BY_PRIORITY = {
  critical: 12,
  high: 24,
  medium: 48,
  low: 72,
}
