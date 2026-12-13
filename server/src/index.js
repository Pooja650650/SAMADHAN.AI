import cors from 'cors'
import express from 'express'
import { runEscalationSweep } from './agents/pipeline.js'
import { ensureAdminUser, requireAdmin, requireAuth, requireRole } from './auth.js'
import { config } from './config.js'
import { db, closeDatabase } from './db.js'
import { DATASET_STATE, getDatasetStatus, loadDatasets } from './data/loader.js'
import { buildLookups } from './data/lookup.js'
import { HttpError } from './errors.js'
import { isLlmEnabled } from './llm.js'
import { agentsRouter } from './routes/agents.js'
import { analyticsRouter } from './routes/analytics.js'
import { authRouter } from './routes/auth.js'
import { chatRouter } from './routes/chat.js'
import { grievancesRouter } from './routes/grievances.js'
import { myRouter } from './routes/my.js'
import { seedDatabase } from './seed.js'

const seeded = seedDatabase()
const adminSeed = ensureAdminUser()

// Official dataset load. Writing to the reference tables only ever happens when
// DATASET_AUTOLOAD=true, so a normal boot cannot populate the database. Reading
// the current status and building lookups is always safe: both are read-only.
const datasetLoad = config.dataset.autoLoad
  ? loadDatasets(db, { datasetDir: config.dataset.dir })
  : { state: DATASET_STATE.DISABLED, ok: true, errors: [], counts: null }
export const lookups = buildLookups(db)

const app = express()

app.use(
  cors({
    origin(origin, callback) {
      // Requests without an Origin header (curl, health checks) are allowed.
      if (!origin || config.clientOrigins.includes(origin)) return callback(null, true)
      return callback(new HttpError(403, `Origin ${origin} is not allowed`))
    },
  }),
)
app.use(express.json({ limit: '1mb' }))

app.get('/api/health', (req, res) => {
  // Dataset block is additive and deliberately coarse: readiness, row counts
  // and a state label. No file paths, no error text, no personal data.
  const status = getDatasetStatus(db)
  res.json({
    ok: true,
    service: 'samadhan-api',
    seeded,
    llmEnabled: isLlmEnabled(),
    chatbotConfigured: Boolean(config.chatbot.webhookUrl),
    uptimeSeconds: Math.round(process.uptime()),
    datasets: {
      ready: status.ready,
      state: status.ready ? DATASET_STATE.LOADED : datasetLoad.state,
      autoLoad: config.dataset.autoLoad,
      counts: status.counts,
      loadedAt: status.loadedAt,
    },
  })
})

// Public authentication, then citizen-owned routes.
app.use('/api/auth', authRouter)
app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
app.use('/api/chat', requireAuth, requireRole('citizen'), chatRouter)

// Admin dashboard APIs now require an admin bearer token.
app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
app.use('/api/agents', requireAuth, requireAdmin, agentsRouter)
app.use('/api/analytics', requireAuth, requireAdmin, analyticsRouter)

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' })
})

app.use((error, req, res, _next) => {
  const status = error instanceof HttpError ? error.status : 500
  if (!(error instanceof HttpError)) console.error(error)

  res.status(status).json({
    error: error.message || 'Unexpected server error',
    ...(error.details?.code ? { code: error.details.code } : {}),
    ...(error.details ? { details: error.details } : {}),
  })
})

const server = app.listen(config.port, () => {
  console.log(`Samadhan API listening on http://localhost:${config.port}`)
  console.log(`Database: ${config.dbPath}`)
  console.log(`LLM triage: ${isLlmEnabled() ? 'enabled' : 'disabled (using rule engine)'}`)
  console.log(
    `Citizen chatbot: ${config.chatbot.webhookUrl ? 'n8n webhook configured' : 'not configured'}`,
  )
  if (!config.dataset.autoLoad) {
    console.log('Official datasets: autoload disabled (set DATASET_AUTOLOAD=true to load)')
  } else if (datasetLoad.ok) {
    const c = datasetLoad.counts
    console.log(
      `Official datasets: ${datasetLoad.state}` +
        (c ? ` (${c.categories} categories, ${c.departments} departments, ${c.history} history)` : ''),
    )
  } else {
    console.error(`Official datasets: FAILED (${datasetLoad.reason}) - nothing was loaded`)
    for (const error of datasetLoad.errors) console.error(`  - ${error.message}`)
  }
  if (seeded > 0) console.log(`Seeded ${seeded} demo grievances`)
  if (adminSeed.created) {
    console.log(`Created admin account: ${adminSeed.user.email}`)
    if (adminSeed.generatedPassword) {
      console.log('-'.repeat(64))
      console.log('  TEMPORARY ADMIN PASSWORD (shown once, not stored anywhere):')
      console.log(`  ${adminSeed.generatedPassword}`)
      console.log('  Set ADMIN_PASSWORD in server/.env to choose your own.')
      console.log('-'.repeat(64))
    }
  }
})

// Background SLA monitor. It escalates high-risk cases that are close to (or
// past) their deadline. Set SLA_SWEEP_MS in .env to change the interval.
const slaTimer = setInterval(() => {
  const escalated = runEscalationSweep()
  if (escalated.length > 0) {
    console.log(`[sla] escalated ${escalated.join(', ')}`)
  }
}, config.slaSweepMs)
slaTimer.unref()

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`\n${signal} received, shutting down`)
  clearInterval(slaTimer)
  server.close(() => {
    closeDatabase()
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
