import assert from 'node:assert/strict'
import { after, afterEach, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Direct unit tests for the LLM bridge.
//
// NO DATABASE. llm.js imports only config, constants and the redaction helper,
// so this file needs no fixture database and creates none. src/index.js is
// never imported.
//
// NO NETWORK. globalThis.fetch is replaced for the whole file. Any request to
// anything other than the mocked chat-completions endpoint throws, and the
// recorder below is asserted at the end, so a real provider call cannot pass
// unnoticed.
//
// NO CREDENTIAL. The bridge is enabled by assigning a synthetic key to the
// in-memory config object for the duration of one call and clearing it in a
// finally. Nothing is read from or written to the environment, so the Phase 2
// test-isolation guard in config.js is neither used nor bypassed - and the
// synthetic value never reaches a socket because fetch is mocked.
//
// Category validation, including the prototype-key regression, is covered in
// categoryLookupHardening.test.js and is not duplicated here.
// ---------------------------------------------------------------------------

const { config } = await import('../src/config.js')
if (config.llm.apiKey) {
  throw new Error('ABORT: a real LLM key is configured; this test must not reach a provider.')
}

const requests = []
let responder = null
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const target = String(url)
  if (!target.endsWith('/chat/completions')) {
    throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
  }
  requests.push({ url: target, init })
  if (!responder) throw new Error('no responder queued for this test')
  return responder(init)
}

const { isLlmEnabled, triageWithLlm } = await import('../src/llm.js')
const { SLA_BY_PRIORITY } = await import('../src/constants.js')

afterEach(() => {
  config.llm.apiKey = ''
  responder = null
})

after(() => {
  globalThis.fetch = realFetch
  config.llm.apiKey = ''
})

// ---- helpers --------------------------------------------------------------

const SYNTHETIC_KEY = 'sk-test-synthetic-never-sent'

/** Enable the bridge for exactly one call, then disable it again. */
async function call(input, fn) {
  config.llm.apiKey = SYNTHETIC_KEY
  responder = fn
  try {
    return await triageWithLlm({
      title: 'Pothole on Lane 4',
      description: 'A deep pothole has formed near the bus stop.',
      location: 'Ward 7',
      ...input,
    })
  } finally {
    config.llm.apiKey = ''
    responder = null
  }
}

/** A well-formed provider response carrying `content` verbatim. */
const raw = (content, over = {}) => () => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content } }], ...over }),
})

/** A well-formed provider response carrying `object` as JSON. */
const replyWith = (object, over = {}) => raw(JSON.stringify(object), over)

const GOOD = {
  category: 'Water Supply',
  priority: 'high',
  sentiment: 'angry',
  confidence: 91,
  summary: 'Supply has been interrupted for two days.',
  tags: ['water', 'outage'],
}

// ---------------------------------------------------------------------------

describe('llm: isLlmEnabled', () => {
  it('is false with no key', () => {
    config.llm.apiKey = ''
    assert.equal(isLlmEnabled(), false)
  })

  it('is true once a key is present', () => {
    config.llm.apiKey = SYNTHETIC_KEY
    try {
      assert.equal(isLlmEnabled(), true)
    } finally {
      config.llm.apiKey = ''
    }
  })

  it('treats an empty or whitespace-free absence as disabled', () => {
    for (const value of ['', undefined, null]) {
      config.llm.apiKey = value
      assert.equal(isLlmEnabled(), false, String(value))
    }
    config.llm.apiKey = ''
  })
})

describe('llm: disabled bridge', () => {
  it('returns null and makes no request at all', async () => {
    const before = requests.length
    config.llm.apiKey = ''
    assert.equal(await triageWithLlm({ title: 't', description: 'd', location: 'l' }), null)
    assert.equal(requests.length, before, 'a disabled bridge must not call the provider')
  })
})

