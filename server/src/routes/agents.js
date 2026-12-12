import { Router } from 'express'
import { runEscalationSweep } from '../agents/pipeline.js'
import { AGENT_NAMES } from '../constants.js'
import { isLlmEnabled } from '../llm.js'
import { agentRunCounts, listAgentRuns } from '../repository.js'

export const agentsRouter = Router()

// GET /api/agents — agent roster plus their run counts.
agentsRouter.get('/', (req, res) => {
  const counts = agentRunCounts()
  const data = Object.entries(AGENT_NAMES).map(([id, name]) => ({
    id,
    name,
    runs: counts[name] ?? 0,
  }))

  res.json({
    data,
    recentRuns: listAgentRuns(10),
    llmEnabled: isLlmEnabled(),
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
