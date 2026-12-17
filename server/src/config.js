import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseThreshold } from './policy/threshold.js'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Is this process running under the Node test runner?
 *
 * NODE_TEST_CONTEXT alone is NOT sufficient: Node sets it only when the runner
 * uses process isolation, so `node --test --test-isolation=none` leaves it
 * undefined. The `--test*` flag in execArgv is present in BOTH modes and in
 * neither production path, so the signals are combined. Verified empirically
 * across plain node, `node --test`, and `--test-isolation=none`.
 */
const isAutomatedTest =
  typeof process.env.NODE_TEST_CONTEXT === 'string' ||
  process.env.NODE_ENV === 'test' ||
  process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-')) ||
  process.argv.some((arg) => arg === '--test' || arg.startsWith('--test-'))

/**
 * A credential a test is allowed to use. Nothing else survives into a test.
 *
 * Checking the VALUE rather than its source is what makes this complete: a
 * real key cannot be used by a test however it arrives - from server/.env, an
 * exported shell variable, a Windows user-scope variable or an injected CI
 * secret. Only a string that announces itself as a fixture is honoured.
 */
const TEST_FAKE_SECRET_PREFIX = 'sk-lf-fake'

/** Settings that must never be live during an automated test. */
const TEST_ISOLATED_LANGFUSE = ['LANGFUSE_SECRET_KEY', 'LANGFUSE_PROJECT_ID', 'LANGFUSE_BASE_URL']

// .env is optional. If it does not exist, the defaults below are used.
if (!isAutomatedTest) {
  try {
    process.loadEnvFile(path.join(serverRoot, '.env'))
  } catch {
    // No .env file yet — that is fine.
  }
} else {
  // TEST ISOLATION, IN TWO PARTS.
  //
  // Skipping the .env load is not enough on its own: a child process inherits
  // the parent shell's environment, so an exported credential - or a CI secret
  // injected as an environment variable, which is the normal way CI does it -
  // reaches config.js without ever touching the file. That was demonstrated to
  // arm a real POST to the Langfuse ingestion endpoint from a test that merely
  // ran the intake pipeline.
  //
  // So the file is not loaded AND anything inherited is cleared here.

  // A live model key would turn rule-engine tests into billed API calls.
  delete process.env.LLM_API_KEY

  // Langfuse credentials survive only when the secret announces itself as a
  // fixture. The tests that genuinely exercise tracing set exactly that, and
  // pair it with a mocked fetch; every other test gets no credentials at all
  // and therefore cannot export anything.
  const secret = process.env.LANGFUSE_SECRET_KEY
  if (typeof secret !== 'string' || !secret.startsWith(TEST_FAKE_SECRET_PREFIX)) {
    for (const key of TEST_ISOLATED_LANGFUSE) delete process.env[key]
  }
}

const rawDatabasePath = process.env.DATABASE_PATH ?? 'data/samadhan.db'

// Policy gate settings. An invalid threshold falls back to the safe default
// rather than failing the boot, but it is never silent.
const threshold = parseThreshold(process.env.POLICY_AUTO_RESOLUTION_THRESHOLD)
if (threshold.warning) console.warn(`[config] ${threshold.warning}`)

/**
 * Read a positive millisecond duration, falling back when it is unusable.
 *
 * WHY THIS EXISTS. `Number('banana')` is NaN, and AbortSignal.timeout(NaN)
 * throws a RangeError. The exporter catches it, so nothing crashes - but every
 * export then fails with a vague "UNKNOWN" and tracing is silently off. A
 * typo in one environment variable should not disable observability in
 * silence, so an unusable value falls back to the default and says so, the
 * same way parseThreshold already reports a bad policy threshold.
 *
 * Only the NAME of the variable is printed, never its value: this helper is
 * shared with settings whose values may be sensitive.
 */
function readPositiveMs(name, raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback

  const value = Number(raw)
  if (Number.isFinite(value) && value > 0) return value

  console.warn(
    `[config] ${name} must be a positive number of milliseconds. ` +
      `The configured value was rejected; using the default of ${fallback}.`,
  )
  return fallback
}

/**
 * Lower and upper bounds for a setInterval delay this process will honour.
 *
 * MAX is 2^31-1, the largest value that fits a 32-bit signed integer. MIN is
 * a deliberate floor, not a technical limit: a sweep more often than once a
 * second is a misconfiguration, never an intention.
 */
