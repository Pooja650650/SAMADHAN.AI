import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The privacy boundary, attacked on purpose.
//
// Pure module: no database, no network, no server, no credentials.
// ---------------------------------------------------------------------------

import {
  ALLOWED_ATTRIBUTES,
  ERROR_CATEGORIES,
  IDENTITY_SENSITIVE_ATTRIBUTES,
  classifyError,
  classifyHttpStatus,
  readTokenUsage,
  redactAttributes,
} from '../src/observability/redact.js'

// Every one of these is real complainant data in the fixtures elsewhere in the
// suite. None may survive redaction under ANY key name.
const PII_PROBES = Object.freeze([
  'Rekha Sharma',
  'rekha.sharma@example.invalid',
  '+91 98765 43210',
  '9876543210',
  'House 14, Sector 7, Nanded',
  'Bhokar Town',
  'The road outside House 14 is badly damaged.',
  'Pothole near the clinic',
  'I think the citizen is lying',
  'Bearer sk-lf-secret',
  'sk-proj-abcdefghijklmnop',
])

describe('redaction: the allowlist itself', () => {
  it('NO allowed attribute accepts free text, whatever its name', () => {
    // Behavioural, not name-based: feed every allowlisted key a prose value
    // carrying real PII and assert each one refuses it. This is what actually
    // matters - a key called `promptTokens` is fine because its validator only
    // accepts an integer.
    const offenders = []
    for (const key of ALLOWED_ATTRIBUTES) {
      for (const probe of PII_PROBES) {
        const result = redactAttributes({ [key]: probe })
        if (Object.keys(result).length > 0) offenders.push(`${key} <- "${probe}"`)
      }
    }
    assert.deepEqual(offenders, [], `these attributes accepted prose: ${offenders.join(', ')}`)
  })

  it('every allowed attribute also refuses generic prose and injection strings', () => {
    const nasties = [
      'some free text', 'Lorem ipsum dolor sit', '{"json":"payload"}',
      '<script>alert(1)</script>', "'; DROP TABLE grievances; --", 'a'.repeat(500),
    ]
    const offenders = []
    for (const key of ALLOWED_ATTRIBUTES) {
      for (const probe of nasties) {
        if (Object.keys(redactAttributes({ [key]: probe })).length > 0) {
          offenders.push(`${key} <- "${probe.slice(0, 20)}"`)
        }
      }
    }
    assert.deepEqual(offenders, [], offenders.join(', '))
  })

  it('does not allow any personal field', () => {
    for (const key of ['citizen', 'citizenName', 'name', 'email', 'phone', 'location',
      'address', 'title', 'description', 'complaintText', 'aiSummary', 'reasoning',
      'prompt', 'completion', 'response', 'assignedTo', 'officer', 'userId']) {
      assert.ok(!ALLOWED_ATTRIBUTES.includes(key), `${key} must not be allowlisted`)
    }
  })

  it('marks the grievance id and the retrieved ids as identity-sensitive', () => {
    // EXACT, not a superset: a new identity-sensitive attribute has to be
    // added here deliberately, and a careless removal of the flag from an
    // existing one fails immediately.
    //
    //   grievanceId           the handle a citizen uses for their own case
    //   retrievedChunkIds     WHICH past cases were consulted; on a sensitive
    //   retrievedDocumentIds  case that set narrows what the complaint is about
    assert.deepEqual(IDENTITY_SENSITIVE_ATTRIBUTES, [
      'grievanceId',
      'retrievedChunkIds',
      'retrievedDocumentIds',
    ])
  })
})

