import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Output ceilings on every call this bridge makes.
//
// WHAT WENT WRONG WITHOUT THEM. All three operations were uncapped. Measured
// against the configured local model, one conversational turn ran past 280
// seconds and had still not stopped, while the same prompt with a ceiling
// answered in about three seconds. TOTAL_BUDGET_MS is 20 seconds, so the call
// was abandoned every time and the feature never worked at all. Prompt length
// was not the cause - that was measured separately and ruled out.
//
// WHAT THESE TESTS DO AND DO NOT PROVE. They prove each operation sends the
// ceiling it should, and that a reply stopped AT that ceiling is refused
// wherever accepting a fragment would be unsafe. They prove nothing about
// latency: a ceiling bounds the worst case, it does not make a model fast, and
// whether any given model answers inside the budget is a measurement rather
// than a consequence of a constant. The report that accompanies this change
// carries those measurements.
//
// Source assertions plus pure-function checks. Test mode strips the model
// credentials, so nothing here reaches a provider.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const llmPath = path.join(here, '..', 'src', 'llm.js')
const source = fs.readFileSync(llmPath, 'utf8')

const { OUTPUT_LIMITS } = await import('../src/llm.js')

/** The three request bodies, split so each can be asserted on its own. */
function requestBodies() {
  const parts = source.split('body: JSON.stringify({')
  // [0] is everything before the first body; the rest are one body each.
  return parts.slice(1).map((part) => part.slice(0, part.indexOf('}),')))
}

describe('output ceilings: every call sends one', () => {
  it('the limits are declared in one place and frozen', () => {
    assert.ok(Object.isFrozen(OUTPUT_LIMITS))
    assert.deepEqual(Object.keys(OUTPUT_LIMITS).sort(), ['conversation', 'proposal', 'triage'])
  })

  it('the benchmark targets are the configured values', () => {
    assert.equal(OUTPUT_LIMITS.conversation, 120)
    assert.equal(OUTPUT_LIMITS.proposal, 200)
    // Smaller than the proposal, sized from triage's own contract: six short
    // fields and a two-sentence summary.
    assert.equal(OUTPUT_LIMITS.triage, 160)
    assert.ok(OUTPUT_LIMITS.triage < OUTPUT_LIMITS.proposal)
  })

  it('NO REQUEST BODY IS LEFT UNCAPPED', () => {
    const bodies = requestBodies()
    assert.equal(bodies.length, 3, 'triage, proposal and conversation')
    for (const [index, body] of bodies.entries()) {
      assert.match(body, /max_tokens:/, `request body ${index} must carry a ceiling`)
    }
  })

  it('each operation sends its own ceiling, not a shared one', () => {
    const bodies = requestBodies()
    assert.match(bodies[0], /max_tokens: OUTPUT_LIMITS\.triage/)
    assert.match(bodies[1], /max_tokens: OUTPUT_LIMITS\.proposal/)
    // The conversation goes through a clamp rather than the raw constant, so
    // a caller can ask for LESS - see the test below for why that matters and
    // for the half that stops it asking for more.
    //
    // `maxTokens` rather than `options.maxTokens` since the body moved into
    // converseWithLlmInner, which destructures its options alongside the
    // injected clock. The clamp itself is unchanged; only where the name is
    // bound moved.
    assert.match(bodies[2], /max_tokens: conversationCeiling\(maxTokens\)/)
  })

  it('A CALLER MAY LOWER THE CONVERSATION CEILING AND MAY NOT RAISE IT', () => {
    // Lowering is the point: a turn whose entire job is to ask one question
    // does not need the room a free-form explanation needs, and on this
    // hardware every token is roughly a sixth of a second of someone's time.
    //
    // Raising must be impossible, because the ceiling is a decision about how
    // long a person waits and that decision belongs in llm.js where the
    // measurements are written down - not in whichever route was written last.
    const clamp = source.slice(source.indexOf('function conversationCeiling'))
    assert.match(clamp, /Math\.min\(requested, OUTPUT_LIMITS\.conversation\)/)
    // A missing, zero, negative or non-integer request falls back to the full
    // ceiling rather than to zero, which would silently produce empty replies.
    assert.match(clamp, /!Number\.isInteger\(requested\) \|\| requested <= 0/)
    assert.match(clamp, /return OUTPUT_LIMITS\.conversation/)
  })

  it('EVERY CALL ASKS THE PROVIDER TO KEEP THE MODEL LOADED', () => {
    // Measured: the provider unloads an idle model after five minutes by
    // default, and the reload cost 8.4 seconds before a single token of the
    // answer began - against a 20-second budget for the whole call. A demo
    // visiting each screen once paid that on almost every request.
    //
    // Sent as a request field, so it changes nothing about the host and needs
    // no configuration on it. A provider that does not recognise it ignores
    // it, which is the old behaviour exactly.
    for (const [index, body] of requestBodies().entries()) {
      assert.match(body, /keep_alive: KEEP_ALIVE/, `request body ${index} must keep the model warm`)
    }
    assert.match(source, /const KEEP_ALIVE = '30m'/)
  })

  it('and the recorded ceiling is the one that was APPLIED, not the constant', () => {
    // A turn that asked for 80 and hit it must not report a limit of 120. The
    // whole value of recording a ceiling beside a `length` finish is knowing
    // which ceiling was hit.
    const conversation = source.slice(source.indexOf('export async function converseWithLlm'))
    assert.match(conversation, /outputLimit: conversationCeiling\(maxTokens\)/)
  })

  it('the ceilings are named constants, never inline numbers', () => {
    // An inline 120 here and a 200 there is how two of them end up disagreeing
    // with the comment that explains them.
    for (const body of requestBodies()) {
      assert.ok(
        !/max_tokens:\s*\d/.test(body),
        'a literal would drift from OUTPUT_LIMITS',
      )
    }
  })
})