const MIN_SWEEP_INTERVAL_MS = 1_000
const MAX_SWEEP_INTERVAL_MS = 2_147_483_647

/**
 * Read a millisecond interval that setInterval can actually honour.
 *
 * WHY THIS EXISTS ALONGSIDE readPositiveMs. That helper rejects NaN, zero,
 * negatives and Infinity, which is the right range for a request timeout, and
 * it is shared with LANGFUSE_TIMEOUT_MS - so it must not be narrowed. But
 * setInterval does NOT honour every finite positive number. A delay above
 * 2^31-1 overflows a 32-bit signed integer and Node silently coerces it to
 * 1 ms, and any fraction below 1 rounds to 1 ms as well. Both produce exactly
 * the event-loop-monopolising hot loop the validation exists to prevent, so a
 * value that survives readPositiveMs is additionally clamped HERE, at the one
 * call site that feeds setInterval.
 *
 * Out-of-range values are clamped rather than rejected: an operator who asked
 * for a very long interval wants the longest one available, not a silent
 * reversion to the 60-second default.
 *
 * Only the NAME of the variable is printed, never its value.
 */
function readSweepIntervalMs(name, raw, fallback) {
  const value = readPositiveMs(name, raw, fallback)

  if (value < MIN_SWEEP_INTERVAL_MS) {
    console.warn(
      `[config] ${name} is below the ${MIN_SWEEP_INTERVAL_MS} ms minimum sweep interval; ` +
        `using ${MIN_SWEEP_INTERVAL_MS}.`,
    )
    return MIN_SWEEP_INTERVAL_MS
  }

  if (value > MAX_SWEEP_INTERVAL_MS) {
    console.warn(
      `[config] ${name} exceeds the ${MAX_SWEEP_INTERVAL_MS} ms maximum a timer can honour; ` +
        `using ${MAX_SWEEP_INTERVAL_MS}.`,
    )
    return MAX_SWEEP_INTERVAL_MS
  }

  return value
}

/**
 * Read a strict positive integer, falling back when it is unusable.
 *
 * WHY NOT readPositiveMs. That helper accepts any positive finite number,
 * which is right for a duration but wrong for a count of slots: 2.5 parallel
 * requests is not a thing, and silently flooring it would honour a value the
 * operator did not write. A count must be a whole number or be rejected.
 *
 * Only the NAME of the variable is printed, never its value.
 */
function readPositiveInt(name, raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback

  const value = Number(raw)
  if (Number.isInteger(value) && value > 0) return value

  console.warn(
    `[config] ${name} must be a positive whole number. ` +
      `The configured value was rejected; using the default of ${fallback}.`,
  )
  return fallback
}

/**
 * Read a similarity threshold on the half-open range (0, 1].
 *
 * WHY NOT readPositiveInt OR readPositiveMs. A similarity is a fraction, so a
 * whole-number reader cannot express it; and readPositiveMs accepts any
 * positive finite number, which would quietly honour `DUPLICATE_MIN_SCORE=40`
 * - a value no Dice coefficient can ever reach, silently disabling duplicate
 * observation altogether. A threshold outside the range the score actually
 * occupies is a typo, not an intention, so it is rejected.
 *
 * Zero is excluded as well: a threshold of 0 accepts every candidate the
 * ranking returns, which is not a threshold.
 *
 * Only the NAME of the variable is printed, never its value.
 */
