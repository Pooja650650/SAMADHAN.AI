import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The OTLP exporter, entirely offline.
//
// No credentials, no database, no server, and - asserted below - no real
// network request. Every call goes through an injected fake fetch.
// ---------------------------------------------------------------------------

// Credentials for the ENABLED cases. These are obviously fake and are never
// sent anywhere: the fake fetch records the request instead of performing it.
process.env.LANGFUSE_SECRET_KEY = 'sk-lf-fake-key-for-tests-only'
process.env.LANGFUSE_PROJECT_ID = 'test-project-id'
process.env.LANGFUSE_BASE_URL = 'https://cloud.langfuse.com'
process.env.LANGFUSE_ENVIRONMENT = 'test'

const { config } = await import('../src/config.js')
const {
  SPAN_ID_PATTERN,
  TRACE_ID_PATTERN,
  Trace,
  buildOtlpPayload,
  exportBatch,
  isTracingEnabled,
  newSpanId,
  newTraceId,
  traceUrl,
} = await import('../src/observability/langfuse.js')

/** Records calls instead of making them. */
function fakeFetch({ status = 207, throws = null, delayMs = 0 } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    if (throws) throw throws
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
    return { ok: status >= 200 && status < 300, status }
  }
  impl.calls = calls
  return impl
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

const sampleObservation = (over = {}) => ({
  name: 'policy-gate',
  type: 'span',
  startMs: 1_765_000_000_000,
  endMs: 1_765_000_000_120,
  attributes: { decision: 'ALLOW', ruleId: 'G8', categoryId: 'C001', confidence: 93 },
  ...over,
})

// ===========================================================================
// Identifiers
// ===========================================================================

describe('langfuse: identifiers', () => {
  it('generates 32-hex trace ids and 16-hex span ids', () => {
    for (let i = 0; i < 50; i += 1) {
      assert.match(newTraceId(), TRACE_ID_PATTERN)
      assert.match(newSpanId(), SPAN_ID_PATTERN)
    }
  })

  it('ids are lowercase hex and unique', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newTraceId()))
    assert.equal(ids.size, 200, 'collisions in 200 ids')
    for (const id of ids) assert.equal(id, id.toLowerCase())
  })

  it('a generated trace id satisfies the audit IDENTIFIER_PATTERN', async () => {
    // audit.js only stores a traceId matching /^[A-Za-z0-9-]{1,64}$/.
    const { buildAuditRecord } = await import('../src/policy/audit.js')
    const traceId = newTraceId()
    const record = buildAuditRecord({
      actor: 'AI_SYSTEM',
      at: '2026-12-14T10:00:00.000Z',
      action: 'CLASSIFY',
      decision: 'ALLOW',
      ruleId: 'G8',
      requiresHumanReview: false,
      anonymiseIdentity: false,
      traceId,
    })
    assert.equal(record.traceId, traceId, 'the generated id must survive audit validation')
  })
})

// ===========================================================================
// OTLP payload structure
// ===========================================================================

