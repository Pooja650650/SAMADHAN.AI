import assert from 'node:assert/strict'
import { after, afterEach, describe, it } from 'node:test'
import { spawnIsolatedNode } from '../testing/childProcess.js'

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

  // -------------------------------------------------------------------------
  // M0-T3: these three tests replaced three that asserted the DEFECT.
  //
  // The old line was `Math.min(99, Math.max(50, Number(parsed.confidence) || 85))`,
  // which policy/confidence.js names in its own header as "the bug this module
  // exists to make impossible". The replaced tests were:
  //
  //   'clamps confidence into the 50..99 band'   - pinned the floor and ceiling
  //   'substitutes 85 for an unusable confidence' - pinned the invented default
  //   'never returns a confidence outside the band'
  //
  // All three passed, and all three described a value the model had not given.
  // The worst was the default: 85 is exactly POLICY_AUTO_RESOLUTION_THRESHOLD,
  // so a model that answered nothing was recorded as having answered just
  // enough to auto-resolve.
  // -------------------------------------------------------------------------

  it('passes a usable confidence through UNCHANGED - no floor, no ceiling', async () => {
    for (const given of [0, 2, 10, 50, 91, 99, 100]) {
      const result = await call({}, replyWith({ ...GOOD, confidence: given }))
      assert.equal(result.aiConfidence, given, `confidence ${given} must not be rewritten`)
    }
  })

  it('a genuine low confidence is reported as low, not raised to 50', async () => {
    // The specific harm of the old floor: a model saying "10% sure" was
    // recorded as 50% sure, which is a different claim about the same case.
    const result = await call({}, replyWith({ ...GOOD, confidence: 10 }))
    assert.equal(result.aiConfidence, 10)
  })

  it('an UNUSABLE confidence becomes null - never 85, never anything', async () => {
    const unusable = [
      undefined, null, 'abc', '', {}, [], NaN, Infinity, -Infinity,
      -1, 101, 1000, -1000, true, false,
      '92', // a string is not an answer to "integer 0-100"
      0.94, // the ambiguous band: 0.94% or 94%? indistinguishable
      1,    // 1% or 100%? opposite extremes
    ]
    for (const given of unusable) {
      const result = await call({}, replyWith({ ...GOOD, confidence: given }))
      assert.equal(
        result.aiConfidence,
        null,
        `confidence ${JSON.stringify(given)} -> ${result.aiConfidence}`,
      )
    }
  })

  it('the invented default is gone: nothing produces exactly the threshold by accident', async () => {
    // Non-vacuity for the test above. 85 may still appear - when the MODEL
    // says 85 - but never as a substitute for silence.
    const fromSilence = await call({}, replyWith({ ...GOOD, confidence: undefined }))
    assert.notEqual(fromSilence.aiConfidence, 85)
    const fromModel = await call({}, replyWith({ ...GOOD, confidence: 85 }))
    assert.equal(fromModel.aiConfidence, 85, 'a real 85 must still be honoured')
  })

  // -------------------------------------------------------------------------
  // The LATENT auto-resolution gap, from the model side.
  //
  // SCOPE, STATED FIRST. G6 and P4 only apply when the requested action is
  // AUTO_RESOLVE, and nothing in production requests it today - the pipeline
  // asks for CLASSIFY. This pins the hole that the invented `|| 85` default
  // WOULD have opened, not a path a complaint currently takes.
  //
  // THE FIXTURE MATTERS. An earlier version passed `{ lookups: null }`, so the
  // category never resolved, G4c fired before any confidence rule, and the
  // assertions passed whether or not the defect was present. Two real
  // categories are supplied so the chain reaches the confidence rules.
  // -------------------------------------------------------------------------
  describe('llm: the latent AUTO_RESOLVE gap', () => {
    const category = (id, name, sub) => ({
      category_id: id,
      category: name,
      subcategory: sub,
      sensitive: false,
      identity_hiding: false,
      auto_resolution_allowed: true,
      sla_days: 5,
      default_priority: 'medium',
    })

    const assessAutoResolve = async (aiConfidence) => {
      const { assessGrievance } = await import('../src/agents/assessment.js')
      const { buildLookupsFromRows } = await import('../src/data/lookup.js')
      const lookups = buildLookupsFromRows({
        categories: [
          category('C001', 'Pothole', 'Road Surface'),
          category('C002', 'Tanker', 'Drinking Water'),
        ],
        departments: [{ department_id: 'D001', department_name: 'Public Works' }],
      })
      return assessGrievance(
        {
          title: 'Pothole on the road surface near the junction',
          description: 'A deep pothole has formed in the road surface.',
          category: 'Infrastructure',
          priority: 'medium',
          createdAt: '2026-01-01T00:00:00.000Z',
          aiConfidence,
          status: 'open',
          timeline: [],
          requestedAction: 'AUTO_RESOLVE',
        },
        { lookups },
        { now: '2026-01-01T00:00:00.000Z' },
      )
    }

    it('the fixture really does resolve a category, or everything below is vacuous', async () => {
      const assessment = await assessAutoResolve(null)
      assert.equal(assessment.categoryId, 'C001', 'the category must resolve, not fall to G4c')
      assert.equal(assessment.enforceable, true)
    })

    it('THE DISCRIMINATOR: the invented 85 default would have been AUTO-RESOLVED', async () => {
      // 85 is what `Number(x) || 85` produced for a model that said nothing,
      // and it is exactly the default auto-resolution threshold. Restoring
      // that line makes the test below receive 85 and fail.
      const assessment = await assessAutoResolve(85)
      assert.equal(assessment.decision, 'ALLOW')
      assert.equal(assessment.ruleId, 'G8')
      assert.equal(assessment.requiresHumanReview, false)
    })

    it('an unusable model confidence now reaches G6 and is refused instead', async () => {
      const result = await call({}, replyWith({ ...GOOD, confidence: 'not a number' }))
      assert.equal(result.aiConfidence, null, 'the bridge must report absence')

      const assessment = await assessAutoResolve(result.aiConfidence)
      assert.equal(assessment.confidence, null)
      assert.equal(assessment.confidenceRejected, true)
      assert.equal(assessment.decision, 'HUMAN_REVIEW')
      assert.equal(assessment.ruleId, 'G6', 'the confidence rule must be the one that fired')
      assert.equal(assessment.requiresHumanReview, true)
    })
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

    // THE POINT OF THIS ASSERTION IS THE ABSENCE OF TOKEN COUNTS, and that is
    // unchanged. What the set now also contains is finishReason and
    // outputLimit, added with the output ceilings: how the provider stopped,
    // and the ceiling it was given. Both are facts about the call rather than
    // about its content, which is the line this telemetry has always drawn.
    //
    // Still an exact set, deliberately. A loose check would let a prompt or a
    // completion be added here later without anything objecting.
    assert.deepEqual(Object.keys(result.telemetry).sort(), [
      'finishReason',
      'latencyMs',
      'model',
      'outputLimit',
    ])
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
    // A CLOSED ALLOWLIST, AND IT STAYS CLOSED. Every key here is a fact about
    // the call - which model, how long, how many tokens the provider counted,
    // how it stopped and the ceiling it was given. None of them can carry a
    // word of the complaint or of the model's answer.
    //
    // finishReason and outputLimit joined the set with the output ceilings.
    // finishReason is one of the provider's own enum values ('stop',
    // 'length'); outputLimit is an integer from OUTPUT_LIMITS. Adding anything
    // that is not of that kind must fail here.
    for (const key of Object.keys(result.telemetry)) {
      assert.ok(
        [
          'model',
          'latencyMs',
          'promptTokens',
          'completionTokens',
          'totalTokens',
          'finishReason',
          'outputLimit',
        ].includes(key),
        `unexpected telemetry key: ${key}`,
      )
    }

    // And the two new ones are the shapes claimed above, not free text that
    // could have come from the model.
    if (result.telemetry.finishReason !== null) {
      assert.equal(typeof result.telemetry.finishReason, 'string')
      assert.ok(result.telemetry.finishReason.length <= 24, 'a finish reason is an enum, not prose')
    }
    assert.equal(typeof result.telemetry.outputLimit, 'number')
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

// ===========================================================================
// Phase 3F Step 2D — bounded retry.
//
// NOTHING HERE WAITS. triageWithLlm takes an internal seam for sleep, random
// and the clock. Every test injects all three, so backoff, the Retry-After
// header and the 20-second total budget are exercised in microseconds and the
// assertions are exact rather than timing-dependent. Production never passes
// the seam - pipeline.js calls triageWithLlm(input).
//
// fetch remains the recorder installed at the top of this file, so no test
// here can reach a provider, and the request log is asserted per test.
// ===========================================================================

/** Enable the bridge for one call and inject the timing seam. */
async function callWithSeam(responderFn, seam = {}, input = {}) {
  config.llm.apiKey = SYNTHETIC_KEY
  responder = responderFn
  const slept = []
  const clock = { t: seam.start ?? 1_000_000 }
  const options = {
    sleep: async (ms) => {
      slept.push(ms)
      // Time passes while sleeping, exactly as it would in production.
      clock.t += ms
    },
    random: seam.random ?? (() => 0.5),
    now: seam.now ?? (() => clock.t),
  }
  try {
    const result = await triageWithLlm(
      {
        title: 'Pothole on Lane 4',
        description: 'A deep pothole has formed near the bus stop.',
        location: 'Ward 7',
        ...input,
      },
      options,
    )
    return { result, slept, clock }
  } finally {
    config.llm.apiKey = ''
    responder = null
  }
}

/** Collect the outcome of a call that is expected to throw. */
async function failingCall(responderFn, seam = {}) {
  try {
    const { slept } = await callWithSeam(responderFn, seam)
    return { threw: false, slept }
  } catch (error) {
    return { threw: true, error }
  }
}

const ok = () => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify(GOOD) } }] }),
})