function readUnitScore(name, raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback

  const value = Number(raw)
  if (Number.isFinite(value) && value > 0 && value <= 1) return value

  console.warn(
    `[config] ${name} must be a number greater than 0 and at most 1. ` +
      `The configured value was rejected; using the default of ${fallback}.`,
  )
  return fallback
}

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
    // Timeout for ONE attempt. llm.js retries a transient failure at most
    // once and caps the whole call - both attempts plus the backoff - at a
    // fixed 20-second budget, so a generous value here cannot make a citizen
    // wait indefinitely. The ceiling and the budget are intentionally not
    // configurable; only this is.
    timeoutMs: readPositiveMs('LLM_TIMEOUT_MS', process.env.LLM_TIMEOUT_MS, 15_000),
    // How many model classifications may be in flight at once, PER NODE
    // PROCESS. Express serves requests concurrently, so without a ceiling a
    // burst of intakes opens one outbound connection per citizen - and since
    // a single call may now make two attempts across a 20-second budget, each
    // of those slots is held far longer than it used to be.
    //
    // Reaching the limit is never an error for the citizen: the request falls
    // straight through to the rule engine, which is the same path any model
    // failure already takes. Nothing is queued, so nobody waits longer.
    maxConcurrent: readPositiveInt('LLM_MAX_CONCURRENT', process.env.LLM_MAX_CONCURRENT, 4),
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
  // Validated AND bounded, not just coerced. Node does not reject a bad
  // timer delay: it coerces NaN, negatives, sub-millisecond fractions and
  // anything above 2^31-1 to a 1 ms delay (all verified), which would turn
  // the 60-second SLA monitor into a loop that monopolises the event loop
  // and hammers the database. A typo in one environment variable must not do
  // that silently, so the result is clamped to [1000, 2147483647] ms.
  slaSweepMs: readSweepIntervalMs('SLA_SWEEP_MS', process.env.SLA_SWEEP_MS, 60_000),
  // Langfuse observability, over OTLP/HTTP. Entirely optional.
  //
  // DISABLED UNLESS BOTH CREDENTIALS ARE PRESENT. With no keys the exporter
  // makes no network call at all, so the API behaves exactly as it does today
  // and the test suite never touches the network. LANGFUSE_ENABLED=false turns
  // it off even when keys exist, for a demo that must stay offline.
  //
  // The secret key is read here and used only as an Authorization header. It is
  // never logged, never returned by an API, and never reaches the frontend.
  langfuse: {
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? '',
    projectId: process.env.LANGFUSE_PROJECT_ID ?? '',
    // EU data region by default. US is https://us.cloud.langfuse.com
    baseUrl: (process.env.LANGFUSE_BASE_URL ?? 'https://cloud.langfuse.com').replace(/\/$/, ''),
    environment: process.env.LANGFUSE_ENVIRONMENT ?? 'development',
    release: process.env.LANGFUSE_RELEASE ?? '',
    enabled: String(process.env.LANGFUSE_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    // Bounded, and short: tracing must never hold a request open. An invalid
    // value falls back to 5000 ms with one warning, rather than silently
    // disabling every export.
    timeoutMs: readPositiveMs('LANGFUSE_TIMEOUT_MS', process.env.LANGFUSE_TIMEOUT_MS, 5_000),
  },
  // Observe-only duplicate detection. Deliberately conservative: every default
  // here errs toward suggesting nothing, because a missed duplicate costs an
  // officer a few seconds and a wrong one wastes their trust.
  //
  // None of these can cause a merge, a link or a status change. They only
  // decide how hard the system looks before it records an observation.
  duplicate: {
    // How far back a possible duplicate may have been submitted. A week is
    // long enough for the same pothole to be reported twice and short enough
    // that a recurring seasonal complaint is not mistaken for a repeat.
    windowDays: readPositiveInt('DUPLICATE_WINDOW_DAYS', process.env.DUPLICATE_WINDOW_DAYS, 7),
    // Most candidates ever suggested for one complaint. A bound on what an
    // officer is asked to read, and on the work done per intake.
    maxCandidates: readPositiveInt(
      'DUPLICATE_MAX_CANDIDATES',
      process.env.DUPLICATE_MAX_CANDIDATES,
      5,
    ),
    // Minimum Dice overlap of the two complaints' distinct content terms, on
    // 0..1. NOT a BM25 score: BM25 ranks, this decides. See the orientation
    // note in data/duplicateSearch.js for why the two are kept apart.
    minScore: readUnitScore('DUPLICATE_MIN_SCORE', process.env.DUPLICATE_MIN_SCORE, 0.6),
  },
  // Policy gate. The threshold is an ENGINEERING choice, not official policy,
  // and it is necessary but never sufficient for automated resolution: rules
  // P1 and P2 are evaluated before it, so no value here can auto-resolve a
  // sensitive or non-auto-resolvable category.
  policy: {
    autoResolutionThreshold: threshold.value,
    thresholdSource: threshold.source,
  },
}
