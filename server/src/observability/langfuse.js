// ---------------------------------------------------------------------------
// Langfuse tracing over OTLP/HTTP, with no third-party dependency.
//
// WHY NOT THE SDK. The `langfuse` npm package targets POST /api/public/ingestion,
// which Langfuse Cloud stopped accepting for traces on 16 November 2026. The
// current SDK is OpenTelemetry-based and pulls ~100 packages through
// @opentelemetry/sdk-node, whose current release also sits outside the version
// range @langfuse/otel peer-requires. Langfuse documents OTLP/HTTP with JSON as
// a first-class transport, and Node 24 ships fetch and crypto, so this module
// speaks that protocol directly: no dependency, no version conflict, and - the
// reason that matters most here - complete control over every byte that leaves
// the process.
//
// PRIVACY. This module never formats an attribute itself. Everything passes
// through observability/redact.js, whose allowlist drops anything not
// explicitly approved. Observation input/output is deliberately NEVER set: in
// this system that field would hold the citizen's complaint.
//
// NON-FATAL BY CONSTRUCTION. Nothing here is awaited on a grievance path.
// Export is fire-and-forget with a bounded timeout, every error is swallowed,
// and no promise is left unhandled. If Langfuse is down, misconfigured or slow,
// a citizen's complaint is still accepted, audited and escalated exactly as it
// would be with tracing switched off.
//
// This module has NO influence on policy. It reads outcomes after the fact; it
// is never consulted by the Policy Gate.
// ---------------------------------------------------------------------------

import crypto from 'node:crypto'
import { config } from '../config.js'
import { classifyError, classifyHttpStatus, redactAttributes } from './redact.js'

/** OTLP span status codes. */
const STATUS_UNSET = 0
const STATUS_OK = 1
const STATUS_ERROR = 2

/** Langfuse observation types this system emits. */
export const OBSERVATION_TYPES = Object.freeze(['span', 'generation', 'event'])

const SERVICE_NAME = 'samadhan-api'
const SCOPE_NAME = 'samadhan.observability'

/** Trace ids are 32 lowercase hex chars, span ids 16. */
export function newTraceId() {
  return crypto.randomBytes(16).toString('hex')
}
export function newSpanId() {
  return crypto.randomBytes(8).toString('hex')
}

export const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/
export const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/

/** Is tracing configured? Credentials absent means fully disabled. */
export function isTracingEnabled() {
  const { secretKey, projectId, enabled } = config.langfuse
  return enabled && Boolean(secretKey) && Boolean(projectId)
}

/**
 * Where a reviewer can open this trace.
 *
 * Built from the configured base URL and project id, never from a response, so
 * it is a LOCATION, not a receipt. Export is fire-and-forget and there is no
 * flush on shutdown, so a well-formed URL can still return 404 in Langfuse if
 * the asynchronous export never landed. Returns null when tracing is not
 * configured, so no URL is ever invented.
 *
 * SIX GATES, all fail-closed:
 *   1. tracing configured
 *   2. trace id is exactly 32 lowercase hex characters
 *   3. the CONFIGURED BASE URL parses on its own - checking only the assembled
 *      string is not enough, because a base of 'https://' leaves the assembled
 *      URL with no authority and the parser then promotes the first path
 *      segment to the hostname: 'https://' + '/project/x/...' resolves to
 *      https://project/x/..., an entirely different host
 *   4. the scheme is exactly https: - http:, javascript:, data: and every
 *      other scheme are refused, because this value is rendered as an href in
 *      the admin dashboard and a link is only as safe as its scheme
 *   5. no embedded username or password, which would put a credential in the
 *      browser's address bar and the Referer chain
 *   6. the assembled URL keeps the base URL's ORIGIN, so neither a project id
 *      nor a trace id can steer the link to another host
 *
 * The parsed href is returned rather than the raw template, so path traversal
 * is resolved and re-checked instead of being handed to the browser
 * unresolved. For every well-formed configuration the two are identical,
 * including a self-hosted base URL that carries a path.
 */
export function traceUrl(traceId) {
  if (!isTracingEnabled()) return null
  if (!TRACE_ID_PATTERN.test(String(traceId ?? ''))) return null

  let base
  try {
    base = new URL(config.langfuse.baseUrl)
  } catch {
    return null
  }
  if (base.protocol !== 'https:') return null
  if (base.username !== '' || base.password !== '') return null

  const candidate = `${config.langfuse.baseUrl}/project/${config.langfuse.projectId}/traces/${traceId}`

  let url
  try {
    url = new URL(candidate)
  } catch {
    return null
  }

  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.origin !== base.origin) return null

  return url.href
}

