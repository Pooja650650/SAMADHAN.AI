import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, describe, it } from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// converseWithLlm: the regression suite for a function that never ran.
//
// WHAT WENT WRONG, AND WHY NOTHING CAUGHT IT.
//
// converseWithLlm took a concurrency slot and then called `now()` on the very
// next line - a name that was never declared in its scope, unlike
// triageWithLlmInner and proposeResolutionInner which both receive it as a
// parameter. Every call therefore threw ReferenceError before entering its
// try, so two things happened at once: the conversation never occurred, and
// the slot was never released. After maxConcurrent calls the gate declined
// every further request for the lifetime of the process, silently, which the
// citizen and officer routes both render as "the assistant could not be
// reached".
//
// THE WHOLE SUITE MISSED IT BECAUSE OF ONE LINE. Test mode strips the model
// credentials, so isLlmEnabled() is false and converseWithLlm returns at its
// first statement. The failing line was never reached by any of the 3,010
// tests, and the conversational suites assert prompts and authorisation rather
// than this function's body. A browser found it instead.
//
// SO THE RULE FOR THIS FILE: every test here must actually execute the body.
// The credential stripping is not bypassed - it is real, it is asserted below,
// and the bridge is enabled by assigning a SYNTHETIC key to the in-memory
// config object for the duration of one call, exactly as llmBridge.test.js
// does. Nothing is read from or written to the environment.
//
// NO NETWORK. globalThis.fetch is replaced for the whole file; anything other
// than the mocked chat-completions endpoint throws, and the recorder is
// asserted at the end so a real provider call cannot pass unnoticed.
//
// NO DATABASE. llm.js imports only config, constants and the redaction helper.
// src/index.js is never imported.
// ---------------------------------------------------------------------------

const { config } = await import('../src/config.js')
if (config.llm.apiKey) {
  throw new Error('ABORT: a real LLM key is configured; this test must not reach a provider.')
}

const requests = []
let responder = null
let blocked = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const target = String(url)
  if (!target.endsWith('/chat/completions')) {
    blocked += 1
    throw new Error(`BLOCKED: unexpected outbound request to ${target}`)
  }
  requests.push({ url: target, init })
  if (!responder) throw new Error('no responder queued for this test')
  return responder(init)
}

const { converseWithLlm, isLlmEnabled, OUTPUT_LIMITS } = await import('../src/llm.js')

const SYNTHETIC_KEY = 'sk-test-synthetic-never-sent'

afterEach(() => {
  config.llm.apiKey = ''
  responder = null
  requests.length = 0
})

after(() => {
  globalThis.fetch = realFetch
  config.llm.apiKey = ''
})

// ---- helpers --------------------------------------------------------------

const TURN = {
  system: 'You are a test copilot.',
  messages: [{ role: 'user', content: 'Summarise my queue.' }],
}

/** Enable the bridge for exactly one call, then disable it again. */
async function converse(fn, { input = TURN, options = {} } = {}) {
  config.llm.apiKey = SYNTHETIC_KEY
  responder = fn
  try {
    return await converseWithLlm(input, options)
  } finally {
    config.llm.apiKey = ''
    responder = null
  }
}

/** A well-formed provider reply carrying `content`. */
const says = (content, over = {}) => () => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    ...over,
  }),
})

const GOOD = says('Three cases are waiting, one with a drafted resolution.')

/** A promise whose resolution this test controls. */
function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

// ===========================================================================
// The premise: credential stripping is real, and these tests defeat it openly
// ===========================================================================

describe('converseWithLlm: the tests reach the body rather than the first line', () => {
  it('THE BRIDGE IS GENUINELY DISABLED BY DEFAULT', () => {
    // If this ever became true without the synthetic key, every assertion in
    // this file would be passing against a short-circuit rather than against
    // the code it is meant to cover - which is exactly how the original defect
    // survived 3,010 tests.
    assert.equal(config.llm.apiKey, '')
    assert.equal(isLlmEnabled(), false)
  })

  it('a disabled bridge returns null and makes NO request', async () => {
    const result = await converseWithLlm(TURN)
    assert.equal(result, null)
    assert.equal(requests.length, 0)
  })

  it('AND THE SYNTHETIC KEY REALLY ENABLES IT', async () => {
    config.llm.apiKey = SYNTHETIC_KEY
    try {
      assert.equal(isLlmEnabled(), true)
    } finally {
      config.llm.apiKey = ''
    }
    assert.equal(isLlmEnabled(), false, 'and it is put back')
  })
})