const status = (code, headers = {}) => ({ ok: false, status: code, headers })

const networkError = () => {
  // What undici actually throws when a connection fails.
  throw new TypeError('fetch failed')
}

const timeoutError = () => {
  const error = new Error('The operation was aborted due to timeout')
  error.name = 'TimeoutError'
  throw error
}

/** Requests recorded during one test. */
const since = (mark) => requests.slice(mark)

describe('llm retry: when a second attempt is made', () => {
  it('a first-attempt success issues exactly one request', async () => {
    const mark = requests.length
    const { result, slept } = await callWithSeam(ok)
    assert.equal(result.category, 'Water Supply')
    assert.equal(since(mark).length, 1, 'a successful call must not be repeated')
    assert.deepEqual(slept, [], 'no backoff on success')
  })

  it('retries a 503 and succeeds on the second attempt', async () => {
    const mark = requests.length
    let n = 0
    const { result, slept } = await callWithSeam(() => {
      n += 1
      return n === 1 ? status(503) : ok()
    })
    assert.equal(result.category, 'Water Supply')
    assert.equal(since(mark).length, 2, 'exactly one retry')
    assert.equal(slept.length, 1, 'exactly one backoff')
  })

  it('retries a transport failure and succeeds', async () => {
    const mark = requests.length
    let n = 0
    const { result } = await callWithSeam(() => {
      n += 1
      if (n === 1) networkError()
      return ok()
    })
    assert.equal(result.source, 'llm')
    assert.equal(since(mark).length, 2)
  })

  it('retries a per-attempt timeout and succeeds', async () => {
    const mark = requests.length
    let n = 0
    const { result } = await callWithSeam(() => {
      n += 1
      if (n === 1) timeoutError()
      return ok()
    })
    assert.equal(result.source, 'llm')
    assert.equal(since(mark).length, 2)
  })

  it('every retryable status is retried exactly once', async () => {
    for (const code of [408, 429, 500, 502, 503, 504]) {
      const mark = requests.length
      let n = 0
      await callWithSeam(() => {
        n += 1
        return n === 1 ? status(code) : ok()
      })
      assert.equal(since(mark).length, 2, `${code} must be retried`)
    }
  })

  it('stops at two attempts however many transient failures occur', async () => {
    const mark = requests.length
    const { threw, error } = await failingCall(() => status(503))
    assert.ok(threw)
    assert.equal(error.status, 503)
    assert.equal(since(mark).length, 2, 'the ceiling is two attempts, never three')
  })
})