describe('llm: the outgoing request', () => {
  it('posts to the configured base URL with the configured model', async () => {
    await call({}, replyWith(GOOD))
    const { url, init } = requests.at(-1)
    assert.equal(url, `${config.llm.baseUrl}/chat/completions`)
    assert.equal(init.method, 'POST')
    const body = JSON.parse(init.body)
    assert.equal(body.model, config.llm.model)
    assert.equal(body.temperature, 0.2)
  })

  it('sends the bearer token and a JSON content type', async () => {
    await call({}, replyWith(GOOD))
    const { init } = requests.at(-1)
    assert.equal(init.headers['Content-Type'], 'application/json')
    assert.equal(init.headers.Authorization, `Bearer ${SYNTHETIC_KEY}`)
  })

  it('sends a system prompt and one user message', async () => {
    await call({}, replyWith(GOOD))
    const body = JSON.parse(requests.at(-1).init.body)
    assert.equal(body.messages.length, 2)
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages[1].role, 'user')
    assert.match(body.messages[0].content, /single JSON object and no prose/)
  })

  it('the user message carries the case fields the model needs', async () => {
    await call({ category: 'Sanitation', priority: 'low' }, replyWith(GOOD))
    const user = JSON.parse(requests.at(-1).init.body).messages[1].content
    assert.match(user, /^Title: Pothole on Lane 4$/m)
    assert.match(user, /^Description: A deep pothole has formed near the bus stop\.$/m)
    assert.match(user, /^Location: Ward 7$/m)
    assert.match(user, /^Citizen-selected category: Sanitation$/m)
    assert.match(user, /^Citizen-selected priority: low$/m)
  })

  it('says "not specified" rather than undefined for absent selections', async () => {
    await call({}, replyWith(GOOD))
    const user = JSON.parse(requests.at(-1).init.body).messages[1].content
    assert.match(user, /^Citizen-selected category: not specified$/m)
    assert.match(user, /^Citizen-selected priority: not specified$/m)
    assert.ok(!user.includes('undefined'))
  })

  it('carries an abort signal so a hung provider cannot stall intake', async () => {
    await call({}, replyWith(GOOD))
    assert.ok(requests.at(-1).init.signal, 'a timeout signal must be attached')
  })
})

describe('llm: a successful response', () => {
  it('maps every field the model returned', async () => {
    const result = await call({}, replyWith(GOOD))
    assert.equal(result.category, 'Water Supply')
    assert.equal(result.department, 'Water Board')
    assert.equal(result.priority, 'high')
    assert.equal(result.sentiment, 'angry')
    assert.equal(result.aiConfidence, 91)
    assert.equal(result.aiSummary, GOOD.summary)
    assert.deepEqual(result.tags, ['water', 'outage'])
    assert.equal(result.source, 'llm')
  })

  it('derives slaHours from the resolved priority', async () => {
    for (const priority of ['critical', 'high', 'medium', 'low']) {
      const result = await call({}, replyWith({ ...GOOD, priority }))
      assert.equal(result.slaHours, SLA_BY_PRIORITY[priority], priority)
    }
  })

  it('tolerates a markdown-fenced JSON block', async () => {
    const result = await call({}, raw('```json\n' + JSON.stringify(GOOD) + '\n```'))
    assert.equal(result.category, 'Water Supply')
  })

  it('tolerates a bare fenced block', async () => {
    const result = await call({}, raw('```\n' + JSON.stringify(GOOD) + '\n```'))
    assert.equal(result.category, 'Water Supply')
  })

  it('tolerates prose around the JSON object', async () => {
    const result = await call({}, raw(`Sure! Here you go:\n${JSON.stringify(GOOD)}\nHope that helps.`))
    assert.equal(result.category, 'Water Supply')
  })
})

