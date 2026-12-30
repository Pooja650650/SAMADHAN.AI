import { Router } from 'express'
import { runEscalationSweep } from '../agents/pipeline.js'
import { AGENT_REGISTRY } from '../agents/registry.js'
import { requireDatabase } from '../db.js'
import { isLlmEnabled } from '../llm.js'
import { describeAiStatus } from '../observability/aiStatus.js'
import { agentRunCounts, listAgentRuns } from '../repository.js'

export const agentsRouter = Router()

// The registry is the authoritative descriptive roster (data-only). We expose
// it here without internal implementation details (module paths, entry points,
// source locations) so the API stays a descriptive contract, not a code map.
//
// ---------------------------------------------------------------------------
// Free text needs the same treatment as the structured fields.
//
// The registry is written for maintainers, so its prose legitimately cites real
// source files, functions, constants and parameters. Those are internal
// implementation details and must not cross the API boundary even on an
// admin-only route. Redaction therefore happens HERE, at serialisation: the
// registry stays the single authoritative description and is never edited for
// presentation, and no agent implementation is involved.
//
// The rules below match the SHAPE of a code reference rather than one known
// filename, so prose added later is covered without being enumerated. Whatever
// still looks like a code reference after redaction is withheld outright, so
// the boundary fails closed rather than leaking an unanticipated form.
//
// Deliberately NOT redacted: plain snake_case domain nouns such as agent_runs.
// That is the run log this same endpoint already surfaces as `recentRuns`, not
// a reference to code, and redacting it would damage the sentence for nothing.
// ---------------------------------------------------------------------------

// Order matters: the file rule runs before the identifier rules so that
// `escalationClock.js` is redacted as one module reference rather than being
// torn into an identifier plus a stray extension.
const INTERNAL_TEXT_PATTERNS = [
  // A module path or a bare source filename: src/llm.js, escalationClock.js
  [/(?:[\w@.-]+[\\/])*[\w.-]+\.(?:js|mjs|cjs|jsx|ts|tsx|json|sql|db)\b/g, 'an internal module'],
  // A dotted member of a code constant: AGENT_NAMES.escalation
  [/\b[A-Z][A-Z0-9_]{2,}\.[A-Za-z_$][\w$]*/g, 'an internal constant'],
  // A call expression: isLlmEnabled()
  [/\b[A-Za-z_$][\w$]*\(\s*\)/g, 'an internal function'],
  // A quoted code span: `now`
  [/`[^`]*`/g, 'an internal parameter'],
  // A bare camelCase identifier: assessGrievance, buildEscalationEvent
  [/\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*)+\b/g, 'an internal function'],
]

// The same shapes, used once more AFTER redaction as a fail-closed check.
const RESIDUAL_INTERNAL =
  /\.(?:js|mjs|cjs|jsx|ts|tsx|json|sql|db)\b|`|\(\s*\)|\b[A-Z][A-Z0-9_]{2,}\.[A-Za-z_$]|\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*)+\b/

const WITHHELD_DESCRIPTION =
  'Description withheld: it referenced internal implementation details.'
const WITHHELD_CONDITION =
  'Condition withheld: it referenced internal implementation details.'

/**
 * Redacts code references out of maintainer prose, leaving readable text.
 *
 * Returns null for anything that is not a string, so an absent condition stays
 * absent: a null `conditional` or `deterministicWhen` means "no qualification"
 * and must never be invented. When redaction cannot clean the text, the
 * supplied fallback is returned instead - also a non-null string for the
 * condition fields, so that "qualified" never silently degrades to
 * "unqualified".
 */
function publicText(value, fallback) {
  if (typeof value !== 'string') return null

  let text = value
  for (const [pattern, replacement] of INTERNAL_TEXT_PATTERNS) {
    text = text.replace(pattern, replacement)
  }

  text = text
    // "an internal module and an internal module" -> "internal modules"
    .replace(/an internal (\w+)(?:,? and an internal \1)+/g, 'internal $1s')
    // "no an internal module" -> "no internal module"
    .replace(/\b(a|an|the|no|any|its|this|that|each|every)\s+an internal\b/gi, '$1 internal')
    .replace(/\s+/g, ' ')
    .trim()

  return RESIDUAL_INTERNAL.test(text) ? fallback : text
}

function sanitizeExecutionPath(path) {
  if (!path || typeof path !== 'object') return null
  return {
    id: typeof path.id === 'string' ? path.id : '',
    mode: typeof path.mode === 'string' ? path.mode : null,
    externalIo: typeof path.externalIo === 'boolean' ? path.externalIo : null,
    default: path.default === true,
    conditional: publicText(path.conditional, WITHHELD_CONDITION),
    deterministic: typeof path.deterministic === 'boolean' ? path.deterministic : null,
    deterministicWhen: publicText(path.deterministicWhen, WITHHELD_CONDITION),
  }
}

function sanitizeAgent(agent, counts) {
  const name = agent && typeof agent.name === 'string' ? agent.name : ''
  const executionPaths = Array.isArray(agent?.executionPaths)
    ? agent.executionPaths.map(sanitizeExecutionPath).filter(Boolean)
    : []
  // A trigger is a short machine-ish label, not prose, so a redaction marker
  // inside one would be meaningless: a trigger that referenced internals is
  // dropped rather than rewritten. No current trigger is affected.
  const triggers = Array.isArray(agent?.triggers)
    ? agent.triggers.map((value) => publicText(value, null)).filter((value) => value)
    : []

  return {
    id: agent && typeof agent.id === 'string' ? agent.id : '',
    name,
    description: publicText(agent?.description, WITHHELD_DESCRIPTION) ?? '',
    status: agent && typeof agent.status === 'string' ? agent.status : 'unknown',
    mode: agent?.mode ?? null,
    externalIo: agent?.externalIo ?? null,
    deterministic: agent?.deterministic ?? null,
    deterministicWhen: publicText(agent?.deterministicWhen, WITHHELD_CONDITION),
    triggers,
    executionPaths,
    runs: typeof counts[name] === 'number' ? counts[name] : 0,
  }
}

// GET /api/agents — agent roster plus their run counts.
agentsRouter.get('/', (req, res) => {
  const counts = agentRunCounts()
  const registry = Array.isArray(AGENT_REGISTRY) ? AGENT_REGISTRY : []
  const data = registry.map((agent) => sanitizeAgent(agent, counts))

  res.json({
    data,
    recentRuns: listAgentRuns(10),
    llmEnabled: isLlmEnabled(),
    // THE FULL AI PICTURE, ADMIN ONLY.
    //
    // This router is mounted behind requireAdmin (src/index.js), which is why
    // it may carry the model identifier, the embedding dimension and the
    // knowledge-base chunk COUNT while /api/health may not. It still carries
    // no key, no base URL and no provider error text - see
    // observability/aiStatus.js for why those are excluded even here.
    ai: describeAiStatus({ db: requireDatabase() }),
  })
})

// GET /api/agents/runs?limit=25 — activity log.
agentsRouter.get('/runs', (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25))
  res.json({ data: listAgentRuns(limit) })
})

// POST /api/agents/sla-sweep — run the SLA monitor on demand.
// The server also runs this automatically on a timer.
agentsRouter.post('/sla-sweep', (req, res) => {
  const escalated = runEscalationSweep()
  res.json({ data: { escalated, count: escalated.length } })
})