describe('llm retry: what is never retried', () => {
  it('401 and 403 are attempted once', async () => {
    for (const code of [401, 403]) {
      const mark = requests.length
      const { threw, error } = await failingCall(() => status(code))
      assert.ok(threw)
      assert.equal(error.status, code)
      assert.equal(since(mark).length, 1, `${code} must never be retried`)
    }
  })

  it('other non-retryable 4xx are attempted once', async () => {
    for (const code of [400, 404, 409, 422, 418]) {
      const mark = requests.length
      const { threw } = await failingCall(() => status(code))
      assert.ok(threw)
      assert.equal(since(mark).length, 1, `${code} must never be retried`)
    }
  })

  it('a malformed body is attempted once and still carries latency', async () => {
    const mark = requests.length
    const { threw, error } = await failingCall(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON')
      },
    }))
    assert.ok(threw)
    assert.ok(error instanceof SyntaxError, 'the original parse error is preserved')
    assert.equal(typeof error.latencyMs, 'number', 'the parse phase must still report latency')
    assert.equal(since(mark).length, 1, 'a 2xx with a bad body is not a transport failure')
  })

  it('an unusable model response is attempted once', async () => {
    for (const body of [{}, { choices: [] }, { choices: [{ message: { content: 'no json' } }] }]) {
      const mark = requests.length
      const { threw } = await failingCall(() => ({ ok: true, status: 200, json: async () => body }))
      assert.ok(threw, JSON.stringify(body))
      assert.equal(since(mark).length, 1, 'the provider answered; asking again would not help')
    }
  })
})

describe('llm retry: budget, backoff and the request itself', () => {
  it('a fresh, unaborted AbortSignal is created for each attempt', async () => {
    const mark = requests.length
    let n = 0
    await callWithSeam(() => {
      n += 1
      return n === 1 ? status(503) : ok()
    })
    const [first, second] = since(mark)
    assert.ok(first.init.signal, 'every attempt carries a signal')
    assert.ok(second.init.signal)
    assert.notEqual(first.init.signal, second.init.signal, 'a used signal must never be reused')
    assert.equal(second.init.signal.aborted, false, 'the retry must not start pre-aborted')
  })

  it('the retried request is identical in url, headers and body', async () => {
    const mark = requests.length
    let n = 0
    await callWithSeam(() => {
      n += 1
      return n === 1 ? status(503) : ok()
    })
    const [first, second] = since(mark)
    assert.equal(first.url, second.url)
    assert.equal(second.init.method, 'POST')
    assert.deepEqual(first.init.headers, second.init.headers)
    assert.equal(first.init.body, second.init.body, 'the payload must be byte-identical')
  })

  it('no second attempt is started once the total budget is spent', async () => {
    const mark = requests.length
    // The clock jumps past the 20 s deadline while the first attempt runs.
    let t = 5_000_000
    const { threw } = await failingCall(() => status(503), {
      now: () => {
        const value = t
        t += 19_999 // first read starts the clock, the next is beyond the deadline
        return value
      },
    })
    assert.ok(threw)
    assert.equal(since(mark).length, 1, 'the budget forbids a second attempt')
  })

  it('the jittered delay is finite and within [0, 250]', async () => {
    for (const r of [0, 0.25, 0.5, 0.999, 1]) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(503) : ok()
        },
        { random: () => r },
      )
      assert.equal(slept.length, 1)
      assert.ok(Number.isFinite(slept[0]), `random ${r} produced a non-finite delay`)
      assert.ok(slept[0] >= 0 && slept[0] <= 250, `random ${r} produced ${slept[0]} ms`)
    }
  })

  it('an out-of-range random is clamped to the 250 ms ceiling', async () => {
    // random() is documented as [0,1). A seam - or a future replacement - that
    // returns more must not be able to lengthen the backoff without bound.
    for (const r of [1.5, 5, 1000]) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(503) : ok()
        },
        { random: () => r },
      )
      assert.equal(slept.length, 1)
      assert.equal(slept[0], 250, `random ${r} must be clamped to the ceiling, got ${slept[0]}`)
    }
  })

  it('an error from the fetch phase that is not transport or timeout is NOT retried', async () => {
    // classifyError maps any TypeError to NETWORK, so the retry decision is
    // deliberately made from the error's own category rather than from the
    // fact that it escaped the outbound call. A RangeError thrown while
    // dispatching is a programming fault: asking again cannot help.
    const mark = requests.length
    const { threw, error } = await failingCall(() => {
      throw new RangeError('invalid request construction')
    })
    assert.ok(threw)
    assert.ok(error instanceof RangeError, 'the original error is preserved')
    assert.equal(since(mark).length, 1, 'a non-transport fetch-phase fault must not be retried')
  })

  it('a hostile random value cannot produce a negative or NaN delay', async () => {
    for (const r of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(503) : ok()
        },
        { random: () => r },
      )
      assert.ok(Number.isFinite(slept[0]) && slept[0] >= 0 && slept[0] <= 250, `random ${r}`)
    }
  })
})