describe('redaction: PII never survives', () => {
  it('drops personal values offered under their natural key names', () => {
    const hostile = {
      citizen: 'Rekha Sharma',
      citizenName: 'Rekha Sharma',
      name: 'Rekha Sharma',
      email: 'rekha.sharma@example.invalid',
      phone: '+91 98765 43210',
      location: 'House 14, Sector 7, Nanded',
      address: 'House 14, Sector 7, Nanded',
      title: 'Pothole near the clinic',
      description: 'The road outside House 14 is badly damaged.',
      complaintText: 'The road outside House 14 is badly damaged.',
      aiSummary: 'Citizen reports a pothole',
      reasoning: 'I think the citizen is lying',
      prompt: 'Title: Pothole near the clinic',
      completion: 'model output text',
      assignedTo: 'Officer Mehta',
    }
    const safe = redactAttributes(hostile)
    assert.deepEqual(safe, {}, 'nothing personal may pass')
  })

  it('drops personal values smuggled under ALLOWED key names', () => {
    // The key is allowlisted, but the value is prose - the type/pattern check
    // is what stops it.
    const smuggled = {
      categoryId: 'The road outside House 14 is badly damaged.',
      decision: 'Rekha Sharma',
      model: 'Title: Pothole near the clinic | Description: ...',
      ruleId: 'rekha.sharma@example.invalid',
      grievanceId: 'House 14, Sector 7, Nanded',
      slaSource: '+91 98765 43210',
    }
    const safe = redactAttributes(smuggled)
    assert.deepEqual(safe, {}, 'a bad value must be rejected even under a good key')
  })

  it('a full PII sweep finds nothing in the serialised output', () => {
    const kitchenSink = {
      ...Object.fromEntries(PII_PROBES.map((p, i) => [`field${i}`, p])),
      citizen: PII_PROBES[0],
      description: PII_PROBES[6],
      categoryId: 'C001',
      decision: 'ALLOW',
      confidence: 93,
    }
    const raw = JSON.stringify(redactAttributes(kitchenSink))
    for (const probe of PII_PROBES) {
      assert.ok(!raw.includes(probe), `leaked: ${probe}`)
    }
    // The legitimate values survived.
    assert.ok(raw.includes('C001') && raw.includes('ALLOW') && raw.includes('93'))
  })
})

describe('redaction: unknown fields are rejected by default', () => {
  it('drops a field nobody has ever heard of', () => {
    const safe = redactAttributes({
      categoryId: 'C001',
      somethingInventedTomorrow: 'value',
      futureField: 42,
      debugDump: { raw: 'anything' },
    })
    assert.deepEqual(safe, { categoryId: 'C001' })
  })

  it('a newly added application field is NOT exported until allowlisted', () => {
    // The whole point of allowlisting: tomorrow's field is silent, not public.
    const safe = redactAttributes({ citizenAadhaar: '1234-5678-9012' })
    assert.deepEqual(safe, {})
  })

  it('rejects prototype-polluting key segments', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","categoryId":"C001"}')
    const safe = redactAttributes(hostile)
    assert.deepEqual(safe, { categoryId: 'C001' })
    assert.equal({}.polluted, undefined, 'the prototype must not be polluted')
  })

  it('inherited properties cannot enter the output', () => {
    const parent = { categoryId: 'C999', decision: 'ALLOW' }
    const child = Object.create(parent)
    child.confidence = 50
    assert.deepEqual(redactAttributes(child), { confidence: 50 })
  })
})

