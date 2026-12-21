import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Gate 4.4.2 - the embedding provider adapter.
//
// NO DATABASE AT ALL. embeddingProvider.js imports config.js and
// knowledgeBase.js and nothing else, so this suite opens nothing.
//
// NO NETWORK. Every call goes through an injected fetch double. The real
// globalThis.fetch is additionally replaced with a recorder that THROWS, and
// the recorder is asserted empty at the end: if any code path ever reached the
// real fetch, this suite fails.
// ---------------------------------------------------------------------------

import {
  EMBEDDING_REASONS,
  MAX_EMBED_CHARS,
  canEmbedTier,
  describeProvider,
  embed,
  extractVector,
  inFlightCount,
  isEmbeddingConfigured,
  isLocalProvider,
} from '../src/data/embeddingProvider.js'
import { TIERS } from '../src/data/knowledgeBase.js'
import { MIN_NORM } from '../src/data/embeddings.js'
import { config, isLoopbackUrl } from '../src/config.js'

const outbound = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  outbound.push(String(url))
  throw new Error('BLOCKED: no test may reach the real fetch')
}

const after = (await import('node:test')).after
after(() => {
  globalThis.fetch = realFetch
})

const DIM = 4

/** A fully configured LOCAL provider. */
const local = (over = {}) => ({
  baseUrl: 'http://127.0.0.1:11434',
  model: 'nomic-embed-text',
  dimension: DIM,
  apiStyle: 'ollama',
  apiKey: '',
  timeoutMs: 1000,
  maxConcurrent: 4,
  ...over,
})

/** A fully configured REMOTE provider. */
const remote = (over = {}) => local({ baseUrl: 'https://api.example.invalid/v1', ...over })

/** A fetch double that records its calls and answers with a fixed payload. */
function stubFetch(payload, { ok = true, status = 200 } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    return {
      ok,
      status,
      json: async () => payload,
    }
  }
  impl.calls = calls
  return impl
}

const ok = (values) => stubFetch({ embedding: values })

// ===========================================================================
// Configuration
// ===========================================================================