// ---------------------------------------------------------------------------
// OTLP encoding
// ---------------------------------------------------------------------------

function attributeValue(value) {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (Number.isInteger(value)) return { intValue: String(value) }
  if (typeof value === 'number' && Number.isFinite(value)) return { doubleValue: value }
  return null
}

function toOtlpAttributes(flat) {
  const out = []
  for (const [key, value] of Object.entries(flat)) {
    const encoded = attributeValue(value)
    if (encoded !== null) out.push({ key, value: encoded })
  }
  return out
}

const toUnixNano = (ms) => String(Math.round(Number(ms) * 1e6))

/**
 * Build one OTLP span from a finished observation.
 *
 * TRACE-LEVEL ATTRIBUTES ARE COPIED ONTO EVERY SPAN. Langfuse v4 queries
 * observations directly, so a name or environment present only on the root is
 * not available when filtering its children. The v4 migration guide calls for
 * this explicitly.
 */
function buildSpan(observation, traceContext) {
  const safe = redactAttributes(observation.attributes, {
    identityHidden: traceContext.identityHidden,
  })

  const attributes = {
    'langfuse.observation.type': observation.type,
    'langfuse.trace.name': traceContext.name,
    'langfuse.environment': config.langfuse.environment,
    ...(config.langfuse.release ? { 'langfuse.release': config.langfuse.release } : {}),
  }

  // Redacted application values become filterable observation metadata.
  for (const [key, value] of Object.entries(safe)) {
    attributes[`langfuse.observation.metadata.${key}`] = value
  }

  // A generation carries its model and token usage through the Langfuse
  // attribute names rather than observation metadata.
  if (observation.type === 'generation') {
    if (typeof safe.model === 'string') {
      attributes['langfuse.observation.model.name'] = safe.model
      attributes['gen_ai.request.model'] = safe.model
    }
    const usage = {}
    if (Number.isInteger(safe.promptTokens)) usage.input = safe.promptTokens
    if (Number.isInteger(safe.completionTokens)) usage.output = safe.completionTokens
    if (Number.isInteger(safe.totalTokens)) usage.total = safe.totalTokens
    // Only sent when the provider actually reported counts. Never invented.
    if (Object.keys(usage).length > 0) {
      attributes['langfuse.observation.usage_details'] = JSON.stringify(usage)
    }
  }

  if (observation.level) attributes['langfuse.observation.level'] = observation.level

  const span = {
    traceId: traceContext.traceId,
    spanId: observation.spanId,
    name: observation.name,
    kind: 1, // SPAN_KIND_INTERNAL
    startTimeUnixNano: toUnixNano(observation.startMs),
    endTimeUnixNano: toUnixNano(observation.endMs),
    attributes: toOtlpAttributes(attributes),
    status: { code: observation.statusCode ?? STATUS_UNSET },
  }
  if (observation.parentSpanId) span.parentSpanId = observation.parentSpanId

  // NOTE: no `langfuse.observation.input` / `.output` is ever set. In this
  // application those fields would carry the citizen's complaint text.
  return span
}

/** Wrap finished observations in a complete ExportTraceServiceRequest. */
export function buildOtlpPayload(observations, traceContext) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes({
            'service.name': SERVICE_NAME,
            'deployment.environment.name': config.langfuse.environment,
          }),
        },
        scopeSpans: [
          {
            scope: { name: SCOPE_NAME, version: '1.0.0' },
            spans: observations.map((observation) => buildSpan(observation, traceContext)),
          },
        ],
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * POST one batch. Resolves to a result object; it never rejects and never
 * throws, so a caller cannot accidentally create an unhandled rejection.
 *
 * `fetchImpl` is injectable purely so tests can assert the request without
 * touching the network.
 */
