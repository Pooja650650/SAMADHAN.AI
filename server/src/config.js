import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseThreshold } from './policy/threshold.js'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// .env is optional. If it does not exist, the defaults below are used.
try {
  process.loadEnvFile(path.join(serverRoot, '.env'))
} catch {
  // No .env file yet — that is fine.
}

const rawDatabasePath = process.env.DATABASE_PATH ?? 'data/samadhan.db'

// Policy gate settings. An invalid threshold falls back to the safe default
// rather than failing the boot, but it is never silent.
const threshold = parseThreshold(process.env.POLICY_AUTO_RESOLUTION_THRESHOLD)
if (threshold.warning) console.warn(`[config] ${threshold.warning}`)

export const config = {
  port: Number(process.env.PORT ?? 4000),
  dbPath: path.isAbsolute(rawDatabasePath)
    ? rawDatabasePath
    : path.join(serverRoot, rawDatabasePath),
  clientOrigins: (process.env.CLIENT_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  // Optional LLM settings. When LLM_API_KEY is empty, agents use the built-in
  // rule engine so the app still works completely offline.
  llm: {
    apiKey: process.env.LLM_API_KEY ?? '',
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),
    model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
  },
  // Authentication. A demo admin is created on first boot when no admin exists.
  sessionTtlMs: Number(process.env.SESSION_TTL_MS ?? 7 * 24 * 60 * 60 * 1000),
  admin: {
    name: process.env.ADMIN_NAME ?? 'Samadhan Administrator',
    email: (process.env.ADMIN_EMAIL ?? 'admin@samadhan.gov.in').toLowerCase(),
    // No default password ships with this repository. When ADMIN_PASSWORD is
    // unset, auth.js generates a strong random one at first boot and index.js
    // prints it once. Set ADMIN_PASSWORD in server/.env for a stable login.
    password: process.env.ADMIN_PASSWORD ?? '',
  },
  // Citizen chatbot bridge. This is intentionally not a fake assistant: when
  // no webhook is configured the API returns a clear "not configured" response.
  chatbot: {
    webhookUrl: process.env.CHATBOT_WEBHOOK_URL ?? '',
    webhookToken: process.env.CHATBOT_WEBHOOK_TOKEN ?? '',
    timeoutMs: Number(process.env.CHATBOT_TIMEOUT_MS ?? 20_000),
  },
  // Official HackFusion datasets. DATASET_DIR lets a different set of CSVs be
  // supplied at judging time without touching any code.
  //
  // autoLoad defaults to FALSE on purpose. Loading writes to the reference
  // tables, so it stays opt-in until explicitly enabled; booting the server can
  // never populate a database by surprise.
  dataset: {
    dir: process.env.DATASET_DIR
      ? path.resolve(process.env.DATASET_DIR)
      : path.resolve(serverRoot, '..'),
    autoLoad: String(process.env.DATASET_AUTOLOAD ?? 'false').trim().toLowerCase() === 'true',
  },
  slaSweepMs: Number(process.env.SLA_SWEEP_MS ?? 60_000),
  // Policy gate. The threshold is an ENGINEERING choice, not official policy,
  // and it is necessary but never sufficient for automated resolution: rules
  // P1 and P2 are evaluated before it, so no value here can auto-resolve a
  // sensitive or non-auto-resolvable category.
  policy: {
    autoResolutionThreshold: threshold.value,
    thresholdSource: threshold.source,
  },
}