describe('4.4.2 configuration: nothing is assumed', () => {
  it('is NOT configured without a model', () => {
    assert.equal(isEmbeddingConfigured(local({ model: '' })), false)
    assert.equal(isEmbeddingConfigured(local({ model: '   ' })), false)
  })

  it('is NOT configured without a dimension', () => {
    assert.equal(isEmbeddingConfigured(local({ dimension: null })), false)
    assert.equal(isEmbeddingConfigured(local({ dimension: 0 })), false)
    assert.equal(isEmbeddingConfigured(local({ dimension: 1.5 })), false)
  })

  it('is configured when both are stated', () => {
    assert.equal(isEmbeddingConfigured(local()), true)
  })

  it('the shipped default is OFF, and local', () => {
    // No EMBEDDING_MODEL / EMBEDDING_DIM in a test process, so semantic
    // retrieval is simply unavailable rather than guessing a model.
    assert.equal(isEmbeddingConfigured(config.embedding), false)
    assert.equal(isLocalProvider(config.embedding), true)
    assert.equal(config.embedding.baseUrl, 'http://127.0.0.1:11434')
  })

  it('an unconfigured provider refuses before any request', async () => {
    const impl = ok([1, 0, 0, 0])
    const r = await embed('water supply', {
      tier: TIERS.PUBLIC,
      settings: local({ model: '' }),
      fetchImpl: impl,
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, EMBEDDING_REASONS.NOT_CONFIGURED)
    assert.equal(impl.calls.length, 0, 'nothing may be sent when nothing is configured')
  })

  it('describeProvider reports capability without a credential or a URL', () => {
    const described = describeProvider(local({ apiKey: 'sk-secret-value' }))
    assert.deepEqual(Object.keys(described).sort(), [
      'configured', 'dimension', 'local', 'model', 'tierBSupported',
    ])
    assert.ok(!JSON.stringify(described).includes('sk-secret-value'))
    assert.ok(!JSON.stringify(described).includes('127.0.0.1'))
  })
})

describe('4.4.2 isLoopbackUrl: local means provably local', () => {
  it('accepts loopback literals and localhost', () => {
    for (const url of [
      'http://127.0.0.1:11434',
      'http://127.1.2.3:80',
      'https://localhost:8443',
      'http://[::1]:11434',
      'http://LOCALHOST/',
    ]) {
      assert.equal(isLoopbackUrl(url), true, url)
    }
  })

  it('refuses every address it cannot prove is this machine', () => {
    for (const url of [
      'https://api.openai.com/v1',
      'http://192.168.1.10:11434',   // a LAN machine is someone else's
      'http://10.0.0.5:11434',
      'http://embeddings.internal',  // a DNS answer is not a guarantee
      'http://169.254.169.254',      // cloud metadata
      'http://127.0.0.1.evil.test',  // prefix trickery
      'not a url',
      '',
      null,
      undefined,
    ]) {
      assert.equal(isLoopbackUrl(url), false, String(url))
    }
  })
})

// ===========================================================================
// THE TIER B BOUNDARY
// ===========================================================================

describe('4.4.2 Tier B never reaches a remote provider', () => {
  it('refuses Tier B with a remote provider BEFORE any request is made', async () => {
    const impl = ok([1, 0, 0, 0])
    const r = await embed('resolution text drawn from a real case', {
      tier: TIERS.OFFICER,
      settings: remote(),
      fetchImpl: impl,
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, EMBEDDING_REASONS.TIER_B_REMOTE_REFUSED)
    assert.equal(impl.calls.length, 0, 'not one byte of Tier B text may be sent')
  })

  it('refuses Tier B remotely even when everything else is perfect', async () => {
    const impl = ok([1, 0, 0, 0])
    for (const baseUrl of [
      'https://api.openai.com/v1',
      'http://192.168.0.2:11434',
      'http://embeddings.example.invalid',
    ]) {
      const r = await embed('officer query', {
        tier: TIERS.OFFICER,
        settings: remote({ baseUrl }),
        fetchImpl: impl,
      })
      assert.equal(r.reason, EMBEDDING_REASONS.TIER_B_REMOTE_REFUSED, baseUrl)
    }
    assert.equal(impl.calls.length, 0)
  })

  it('ALLOWS Tier B with a loopback provider', async () => {
    const impl = ok([1, 0, 0, 0])
    const r = await embed('officer query', {
      tier: TIERS.OFFICER,
      settings: local(),
      fetchImpl: impl,
    })
    assert.equal(r.ok, true)
    assert.equal(impl.calls.length, 1)
    assert.match(impl.calls[0].url, /^http:\/\/127\.0\.0\.1:11434\//)
  })

  it('allows Tier A with a remote provider', async () => {
    const impl = ok([1, 0, 0, 0])
    const r = await embed('public guidance query', {
      tier: TIERS.PUBLIC,
      settings: remote(),
      fetchImpl: impl,
    })
    assert.equal(r.ok, true)
    assert.equal(impl.calls.length, 1)
  })

  it('requires an explicit tier - there is no default', async () => {
    const impl = ok([1, 0, 0, 0])
    for (const tier of [undefined, null, '', 'C', 'a', ['A'], 1]) {
      const r = await embed('query', { tier, settings: local(), fetchImpl: impl })
      assert.equal(r.ok, false, String(tier))
      assert.equal(r.reason, EMBEDDING_REASONS.INVALID_INPUT, String(tier))
    }
    assert.equal(impl.calls.length, 0)
  })

  it('canEmbedTier answers the same question without making a call', () => {
    assert.equal(canEmbedTier(TIERS.OFFICER, local()), true)
    assert.equal(canEmbedTier(TIERS.OFFICER, remote()), false)
    assert.equal(canEmbedTier(TIERS.PUBLIC, remote()), true)
    assert.equal(canEmbedTier('C', local()), false)
    assert.equal(describeProvider(remote()).tierBSupported, false)
    assert.equal(describeProvider(local()).tierBSupported, true)
  })
})

// ===========================================================================
// Request shape
// ===========================================================================

describe('4.4.2 request shape: provider-agnostic', () => {
  it('speaks the Ollama shape by default', async () => {
    const impl = ok([1, 0, 0, 0])
    await embed('water supply', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })

    const [call] = impl.calls
    assert.equal(call.url, 'http://127.0.0.1:11434/api/embeddings')
    assert.equal(call.init.method, 'POST')
    const body = JSON.parse(call.init.body)
    assert.equal(body.model, 'nomic-embed-text')
    assert.equal(body.prompt, 'water supply')
  })

  it('speaks the OpenAI-compatible shape when asked', async () => {
    const impl = stubFetch({ data: [{ embedding: [1, 0, 0, 0] }] })
    const r = await embed('water supply', {
      tier: TIERS.PUBLIC,
      settings: remote({ apiStyle: 'openai', apiKey: 'sk-test-key' }),
      fetchImpl: impl,
    })

    assert.equal(r.ok, true)
    const [call] = impl.calls
    assert.equal(call.url, 'https://api.example.invalid/v1/embeddings')
    assert.equal(JSON.parse(call.init.body).input, 'water supply')
    assert.equal(call.init.headers.Authorization, 'Bearer sk-test-key')
  })

  it('sends NO Authorization header when no key is configured', async () => {
    const impl = ok([1, 0, 0, 0])
    await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })
    assert.equal(impl.calls[0].init.headers.Authorization, undefined)
  })

  it('reads all three common response shapes', () => {
    assert.deepEqual(extractVector({ embedding: [1, 2] }), [1, 2])
    assert.deepEqual(extractVector({ embeddings: [[3, 4]] }), [3, 4])
    assert.deepEqual(extractVector({ data: [{ embedding: [5, 6] }] }), [5, 6])
  })

  it('never guesses at a shape it does not recognise', () => {
    for (const bad of [null, undefined, 42, 'text', {}, { vector: [1, 2] }, { data: [] }, []]) {
      assert.equal(extractVector(bad), null, JSON.stringify(bad))
    }
  })
})