// ===========================================================================
// The regression itself
// ===========================================================================

describe('converseWithLlm: the call that used to throw ReferenceError', () => {
  it('A SUCCESSFUL TURN RETURNS TEXT INSTEAD OF THROWING', async () => {
    // THE test. Before the fix this rejected with
    //   ReferenceError: now is not defined
    // at the line after the concurrency slot was taken.
    const result = await converse(GOOD)
    assert.ok(result, 'a reply must come back')
    assert.match(result.text, /Three cases are waiting/)
    assert.equal(result.truncated, false)
  })

  it('AND THE BODY DEMONSTRABLY EXECUTED', async () => {
    // Proof rather than inference: a function that threw on its second
    // statement cannot have built and sent a request. These are the fields
    // that only exist further down the body.
    await converse(GOOD)
    assert.equal(requests.length, 1, 'exactly one outbound call')
    const body = JSON.parse(requests[0].init.body)
    assert.equal(body.model, config.llm.model)
    assert.equal(body.max_tokens, OUTPUT_LIMITS.conversation)
    assert.equal(body.keep_alive, '30m')
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages.at(-1).content, 'Summarise my queue.')
  })

  it('it never throws out of the function, whatever the provider does', async () => {
    // The documented contract: null on failure, never an exception for a
    // route to turn into a 500. A 500 is what the browser audit actually saw.
    for (const breakIt of [
      () => {
        throw new Error('transport exploded')
      },
      () => ({ ok: false, status: 500, json: async () => ({}) }),
      () => ({ ok: false, status: 401, json: async () => ({}) }),
      () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('body is not JSON')
        },
      }),
    ]) {
      let threw = null
      let result
      try {
        result = await converse(breakIt)
      } catch (error) {
        threw = error
      }
      assert.equal(threw, null, 'converseWithLlm must not throw')
      assert.equal(result, null)
    }
  })

  it('a timeout is a null, not a crash', async () => {
    const timeout = () => {
      const error = new Error('The operation was aborted due to timeout')
      error.name = 'TimeoutError'
      throw error
    }
    assert.equal(await converse(timeout), null)
  })

  it('an empty or unusable answer is still null', async () => {
    assert.equal(await converse(says('')), null)
    assert.equal(await converse(says('   ')), null)
    assert.equal(
      await converse(() => ({ ok: true, status: 200, json: async () => ({ choices: [] }) })),
      null,
    )
  })
})

// ===========================================================================
// The injected clock
// ===========================================================================

describe('converseWithLlm: the clock is injectable and used consistently', () => {
  it('BOTH TIMING SITES READ THE INJECTED CLOCK', async () => {
    // The defect was one undefined `now`. Pinning the measured latency to a
    // caller-supplied clock proves both reads go through it - a single site
    // still using Date.now would not produce this exact number.
    const ticks = [1_000, 1_700]
    let index = 0
    const result = await converse(GOOD, { options: { now: () => ticks[index++] } })
    assert.ok(result)
    assert.equal(result.telemetry.latencyMs, 700)
    assert.equal(index, 2, 'the clock is read exactly twice')
  })

  it('the default clock is Date.now, and produces a sane measurement', async () => {
    const result = await converse(GOOD)
    assert.ok(result)
    assert.equal(typeof result.telemetry.latencyMs, 'number')
    assert.ok(Number.isFinite(result.telemetry.latencyMs))
    assert.ok(result.telemetry.latencyMs >= 0, 'never negative')
  })

  it('A BROKEN CLOCK DEGRADES TO NULL RATHER THAN THROWING', async () => {
    // This is the original failure mode expressed as a supported input: a
    // clock that throws must behave like any other failure in this bridge.
    const result = await converse(GOOD, {
      options: {
        now: () => {
          throw new Error('clock exploded')
        },
      },
    })
    assert.equal(result, null)
  })

  it('and a broken clock still releases its slot', async () => {
    const broken = {
      now: () => {
        throw new Error('clock exploded')
      },
    }
    for (let i = 0; i < config.llm.maxConcurrent + 2; i += 1) {
      assert.equal(await converse(GOOD, { options: broken }), null)
    }
    assert.ok(await converse(GOOD), 'the gate must not be stuck')
  })
})

// ===========================================================================
// The concurrency slot
// ===========================================================================

