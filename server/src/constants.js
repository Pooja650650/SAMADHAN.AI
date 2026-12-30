// Shared rules for the backend. Keeping these in one file makes it easy to
// change SLA targets, departments, or officer pools later.

export const STATUS_VALUES = ['open', 'accepted', 'in-progress', 'resolved', 'rejected', 'escalated']
export const PRIORITY_VALUES = ['critical', 'high', 'medium', 'low']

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

// How many hours a case may stay open at each priority level.
export const SLA_BY_PRIORITY = {
  critical: 12,
  high: 24,
  medium: 48,
  low: 72,
}

export const DEPARTMENT_BY_CATEGORY = {
  Infrastructure: 'Public Works',
  'Water Supply': 'Water Board',
  Sanitation: 'Municipal Sanitation',
  Electricity: 'State Electricity Board',
  'Public Safety': 'Public Safety Cell',
}

export const OFFICERS_BY_DEPARTMENT = {
  'Public Works': ['Ravi Kumar', 'Arjun Patil', 'Kavya Reddy'],
  'Water Board': ['Meera Nair', 'Sanjay Bose'],
  'Municipal Sanitation': ['Farah Khan', 'Deepak Verma'],
  'State Electricity Board': ['Naveen Rao', 'Priya Desai'],
  'Public Safety Cell': ['Sneha Rao', 'Imran Sheikh'],
}

// Fallback departments that exist in the demo data but not in the map above.
export const EXTRA_DEPARTMENTS = ['Animal Control', 'Unassigned']

export const AGENT_NAMES = {
  triage: 'Triage Agent',
  routing: 'Routing Agent',
  escalation: 'Escalation Agent',
  resolution: 'Resolution Agent',
  insights: 'Insights Agent',
}