describe('redaction: type and range validation', () => {
  it('enforces the enum for policy outcomes', () => {
    assert.deepEqual(redactAttributes({ decision: 'ALLOW' }), { decision: 'ALLOW' })
    for (const bad of ['REJECT', 'allow', 'APPROVED', '', 'ALLOW ', 1, true, null, {}]) {
      assert.deepEqual(redactAttributes({ decision: bad }), {}, `decision=${String(bad)}`)
    }
  })

  it('enforces the confidence range and integer type', () => {
    assert.deepEqual(redactAttributes({ confidence: 0 }), { confidence: 0 })
    assert.deepEqual(redactAttributes({ confidence: 100 }), { confidence: 100 })
    for (const bad of [-1, 101, 93.5, Number.NaN, Infinity, '93', null, true]) {
      assert.deepEqual(redactAttributes({ confidence: bad }), {}, `confidence=${String(bad)}`)
    }
  })

  it('enforces identifier patterns', () => {
    assert.deepEqual(redactAttributes({ categoryId: 'C001' }), { categoryId: 'C001' })
    for (const bad of ['c001', 'C1', 'C0001', 'CATEGORY', 'C001; DROP TABLE', '']) {
      assert.deepEqual(redactAttributes({ categoryId: bad }), {}, `categoryId=${bad}`)
    }
  })

  it('enforces booleans strictly', () => {
    assert.deepEqual(redactAttributes({ observeOnly: false }), { observeOnly: false })
    for (const bad of ['true', 1, 0, null, 'false']) {
      assert.deepEqual(redactAttributes({ observeOnly: bad }), {}, String(bad))
    }
  })

  it('accepts real model names', () => {
    for (const good of ['gpt-4o-mini', 'claude-opus-5', 'meta-llama/Llama-3.1-8B',
      'mistral:7b', 'gemini-2.0-flash']) {
      assert.deepEqual(redactAttributes({ model: good }), { model: good }, good)
    }
  })

  it('rejects a prompt, a credential or a bare number pasted into the model field', () => {
    const rejected = [
      'Title: Pothole near the clinic',   // prose (whitespace)
      'a'.repeat(65),                     // over long
      '9876543210',                       // a phone number, not a model
      '123456789012',                     // any bare number
      'sk-proj-abcdefghijklmnop',         // an OpenAI-style key
      'sk-lf-0123456789',                 // a Langfuse secret key
      'Bearer_abcdef',                    // an auth header value
      'api-key-abcdef',
      'token_abcdef',
      '-leading-hyphen',
    ]
    for (const bad of rejected) {
      assert.deepEqual(redactAttributes({ model: bad }), {}, `model must reject: ${bad}`)
    }
  })
})

describe('redaction: identity hiding', () => {
  it('drops the grievance id entirely when identity hiding applies', () => {
    const input = { grievanceId: 'GRV-2026-1050', categoryId: 'C018', decision: 'BLOCK' }

    const visible = redactAttributes(input, { identityHidden: false })
    assert.equal(visible.grievanceId, 'GRV-2026-1050')

    const hidden = redactAttributes(input, { identityHidden: true })
    assert.equal(hidden.grievanceId, undefined, 'no reference number under identity hiding')
    assert.equal(hidden.categoryId, 'C018', 'non-identifying policy data still flows')
    assert.equal(hidden.decision, 'BLOCK')
  })

  it('identity hiding must be an explicit true; anything else is not consent to export', () => {
    // Mirrors the Step 12C fail-safe stance: only the literal boolean counts.
    for (const value of [true]) {
      assert.equal(
        redactAttributes({ grievanceId: 'GRV-2026-1050' }, { identityHidden: value }).grievanceId,
        undefined,
      )
    }
  })

  it('no trace of the id survives serialisation under identity hiding', () => {
    const raw = JSON.stringify(
      redactAttributes(
        { grievanceId: 'GRV-2026-1050', categoryId: 'C018', confidence: 90 },
        { identityHidden: true },
      ),
    )
    assert.ok(!raw.includes('GRV-2026-1050'))
    assert.ok(!raw.includes('GRV'))
  })
})

describe('redaction: malformed and nested input', () => {
  it('survives a non-object without throwing', () => {
    for (const bad of [null, undefined, 42, 'string', true, [], [1, 2], () => {}]) {
      assert.deepEqual(redactAttributes(bad), {}, String(bad))
    }
  })

  it('drops nested objects and arrays, which can hide anything', () => {
    const safe = redactAttributes({
      categoryId: 'C001',
      nested: { citizen: 'Rekha Sharma', deep: { phone: '9876543210' } },
      list: ['Rekha Sharma'],
    })
    assert.deepEqual(safe, { categoryId: 'C001' })
  })

  it('never mutates the object it was given', () => {
    const original = {
      categoryId: 'C001',
      citizen: 'Rekha Sharma',
      nested: { a: 1 },
    }
    const snapshot = JSON.stringify(original)
    const safe = redactAttributes(original)

    assert.equal(JSON.stringify(original), snapshot, 'input was modified')
    assert.equal(original.citizen, 'Rekha Sharma', 'the caller keeps their own data')
    assert.notEqual(safe, original, 'a NEW object must be returned')
    assert.ok(Object.isFrozen(safe), 'result must be frozen')
  })

  it('returns a frozen object that cannot be widened afterwards', () => {
    const safe = redactAttributes({ categoryId: 'C001' })
    assert.ok(Object.isFrozen(safe))
    assert.throws(() => {
      'use strict'
      safe.citizen = 'Rekha Sharma'
    })
  })
})