describe('llm retry: HTTP 429 and Retry-After', () => {
  it('honours delta-seconds', async () => {
    const mark = requests.length
    let n = 0
    const { slept } = await callWithSeam(() => {
      n += 1
      return n === 1 ? status(429, { 'retry-after': '2' }) : ok()
    })
    assert.deepEqual(slept, [2000], 'two seconds, as asked')
    assert.equal(since(mark).length, 2)
  })

  it('honours an HTTP-date', async () => {
    const start = Date.now()
    const when = new Date(start + 3000).toUTCString()
    let n = 0
    const { slept } = await callWithSeam(
      () => {
        n += 1
        return n === 1 ? status(429, { 'retry-after': when }) : ok()
      },
      // The clock seam must agree with the date being compared against it.
      { start, now: () => start },
    )
    assert.equal(slept.length, 1)
    // toUTCString drops milliseconds, so allow the truncation.
    assert.ok(slept[0] >= 2000 && slept[0] <= 3000, `expected ~3000 ms, got ${slept[0]}`)
  })

  it('F-1: rejects alphabetic strings that are not HTTP-dates, including "5 Jan"', async () => {
    // '5 Jan' is the input the independent review found: Date.parse reads it
    // as 4 January 2001, a date in the past, which made the delay
    // Math.max(0, negative) = 0 - an immediate retry with the jitter silently
    // removed, against a provider that had just reported it was overloaded.
    // Every value here must now fall through to the normal jittered backoff.
    for (const header of ['5 Jan', 'soon', 'later', 'GMT', 'Mon', 'Dec', '2 hours', 'Infinity', 'NaN', '6 Nov 1994', 'Sun, 06 Nov 1994', '1994-11-06T08:49:37Z']) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(429, { 'retry-after': header }) : ok()
        },
        { random: () => 0.6 },
      )
      assert.equal(slept.length, 1, `header ${JSON.stringify(header)}`)
      assert.equal(
        slept[0],
        150,
        `${JSON.stringify(header)} must use jitter, not a date-derived delay`,
      )
      assert.notEqual(slept[0], 0, 'a malformed header must never produce a zero-delay retry')
    }
  })

  it('F-1: accepts the three RFC 9110 date forms, and only those', async () => {
    // A fixed clock so each date has a known, exact distance from "now".
    const base = Date.parse('2026-12-15T12:00:00.000Z')
    const imf = new Date(base + 4000).toUTCString() // Tue, 15 Dec 2026 12:00:04 GMT

    const cases = [
      ['IMF-fixdate', imf, 4000],
      ['RFC 850', 'Sunday, 06-Nov-94 08:49:37 GMT', 0], // valid, long past -> retry now
      ['asctime', 'Sun Nov  6 08:49:37 1994', 0], // valid, long past -> retry now
    ]

    for (const [label, header, expected] of cases) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(429, { 'retry-after': header }) : ok()
        },
        { start: base, now: () => base },
      )
      assert.equal(slept.length, 1, label)
      assert.equal(slept[0], expected, `${label}: ${header}`)
    }
  })

  // -------------------------------------------------------------------------
  // L-1: a date can be perfectly shaped and still not exist.
  //
  // Date.parse does not reject an impossible day, it rolls it over: '31 Feb
  // 2026' becomes 3 March, '31 Apr' becomes 1 May, '29 Feb 2025' becomes
  // 1 March. Each then looks like a valid past date and collapses the delay to
  // zero - the retry-without-jitter this parser exists to prevent.
  // -------------------------------------------------------------------------

  /**
   * A realistic "now" for date comparisons.
   *
   * callWithSeam otherwise starts its fake clock near the epoch, which would
   * make a 1994 header read as a date decades in the FUTURE and be refused for
   * exceeding the budget - a result that says nothing about calendar validity.
   */
  const CALENDAR_NOW = Date.parse('2026-12-15T12:00:00.000Z')

  /** Drive one Retry-After header and report the backoff it produced. */
  async function backoffFor(header, seam = {}) {
    let n = 0
    const { slept } = await callWithSeam(
      () => {
        n += 1
        return n === 1 ? status(429, { 'retry-after': header }) : ok()
      },
      { random: () => 0.6, start: CALENDAR_NOW, ...seam }, // jitter = 150 ms
    )
    return slept
  }

  const JITTER = 150

  it('L-1: impossible calendar days are rejected in IMF-fixdate form', async () => {
    for (const header of [
      'Sun, 31 Feb 2026 10:00:00 GMT',
      'Sun, 30 Feb 2026 10:00:00 GMT',
      'Sun, 31 Apr 2026 10:00:00 GMT',
      'Sun, 31 Jun 2026 10:00:00 GMT',
      'Sun, 31 Sep 2026 10:00:00 GMT',
      'Sun, 31 Nov 2026 10:00:00 GMT',
    ]) {
      const slept = await backoffFor(header)
      assert.deepEqual(slept, [JITTER], `${header} must fall back to jitter`)
      assert.notEqual(slept[0], 0, 'an impossible date must never yield a zero-delay retry')
    }
  })

  it('L-1: impossible calendar days are rejected in RFC 850 and asctime forms too', async () => {
    for (const header of [
      'Sunday, 31-Feb-26 08:49:37 GMT',
      'Sunday, 31-Apr-26 08:49:37 GMT',
      'Sunday, 29-Feb-25 08:49:37 GMT',
      'Sun Feb 31 08:49:37 2026',
      'Sun Apr 31 08:49:37 2026',
      'Sun Feb 29 08:49:37 2025',
    ]) {
      const slept = await backoffFor(header)
      assert.deepEqual(slept, [JITTER], `${header} must fall back to jitter`)
    }
  })

  it('L-1: leap years are decided by the real calendar, in every format', async () => {
    // 2024 and 2000 are leap years; 2025 is not, and nor is 1900 (century
    // rule). All four dates are in the past, so an ACCEPTED one produces a
    // zero delay and a REJECTED one produces jitter - the two are therefore
    // trivially distinguishable.
    const accepted = [
      'Thu, 29 Feb 2024 10:00:00 GMT',
      'Tue, 29 Feb 2000 10:00:00 GMT',
      'Thursday, 29-Feb-24 08:49:37 GMT',
      'Thu Feb 29 08:49:37 2024',
    ]
    for (const header of accepted) {
      const slept = await backoffFor(header)
      assert.deepEqual(slept, [0], `${header} is a real date and must be honoured`)
    }

    const rejected = [
      'Sun, 29 Feb 2025 10:00:00 GMT',
      'Thu, 29 Feb 1900 10:00:00 GMT',
      'Sun, 29 Feb 2023 10:00:00 GMT',
    ]
    for (const header of rejected) {
      const slept = await backoffFor(header)
      assert.deepEqual(slept, [JITTER], `${header} is not a real date and must use jitter`)
    }
  })

  // -------------------------------------------------------------------------
  // M-1: all three formats must denote the SAME UTC instant.
  //
  // RFC 9110 requires an HTTP-date to represent UTC. asctime carries no zone
  // token and Date.parse read it as LOCAL time, so the identical header
  // resolved to 08:49:37Z under TZ=UTC, 03:19:37Z under Asia/Kolkata and
  // 16:49:37Z under America/Los_Angeles - a retry delay that depended on where
  // the server happened to be running.
  //
  // The instant is asserted rather than merely "a delay": the clock is pinned
  // a known 5 s before the instant the three headers denote, so the observed
  // backoff IS the instant, and any timezone drift changes it.
  // -------------------------------------------------------------------------
  it('M-1: IMF-fixdate, RFC 850 and asctime denote one identical UTC instant', async () => {
    const INSTANT = Date.parse('1994-11-06T08:49:37.000Z')
    const FIVE_SECONDS_EARLIER = INSTANT - 5000

    const equivalent = [
      ['IMF-fixdate', 'Sun, 06 Nov 1994 08:49:37 GMT'],
      ['RFC 850', 'Sunday, 06-Nov-94 08:49:37 GMT'],
      ['asctime', 'Sun Nov  6 08:49:37 1994'],
    ]

    for (const [label, header] of equivalent) {
      const slept = await backoffFor(header, {
        start: FIVE_SECONDS_EARLIER,
        now: () => FIVE_SECONDS_EARLIER,
      })
      assert.equal(slept.length, 1, `${label} must have been honoured`)
      assert.equal(slept[0], 5000, `${label} resolved to the wrong instant`)

      // Restated as the instant itself, which is the property under test.
      assert.equal(
        FIVE_SECONDS_EARLIER + slept[0],
        INSTANT,
        `${label} must denote 1994-11-06T08:49:37.000Z regardless of the host timezone`,
      )
    }
  })

  it('M-1: a near-midnight asctime date is validated in UTC, not local time', async () => {
    // The instant is built with Date.UTC, so the calendar round-trip must read
    // it back with the UTC getters. A fixture at 00:30 UTC is the one that
    // proves it: in a negative-offset zone the LOCAL day is the PREVIOUS one,
    // so a local read would see day 5 against a source day of 6 and wrongly
    // reject a perfectly valid date. Every other fixture in this file sits far
    // enough from midnight that local and UTC agree, which is exactly why this
    // case is needed.
    const INSTANT = Date.parse('1994-11-06T00:30:00.000Z')
    const slept = await backoffFor('Sun Nov  6 00:30:00 1994', {
      start: INSTANT - 4000,
      now: () => INSTANT - 4000,
    })
    assert.deepEqual(slept, [4000], 'a valid near-midnight asctime date must be honoured')
    assert.equal(INSTANT - 4000 + slept[0], INSTANT, 'and must denote the UTC instant exactly')
  })

  it('M-1: an impossible asctime TIME is still rejected after the Date.UTC switch', async () => {
    // Date.parse rejected '25:99:99' outright; Date.UTC rolls it forward
    // instead, so the range checks must do that work now.
    for (const header of [
      'Sun Nov  6 25:99:99 1994',
      'Sun Nov  6 24:00:00 1994',
      'Sun Nov  6 08:60:00 1994',
      'Sun Nov  6 08:49:61 1994',
    ]) {
      assert.deepEqual(await backoffFor(header), [JITTER], `${header} must fall back to jitter`)
    }
  })

  it('L-1: a genuinely valid past date still produces zero delay', async () => {
    // The behaviour the calendar check must NOT break: a real date that has
    // already passed means "you may retry now".
    for (const header of [
      'Sun, 06 Nov 1994 08:49:37 GMT',
      'Sunday, 06-Nov-94 08:49:37 GMT',
      'Sun Nov  6 08:49:37 1994',
    ]) {
      assert.deepEqual(await backoffFor(header), [0], `${header} is valid and past`)
    }
  })

  it('L-1: a wrong weekday token alone does not invalidate a real date', async () => {
    // RFC 9110 directs recipients to ignore the weekday. 6 November 1994 was a
    // Sunday; every one of these still names a real calendar date.
    for (const header of [
      'Mon, 06 Nov 1994 08:49:37 GMT',
      'Fri, 06 Nov 1994 08:49:37 GMT',
      'Monday, 06-Nov-94 08:49:37 GMT',
      'Mon Nov  6 08:49:37 1994',
    ]) {
      assert.deepEqual(
        await backoffFor(header),
        [0],
        `${header}: the weekday must be ignored, not used to reject the date`,
      )
    }
  })

  it('L-1: valid future dates are still honoured exactly', async () => {
    // Proves the calendar gate does not reject ordinary valid dates.
    const base = Date.parse('2026-12-15T12:00:00.000Z')
    const header = new Date(base + 6000).toUTCString()
    const slept = await backoffFor(header, { start: base, now: () => base })
    assert.deepEqual(slept, [6000], `${header} must be honoured to the millisecond`)
  })

  it('F-1: a date-shaped string with impossible values is still rejected', async () => {
    // Shape is checked here, values are left to Date.parse. This proves the
    // second gate is real and the regex is not the only thing standing up.
    for (const header of ['Xyz, 99 Qrs 2026 25:99:99 GMT', 'Abc, 32 Zzz 2026 10:00:00 GMT']) {
      let n = 0
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(429, { 'retry-after': header }) : ok()
        },
        { random: () => 0.6 },
      )
      assert.equal(slept[0], 150, `${header} must fall through to jitter`)
    }
  })

  it('falls back to jitter when the header is absent or unusable', async () => {
    for (const header of [undefined, '', '   ', 'soon', '-5', '1.5', 'NaN']) {
      let n = 0
      const headers = header === undefined ? {} : { 'retry-after': header }
      const { slept } = await callWithSeam(
        () => {
          n += 1
          return n === 1 ? status(429, headers) : ok()
        },
        { random: () => 0.4 },
      )
      assert.equal(slept.length, 1, `header ${JSON.stringify(header)}`)
      assert.equal(slept[0], 100, 'the normal jittered backoff is used instead')
    }
  })

  it('does not retry, and does not sleep, when Retry-After exceeds the budget', async () => {
    const mark = requests.length
    const slept = []
    let threw = false
    let error = null
    config.llm.apiKey = SYNTHETIC_KEY
    responder = () => status(429, { 'retry-after': '60' })
    const clock = { t: 1_000_000 }
    try {
      await triageWithLlm(
        { title: 't', description: 'd', location: 'l' },
        {
          sleep: async (ms) => {
            slept.push(ms)
            clock.t += ms
          },
          random: () => 0.5,
          now: () => clock.t,
        },
      )
    } catch (e) {
      threw = true
      error = e
    } finally {
      config.llm.apiKey = ''
      responder = null
    }

    assert.ok(threw)
    assert.equal(error.status, 429)
    assert.equal(since(mark).length, 1, '60 s does not fit in a 20 s budget, so no retry')
    // The decisive part: the budget must be checked BEFORE sleeping. Waiting
    // 60 s inside a citizen's HTTP request and only then abandoning the retry
    // would be far worse than not retrying at all.
    assert.deepEqual(slept, [], 'it must not sleep for a delay it cannot afford')
  })

  it('F-2: each attempt is given min(configured timeout, remaining budget)', async () => {
    // AbortSignal does not expose the deadline it was constructed with, so the
    // computed value is observed through a test-only seam. Without this, the
    // Math.min clamp could be deleted and every test would still pass.
    const seen = []
    config.llm.apiKey = SYNTHETIC_KEY
    let n = 0
    responder = () => {
      n += 1
      // 19 s is affordable inside the 20 s budget, so the retry proceeds with
      // only ~1 s of budget left - far less than the 15 s configured timeout.
      return n === 1 ? status(429, { 'retry-after': '19' }) : ok()
    }
    const clock = { t: 4_000_000 }
    try {
      await triageWithLlm(
        { title: 't', description: 'd', location: 'l' },
        {
          sleep: async (ms) => {
            clock.t += ms
          },
          random: () => 0.5,
          now: () => clock.t,
          onAttempt: (info) => seen.push(info),
        },
      )
    } finally {
      config.llm.apiKey = ''
      responder = null
    }

    assert.equal(seen.length, 2, 'both attempts must have been observed')

    // Attempt 1: the full budget is available, so the configured timeout wins.
    assert.equal(seen[0].remainingMs, 20_000)
    assert.equal(seen[0].timeoutMs, config.llm.timeoutMs, 'attempt 1 uses the configured timeout')

    // Attempt 2: only ~1 s of budget remains, so the budget wins.
    assert.equal(seen[1].remainingMs, 1_000, '19 s of the 20 s budget was spent sleeping')
    assert.equal(seen[1].timeoutMs, 1_000, 'attempt 2 must be clamped to the remaining budget')
    assert.ok(
      seen[1].timeoutMs < config.llm.timeoutMs,
      'the clamp must bind - otherwise this test proves nothing',
    )

    for (const info of seen) {
      assert.ok(
        info.timeoutMs <= info.remainingMs,
        `attempt ${info.attempt} was given ${info.timeoutMs} ms of a ${info.remainingMs} ms budget`,
      )
      assert.ok(info.timeoutMs > 0, 'an attempt must never be given a non-positive timeout')
    }
  })

  it('F-2: the seam is observation only and absent in production use', async () => {
    // The production call site is `triageWithLlm(input)` with no second
    // argument; the result must be identical whether or not a seam is passed.
    const plain = await call({}, ok)
    const seamed = await callWithSeam(ok)
    assert.deepEqual({ ...plain, telemetry: null }, { ...seamed.result, telemetry: null })
  })

  it('never sleeps longer than the budget remaining', async () => {
    // Every affordable Retry-After must still leave the deadline intact.
    for (const seconds of ['1', '5', '19']) {
      let n = 0
      const { slept } = await callWithSeam(() => {
        n += 1
        return n === 1 ? status(429, { 'retry-after': seconds }) : ok()
      })
      const total = slept.reduce((sum, ms) => sum + ms, 0)
      assert.ok(total < 20_000, `${seconds}s backoff must stay inside the 20 s budget`)
    }
  })

  it('a Retry-After the budget can afford is honoured', async () => {
    const mark = requests.length
    let n = 0
    const { slept } = await callWithSeam(() => {
      n += 1
      return n === 1 ? status(429, { 'retry-after': '5' }) : ok()
    })
    assert.deepEqual(slept, [5000])
    assert.equal(since(mark).length, 2)
  })

  it('reads the header from a real Headers object too', async () => {
    const mark = requests.length
    let n = 0
    const { slept } = await callWithSeam(() => {
      n += 1
      return n === 1 ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '3' }) } : ok()
    })
    assert.deepEqual(slept, [3000])
    assert.equal(since(mark).length, 2)
  })
})