describe('output ceilings: truncation is detected, never inferred', () => {
  it('finish_reason is read from the provider', () => {
    assert.match(source, /function wasTruncated\(data\)/)
    assert.match(source, /data\?\.choices\?\.\[0\]\?\.finish_reason === 'length'/)
  })

  it('it is checked in all three operations', () => {
    // Call sites only - the function's own declaration is not one of them.
    const checks = source.match(/(?<!function )wasTruncated\(data\)/g) ?? []
    assert.equal(checks.length, 3, 'triage, proposal and conversation each check')
  })

  it('TRIAGE REFUSES A TRUNCATED REPLY BEFORE PARSING IT', () => {
    // Order matters. Parsing first risks accepting whatever survived the cut -
    // for this contract, a category with the confidence missing, which would
    // send an ordinary case to human review on the strength of a fragment.
    const triage = source.slice(source.indexOf('export async function triageWithLlm'))
    const truncationAt = triage.indexOf('wasTruncated(data)')
    const parseAt = triage.indexOf('extractJson(data')
    assert.ok(truncationAt > -1 && parseAt > -1)
    assert.ok(truncationAt < parseAt, 'the refusal must come before the parse')
  })

  it('and raises it like any other unusable answer, with the latency attached', () => {
    const triage = source.slice(source.indexOf('export async function triageWithLlm'))
    const block = triage.slice(triage.indexOf('wasTruncated(data)'), triage.indexOf('let parsed'))
    assert.match(block, /error\.truncated = true/)
    assert.match(block, /error\.outputLimit = OUTPUT_LIMITS\.triage/)
    assert.match(block, /throw annotateLatency\(error, latencyMs\)/)
  })

  it('THE PROPOSAL REFUSES A TRUNCATED DRAFT OUTRIGHT', () => {
    // The sharpest case: a proposal is text that may reach a citizen once an
    // officer approves it, and a reply stopping mid-sentence is exactly what a
    // tired reviewer waves through.
    const proposal = source.slice(source.indexOf('async function proposeResolutionInner'))
    const truncationAt = proposal.indexOf('if (wasTruncated(data)) return null')
    const parseAt = proposal.indexOf('extractJson(data')
    assert.ok(truncationAt > -1, 'the proposal must refuse a truncated draft')
    assert.ok(truncationAt < parseAt, 'before parsing it')
  })

  it('NEITHER STRUCTURED PATH CAN ACCEPT A FRAGMENT', () => {
    // Stated as one assertion because it is one property: no incomplete JSON
    // is ever a valid triage result or a valid proposal.
    const triage = source.slice(
      source.indexOf('export async function triageWithLlm'),
      source.indexOf('async function proposeResolutionInner'),
    )
    const proposal = source.slice(source.indexOf('async function proposeResolutionInner'))
    for (const [label, section] of [['triage', triage], ['proposal', proposal]]) {
      assert.match(section, /wasTruncated\(data\)/, `${label} must check`)
    }
  })

  it('CONVERSATION KEEPS THE TEXT BUT REPORTS THE TRUNCATION', () => {
    // Half an explanation is still an explanation; discarding it would leave a
    // long question unanswered. What is not acceptable is returning a sentence
    // that stops mid-word as though it were finished.
    const conversation = source.slice(source.indexOf('export async function converseWithLlm'))
    assert.match(conversation, /const truncated = wasTruncated\(data\)/)
    assert.match(conversation, /\n\s*truncated,/)
  })
})