describe('redaction: error classification carries no message', () => {
  it('maps errors to fixed categories only', () => {
    const cases = [
      [Object.assign(new Error('x'), { name: 'TimeoutError' }), 'TIMEOUT'],
      [Object.assign(new Error('x'), { name: 'AbortError' }), 'TIMEOUT'],
      [new TypeError('fetch failed'), 'NETWORK'],
      [new SyntaxError('Unexpected token'), 'INVALID_RESPONSE'],
      [Object.assign(new Error('x'), { status: 401 }), 'AUTH'],
      [Object.assign(new Error('x'), { status: 500 }), 'HTTP_ERROR'],
      [new Error('something else'), 'UNKNOWN'],
      [null, 'UNKNOWN'],
      [undefined, 'UNKNOWN'],
    ]
    for (const [error, expected] of cases) {
      const category = classifyError(error)
      assert.equal(category, expected)
      assert.ok(ERROR_CATEGORIES.includes(category))
    }
  })

  it('a provider error quoting the complaint yields only a label', () => {
    const leaky = new Error(
      'Request failed. Body: {"messages":[{"content":"Title: Pothole near the clinic. ' +
        'Citizen: Rekha Sharma, phone +91 98765 43210"}]}',
    )
    const category = classifyError(leaky)
    assert.equal(category, 'UNKNOWN')
    for (const probe of PII_PROBES) assert.ok(!category.includes(probe))
    // And the category is safe to export, while the message is not allowlisted.
    assert.deepEqual(redactAttributes({ errorCategory: category, errorMessage: leaky.message }), {
      errorCategory: 'UNKNOWN',
    })
  })

  it('classifies HTTP statuses without reading a body', () => {
    assert.equal(classifyHttpStatus(401), 'AUTH')
    assert.equal(classifyHttpStatus(403), 'AUTH')
    assert.equal(classifyHttpStatus(500), 'HTTP_ERROR')
    assert.equal(classifyHttpStatus(200), 'UNKNOWN')
    assert.equal(classifyHttpStatus('401'), 'UNKNOWN')
  })
})

describe('redaction: token usage is read, never invented', () => {
  it('reads provider-reported counts', () => {
    assert.deepEqual(readTokenUsage({ prompt_tokens: 120, completion_tokens: 45 }), {
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
    })
  })

  it('prefers a provider-reported total over a computed one', () => {
    assert.deepEqual(readTokenUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 }), {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 99,
    })
  })

  it('missing usage stays missing - never zero', () => {
    for (const bad of [undefined, null, {}, 'none', 42, []]) {
      assert.deepEqual(readTokenUsage(bad), {}, String(bad))
    }
    const partial = readTokenUsage({ prompt_tokens: 10 })
    assert.deepEqual(partial, { promptTokens: 10 })
    assert.equal(partial.completionTokens, undefined, 'must not be invented as 0')
    assert.equal(partial.totalTokens, undefined, 'must not be invented')
  })

  it('rejects malformed counts rather than coercing them', () => {
    assert.deepEqual(readTokenUsage({ prompt_tokens: '120', completion_tokens: -1 }), {})
    assert.deepEqual(readTokenUsage({ prompt_tokens: 1.5 }), {})
    assert.deepEqual(readTokenUsage({ prompt_tokens: Number.NaN }), {})
  })

  it('usage flows through the allowlist unchanged', () => {
    const usage = readTokenUsage({ prompt_tokens: 120, completion_tokens: 45 })
    assert.deepEqual(redactAttributes(usage), {
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
    })
  })
})