// ===========================================================================
// Phase 3F Step 2E — bounded concurrency.
//
// DETERMINISTIC, NOT TIMED. The responder hands back a promise this file
// resolves by hand, so a call can be parked in flight for as long as a test
// needs without any waiting. Concurrency is therefore exercised exactly, and
// nothing here depends on how fast the machine is.
//
// The limiter counts slots in module state, so every test releases what it
// parks - a leaked slot would shrink capacity for later tests in this file.
// ===========================================================================

/** A promise plus the handles to settle it later. */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Start a call without awaiting it, so it can be parked mid-flight. */
function startCall(responderFn) {
  config.llm.apiKey = SYNTHETIC_KEY
  responder = responderFn
  return triageWithLlm({ title: 't', description: 'd', location: 'l' })
}

/**
 * A call that is expected to be DECLINED by the limiter.
 *
 * The responder throws, so the test fails fast and loudly if the call ever
 * reaches the provider. An earlier version parked such a call on the same
 * gate as the in-flight ones, which deadlocked the whole file when the
 * limiter was removed - a broken limiter should fail a test, not hang CI.
 */
function callExpectingNoFetch() {
  config.llm.apiKey = SYNTHETIC_KEY
  responder = () => {
    throw new Error('a declined call must never reach the provider')
  }
  return triageWithLlm({ title: 't', description: 'd', location: 'l' })
}