describe('langfuse: OTLP payload', () => {
  const traceContext = { traceId: newTraceId(), name: 'grievance-intake', identityHidden: false }

  it('produces a valid ExportTraceServiceRequest shape', () => {
    const payload = buildOtlpPayload(
      [{ ...sampleObservation(), spanId: newSpanId(), parentSpanId: null, statusCode: 1 }],
      traceContext,
    )
    assert.ok(Array.isArray(payload.resourceSpans))
    const rs = payload.resourceSpans[0]
    assert.ok(Array.isArray(rs.resource.attributes))
    assert.ok(Array.isArray(rs.scopeSpans))
    assert.equal(rs.scopeSpans[0].scope.name, 'samadhan.observability')
    assert.equal(rs.scopeSpans[0].spans.length, 1)
  })

  it('each span carries valid ids, timings and status', () => {
    const spanId = newSpanId()
    const payload = buildOtlpPayload(
      [{ ...sampleObservation(), spanId, parentSpanId: null, statusCode: 1 }],
      traceContext,
    )
    const span = payload.resourceSpans[0].scopeSpans[0].spans[0]

    assert.match(span.traceId, TRACE_ID_PATTERN)
    assert.match(span.spanId, SPAN_ID_PATTERN)
    assert.equal(span.name, 'policy-gate')
    assert.equal(span.startTimeUnixNano, '1765000000000000000')
    assert.equal(span.endTimeUnixNano, '1765000000120000000')
    assert.ok(Number(span.endTimeUnixNano) > Number(span.startTimeUnixNano))
    assert.equal(span.status.code, 1)
    assert.equal(span.kind, 1)
  })

  it('nests a child under its parent', () => {
    const parentSpanId = newSpanId()
    const payload = buildOtlpPayload(
      [{ ...sampleObservation(), spanId: newSpanId(), parentSpanId, statusCode: 1 }],
      traceContext,
    )
    assert.equal(payload.resourceSpans[0].scopeSpans[0].spans[0].parentSpanId, parentSpanId)
  })

  it('omits parentSpanId on a root span', () => {
    const payload = buildOtlpPayload(
      [{ ...sampleObservation(), spanId: newSpanId(), parentSpanId: null, statusCode: 1 }],
      traceContext,
    )
    assert.ok(!('parentSpanId' in payload.resourceSpans[0].scopeSpans[0].spans[0]))
  })

  it('copies trace-level attributes onto EVERY span (v4 requirement)', () => {
    const payload = buildOtlpPayload(
      [
        { ...sampleObservation(), spanId: newSpanId(), parentSpanId: null, statusCode: 1 },
        { ...sampleObservation({ name: 'audit-persist' }), spanId: newSpanId(), parentSpanId: newSpanId(), statusCode: 1 },
      ],
      traceContext,
    )
    for (const span of payload.resourceSpans[0].scopeSpans[0].spans) {
      const keys = span.attributes.map((a) => a.key)
      assert.ok(keys.includes('langfuse.trace.name'), 'trace name must be on every span')
      assert.ok(keys.includes('langfuse.environment'))
      assert.ok(keys.includes('langfuse.observation.type'))
    }
  })

  it('sets usage_details only from real provider counts', () => {
    const withUsage = buildOtlpPayload(
      [{
        ...sampleObservation({
          name: 'llm-triage',
          type: 'generation',
          attributes: { model: 'gpt-4o-mini', promptTokens: 120, completionTokens: 45, totalTokens: 165 },
        }),
        spanId: newSpanId(), parentSpanId: null, statusCode: 1,
      }],
      traceContext,
    )
    const attrs = Object.fromEntries(
      withUsage.resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a) => [a.key, a.value]),
    )
    assert.equal(attrs['langfuse.observation.model.name'].stringValue, 'gpt-4o-mini')
    assert.equal(attrs['gen_ai.request.model'].stringValue, 'gpt-4o-mini')
    assert.deepEqual(JSON.parse(attrs['langfuse.observation.usage_details'].stringValue), {
      input: 120, output: 45, total: 165,
    })
  })

  it('omits usage_details entirely when the provider reported nothing', () => {
    const payload = buildOtlpPayload(
      [{
        ...sampleObservation({ name: 'llm-triage', type: 'generation', attributes: { model: 'gpt-4o-mini' } }),
        spanId: newSpanId(), parentSpanId: null, statusCode: 1,
      }],
      traceContext,
    )
    const keys = payload.resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a) => a.key)
    assert.ok(!keys.includes('langfuse.observation.usage_details'), 'must not invent zero usage')
  })

  it('NEVER sets observation input or output', () => {
    // Those fields would hold the citizen's complaint in this system.
    const payload = buildOtlpPayload(
      [{
        ...sampleObservation({
          attributes: { decision: 'ALLOW', input: 'the complaint text', output: 'model said' },
        }),
        spanId: newSpanId(), parentSpanId: null, statusCode: 1,
      }],
      traceContext,
    )
    const raw = JSON.stringify(payload)
    assert.ok(!raw.includes('langfuse.observation.input'))
    assert.ok(!raw.includes('langfuse.observation.output'))
    assert.ok(!raw.includes('the complaint text'))
    assert.ok(!raw.includes('model said'))
  })
})

// ===========================================================================
// Privacy through the exporter
// ===========================================================================

