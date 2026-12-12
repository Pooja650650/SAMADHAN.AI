// ---------------------------------------------------------------------------
// Mock aggregate data for the dashboard charts and the agent network page.
// Live grievance records now come from the backend API.
// ---------------------------------------------------------------------------

const now = Date.now()
const minutesAgo = (m) => new Date(now - m * 60 * 1000).toISOString()

export { grievances } from '../../shared/seedGrievances.js'


// ---------------------------------------------------------------------------
// Dashboard aggregates and chart series
// ---------------------------------------------------------------------------

export const dashboardStats = {
  total: 1284,
  totalChange: 12.4,
  open: 176,
  openChange: -8.1,
  autoResolved: 72.6,
  autoResolvedChange: 5.2,
  slaCompliance: 94.2,
  slaChange: 1.8,
  avgResolutionHours: 18.4,
}

export const volumeTrend = [
  { day: 'Mon', created: 164, resolved: 148 },
  { day: 'Tue', created: 182, resolved: 171 },
  { day: 'Wed', created: 156, resolved: 162 },
  { day: 'Thu', created: 201, resolved: 189 },
  { day: 'Fri', created: 188, resolved: 195 },
  { day: 'Sat', created: 214, resolved: 208 },
  { day: 'Sun', created: 179, resolved: 196 },
]

export const resolutionTrend = [
  { week: 'W1', created: 1080, resolved: 942 },
  { week: 'W2', created: 1146, resolved: 1008 },
  { week: 'W3', created: 1098, resolved: 1024 },
  { week: 'W4', created: 1214, resolved: 1096 },
  { week: 'W5', created: 1188, resolved: 1121 },
  { week: 'W6', created: 1290, resolved: 1178 },
  { week: 'W7', created: 1246, resolved: 1189 },
  { week: 'W8', created: 1284, resolved: 1244 },
]

export const categoryBreakdown = [
  { name: 'Infrastructure', value: 38, color: '#2563eb' },
  { name: 'Water Supply', value: 24, color: '#0ea5e9' },
  { name: 'Sanitation', value: 18, color: '#16a34a' },
  { name: 'Electricity', value: 12, color: '#f59e0b' },
  { name: 'Public Safety', value: 8, color: '#dc2626' },
]

export const priorityBreakdown = [
  { name: 'Critical', value: 86, color: '#dc2626' },
  { name: 'High', value: 294, color: '#f97316' },
  { name: 'Medium', value: 512, color: '#eab308' },
  { name: 'Low', value: 392, color: '#94a3b8' },
]

export const departmentPerformance = [
  { department: 'Public Works', total: 412, resolved: 368, sla: 91.3, avgDays: 2.1 },
  { department: 'Water Board', total: 286, resolved: 261, sla: 95.8, avgDays: 1.4 },
  { department: 'Municipal Sanitation', total: 248, resolved: 231, sla: 96.9, avgDays: 1.1 },
  { department: 'State Electricity Board', total: 196, resolved: 171, sla: 88.4, avgDays: 2.8 },
  { department: 'Public Safety Cell', total: 142, resolved: 129, sla: 93.0, avgDays: 1.9 },
]

// ---------------------------------------------------------------------------
// AI agent definitions and live activity
// ---------------------------------------------------------------------------

export const agents = [
  {
    id: 'triage',
    name: 'Triage Agent',
    role: 'Intake, classification & urgency',
    icon: 'scan',
    tone: 'blue',
    status: 'active',
    handled: 4218,
    accuracy: 96.8,
    avgResponse: '2.1s',
    description:
      'Reads every incoming complaint, detects language, identifies duplicates, and assigns a category, sentiment, and urgency score.',
    capabilities: ['Intent detection', 'Category mapping', 'Urgency scoring', 'Duplicate merge'],
    lastAction: 'Classified GRV-2026-1048 as Critical',
  },
  {
    id: 'routing',
    name: 'Routing Agent',
    role: 'Department & officer assignment',
    icon: 'route',
    tone: 'violet',
    status: 'active',
    handled: 4190,
    accuracy: 94.2,
    avgResponse: '1.4s',
    description:
      'Matches each case to the right department, ward, and officer using location, category, workload, and past resolution patterns.',
    capabilities: ['Ward matching', 'Workload balancing', 'Officer assignment', 'SLA mapping'],
    lastAction: 'Assigned GRV-2026-1047 to Meera Nair',
  },
  {
    id: 'resolution',
    name: 'Resolution Agent',
    role: 'Playbooks & citizen responses',
    icon: 'sparkles',
    tone: 'green',
    status: 'active',
    handled: 3046,
    accuracy: 91.5,
    avgResponse: '38s',
    description:
      'Retrieves the right resolution playbook, drafts citizen updates, and verifies whether a case can be safely auto-closed.',
    capabilities: ['Playbook lookup', 'Draft responses', 'Auto-close checks', 'Follow-up scheduling'],
    lastAction: 'Drafted closure note for GRV-2026-1042',
  },
  {
    id: 'escalation',
    name: 'Escalation Agent',
    role: 'SLA monitoring & exceptions',
    icon: 'siren',
    tone: 'red',
    status: 'active',
    handled: 412,
    accuracy: 98.1,
    avgResponse: '3.8s',
    description:
      'Watches SLA clocks and sentiment shifts. When a case is about to breach, it escalates to the right human with a short context brief.',
    capabilities: ['SLA watch', 'Risk scoring', 'Human handoff', 'Priority override'],
    lastAction: 'Escalated GRV-2026-1044 to ward engineer',
  },
  {
    id: 'insights',
    name: 'Insights Agent',
    role: 'Patterns & weekly briefings',
    icon: 'chart',
    tone: 'amber',
    status: 'learning',
    handled: 96,
    accuracy: 93.7,
    avgResponse: '12s',
    description:
      'Clusters complaints into emerging issues, spots ward-level spikes, and prepares the weekly operations briefing for senior officers.',
    capabilities: ['Trend detection', 'Ward clustering', 'Weekly briefing', 'Anomaly alerts'],
    lastAction: 'Flagged a 23% rise in water complaints',
  },
]

export const activityFeed = [
  {
    id: 'act-1',
    agent: 'Triage Agent',
    action: 'classified',
    target: 'GRV-2026-1048',
    detail: 'as Critical with 96% confidence',
    at: minutesAgo(2),
  },
  {
    id: 'act-2',
    agent: 'Escalation Agent',
    action: 'escalated',
    target: 'GRV-2026-1044',
    detail: 'to the ward engineer after an SLA breach',
    at: minutesAgo(7),
  },
  {
    id: 'act-3',
    agent: 'Routing Agent',
    action: 'assigned',
    target: 'GRV-2026-1047',
    detail: 'to the Sector 9 water-quality team',
    at: minutesAgo(12),
  },
  {
    id: 'act-4',
    agent: 'Resolution Agent',
    action: 'drafted',
    target: 'GRV-2026-1042',
    detail: 'a closure note for citizen confirmation',
    at: minutesAgo(19),
  },
  {
    id: 'act-5',
    agent: 'Triage Agent',
    action: 'merged',
    target: '2 duplicate reports',
    detail: 'into GRV-2026-1039',
    at: minutesAgo(27),
  },
  {
    id: 'act-6',
    agent: 'Insights Agent',
    action: 'flagged',
    target: 'Ward 9 trend',
    detail: 'water complaints up 23% week over week',
    at: minutesAgo(43),
  },
  {
    id: 'act-7',
    agent: 'Resolution Agent',
    action: 'auto-resolved',
    target: 'GRV-2026-1040',
    detail: 'after repair verification',
    at: minutesAgo(64),
  },
]