describe('llm: priority, sentiment and confidence normalisation', () => {
  it('rejects an unknown priority in favour of the citizen selection', async () => {
    const result = await call({ priority: 'low' }, replyWith({ ...GOOD, priority: 'URGENT' }))
    assert.equal(result.priority, 'low')
  })

  it('falls back to medium when neither side gives a usable priority', async () => {
    const result = await call({}, replyWith({ ...GOOD, priority: 'whenever' }))
    assert.equal(result.priority, 'medium')
    assert.equal(result.slaHours, SLA_BY_PRIORITY.medium)
  })

  it('rejects an unknown sentiment in favour of neutral', async () => {
    for (const sentiment of ['ecstatic', '', null, 42]) {
      const result = await call({}, replyWith({ ...GOOD, sentiment }))
      assert.equal(result.sentiment, 'neutral', String(sentiment))
    }
  })

  it('clamps confidence into the 50..99 band', async () => {
    const cases = [[91, 91], [150, 99], [99, 99], [50, 50], [10, 50], [-5, 50], ['92', 92]]
    for (const [given, expected] of cases) {
      const result = await call({}, replyWith({ ...GOOD, confidence: given }))
      assert.equal(result.aiConfidence, expected, `confidence ${given}`)
    }
  })

  it('substitutes 85 for an unusable confidence', async () => {
    // Number(x) || 85, so anything falsy or NaN becomes 85 - including a
    // literal 0, which cannot be distinguished from "no answer" here.
    for (const given of [undefined, null, 'abc', '', {}, [], 0, NaN]) {
      const result = await call({}, replyWith({ ...GOOD, confidence: given }))
      assert.equal(result.aiConfidence, 85, `confidence ${JSON.stringify(given)}`)
    }
  })

  it('never returns a confidence outside the band', async () => {
    for (const given of [-1000, 1000, 0, 49.5, 99.5, 'x']) {
      const { aiConfidence } = await call({}, replyWith({ ...GOOD, confidence: given }))
      assert.ok(aiConfidence >= 50 && aiConfidence <= 99, `${given} -> ${aiConfidence}`)
    }
  })
})

describe('llm: tags and summary', () => {
  it('caps tags at five and stringifies them', async () => {
    const result = await call({}, replyWith({ ...GOOD, tags: [1, 2, 3, 4, 5, 6, 7] }))
    assert.deepEqual(result.tags, ['1', '2', '3', '4', '5'])
  })

  it('falls back to a single category tag when tags are not an array', async () => {
    for (const tags of [undefined, null, 'water', 42, {}]) {
      const result = await call({}, replyWith({ ...GOOD, tags }))
      assert.deepEqual(result.tags, ['Water Supply'], JSON.stringify(tags))
    }
  })

  it('accepts an empty tag list without substituting one', async () => {
    const result = await call({}, replyWith({ ...GOOD, tags: [] }))
    assert.deepEqual(result.tags, [])
  })

  it('truncates an over-long summary to 600 characters', async () => {
    const result = await call({}, replyWith({ ...GOOD, summary: 'x'.repeat(5000) }))
    assert.equal(result.aiSummary.length, 600)
  })

  it('renders a missing summary as an empty string, never "undefined"', async () => {
    const result = await call({}, replyWith({ ...GOOD, summary: undefined }))
    assert.equal(result.aiSummary, '')
  })
})

describe('llm: telemetry', () => {
  it('reports the model and a real, non-negative integer latency', async () => {
    const result = await call({}, replyWith(GOOD))
    assert.equal(result.telemetry.model, config.llm.model)
    assert.ok(Number.isInteger(result.telemetry.latencyMs))
    assert.ok(result.telemetry.latencyMs >= 0)
  })

  it('is frozen, so nothing downstream can edit the measurement', async () => {
    const result = await call({}, replyWith(GOOD))
    assert.ok(Object.isFrozen(result.telemetry))
  })

  it('passes through provider-reported token counts', async () => {
    const result = await call({}, replyWith(GOOD, {
      usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
    }))
    assert.equal(result.telemetry.promptTokens, 120)
    assert.equal(result.telemetry.completionTokens, 45)
    assert.equal(result.telemetry.totalTokens, 165)
  })

  it('derives a total only when both halves are reported', async () => {
    const result = await call({}, replyWith(GOOD, {
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }))
    assert.equal(result.telemetry.totalTokens, 15)
  })

  it('reports no token counts at all when the provider sends none', async () => {
    const result = await call({}, replyWith(GOOD))
    assert.deepEqual(Object.keys(result.telemetry).sort(), ['latencyMs', 'model'])
    assert.equal('promptTokens' in result.telemetry, false, 'a missing count must stay missing, not become 0')
  })

  it('ignores unusable usage values rather than inventing zeros', async () => {
    for (const usage of [null, 'lots', [], { prompt_tokens: -1 }, { prompt_tokens: 1.5 }]) {
      const result = await call({}, replyWith(GOOD, { usage }))
      assert.equal('promptTokens' in result.telemetry, false, JSON.stringify(usage))
    }
  })

  it('PRIVACY: telemetry carries no prompt, completion or citizen text', async () => {
    const result = await call({}, replyWith(GOOD))
    const serialised = JSON.stringify(result.telemetry)
    for (const secret of ['Pothole on Lane 4', 'bus stop', 'Ward 7', GOOD.summary]) {
      assert.ok(!serialised.includes(secret), `telemetry leaked: ${secret}`)
    }
    for (const key of Object.keys(result.telemetry)) {
      assert.ok(
        ['model', 'latencyMs', 'promptTokens', 'completionTokens', 'totalTokens'].includes(key),
        `unexpected telemetry key: ${key}`,
      )
    }
  })

  it('PRIVACY: the result carries no prompt or raw completion', async () => {
    const result = await call({}, replyWith(GOOD))
    for (const key of ['prompt', 'systemPrompt', 'userPrompt', 'completion', 'raw', 'messages', 'content']) {
      assert.equal(result[key], undefined, `${key} must never be returned`)
    }
  })
})