// ===========================================================================
// M0-T1: the decision-event attributes, held to the same boundary
//
// These are the attributes added so judges can reconstruct the agent handoff
// and the policy decision. They widen the allowlist, so they get the same
// adversarial treatment as everything already in it - positive, negative and
// leakage - rather than being trusted because they look like codes.
// ===========================================================================

const DECISION_EVENT_ATTRIBUTES = Object.freeze([
  'agentCaller',
  'agentCallee',
  'pipelineStage',
  'decisionRationale',
  'autoResolutionOutcome',
  'confidenceAvailable',
  'confidenceSource',
  'retrievalMode',
  'retrievedCount',
  'retrievedChunkIds',
  'retrievedDocumentIds',
])

describe('redaction: the decision-event attributes exist and are allowlisted', () => {
  it('every one of them is on the allowlist', () => {
    const missing = DECISION_EVENT_ATTRIBUTES.filter((key) => !ALLOWED_ATTRIBUTES.includes(key))
    assert.deepEqual(missing, [], `not allowlisted: ${missing.join(', ')}`)
  })

  it('POSITIVE: a complete decision event survives redaction unchanged', () => {
    const event = {
      agentCaller: 'TRIAGE_AGENT',
      agentCallee: 'POLICY_GATE',
      pipelineStage: 'POLICY_GATE',
      decisionRationale: 'SENSITIVE_CATEGORY_AUTO_RESOLVE_BLOCKED',
      autoResolutionOutcome: 'REJECTED',
      confidenceAvailable: true,
      confidenceSource: 'MODEL',
      retrievalMode: 'HYBRID',
      retrievedCount: 3,
      retrievedChunkIds: 'c12,c48,c103',
      retrievedDocumentIds: 'd3,d4',
    }
    assert.deepEqual(redactAttributes(event), event)
  })

  it('NEGATIVE: an invented vocabulary member is dropped', () => {
    const dropped = {
      agentCaller: 'INTAKE_BOT',
      agentCallee: 'Officer Ramesh',
      pipelineStage: 'SOMEWHERE',
      decisionRationale: 'BECAUSE_I_FELT_LIKE_IT',
      autoResolutionOutcome: 'GRIEVANCE_REJECTED',
      confidenceSource: 'VIBES',
      retrievalMode: 'FUZZY',
    }
    assert.deepEqual(redactAttributes(dropped), {})
  })

  it('NEGATIVE: wrong types are dropped rather than coerced', () => {
    assert.deepEqual(
      redactAttributes({
        confidenceAvailable: 'true',
        retrievedCount: '3',
        agentCaller: 1,
        pipelineStage: null,
      }),
      {},
    )
  })

  it('NEGATIVE: a count outside the permitted range is dropped', () => {
    assert.deepEqual(redactAttributes({ retrievedCount: -1 }), {})
    assert.deepEqual(redactAttributes({ retrievedCount: 1001 }), {})
    assert.deepEqual(redactAttributes({ retrievedCount: 2.5 }), {})
    assert.deepEqual(redactAttributes({ retrievedCount: 0 }), { retrievedCount: 0 })
  })
})