describe('llm concurrency: the ceiling', () => {
  it('runs up to the configured limit concurrently', async () => {
    const limit = config.llm.maxConcurrent
    assert.equal(limit, 4, 'the default ceiling is 4')

    const mark = requests.length
    const gate = deferred()
    const inFlight = []
    try {
      for (let i = 0; i < limit; i += 1) {
        inFlight.push(startCall(async () => gate.promise))
      }
      // Let each call reach its fetch.
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(since(mark).length, limit, 'every slot up to the limit issued a request')

      gate.resolve(ok())
      await Promise.all(inFlight)
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(inFlight)
      config.llm.apiKey = ''
      responder = null
    }
  })

  it('at capacity the next call makes NO request and falls back to rules', async () => {
    const limit = config.llm.maxConcurrent
    const gate = deferred()
    const parked = []
    try {
      for (let i = 0; i < limit; i += 1) parked.push(startCall(async () => gate.promise))
      await Promise.resolve()
      await Promise.resolve()

      const mark = requests.length
      const overflow = await callExpectingNoFetch()

      assert.equal(overflow, null, 'the caller is told to use the rule engine')
      assert.equal(since(mark).length, 0, 'a declined call must not reach the provider at all')
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(parked)
      config.llm.apiKey = ''
      responder = null
    }
  })

  it('never exceeds the limit however many callers arrive at once', async () => {
    const limit = config.llm.maxConcurrent
    const mark = requests.length
    const gate = deferred()
    const callers = []
    try {
      // Three times the ceiling, all started before any of them can finish.
      for (let i = 0; i < limit * 3; i += 1) callers.push(startCall(async () => gate.promise))
      await Promise.resolve()
      await Promise.resolve()

      assert.equal(
        since(mark).length,
        limit,
        `expected at most ${limit} concurrent requests, saw ${since(mark).length}`,
      )

      gate.resolve(ok())
      const results = await Promise.all(callers)
      const served = results.filter((r) => r !== null).length
      assert.equal(served, limit, 'exactly the ceiling was served by the model')
      assert.equal(results.length - served, limit * 2, 'the rest fell back to rules')
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(callers)
      config.llm.apiKey = ''
      responder = null
    }
  })

  it('capacity is available again once a call completes', async () => {
    const limit = config.llm.maxConcurrent
    const gate = deferred()
    const parked = []
    try {
      for (let i = 0; i < limit; i += 1) parked.push(startCall(async () => gate.promise))
      await Promise.resolve()
      await Promise.resolve()

      // Full: declined.
      assert.equal(await callExpectingNoFetch(), null)

      // Drain, then the very next caller is served again.
      gate.resolve(ok())
      await Promise.all(parked)

      const mark = requests.length
      const after = await startCall(ok)
      assert.ok(after, 'a slot freed, so the model is used again')
      assert.equal(after.source, 'llm')
      assert.equal(since(mark).length, 1)
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(parked)
      config.llm.apiKey = ''
      responder = null
    }
  })
})