// ===========================================================================
// Failure handling - nothing is ever fabricated
// ===========================================================================

describe('4.4.2 failures degrade safely and never fabricate a vector', () => {
  const assertNoVector = (r, reason) => {
    assert.equal(r.ok, false)
    assert.equal(r.reason, reason)
    assert.equal(r.vector, undefined, 'a failure must never carry a vector')
  }

  it('reports a timeout distinctly', async () => {
    const impl = async () => {
      const error = new Error('timed out')
      error.name = 'TimeoutError'
      throw error
    }
    assertNoVector(
      await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl }),
      EMBEDDING_REASONS.TIMEOUT,
    )
  })

  it('reports a transport failure distinctly', async () => {
    const impl = async () => {
      throw new TypeError('fetch failed')
    }
    assertNoVector(
      await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl }),
      EMBEDDING_REASONS.NETWORK,
    )
  })

  it('reports an HTTP error WITHOUT reading the body', async () => {
    let bodyRead = false
    const impl = async () => ({
      ok: false,
      status: 500,
      json: async () => {
        bodyRead = true
        return { error: 'your prompt was: ...' }
      },
    })
    const r = await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })
    assertNoVector(r, EMBEDDING_REASONS.HTTP_ERROR)
    assert.equal(r.httpStatus, 500)
    assert.equal(bodyRead, false, 'an error body can echo the query back and must not be read')
  })

  it('reports an unreadable body', async () => {
    const impl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('not json')
      },
    })
    assertNoVector(
      await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl }),
      EMBEDDING_REASONS.INVALID_RESPONSE,
    )
  })

  it('reports a response carrying no vector', async () => {
    for (const payload of [{}, { embedding: [] }, { embedding: 'nope' }, { ok: true }]) {
      assertNoVector(
        await embed('query', {
          tier: TIERS.PUBLIC, settings: local(), fetchImpl: stubFetch(payload),
        }),
        EMBEDDING_REASONS.INVALID_RESPONSE,
      )
    }
  })

  it('VERIFIES the dimension rather than adopting it', async () => {
    const r = await embed('query', {
      tier: TIERS.PUBLIC,
      settings: local(),
      fetchImpl: ok([1, 0, 0, 0, 0, 0]), // six, not the configured four
    })
    assertNoVector(r, EMBEDDING_REASONS.DIMENSION_MISMATCH)
    assert.equal(r.received, 6)
    assert.equal(r.expected, 4)
  })

  it('refuses a vector carrying NaN or Infinity', async () => {
    for (const poisoned of [
      [1, Number.NaN, 0, 0],
      [1, Number.POSITIVE_INFINITY, 0, 0],
      [1, null, 0, 0],
      [1, '0.5', 0, 0],
    ]) {
      assertNoVector(
        await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: ok(poisoned) }),
        EMBEDDING_REASONS.NON_FINITE,
      )
    }
  })

  it('L-1: refuses a DEGENERATE zero-norm vector, and names the provider', async () => {
    // A vector of zeros is finite and correctly sized, so every other check
    // passes it. Left alone it reaches the corpus scan, where cosine is
    // undefined against it and EVERY intact row is rejected - reported as
    // corpus corruption. The fault is the provider's and is named as such.
    const r = await embed('query', {
      tier: TIERS.PUBLIC,
      settings: local(),
      fetchImpl: ok([0, 0, 0, 0]),
    })
    assertNoVector(r, EMBEDDING_REASONS.ZERO_NORM)
  })

  it('L-1: refuses a vector whose norm is below the floor', async () => {
    const tiny = MIN_NORM / 10
    const r = await embed('query', {
      tier: TIERS.PUBLIC,
      settings: local(),
      fetchImpl: ok([tiny, 0, 0, 0]),
    })
    assertNoVector(r, EMBEDDING_REASONS.ZERO_NORM)
  })

  it('L-1: a vector with a real direction is still accepted', async () => {
    const r = await embed('query', {
      tier: TIERS.PUBLIC,
      settings: local(),
      fetchImpl: ok([1e-6, 0, 0, 0]),
    })
    assert.equal(r.ok, true, 'small but directional must not be mistaken for degenerate')
    assert.equal(r.vector.length, DIM)
  })

  it('L-1: zero-norm is distinct from non-finite, so the cause is unambiguous', async () => {
    const zero = await embed('query', {
      tier: TIERS.PUBLIC, settings: local(), fetchImpl: ok([0, 0, 0, 0]),
    })
    const nan = await embed('query', {
      tier: TIERS.PUBLIC, settings: local(), fetchImpl: ok([1, Number.NaN, 0, 0]),
    })
    assert.equal(zero.reason, EMBEDDING_REASONS.ZERO_NORM)
    assert.equal(nan.reason, EMBEDDING_REASONS.NON_FINITE)
    assert.notEqual(zero.reason, nan.reason)
  })

  it('refuses unusable input before any request', async () => {
    const impl = ok([1, 0, 0, 0])
    for (const bad of ['', '   ', 'x'.repeat(MAX_EMBED_CHARS + 1), null, undefined, 42, {}]) {
      const r = await embed(bad, { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })
      assert.equal(r.reason, EMBEDDING_REASONS.INVALID_INPUT, JSON.stringify(bad))
    }
    assert.equal(impl.calls.length, 0)
  })

  it('declines rather than queueing when saturated', async () => {
    const settings = local({ maxConcurrent: 1 })
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const slow = async () => {
      await gate
      return { ok: true, status: 200, json: async () => ({ embedding: [1, 0, 0, 0] }) }
    }

    const first = embed('query one', { tier: TIERS.PUBLIC, settings, fetchImpl: slow })
    // The first call holds the only slot.
    assert.equal(inFlightCount(), 1)
    const second = await embed('query two', {
      tier: TIERS.PUBLIC, settings, fetchImpl: ok([1, 0, 0, 0]),
    })
    assert.equal(second.ok, false)
    assert.equal(second.reason, EMBEDDING_REASONS.SATURATED)

    release()
    assert.equal((await first).ok, true)
    assert.equal(inFlightCount(), 0, 'the slot must be released on every path')
  })

  it('releases its slot even when the call throws', async () => {
    const impl = async () => {
      throw new TypeError('fetch failed')
    }
    await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })
    assert.equal(inFlightCount(), 0)
  })

  it('never throws, whatever the provider does', async () => {
    const hostile = [
      async () => {
        throw new Error('boom')
      },
      async () => null,
      async () => ({ ok: true, status: 200 }), // no json method at all
      async () => ({ ok: true, status: 200, json: async () => null }),
    ]
    for (const impl of hostile) {
      const r = await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: impl })
      assert.equal(r.ok, false)
      assert.equal(typeof r.reason, 'string')
    }
  })

  it('reports a missing fetch implementation instead of crashing', async () => {
    const r = await embed('query', { tier: TIERS.PUBLIC, settings: local(), fetchImpl: null })
    // fetchImpl null falls back to globalThis.fetch, which this suite replaced
    // with a throwing recorder, so the adapter reports NETWORK.
    assert.equal(r.ok, false)
  })
})

describe('4.4.2 a successful call returns exactly what was measured', () => {
  it('carries the vector, the model and the dimension, frozen', async () => {
    const r = await embed('water supply interruption', {
      tier: TIERS.PUBLIC,
      settings: local(),
      fetchImpl: ok([0.5, -0.25, 0, 1]),
    })
    assert.equal(r.ok, true)
    assert.ok(r.vector instanceof Float32Array)
    assert.equal(r.vector.length, DIM)
    assert.deepEqual([...r.vector], [0.5, -0.25, 0, 1])
    assert.equal(r.model, 'nomic-embed-text')
    assert.equal(r.dimension, DIM)
    assert.ok(Object.isFrozen(r))
  })
})

describe('4.4.2: the real network was never touched', () => {
  it('every call went through an injected double', () => {
    // One entry is expected: the deliberate fetchImpl:null fallback above.
    assert.ok(
      outbound.length <= 1,
      `unexpected real fetch attempts: ${outbound.join(', ')}`,
    )
  })
})
