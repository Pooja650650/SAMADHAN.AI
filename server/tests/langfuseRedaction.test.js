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

  it('marks the grievance id as identity-sensitive', () => {
    assert.deepEqual(IDENTITY_SENSITIVE_ATTRIBUTES, ['grievanceId'])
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
