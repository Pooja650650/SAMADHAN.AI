import http from 'node:http'
import cors from 'cors'
import express from 'express'
import { runEscalationSweep } from './agents/pipeline.js'
import { ensureAdminUser, requireAdmin, requireAuth, requireRole } from './auth.js'
import { config } from './config.js'
import { closeDatabase, requireDatabase } from './db.js'
import { DATASET_STATE, getDatasetStatus, loadDatasets } from './data/loader.js'
import { describeReadiness, getLookups, refreshFromDatabase } from './data/lookupStore.js'
import { HttpError } from './errors.js'
import { isLlmEnabled } from './llm.js'
import { describePublicAiStatus } from './observability/aiStatus.js'
import { agentsRouter } from './routes/agents.js'
import { analyticsRouter } from './routes/analytics.js'
import { authRouter } from './routes/auth.js'
import { chatRouter } from './routes/chat.js'
import { duplicatesRouter } from './routes/duplicates.js'
import { grievancesRouter } from './routes/grievances.js'
import { knowledgeRouter } from './routes/knowledge.js'
import { createMasterRouters } from './routes/master.js'
import { insightsRouter } from './routes/insights.js'
import { createPolicyRouter } from './routes/policy.js'
import { proposalsRouter } from './routes/proposals.js'
import { myRouter } from './routes/my.js'
import { myDepartmentRouter } from './routes/myDepartment.js'
import { officerTasksRouter } from './routes/tasks.js'
import { verificationRouter } from './routes/verification.js'
import { notificationsRouter } from './routes/notifications.js'
import { officerChatRouter } from './routes/officerChat.js'
import { officersRouter } from './routes/officers.js'
import { attachSocketServer, closeSocketServer } from './realtime.js'
import { createRateLimiter, rateLimit, securityHeaders } from './rateLimit.js'
import { seedDatabase } from './seed.js'

// src/boot.js calls initializeDatabase() before importing this module. If
// something imported index.js directly, this reports exactly that instead of
// failing later with a null handle.
const db = requireDatabase()

const seeded = seedDatabase()
const adminSeed = ensureAdminUser()

// Official dataset load. Writing to the reference tables only ever happens when
// DATASET_AUTOLOAD=true, so a normal boot cannot populate the database. Reading
// the current status and building lookups is always safe: both are read-only.
const datasetLoad = config.dataset.autoLoad
  ? loadDatasets(db, { datasetDir: config.dataset.dir })
  : { state: DATASET_STATE.DISABLED, ok: true, errors: [], counts: null }

// Initial lookup snapshot, read from whatever is committed in the database.
// It is held in lookupStore rather than exported from here: index.js imports
// every router, so exporting it would invite an import cycle.
refreshFromDatabase(db)

const { categoriesRouter, departmentsRouter, historyRouter, datasetsRouter } =
  createMasterRouters({ db, getLookups })

// Live policy administration. The handle and the lookup refresh are injected
// for the same reason the master routers' are: the router must not import the
// db.js singleton. `refreshFromDatabase` is passed as the refresh, so the
// in-process snapshot is rebuilt from COMMITTED rows and never from the
// activation's own in-memory view of them.
const policyRouter = createPolicyRouter({
  db,
  policyDir: config.policy.updatesDir,
  refreshLookups: () => refreshFromDatabase(db),
  getLookups,
})

const app = express()
app.locals.datasetAutoLoad = config.dataset.autoLoad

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

// Baseline headers on EVERY response, health included: a header that is only
// sometimes present is a header nobody can rely on.
app.use(securityHeaders)

