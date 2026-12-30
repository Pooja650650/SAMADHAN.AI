// Human-readable labels used across badges, filters, and detail pages.
// Keeping them in one place means we only edit text once.

// ---------------------------------------------------------------------------
// Evidence limits, MIRRORED from the server so the form can refuse early.
//
// THE SERVER IS THE AUTHORITY, NOT THIS FILE. config.evidence enforces both of
// these again on every upload, and a deployment may lower either. These values
// exist so a citizen is told "that is too large" before a phone spends thirty
// seconds sending it, not so the browser decides what is allowed.
// ---------------------------------------------------------------------------

/** Matches EVIDENCE_MAX_PER_COMPLAINT's default. */
export const MAX_EVIDENCE_FILES = 5

/** Matches EVIDENCE_MAX_BYTES' default: 5 MiB. */
export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024

export const STATUS_LABELS = {
  open: 'Open',
  accepted: 'Accepted',
  'in-progress': 'In progress',
  resolved: 'Resolved',
  rejected: 'Rejected',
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