export async function exportBatch(payload, { fetchImpl = globalThis.fetch } = {}) {
  if (!isTracingEnabled()) return { ok: false, reason: 'DISABLED', delivered: false }

  const url = `${config.langfuse.baseUrl}/api/public/otel/v1/traces`

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.langfuse.secretKey}`,
        'langfuse-project-id': config.langfuse.projectId,
        'x-langfuse-ingestion-version': '4',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.langfuse.timeoutMs),
    })

    if (!response.ok) {
      // The body is NOT read: an error body can echo the request back.
      return {
        ok: false,
        reason: classifyHttpStatus(response.status),
        httpStatus: response.status,
        delivered: false,
      }
    }
    // Accepted by the endpoint. That is not the same as "visible in the UI",
    // and nothing here claims it is.
    return { ok: true, reason: null, httpStatus: response.status, delivered: true }
  } catch (error) {
    return { ok: false, reason: classifyError(error), delivered: false }
  }
}

// ---------------------------------------------------------------------------
// Trace builder
// ---------------------------------------------------------------------------

/**
 * Collects observations in memory, then exports them ONCE when ended.
 *
 * Langfuse v4 does not reliably deduplicate re-sent span ids, so a span is
 * assembled completely and exported a single time - never updated in place
 * after the fact.
 */
export class Trace {
  constructor(name, { identityHidden = false, traceId = null } = {}) {
    this.traceId = TRACE_ID_PATTERN.test(String(traceId ?? '')) ? traceId : newTraceId()
    this.name = typeof name === 'string' && name.length > 0 ? name.slice(0, 120) : 'trace'
    this.identityHidden = identityHidden === true
    this.observations = []
    this.ended = false
    // Captured once, at construction, so a mid-run configuration change cannot
    // produce a half-traced execution.
    this.enabled = isTracingEnabled()
  }

  /**
   * The id to store alongside an audit record, or null.
   *
   * NULL WHEN TRACING IS OFF, deliberately. The trace id is only meaningful as
   * a pointer to something a reviewer can actually open. Writing one into the
   * audit log when no trace will ever be exported would record a correlation
   * to a trace that does not exist - an invented identifier, and a reviewer
   * searching for it would find nothing.
   */
  correlationId() {
    return this.enabled ? this.traceId : null
  }

  /**
   * Reserve a span id before the work it will describe has finished.
   *
   * The root observation needs its id up front, because its children must name
   * it as their parent while it is still running. Reserving the id is not the
   * same as recording the span: nothing is exported until record() is called
   * with the real start and end times.
   */
  reserveSpanId() {
    return newSpanId()
  }

  /**
   * Record a finished observation. Timings are supplied by the caller, which
   * measured them around the real work.
   *
   * `spanId` may be supplied for an observation whose id was reserved earlier;
   * otherwise a fresh one is generated.
   */
  record({
    name,
    type = 'span',
    startMs,
    endMs,
    attributes = {},
    parentSpanId = null,
    spanId: suppliedSpanId = null,
    failed = false,
  }) {
    if (this.ended) return null
    const spanId = SPAN_ID_PATTERN.test(String(suppliedSpanId ?? ''))
      ? suppliedSpanId
      : newSpanId()
    this.observations.push({
      spanId,
      parentSpanId: SPAN_ID_PATTERN.test(String(parentSpanId ?? '')) ? parentSpanId : null,
      name: typeof name === 'string' && name ? name.slice(0, 120) : 'span',
      type: OBSERVATION_TYPES.includes(type) ? type : 'span',
      startMs: Number.isFinite(startMs) ? startMs : Date.now(),
      endMs: Number.isFinite(endMs) ? endMs : Date.now(),
      attributes,
      statusCode: failed ? STATUS_ERROR : STATUS_OK,
      level: failed ? 'ERROR' : null,
    })
    return spanId
  }

  /**
   * Finish the trace and hand the batch to the transport.
   *
   * FIRE AND FORGET. Returns immediately; the caller never awaits delivery, so
   * a slow or unreachable Langfuse adds no latency to grievance handling. The
   * promise is fully settled inside, so no unhandled rejection can escape.
   */
  end({ fetchImpl } = {}) {
    if (this.ended) return
    this.ended = true
    if (!isTracingEnabled() || this.observations.length === 0) return

    const payload = buildOtlpPayload(this.observations, {
      traceId: this.traceId,
      name: this.name,
      identityHidden: this.identityHidden,
    })

    // Deliberately not awaited, and .then/.catch rather than await so this
    // method stays synchronous for its callers.
    Promise.resolve()
      .then(() => exportBatch(payload, { fetchImpl }))
      .then((result) => {
        if (!result.ok && result.reason !== 'DISABLED') {
          // One line, no payload, no secret - just a category.
          console.warn(`[langfuse] trace not delivered (${result.reason})`)
        }
      })
      .catch(() => {
        // Unreachable: exportBatch never rejects. Present so that a future
        // change there can still never surface as an unhandled rejection.
      })
  }
}

/** Convenience factory. */
export function startTrace(name, options) {
  return new Trace(name, options)
}