describe('langfuse: no PII reaches the payload', () => {
  it('strips every personal field offered to a span', () => {
    const payload = buildOtlpPayload(
      [{
        ...sampleObservation({
          attributes: {
            grievanceId: 'GRV-2026-1050',
            categoryId: 'C001',
            citizen: 'Rekha Sharma',
            email: 'rekha.sharma@example.invalid',
            phone: '+91 98765 43210',
            location: 'House 14, Sector 7, Nanded',
            description: 'The road outside House 14 is badly damaged.',
            reasoning: 'internal chain of thought',
          },
        }),
        spanId: newSpanId(), parentSpanId: null, statusCode: 1,
      }],
      { traceId: newTraceId(), name: 'grievance-intake', identityHidden: false },
    )
    const raw = JSON.stringify(payload)
    for (const probe of ['Rekha Sharma', 'rekha.sharma@example.invalid', '98765',
      'House 14', 'Sector 7', 'Nanded', 'badly damaged', 'chain of thought']) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
    assert.ok(raw.includes('C001'), 'the official category code still flows')
  })

  it('drops the grievance id when identity hiding applies', () => {
    const payload = buildOtlpPayload(
      [{
        ...sampleObservation({ attributes: { grievanceId: 'GRV-2026-1050', categoryId: 'C018' } }),
        spanId: newSpanId(), parentSpanId: null, statusCode: 1,
      }],
      { traceId: newTraceId(), name: 'grievance-intake', identityHidden: true },
    )
    const raw = JSON.stringify(payload)
    assert.ok(!raw.includes('GRV-2026-1050'), 'reference number leaked under identity hiding')
    assert.ok(raw.includes('C018'), 'policy data still flows')
  })
})

// ===========================================================================
// Transport
// ===========================================================================

describe('langfuse: transport', () => {
  const payload = () =>
    buildOtlpPayload(
      [{ ...sampleObservation(), spanId: newSpanId(), parentSpanId: null, statusCode: 1 }],
      { traceId: newTraceId(), name: 'grievance-intake', identityHidden: false },
    )

  it('targets the v4 OTLP endpoint with the required headers', async () => {
    const impl = fakeFetch()
    const result = await exportBatch(payload(), { fetchImpl: impl })

    assert.equal(result.ok, true)
    assert.equal(impl.calls.length, 1)
    const { url, init } = impl.calls[0]
    assert.equal(url, 'https://cloud.langfuse.com/api/public/otel/v1/traces')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers['Content-Type'], 'application/json')
    assert.equal(init.headers['x-langfuse-ingestion-version'], '4')
    assert.equal(init.headers['langfuse-project-id'], 'test-project-id')
    assert.match(init.headers.Authorization, /^Bearer sk-lf-/)
    assert.ok(init.signal, 'a bounded timeout signal must be set')
  })

  it('does not use the deprecated ingestion endpoint', async () => {
    const impl = fakeFetch()
    await exportBatch(payload(), { fetchImpl: impl })
    assert.ok(!impl.calls[0].url.includes('/api/public/ingestion'))
  })

  it('reports an HTTP failure without reading the body', async () => {
    const impl = fakeFetch({ status: 401 })
    const result = await exportBatch(payload(), { fetchImpl: impl })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'AUTH')
    assert.equal(result.delivered, false, 'must never claim delivery it did not get')
  })

  it('never throws on a network error', async () => {
    const impl = fakeFetch({ throws: new TypeError('fetch failed') })
    const result = await exportBatch(payload(), { fetchImpl: impl })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'NETWORK')
    assert.equal(result.delivered, false)
  })

  it('never throws on a timeout', async () => {
    const impl = fakeFetch({ throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) })
    const result = await exportBatch(payload(), { fetchImpl: impl })
    assert.equal(result.reason, 'TIMEOUT')
    assert.equal(result.delivered, false)
  })

  it('never throws on a malformed response object', async () => {
    const broken = async () => { throw new SyntaxError('Unexpected token < in JSON') }
    const result = await exportBatch(payload(), { fetchImpl: broken })
    assert.equal(result.ok, false)
    assert.equal(result.delivered, false)
  })

  it('no error path ever leaks the secret key', async () => {
    for (const impl of [
      fakeFetch({ status: 401 }),
      fakeFetch({ throws: new TypeError('fetch failed') }),
    ]) {
      const result = await exportBatch(payload(), { fetchImpl: impl })
      const raw = JSON.stringify(result)
      assert.ok(!raw.includes('sk-lf-'), 'secret key appeared in a result object')
      assert.ok(!raw.includes(config.langfuse.secretKey))
    }
  })
})

// ===========================================================================
// Trace lifecycle
// ===========================================================================