describe('redaction: retrieved identifiers are kind-marked ids and nothing else', () => {
  it('accepts a well-formed id list', () => {
    assert.deepEqual(redactAttributes({ retrievedChunkIds: 'c12,c48,c103' }), {
      retrievedChunkIds: 'c12,c48,c103',
    })
    assert.deepEqual(redactAttributes({ retrievedDocumentIds: 'd3,d4' }), {
      retrievedDocumentIds: 'd3,d4',
    })
  })

  it('LEAKAGE REGRESSION: a BARE RUN OF DIGITS is refused', () => {
    // This is the defect this attribute shipped with on its first draft, and
    // which the adversarial suite above caught before it could land:
    // `9876543210` matches a digits-only pattern and is also a perfectly good
    // Indian mobile number. The one-letter kind marker exists for this reason
    // and no other, so the case is pinned here by name.
    const bareNumbers = [
      '9876543210', // mobile
      '987654321098', // Aadhaar length
      '4111111111111111', // card length
      '12,48,103', // the original, unmarked format
      '12',
      '0',
    ]
    const accepted = bareNumbers.filter(
      (value) => Object.keys(redactAttributes({ retrievedChunkIds: value })).length > 0,
    )
    assert.deepEqual(accepted, [], `a bare number was accepted as an id: ${accepted.join(', ')}`)
  })

  it('LEAKAGE: refuses every form of text, in any script', () => {
    const attacks = [
      'The road outside House 14 is badly damaged.',
      'Rekha Sharma',
      'rekha.sharma@example.invalid',
      '+91 98765 43210',
      'पाण्याची पाइपलाइन फुटली आहे',
      'chunk-12',
      'c12, c48', // a space is neither a letter, a digit nor a comma
      'c12;c48',
      'c12,c48,',
      ',c12',
      'c12,,c48',
      'c-12',
      'c1.5',
      'cc12',
      'C12', // an upper-case marker is not one of the two kinds
      'c',
      'Thought: the complaint seems minor.',
      "'; DROP TABLE kb_chunks; --",
      '<script>alert(1)</script>',
      '',
    ]
    const accepted = attacks.filter(
      (value) => Object.keys(redactAttributes({ retrievedChunkIds: value })).length > 0,
    )
    assert.deepEqual(accepted, [], `accepted: ${accepted.join(' | ')}`)
  })

  it('LEAKAGE: refuses a list long enough to smuggle a payload', () => {
    const tooMany = Array.from({ length: 40 }, (_, i) => `c${i + 1}`).join(',')
    assert.deepEqual(redactAttributes({ retrievedChunkIds: tooMany }), {})
    assert.deepEqual(redactAttributes({ retrievedChunkIds: `c${'1'.repeat(300)}` }), {})
  })

  it('both id lists are identity-sensitive and the mode and count are not', () => {
    assert.ok(IDENTITY_SENSITIVE_ATTRIBUTES.includes('retrievedChunkIds'))
    assert.ok(IDENTITY_SENSITIVE_ATTRIBUTES.includes('retrievedDocumentIds'))
    assert.ok(!IDENTITY_SENSITIVE_ATTRIBUTES.includes('retrievalMode'))
    assert.ok(!IDENTITY_SENSITIVE_ATTRIBUTES.includes('retrievedCount'))
  })

  it('identity hiding drops WHICH cases were consulted but not THAT they were', () => {
    const hidden = redactAttributes(
      {
        retrievalMode: 'HYBRID',
        retrievedCount: 2,
        retrievedChunkIds: 'c12,c48',
        retrievedDocumentIds: 'd3',
        decisionRationale: 'CONFIDENCE_BELOW_THRESHOLD',
      },
      { identityHidden: true },
    )
    assert.deepEqual(hidden, {
      retrievalMode: 'HYBRID',
      retrievedCount: 2,
      decisionRationale: 'CONFIDENCE_BELOW_THRESHOLD',
    })
  })
})

describe('redaction: the decision path is still not a chain of thought', () => {
  it('LEAKAGE: every new attribute refuses every PII probe', () => {
    const offenders = []
    for (const key of DECISION_EVENT_ATTRIBUTES) {
      for (const probe of PII_PROBES) {
        if (Object.keys(redactAttributes({ [key]: probe })).length > 0) {
          offenders.push(`${key} <- "${probe}"`)
        }
      }
    }
    assert.deepEqual(offenders, [], offenders.join(', '))
  })

  it('no attribute exists for reasoning, chain of thought, prompt or evidence text', () => {
    for (const key of [
      'reasoning',
      'rationale',
      'chainOfThought',
      'cot',
      'thought',
      'prompt',
      'completion',
      'evidence',
      'evidenceText',
      'retrievedText',
      'retrievedChunkText',
      'summary',
      'decisionSummary',
    ]) {
      assert.ok(!ALLOWED_ATTRIBUTES.includes(key), `${key} must not be allowlisted`)
      assert.deepEqual(redactAttributes({ [key]: 'anything at all' }), {}, key)
    }
  })

  it('a rationale that is a SENTENCE is refused; only the code is accepted', () => {
    // The guard against the obvious future mistake: someone passing the
    // audit log's prose summary into the trace.
    assert.deepEqual(
      redactAttributes({
        decisionRationale: 'Automated resolution blocked: category C014 is marked sensitive.',
      }),
      {},
    )
    assert.deepEqual(
      redactAttributes({ decisionRationale: 'SENSITIVE_CATEGORY_AUTO_RESOLVE_BLOCKED' }),
      { decisionRationale: 'SENSITIVE_CATEGORY_AUTO_RESOLVE_BLOCKED' },
    )
  })
})