describe('output ceilings: the limit failure is recorded, the content is not', () => {
  it('every telemetry block carries finishReason and the ceiling', () => {
    const blocks = source.split('telemetry: Object.freeze({').slice(1)
    assert.equal(blocks.length, 3)
    for (const [index, block] of blocks.entries()) {
      const body = block.slice(0, block.indexOf('}),'))
      assert.match(body, /finishReason:/, `telemetry ${index} must record how it stopped`)
      assert.match(body, /outputLimit:/, `telemetry ${index} must record the ceiling`)
      assert.match(body, /latencyMs/, `telemetry ${index} must record latency`)
    }
  })

  it('NO TELEMETRY FIELD CARRIES A PROMPT, A COMPLETION OR A COMPLAINT', () => {
    const blocks = source.split('telemetry: Object.freeze({').slice(1)
    for (const block of blocks) {
      const body = block.slice(0, block.indexOf('}),'))
      for (const forbidden of [
        'systemPrompt',
        'userPrompt',
        'content',
        'message.content',
        'input.title',
        'input.description',
        'input.location',
        'proposedText',
        'turn.text',
      ]) {
        assert.ok(!body.includes(forbidden), `telemetry must not carry ${forbidden}`)
      }
    }
  })

  it('the pipeline comment describes what telemetry now actually holds', () => {
    // These fields are spread straight into trace attributes, so the comment
    // that tells a reader what travels has to stay true.
    const pipeline = fs.readFileSync(path.join(here, '..', 'src', 'agents', 'pipeline.js'), 'utf8')
    assert.match(pipeline, /how the provider stopped and the\s*\n\s*\/\/ output ceiling it was given/)
    assert.match(pipeline, /No prompt, no completion/)
  })
})

describe('output ceilings: nothing else about the bridge changed', () => {
  it('the total budget is untouched', () => {
    assert.match(source, /const TOTAL_BUDGET_MS = 20_000/)
  })

  it('the concurrency gate still guards all three operations', () => {
    const gates = source.match(/inFlight >= config\.llm\.maxConcurrent/g) ?? []
    assert.equal(gates.length, 3)
  })

  it('the retry path and its single attempt helper are unchanged', () => {
    assert.match(source, /async function requestOnce\(url, init, timeoutMs\)/)
    assert.match(source, /AbortSignal\.timeout\(timeoutMs\)/)
    assert.match(source, /const RETRYABLE_STATUSES/)
  })

  it('response validation is preserved, not relaxed', () => {
    // The guards that were there before the ceilings went in.
    assert.match(source, /if \(!parsed\) return null/)
    assert.match(source, /if \(text === ''\) return null/)
    assert.match(source, /normaliseConfidence\(parsed\.confidence\)/)
    assert.match(source, /isKnownCategory\(parsed\.category\)/)
  })

  it('a truncated conversational turn is surfaced by both routes', () => {
    const officer = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'officerChat.js'), 'utf8')
    const citizen = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'chat.js'), 'utf8')
    assert.match(officer, /truncated: turn\.truncated === true/)
    // `asked` rather than `turn` on the citizen route: the model call moved
    // into the general-question branch, which runs BEFORE the draft merge.
    // Where it is called changed; that a clipped reply is reported did not.
    assert.match(citizen, /truncated: asked\.truncated === true/)
  })
})