describe('llm concurrency: the slot is always released', () => {
  /** Fill, drain, and prove the ceiling is intact afterwards. */
  async function assertCapacityIntact(label) {
    const limit = config.llm.maxConcurrent
    const mark = requests.length
    const gate = deferred()
    const parked = []
    try {
      for (let i = 0; i < limit; i += 1) parked.push(startCall(async () => gate.promise))
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(since(mark).length, limit, `${label}: a slot leaked - capacity has shrunk`)
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(parked)
      config.llm.apiKey = ''
      responder = null
    }
  }

  it('after a successful call', async () => {
    await callWithSeam(ok)
    await assertCapacityIntact('success')
  })

  it('after an exhausted retry', async () => {
    await failingCall(() => status(503))
    await assertCapacityIntact('retry exhaustion')
  })

  it('after a non-retryable status', async () => {
    await failingCall(() => status(401))
    await assertCapacityIntact('auth failure')
  })

  it('after a transport failure and after a timeout', async () => {
    await failingCall(networkError)
    await assertCapacityIntact('transport failure')
    await failingCall(timeoutError)
    await assertCapacityIntact('timeout')
  })

  it('after a malformed body and an unusable response', async () => {
    await failingCall(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json')
      },
    }))
    await assertCapacityIntact('parse failure')

    await failingCall(() => ({ ok: true, status: 200, json: async () => ({ choices: [] }) }))
    await assertCapacityIntact('unusable response')
  })

  it('after a throw from inside the seam, mid-flight', async () => {
    // The seam runs inside the try that holds the slot, so this is the
    // nastiest exit available from outside the module.
    config.llm.apiKey = SYNTHETIC_KEY
    responder = ok
    try {
      await triageWithLlm(
        { title: 't', description: 'd', location: 'l' },
        {
          onAttempt: () => {
            throw new Error('seam exploded mid-flight')
          },
        },
      )
    } catch {
      // expected
    } finally {
      config.llm.apiKey = ''
      responder = null
    }
    await assertCapacityIntact('seam throw')
  })

  it('a declined call does not consume a slot', async () => {
    const limit = config.llm.maxConcurrent
    const gate = deferred()
    const parked = []
    try {
      for (let i = 0; i < limit; i += 1) parked.push(startCall(async () => gate.promise))
      await Promise.resolve()
      await Promise.resolve()
      // Ten refusals must not take, or leak, anything.
      for (let i = 0; i < 10; i += 1) {
        assert.equal(await callExpectingNoFetch(), null)
      }
    } finally {
      gate.resolve(ok())
      await Promise.allSettled(parked)
      config.llm.apiKey = ''
      responder = null
    }
    await assertCapacityIntact('after refusals')
  })
})

describe('llm concurrency: the slot spans the whole retry lifecycle', () => {
  it('one slot covers both attempts and the backoff between them', async () => {
    const limit = config.llm.maxConcurrent
    const mark = requests.length

    // ONE responder for the whole test. An earlier version gave each caller
    // its own, but `responder` is a single shared slot in this file, so the
    // parallel callers overwrote the retrying call's stub and its second
    // attempt was served by the wrong one.
    const gate = deferred()
    const released = deferred()
    let served = 0
    config.llm.apiKey = SYNTHETIC_KEY
    responder = () => {
      served += 1
      // Only the very first request fails, which is the retrying call's first
      // attempt; everything after it parks on the gate.
      return served === 1 ? status(503) : gate.promise
    }

    const retrying = triageWithLlm(
      { title: 't', description: 'd', location: 'l' },
      {
        // The backoff parks here until the test releases it, so the retry is
        // demonstrably still in flight while the assertions below run.
        sleep: async () => released.promise,
        random: () => 0.5,
      },
    )

    const others = []
    try {
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(served, 1, 'the first attempt happened and the backoff is in progress')

      // While that call sits in its backoff it still holds its slot, so only
      // `limit - 1` further callers can be served.
      for (let i = 0; i < limit; i += 1) {
        others.push(triageWithLlm({ title: 't', description: 'd', location: 'l' }))
      }
      await Promise.resolve()
      await Promise.resolve()

      const concurrent = since(mark).length - 1 // minus the retrying call's first attempt
      assert.equal(
        concurrent,
        limit - 1,
        'the retrying call holds its slot across the sleep, so one fewer caller is served',
      )
    } finally {
      released.resolve()
      gate.resolve(ok())
      await Promise.allSettled([retrying, ...others])
      config.llm.apiKey = ''
      responder = null
    }

    assert.equal(
      since(mark).length,
      limit + 1,
      'the parked call went on to make its second attempt after the backoff',
    )
  })
})