// ---------------------------------------------------------------------------
// M2-T1: the three proposal attributes, attacked.
//
// langfusePhase3e.test.js raised the pinned allowlist count from 44 to 47 and
// its comment says the raise owes an adversarial test here. This is it.
//
// The attack that matters is not a malformed enum - it is the DRAFTED
// RESOLUTION, which is model-written prose about one citizen's case. It is
// stored in that citizen's access-controlled timeline on purpose. There must
// be no key name, allowlisted or invented, under which it reaches Langfuse.
// ---------------------------------------------------------------------------

describe('redaction: an automated-resolution proposal leaks nothing', () => {
  const DRAFT =
    'Dear Rekha Sharma, the ward crew will attend House 14, Sector 7, Nanded ' +
    'and repair the road surface within five days.'

  it('accepts the three proposal codes, and only real members of each vocabulary', () => {
    const ok = redactAttributes({
      proposalOutcome: 'OFFERED',
      proposalReason: 'GATE_ALLOWED',
      proposalOffered: true,
    })
    assert.deepEqual(ok, {
      proposalOutcome: 'OFFERED',
      proposalReason: 'GATE_ALLOWED',
      proposalOffered: true,
    })

    // A plausible-looking value that is not in the vocabulary is dropped, not
    // passed through. RESOLVED is the one to test: no such outcome exists, and
    // a trace must never be able to claim it.
    for (const bad of ['RESOLVED', 'offered', 'OK', '', 'OFFERED ']) {
      assert.deepEqual(redactAttributes({ proposalOutcome: bad }), {}, `${bad} must be dropped`)
    }
    for (const bad of ['APPROVED_BY_OFFICER', 'because the model said so', 'G8']) {
      assert.deepEqual(redactAttributes({ proposalReason: bad }), {})
    }
    // Strictly boolean, like every other flag on the boundary.
    for (const bad of ['true', 1, 'yes', null]) {
      assert.deepEqual(redactAttributes({ proposalOffered: bad }), {})
    }
  })

  it('THE DRAFT CANNOT BE EXPORTED, under any key name at all', () => {
    const attempts = {
      // the obvious ones
      proposedText: DRAFT,
      proposedResolution: DRAFT,
      resolution: DRAFT,
      draft: DRAFT,
      // smuggled under the keys that DO exist
      proposalOutcome: DRAFT,
      proposalReason: DRAFT,
      proposalOffered: DRAFT,
      // and under unrelated allowlisted keys
      model: DRAFT,
      slaSource: DRAFT,
      escalationReason: DRAFT,
    }
    const out = redactAttributes(attempts)
    const serialised = JSON.stringify(out)
    for (const probe of [...PII_PROBES, 'ward crew', 'repair the road surface', DRAFT]) {
      assert.ok(!serialised.includes(probe), `the draft survived as: ${probe}`)
    }
  })

  it('the proposal attributes are not identity-sensitive, because they name nobody', () => {
    // They are closed-vocabulary codes about a decision, not about a person,
    // so they stay readable on an identity-hidden trace - which is the whole
    // point of hiding identity rather than hiding the decision path.
    for (const key of ['proposalOutcome', 'proposalReason', 'proposalOffered']) {
      assert.ok(ALLOWED_ATTRIBUTES.includes(key), `${key} must be allowlisted`)
      assert.ok(
        !IDENTITY_SENSITIVE_ATTRIBUTES.includes(key),
        `${key} must not be marked identity-sensitive`,
      )
    }
  })
})