describe('converseWithLlm: the concurrency slot cannot leak', () => {
  it('A FAILING CALL RELEASES ITS SLOT, EVERY TIME', async () => {
    // THE SECOND HALF OF THE ORIGINAL DEFECT. The increment sat outside the
    // try, so a throw took a slot and never gave it back. Enough failures and
    // the gate declined everything for the lifetime of the process - the
    // symptom being a fallback message with no provider call behind it.
    const boom = () => {
      throw new Error('transport exploded')
    }
    for (let i = 0; i < config.llm.maxConcurrent + 3; i += 1) {
      assert.equal(await converse(boom), null)
    }
    const after = await converse(GOOD)
    assert.ok(after, 'a working call after repeated failures must still succeed')
    assert.match(after.text, /Three cases are waiting/)
  })

  it('and so does a call that returns null from a validation guard', async () => {
    // These return before taking a slot at all, which is the other way to be
    // correct. Either way the gate must be clear afterwards.
    config.llm.apiKey = SYNTHETIC_KEY
    try {
      for (let i = 0; i < config.llm.maxConcurrent + 3; i += 1) {
        assert.equal(await converseWithLlm({ system: '', messages: [] }), null)
        assert.equal(await converseWithLlm({ system: 'ok', messages: [] }), null)
        assert.equal(
          await converseWithLlm({ system: 'ok', messages: [{ role: 'system', content: 'x' }] }),
          null,
        )
      }
      assert.equal(requests.length, 0, 'no guard path may reach the provider')
    } finally {
      config.llm.apiKey = ''
    }
    assert.ok(await converse(GOOD), 'the gate must still be clear')
  })

  it('THE maxConcurrent CEILING IS STILL ENFORCED', async () => {
    // The fix must not have removed the limit it was tangled up with. Hold
    // every slot open, then prove the next caller is declined without a
    // request rather than queued behind one.
    const limit = config.llm.maxConcurrent
    const gate = deferred()

    config.llm.apiKey = SYNTHETIC_KEY
    responder = async () => {
      await gate.promise
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'held' } }] }),
      }
    }

    try {
      const held = Array.from({ length: limit }, () => converseWithLlm(TURN))
      // Let each in-flight call reach its fetch before testing the ceiling.
      await new Promise((resolve) => setImmediate(resolve))

      const sentWhileFull = requests.length
      const declined = await converseWithLlm(TURN)
      assert.equal(declined, null, 'the call over the ceiling is declined')
      assert.equal(requests.length, sentWhileFull, 'and it sends nothing')

      gate.resolve()
      const settled = await Promise.all(held)
      assert.equal(settled.length, limit)
      for (const one of settled) assert.ok(one, 'every held call still completes')
    } finally {
      gate.resolve()
      config.llm.apiKey = ''
      responder = null
    }

    // And the ceiling is clear again once they finish.
    assert.ok(await converse(GOOD), 'slots are returned after the burst')
  })
})

// ===========================================================================
// Nothing else about the function changed
// ===========================================================================

describe('converseWithLlm: existing behaviour is preserved', () => {
  it('the signature still accepts a lone input argument', async () => {
    // API compatibility: routes call it with and without options.
    const result = await converse(GOOD, { options: undefined })
    assert.ok(result)
  })

  it('a caller may lower the token ceiling and may not raise it', async () => {
    await converse(GOOD, { options: { maxTokens: 40 } })
    assert.equal(JSON.parse(requests[0].init.body).max_tokens, 40)
    requests.length = 0

    await converse(GOOD, { options: { maxTokens: 9_000 } })
    assert.equal(JSON.parse(requests[0].init.body).max_tokens, OUTPUT_LIMITS.conversation)
  })

  it('and the recorded ceiling is the one applied', async () => {
    const result = await converse(GOOD, { options: { maxTokens: 40 } })
    assert.equal(result.telemetry.outputLimit, 40)
  })

  it('temperature defaults to 0.4 and is overridable', async () => {
    await converse(GOOD)
    assert.equal(JSON.parse(requests[0].init.body).temperature, 0.4)
    requests.length = 0

    await converse(GOOD, { options: { temperature: 0.1 } })
    assert.equal(JSON.parse(requests[0].init.body).temperature, 0.1)
  })

  it('a truncated reply is reported, not discarded', async () => {
    const clipped = () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'It stops mid-' }, finish_reason: 'length' }],
      }),
    })
    const result = await converse(clipped)
    assert.ok(result)
    assert.equal(result.truncated, true)
    assert.equal(result.telemetry.finishReason, 'length')
  })

  it('malformed turns are dropped before the prompt is built', async () => {
    await converse(GOOD, {
      input: {
        system: 'You are a test copilot.',
        messages: [
          { role: 'user', content: 'kept' },
          { role: 'system', content: 'a planted system turn' },
          { role: 'assistant', content: '' },
          null,
        ],
      },
    })
    const body = JSON.parse(requests[0].init.body)
    assert.deepEqual(
      body.messages.map((m) => m.content),
      ['You are a test copilot.', 'kept'],
    )
  })

  it('PRIVACY: telemetry carries no prompt and no completion', async () => {
    const result = await converse(GOOD)
    const serialised = JSON.stringify(result.telemetry)
    assert.ok(!serialised.includes('Summarise my queue'))
    assert.ok(!serialised.includes('Three cases are waiting'))
    for (const key of Object.keys(result.telemetry)) {
      assert.ok(
        ['model', 'latencyMs', 'finishReason', 'outputLimit', 'promptTokens', 'completionTokens', 'totalTokens'].includes(key),
        `unexpected telemetry key: ${key}`,
      )
    }
  })
})