describe('llm retry: the error that finally escapes', () => {
  it('is the original object, with name, message and status intact', async () => {
    const { threw, error } = await failingCall(() => status(503))
    assert.ok(threw)
    assert.equal(error.name, 'Error')
    assert.match(error.message, /status 503/)
    assert.equal(error.status, 503)
    assert.ok(!(error instanceof RangeError), 'never re-wrapped in a new class')
  })

  it('stays classifiable by classifyError, and carries total latency', async () => {
    const { classifyError } = await import('../src/observability/redact.js')

    const http = await failingCall(() => status(503))
    assert.equal(classifyError(http.error), 'HTTP_ERROR')
    assert.equal(typeof http.error.latencyMs, 'number')

    const auth = await failingCall(() => status(401))
    assert.equal(classifyError(auth.error), 'AUTH', 'an auth failure must still read as AUTH')

    const net = await failingCall(networkError)
    assert.equal(classifyError(net.error), 'NETWORK')
    assert.ok(net.error instanceof TypeError, 'the transport error object is preserved')
  })

  it('records the attempt count without changing the error’s visible shape', async () => {
    const { error } = await failingCall(() => status(503))
    assert.equal(error.attempts, 2, 'two attempts were made')
    assert.ok(
      !Object.keys(error).includes('attempts'),
      'attempts must be non-enumerable so it cannot leak into a log or a trace',
    )
    assert.ok(!JSON.stringify(error).includes('attempts'))
  })

  it('LLM_TIMEOUT_MS: default, valid and unusable values', () => {
    // config.js is read once per process, so each value is checked in its own
    // child process - the pattern already used by langfuseTimeoutConfig and
    // sweepSchedulerSafety. No value is ever printed.
    const read = (value) => {
      const result = spawnIsolatedNode({
        label: 'llmtimeout',
        script:
          "const { config } = await import('./src/config.js');" +
          'process.stdout.write(String(config.llm.timeoutMs))',
        unsetEnv: ['LLM_TIMEOUT_MS'],
        env: { LLM_TIMEOUT_MS: value },
      })
      assert.equal(result.status, 0, `config.js exited ${result.status}: ${result.stderr}`)
      return { ms: Number(result.stdout), stderr: String(result.stderr ?? '') }
    }

    assert.equal(read(undefined).ms, 15_000, 'the documented default')
    assert.ok(!read(undefined).stderr.includes('LLM_TIMEOUT_MS'), 'absent is normal, not a fault')

    for (const good of ['1000', '15000', '30000']) {
      const { ms, stderr } = read(good)
      assert.equal(ms, Number(good), good)
      assert.ok(!stderr.includes('LLM_TIMEOUT_MS'), 'a valid value must not warn')
    }

    for (const bad of ['banana', '0', '-1', 'Infinity', '']) {
      const { ms, stderr } = read(bad)
      assert.equal(ms, 15_000, `${bad} must fall back`)
      if (bad !== '') {
        assert.ok(stderr.includes('LLM_TIMEOUT_MS'), `${bad} must warn by name`)
        assert.ok(!stderr.includes(bad) || bad.length < 3, 'the value itself must not be echoed')
      }
    }

    const secretish = read('super-secret-looking-value')
    assert.equal(secretish.ms, 15_000)
    assert.ok(!secretish.stderr.includes('super-secret-looking-value'), 'never echo the value')
  })

  it('LLM_MAX_CONCURRENT: default, valid and unusable values', () => {
    const read = (value) => {
      const result = spawnIsolatedNode({
        label: 'llmconcurrent',
        script:
          "const { config } = await import('./src/config.js');" +
          'process.stdout.write(String(config.llm.maxConcurrent))',
        unsetEnv: ['LLM_MAX_CONCURRENT'],
        env: { LLM_MAX_CONCURRENT: value },
      })
      assert.equal(result.status, 0, `config.js exited ${result.status}: ${result.stderr}`)
      return { value: Number(result.stdout), stderr: String(result.stderr ?? '') }
    }

    assert.equal(read(undefined).value, 4, 'the documented default')
    assert.ok(!read(undefined).stderr.includes('LLM_MAX_CONCURRENT'), 'absent is not a fault')

    for (const good of ['1', '2', '8', '64']) {
      const { value, stderr } = read(good)
      assert.equal(value, Number(good), good)
      assert.ok(!stderr.includes('LLM_MAX_CONCURRENT'), 'a valid value must not warn')
    }

    // A count must be a WHOLE number: 2.5 slots is not a thing, and flooring
    // it would honour a value the operator never wrote.
    for (const bad of ['0', '-1', '2.5', '0.5', 'banana', 'Infinity', 'NaN', '1e3.5']) {
      const { value, stderr } = read(bad)
      assert.equal(value, 4, `${bad} must fall back to the default`)
      assert.ok(stderr.includes('LLM_MAX_CONCURRENT'), `${bad} must warn by name`)
      assert.ok(stderr.includes('positive whole number'), bad)
    }

    const secretish = read('super-secret-looking-value')
    assert.equal(secretish.value, 4)
    assert.ok(!secretish.stderr.includes('super-secret-looking-value'), 'never echo the value')
  })

  it('leaks no provider body, header or credential', async () => {
    const { error } = await failingCall(() => ({
      ok: false,
      status: 500,
      headers: { 'x-trace': 'provider-internal' },
      json: async () => ({ secret: 'provider-internal-detail' }),
    }))
    const serialised = `${error.message} ${JSON.stringify(Object.getOwnPropertyNames(error))}`
    assert.ok(!serialised.includes('provider-internal'))
    assert.ok(!serialised.includes(SYNTHETIC_KEY), 'the key must never reach an error')
  })
})
