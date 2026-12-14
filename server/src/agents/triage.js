import { DEPARTMENT_BY_CATEGORY, SLA_BY_PRIORITY } from '../constants.js'

// ---------------------------------------------------------------------------
// Rule-based triage engine.
// It works with no API key, no network, and no cost, which makes the demo easy
// to run. If an LLM key is configured (see llm.js), the pipeline prefers the
// model and falls back to these rules when the call fails.
// ---------------------------------------------------------------------------

const CATEGORY_KEYWORDS = {
  Infrastructure: [
    'streetlight',
    'street light',
    'pothole',
    'road',
    'footbridge',
    'bridge',
    'pavement',
    'footpath',
    'signal',
    'bus stop',
    'library',
  ],
  'Water Supply': [
    'water',
    'tap',
    'tanker',
    'pipeline',
    'pipe',
    'leak',
    'leaking',
    'supply',
    'drinking',
    'contaminated',
    'brown',
    'odour',
  ],
  Sanitation: [
    'garbage',
    'waste',
    'bin',
    'sewage',
    'sewer',
    'manhole',
    'dumping',
    'sanitation',
    'toilet',
    'drain',
    'mosquito',
    'smell',
  ],
  Electricity: [
    'power',
    'outage',
    'transformer',
    'electric',
    'electricity',
    'voltage',
    'wire',
    'sparking',
    'appliance',
  ],
  'Public Safety': [
    'unsafe',
    'accident',
    'injur',
    'child',
    'children',
    'school',
    'stray dog',
    'dog',
    'hazard',
    'fire',
    'emergency',
    'crime',
    'harassment',
  ],
}

const CRITICAL_WORDS = [
  'child',
  'children',
  'school',
  'unsafe',
  'injur',
  'accident',
  'sparking',
  'fire',
  'collapse',
  'electrocution',
  'gas leak',
  'emergency',
  'hazard',
  'slipped',
  'chased',
]

const HIGH_WORDS = [
  'health',
  'illness',
  'sewage',
  'contaminated',
  'overflow',
  'outage',
  'damage',
  'blocked',
  'danger',
  'dark',
  'night',
  'days',
  'week',
  'multiple',
  'families',
]

const LOW_WORDS = ['minor', 'cosmetic', 'suggestion', 'request', 'soon', 'flickering']

const ANGRY_WORDS = ['unacceptable', 'unsafe', 'angry', 'furious', 'danger', 'injur', 'damaged', 'repeatedly']
const FRUSTRATED_WORDS = ['frustrated', 'days', 'still', 'again', 'nobody', 'waiting', 'afraid', 'unbearable']

function countMatches(text, words) {
  return words.reduce((count, word) => (text.includes(word) ? count + 1 : count), 0)
}

// Own-property lookup only.
//
// A plain DEPARTMENT_BY_CATEGORY[category] read also reaches INHERITED members
// of Object.prototype, so a citizen-supplied category of 'constructor',
// '__proto__', 'toString', 'valueOf' or 'hasOwnProperty' returned a function or
// an object instead of a department name. `??` never fired, because the value
// was not nullish, and the non-string was then bound straight into SQLite.
//
// This mirrors the own-property fix already applied to the update allowlist in
// repository.js: an own-property check is the only thing that makes a lookup
// table an actual allowlist.
function departmentForCategory(category) {
  return Object.hasOwn(DEPARTMENT_BY_CATEGORY, category)
    ? DEPARTMENT_BY_CATEGORY[category]
    : undefined
}

export function detectCategory(text, fallback = 'Infrastructure') {
  let best = { category: fallback, score: 0 }

  for (const [category, words] of Object.entries(CATEGORY_KEYWORDS)) {
    const score = countMatches(text, words)
    if (score > best.score) best = { category, score }
  }

  return best.category
}

export function detectPriority(text) {
  const critical = countMatches(text, CRITICAL_WORDS)
  const high = countMatches(text, HIGH_WORDS)
  const low = countMatches(text, LOW_WORDS)
  const score = critical * 2 + high - low

  if (critical >= 2 || score >= 5) return 'critical'
  if (score >= 2) return 'high'
  if (score <= -1) return 'low'
  return 'medium'
}

export function detectSentiment(text) {
  if (countMatches(text, ANGRY_WORDS) >= 1) return 'angry'
  if (countMatches(text, FRUSTRATED_WORDS) >= 1) return 'frustrated'
  return 'neutral'
}

export function buildTags(text, category, priority) {
  const tags = [category.toLowerCase(), `${priority} priority`]
  const signals = [
    ['public safety', ['child', 'children', 'school', 'unsafe', 'accident', 'hazard']],
    ['health risk', ['health', 'illness', 'sewage', 'contaminated', 'mosquito']],
    ['multiple households', ['families', 'households', 'neighbour', 'neighbors', 'residents']],
    ['repeat complaint', ['again', 'repeatedly', 'days', 'week']],
    ['night visibility', ['night', 'dark', 'visibility']],
  ]

  for (const [tag, words] of signals) {
    if (countMatches(text, words) > 0) tags.push(tag)
  }

  return [...new Set(tags)].slice(0, 5)
}

// The fallback used whenever no LLM is configured or the model call fails.
// `respectExplicit` keeps the citizen's chosen category/priority on intake.
// A re-triage passes false so the engine re-derives them from the text.
export function triageWithRules(input, { respectExplicit = true } = {}) {
  const text = `${input.title} ${input.description}`.toLowerCase()

  const detected = detectCategory(text, input.category || 'Infrastructure')
  const category = respectExplicit ? input.category || detected : detected
  const department = departmentForCategory(category) ?? input.department ?? 'Unassigned'
  const priority = respectExplicit ? input.priority || detectPriority(text) : detectPriority(text)
  const sentiment = detectSentiment(text)
  const tags = buildTags(text, category, priority)

  const aiSummary =
    `${category} complaint at ${input.location}. ` +
    `Citizen tone: ${sentiment}. Priority: ${priority}. ` +
    `Suggested owner: ${department}, with a ${SLA_BY_PRIORITY[priority]}-hour response target.`

  return {
    category,
    department,
    priority,
    sentiment,
    tags,
    aiSummary,
    aiConfidence: 86 + Math.min(10, tags.length * 2),
    source: 'rules',
  }
}

export function buildTriageEvent(result, note) {
  return {
    at: new Date().toISOString(),
    actor: 'Triage Agent',
    action: `Classified as ${result.priority[0].toUpperCase()}${result.priority.slice(1)}`,
    note: note ?? result.aiSummary,
    type: 'ai',
  }
}