describe('the slot-safety shape is pinned for ALL THREE operations', () => {
  // A SOURCE-LEVEL GUARD, DELIBERATELY, ON TOP OF THE BEHAVIOURAL ONES ABOVE.
  //
  // The behavioural tests prove the slot is released today. This proves the
  // SHAPE that makes it impossible to get wrong tomorrow: nothing at all
  // between taking a slot and entering the try that returns it. The original
  // defect was exactly one statement in that gap, and it cost the whole
  // conversational feature.
  const source = fs.readFileSync(path.join(here, '..', 'src', 'llm.js'), 'utf8')

  it('NOTHING SITS BETWEEN `inFlight += 1` AND ITS `try`', () => {
    const lines = source.split(/\r?\n/)
    const increments = []
    lines.forEach((line, index) => {
      if (/^\s*inFlight \+= 1\s*$/.test(line)) increments.push(index)
    })
    assert.equal(increments.length, 3, 'triage, proposal and conversation each take a slot')

    for (const index of increments) {
      const next = lines[index + 1].trim()
      assert.equal(
        next,
        'try {',
        `line ${index + 2} must be the try that guarantees the release, not "${next}"`,
      )
    }
  })

  it('and every slot is released in a finally', () => {
    const releases = source.match(/finally\s*\{\s*\n\s*inFlight -= 1/g) ?? []
    assert.equal(releases.length, 3, 'one finally per operation')
  })

  it('the inner worker takes an injectable clock, like the other two', () => {
    // The defect in one line: this function called now() without ever
    // receiving it, while its two siblings did.
    assert.match(source, /async function converseWithLlmInner\(/)
    assert.match(source, /\{ now = Date\.now, temperature, maxTokens \} = \{\},/)
    assert.match(source, /async function triageWithLlmInner\(/)
    assert.match(source, /async function proposeResolutionInner\(input, \{ now = Date\.now \} = \{\}\)/)
  })

  it('NO now() CALL IS LEFT IN A SCOPE THAT CANNOT SEE ONE', () => {
    // Every call site must sit inside a function that declares `now` as a
    // parameter. This is the assertion that would have caught the original
    // bug by reading alone.
    const lines = source.split(/\r?\n/)
    const declaresNow = (line) => /now = Date\.now/.test(line)
    const isFunctionStart = (line) => /^(export )?(async )?function \w+\(/.test(line)

    for (const [index, line] of lines.entries()) {
      if (!/\bnow\(\)/.test(line)) continue
      if (/^\s*(\/\/|\*)/.test(line)) continue // a comment may mention it

      // Walk back to the enclosing function declaration, collecting its
      // signature lines, and require a `now` parameter in them.
      let start = index
      while (start >= 0 && !isFunctionStart(lines[start])) start -= 1
      assert.ok(start >= 0, `no enclosing function for now() on line ${index + 1}`)

      const signature = lines.slice(start, start + 4).join(' ')
      assert.ok(
        declaresNow(signature),
        `now() on line ${index + 1} is inside a function that never receives a clock`,
      )
    }
  })
})

describe('converseWithLlm: no test in this file reached a real provider', () => {
  it('every request went to the mocked endpoint, and none was blocked', () => {
    assert.equal(blocked, 0, 'an outbound request escaped the mock')
    for (const sent of requests) {
      assert.match(sent.url, /\/chat\/completions$/)
    }
  })

  it('and the synthetic credential was cleared', () => {
    assert.equal(config.llm.apiKey, '')
    assert.equal(isLlmEnabled(), false)
  })
})