app.get('/api/health', (req, res) => {
  // Dataset block is additive and deliberately coarse: readiness, row counts
  // and a state label. No file paths, no error text, no personal data.
  const status = getDatasetStatus(db)
  res.json({
    ok: true,
    service: 'samadhan-api',
    seeded,
    llmEnabled: isLlmEnabled(),
    // WHAT THE AI IS ACTUALLY DOING, in three words or fewer each.
    //
    // `llmEnabled` above answers only half the question and is kept for every
    // existing caller. This adds the half that was missing: whether retrieval
    // is running semantically or has quietly degraded to lexical, which a
    // single unset environment variable decides and nothing used to report.
    //
    // DELIBERATELY MINIMAL - this endpoint needs no session. No model name,
    // no dimension, no counts: those describe the deployment to whoever asks.
    ai: describePublicAiStatus(),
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

// ---------------------------------------------------------------------------
// Request throttling.
//
// MOUNTED HERE, AFTER /api/health AND BEFORE EVERY ROUTER. Express matches
// layers in registration order, so the health endpoint above is reached first
// and is never throttled - a monitor or a load balancer probe must not be able
// to exhaust the budget that protects logins. Everything below this point
// passes through the limiters before it reaches a router, which means no
// individual route can be reached by forgetting to add one.
//
// THE CREDENTIAL BUCKET COVERS THE THREE ROUTES THAT ACCEPT A PASSWORD, and
// not the rest of /api/auth. A tight bucket on the whole mount would throttle
// GET /api/auth/me, which the frontend calls on every page load, and the first
// symptom would be users being logged out rather than an attack being stopped.
// These are the same three paths src/api/client.js already treats specially.
const credentialLimiter = rateLimit(
  createRateLimiter({ ...config.rateLimit.credential, maxKeys: config.rateLimit.maxKeys }),
)
const expensiveLimiter = rateLimit(
  createRateLimiter({ ...config.rateLimit.expensive, maxKeys: config.rateLimit.maxKeys }),
)
const globalLimiter = rateLimit(
  createRateLimiter({ ...config.rateLimit.global, maxKeys: config.rateLimit.maxKeys }),
)

app.use('/api', globalLimiter)
app.use('/api/auth/login', credentialLimiter)
app.use('/api/auth/register', credentialLimiter)
app.use('/api/auth/password', credentialLimiter)

// Submitting a grievance runs the whole agent pipeline, and the chat bridge
// calls an external workflow. Both cost far more than a read, so both get the
// expensive bucket. The POST is named explicitly so that READING one's own
// complaints stays on the ordinary budget.
app.post('/api/my/grievances', expensiveLimiter)
// Attaching a photo writes megabytes to disk and hashes them. That costs far
// more than a read, and it is the one citizen route whose cost is bounded by
// bandwidth rather than by a query, so it shares the expensive bucket. The
// per-complaint ceiling in config.evidence limits what any one case can
// accumulate; this limits how fast an account may try.
app.post('/api/my/grievances/:id/evidence', expensiveLimiter)
app.use('/api/chat', expensiveLimiter)
// The copilot calls the same model, so it shares the same ceiling.
app.use('/api/officer-chat', expensiveLimiter)

// Public authentication, then citizen-owned routes.
app.use('/api/auth', authRouter)
app.use('/api/notifications', requireAuth, notificationsRouter)
app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
app.use('/api/chat', requireAuth, requireRole('citizen'), chatRouter)

// The officer copilot. A SEPARATE mount from /api/chat on purpose: that one is
// citizen-only and its context is a citizen's own complaints, which an officer
// must never be handed. This one is officer-only and scopes everything it
// reads to the officer's own department, taken from their session.
//
// Admins are excluded deliberately - the context queries are department-scoped
// and an admin has no department to scope them to.
app.use('/api/officer-chat', requireAuth, requireRole('officer'), officerChatRouter)

// The officer's own department case list. OFFICER ONLY, and a separate mount
// from /api/grievances for the same reason /api/officer-chat is separate from
// /api/chat: that router is admin-only and carries routes that CHANGE a case,
// so widening its role would widen all of them. An admin is refused here and
// keeps using /api/grievances, which answers without a department limit.
app.use('/api/my-department', requireAuth, requireRole('officer'), myDepartmentRouter)

// Linked department tasks (extension 03). Mounted on the SAME path and behind
// the SAME two guards as the department router above, so a task route can
// never be reachable by a role the department case list is not. Department
// scope is then re-checked per task, from the database, inside the router.
app.use('/api/my-department', requireAuth, requireRole('officer'), officerTasksRouter)

// Field verification (extension 04). Same path and same two guards as the two
// routers above, with the department of each individual complaint re-checked
// from the database inside the router. Evidence BYTES never travel through
// these routes - the already-authorised file route in myDepartment.js remains
// the only way to fetch an image.
app.use('/api/my-department', requireAuth, requireRole('officer'), verificationRouter)

// Admin dashboard APIs now require an admin bearer token.
app.use('/api/grievances', requireAuth, requireAdmin, grievancesRouter)
app.use('/api/agents', requireAuth, requireAdmin, agentsRouter)
app.use('/api/analytics', requireAuth, requireAdmin, analyticsRouter)

// Stage 2B-3. Officer onboarding is ADMIN ONLY: an admin provisions the
// account and sets its department, and nothing else in the system can change
// either afterwards.
app.use('/api/officers', requireAuth, requireAdmin, officersRouter)

// The duplicate decision surface is the one place an OFFICER is served, and
// the only place a decision can be recorded. Admin and officer are both
// admitted here and then separated per route: an admin may read everything
// and decide nothing, an officer may act only inside their own department.
// A citizen is refused at this mount and has no equivalent route anywhere.
app.use('/api/duplicates', requireAuth, requireRole('admin', 'officer'), duplicatesRouter)

// M2-T1 automated-resolution proposals. Admitted for the same two roles and
// separated the same way: an admin reads every department and decides nothing,
// an officer answers only inside their own. A citizen is refused at this mount
// and has no equivalent route anywhere - a drafted resolution is officer-facing
// until a person approves it.
app.use('/api/proposals', requireAuth, requireRole('admin', 'officer'), proposalsRouter)

// M3-T2 predictive insights. Same two roles, separated per route: an admin
// reads every department, an officer only their own. Not citizen-facing -
// departmental performance and other people's at-risk cases are not a
// citizen's view of their own complaint.
app.use('/api/insights', requireAuth, requireRole('admin', 'officer'), insightsRouter)

// Phase 4.4 knowledge retrieval. OFFICER ONLY, and officer only by MOUNT, so
// no individual route can be reached by anyone else through a forgotten guard.
//
// An admin is excluded deliberately: Tier B is scoped by department, admins
// have none, and admitting them would mean either an unscoped officer-only
// search or a route that silently returns nothing. A citizen is excluded for
// the obvious reason - Tier B is historical grievance material and never
// citizen-facing. Retrieval returns evidence and decides nothing; it writes
// nothing, and it is not consulted by the policy gate.
app.use('/api/knowledge', requireAuth, requireRole('officer'), knowledgeRouter)

// Official master data. Categories and departments are readable by both roles
// (the response is redacted for citizens); the synthetic history corpus and the
// dataset diagnostics are admin-only.
//
// Mounted on four explicit paths rather than a single '/api' mount: a broad
// mount would put requireAuth in front of every unmatched /api path and turn
// today's anonymous 404 into a 401.
//
// History lives at /api/history, not the guide's suggested
// /api/grievances/history, because that path would match the existing
// grievances '/:id' route and return "Grievance not found".
app.use('/api/categories', requireAuth, categoriesRouter)
app.use('/api/departments', requireAuth, departmentsRouter)
app.use('/api/history', requireAuth, requireAdmin, historyRouter)
app.use('/api/datasets', requireAuth, requireAdmin, datasetsRouter)

// Live policy versions. ADMIN ONLY at the mount, like /api/datasets above:
// activating a snapshot replaces the official category master and department
// directory for every role in the system, so it is the most privileged write
// this server accepts. An officer or a citizen is refused here before any
// handler runs.
app.use('/api/policy', requireAuth, requireAdmin, policyRouter)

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

const httpServer = http.createServer(app)
attachSocketServer(httpServer, { clientOrigins: config.clientOrigins })

const server = httpServer.listen(config.port, () => {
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
  // Read the same readiness flag the policy gate and escalation sweep act on,
  // so this can never claim something the runtime does not believe.
  const readiness = describeReadiness(getLookups())
  if (!readiness.ready) console.warn(`WARNING: ${readiness.warning}`)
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
  closeSocketServer()
  server.close(() => {
    closeDatabase()
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