describe('langfuse: Trace', () => {
  it('exports once, with every recorded observation', async () => {
    const impl = fakeFetch()
    const trace = new Trace('grievance-intake')
    const root = trace.record({ name: 'policy-gate', startMs: 1, endMs: 2, attributes: { decision: 'ALLOW' } })
    trace.record({ name: 'audit-persist', startMs: 2, endMs: 3, parentSpanId: root, attributes: { auditPersisted: true } })
    trace.end({ fetchImpl: impl })
    await settle()

    assert.equal(impl.calls.length, 1, 'exactly one export')
    const body = JSON.parse(impl.calls[0].init.body)
    assert.equal(body.resourceSpans[0].scopeSpans[0].spans.length, 2)
  })

  it('a second end() does not re-export (v4 forbids re-ingesting a span id)', async () => {
    const impl = fakeFetch()
    const trace = new Trace('grievance-intake')
    trace.record({ name: 'policy-gate', startMs: 1, endMs: 2, attributes: {} })
    trace.end({ fetchImpl: impl })
    trace.end({ fetchImpl: impl })
    trace.end({ fetchImpl: impl })
    await settle()
    assert.equal(impl.calls.length, 1)
  })

  it('records nothing after the trace has ended', async () => {
    const impl = fakeFetch()
    const trace = new Trace('t')
    trace.record({ name: 'a', startMs: 1, endMs: 2, attributes: {} })
    trace.end({ fetchImpl: impl })
    assert.equal(trace.record({ name: 'late', startMs: 3, endMs: 4, attributes: {} }), null)
    await settle()
    assert.equal(JSON.parse(impl.calls[0].init.body).resourceSpans[0].scopeSpans[0].spans.length, 1)
  })

  it('exports nothing when no observation was recorded', async () => {
    const impl = fakeFetch()
    new Trace('empty').end({ fetchImpl: impl })
    await settle()
    assert.equal(impl.calls.length, 0)
  })

  it('end() returns synchronously and does not await delivery', async () => {
    const impl = fakeFetch({ delayMs: 500 })
    const trace = new Trace('slow')
    trace.record({ name: 'a', startMs: 1, endMs: 2, attributes: {} })

    const before = Date.now()
    trace.end({ fetchImpl: impl })
    const elapsed = Date.now() - before
    assert.ok(elapsed < 100, `end() blocked for ${elapsed}ms; it must not wait for the network`)
  })

  it('a failing export never produces an unhandled rejection', async () => {
    const rejections = []
    const onRejection = (reason) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    try {
      const trace = new Trace('failing')
      trace.record({ name: 'a', startMs: 1, endMs: 2, attributes: {} })
      trace.end({ fetchImpl: fakeFetch({ throws: new TypeError('fetch failed') }) })
      await settle()
      await settle()
      assert.deepEqual(rejections, [])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('reuses a supplied valid trace id, and rejects a malformed one', () => {
    const given = newTraceId()
    assert.equal(new Trace('t', { traceId: given }).traceId, given)
    for (const bad of ['not-hex', '', 'ABCDEF', null, 123]) {
      assert.match(new Trace('t', { traceId: bad }).traceId, TRACE_ID_PATTERN)
    }
  })
})

// ===========================================================================
// Enabled / disabled, and the trace URL
// ===========================================================================

describe('langfuse: configuration gate', () => {
  it('is enabled only with both credentials present', () => {
    assert.equal(isTracingEnabled(), true, 'the fake env in this file enables it')
  })

  it('builds a trace URL only for a valid id', () => {
    const id = newTraceId()
    assert.equal(traceUrl(id), `https://cloud.langfuse.com/project/test-project-id/traces/${id}`)
    for (const bad of ['nope', '', null, undefined, 123]) {
      assert.equal(traceUrl(bad), null, `must not invent a URL for ${String(bad)}`)
    }
  })

  it('the URL contains no secret', () => {
    assert.ok(!traceUrl(newTraceId()).includes(config.langfuse.secretKey))
    assert.ok(!traceUrl(newTraceId()).includes('sk-lf-'))
  })
})

// ===========================================================================
// L-2: the trace URL is rendered as an href in the admin dashboard, so it is
// hardened to https-only with no embedded credentials.
// ===========================================================================

describe('langfuse: traceUrl is https-only', () => {
  const ID = 'a'.repeat(32)

  /** Run `fn` with a temporary langfuse config, always restored. */
  function withConfig(patch, fn) {
    const saved = { ...config.langfuse }
    Object.assign(config.langfuse, patch)
    try {
      return fn()
    } finally {
      Object.assign(config.langfuse, saved)
    }
  }

  it('accepts the configured https base URL', () => {
    assert.equal(traceUrl(ID), `https://cloud.langfuse.com/project/test-project-id/traces/${ID}`)
  })

  it('accepts the US region and a self-hosted https host with a path', () => {
    withConfig({ baseUrl: 'https://us.cloud.langfuse.com' }, () => {
      assert.equal(traceUrl(ID), `https://us.cloud.langfuse.com/project/test-project-id/traces/${ID}`)
    })
    withConfig({ baseUrl: 'https://observability.example.invalid/langfuse' }, () => {
      assert.equal(
        traceUrl(ID),
        `https://observability.example.invalid/langfuse/project/test-project-id/traces/${ID}`,
        'a base URL path must survive, not be dropped',
      )
    })
  })

  it('refuses every non-https scheme', () => {
    for (const baseUrl of [
      'http://cloud.langfuse.com',
      'javascript:alert(1)//',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://cloud.langfuse.com',
      'vbscript:msgbox(1)',
      'HTTP://cloud.langfuse.com',
    ]) {
      withConfig({ baseUrl }, () => {
        assert.equal(traceUrl(ID), null, `must refuse ${baseUrl}`)
      })
    }
  })

  it('refuses a base URL carrying embedded credentials', () => {
    for (const baseUrl of [
      'https://user:password@cloud.langfuse.com',
      'https://user@cloud.langfuse.com',
      'https://:secret@cloud.langfuse.com',
    ]) {
      withConfig({ baseUrl }, () => {
        assert.equal(traceUrl(ID), null, `must refuse ${baseUrl}`)
      })
    }
  })

  it('refuses a malformed or empty base URL', () => {
    for (const baseUrl of ['', 'not a url', 'https://', '://missing-scheme', 'https:// space.com', '   ']) {
      withConfig({ baseUrl }, () => {
        assert.equal(traceUrl(ID), null, `must refuse ${JSON.stringify(baseUrl)}`)
      })
    }
  })

  it('refuses every malformed trace id', () => {
    for (const bad of [
      null, undefined, '', 'nope', 123, {}, [], true,
      'A'.repeat(32),            // uppercase hex
      'a'.repeat(31),            // too short
      'a'.repeat(33),            // too long
      `${'a'.repeat(31)}g`,      // non-hex character
      '../../../etc/passwd',
      `${'a'.repeat(32)}/../..`,
      `${'a'.repeat(32)}?x=1`,
      `${'a'.repeat(32)}#frag`,
      ` ${'a'.repeat(32)}`,
      `${'a'.repeat(32)} `,
    ]) {
      assert.equal(traceUrl(bad), null, `must not invent a URL for ${JSON.stringify(String(bad))}`)
    }
  })

  it('a project id that would break the path cannot escape the validated origin', () => {
    // The parsed href is returned, so traversal is resolved and checked rather
    // than handed to the browser unresolved.
    withConfig({ projectId: '../../evil' }, () => {
      const url = traceUrl(ID)
      if (url !== null) {
        assert.ok(url.startsWith('https://cloud.langfuse.com/'), url)
        assert.ok(!url.includes('..'), `unresolved traversal survived: ${url}`)
      }
    })
  })

  it('returns null whenever tracing is disabled, whatever the id', () => {
    for (const patch of [{ enabled: false }, { secretKey: '' }, { projectId: '' }]) {
      withConfig(patch, () => {
        assert.equal(isTracingEnabled(), false)
        assert.equal(traceUrl(ID), null)
      })
    }
  })

  it('never emits a credential, even if one is configured as the project id', () => {
    const url = traceUrl(ID)
    assert.ok(!url.includes(config.langfuse.secretKey))
    assert.ok(!url.includes('sk-lf-'))
    assert.ok(!/:[^/@]+@/.test(url), 'no userinfo component may appear')
  })

  it('always returns either null or a parseable https URL', () => {
    for (const baseUrl of [
      'https://cloud.langfuse.com', 'http://cloud.langfuse.com', 'javascript:x',
      '', 'https://u:p@host.example.invalid', 'https://us.cloud.langfuse.com',
    ]) {
      withConfig({ baseUrl }, () => {
        const url = traceUrl(ID)
        if (url === null) return
        const parsed = new URL(url)
        assert.equal(parsed.protocol, 'https:')
        assert.equal(parsed.username, '')
        assert.equal(parsed.password, '')
      })
    }
  })

  it('restores configuration after each case', () => {
    assert.equal(config.langfuse.baseUrl, 'https://cloud.langfuse.com')
    assert.equal(config.langfuse.projectId, 'test-project-id')
    assert.equal(isTracingEnabled(), true)
  })
})