describe('llm: provider failures', () => {
  it('throws with the status on a non-2xx response', async () => {
    for (const status of [400, 401, 429, 500, 503]) {
      await assert.rejects(
        () => call({}, () => ({ ok: false, status })),
        (error) => {
          assert.equal(error.status, status)
          assert.match(error.message, new RegExp(`failed with status ${status}`))
          assert.ok(Number.isInteger(error.latencyMs))
          return true
        },
        `status ${status}`,
      )
    }
  })

  it('rethrows a network error with the elapsed time attached', async () => {
    await assert.rejects(
      () => call({}, () => { throw new TypeError('fetch failed') }),
      (error) => {
        assert.ok(error instanceof TypeError)
        assert.ok(Number.isInteger(error.latencyMs))
        assert.ok(error.latencyMs >= 0)
        return true
      },
    )
  })

  it('rethrows a timeout, preserving the abort name for classification', async () => {
    await assert.rejects(
      () => call({}, () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        })
      }),
      (error) => {
        assert.equal(error.name, 'TimeoutError')
        assert.ok(Number.isInteger(error.latencyMs))
        return true
      },
    )
  })

  it('throws when the model returns no JSON object', async () => {
    for (const content of ['', 'I am sorry, I cannot help with that.', '```json\n```']) {
      await assert.rejects(
        () => call({}, raw(content)),
        (error) => {
          assert.equal(error.message, 'LLM returned no usable JSON')
          assert.ok(Number.isInteger(error.latencyMs))
          return true
        },
        JSON.stringify(content),
      )
    }
  })

  it('throws when the response has no choices at all', async () => {
    await assert.rejects(
      () => call({}, () => ({ ok: true, status: 200, json: async () => ({}) })),
      /LLM returned no usable JSON/,
    )
  })

  it('propagates a SyntaxError for braces that are not valid JSON', async () => {
    // extractJson finds the braces and hands them to JSON.parse, which throws.
    // pipeline.js catches every error from this bridge and falls back to the
    // rule engine, so the citizen still gets a triaged grievance.
    await assert.rejects(() => call({}, raw('{ not: valid json }')), SyntaxError)
  })

  it('an error never carries the provider message into a traceable field', async () => {
    // classifyError() in redact.js reduces these to a category. What matters
    // here is that the bridge adds only latencyMs and status - no body echo.
    try {
      await call({}, () => ({ ok: false, status: 400 }))
      assert.fail('should have thrown')
    } catch (error) {
      assert.deepEqual(
        Object.keys(error).sort(),
        ['latencyMs', 'status'],
        'only non-sensitive annotations may be attached',
      )
    }
  })
})

describe('llm: isolation', () => {
  it('every request went to the mocked endpoint and nowhere else', () => {
    assert.ok(requests.length > 0, 'the suite should have exercised the bridge')
    for (const { url } of requests) {
      assert.equal(url, `${config.llm.baseUrl}/chat/completions`)
    }
  })

  it('the bridge is left disabled for every other suite', () => {
    assert.equal(config.llm.apiKey, '')
    assert.equal(isLlmEnabled(), false)
  })

  it('fetch is still the recorder while tests run, and is restored in after()', () => {
    assert.notEqual(globalThis.fetch, realFetch, 'the recorder must stay installed for the suite')
    assert.equal(typeof realFetch, 'function', 'the original fetch was captured for restoration')
  })
})
