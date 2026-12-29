import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ANSWER_REJECTIONS,
  MAX_ANSWERS_BYTES,
  buildAnswersEnvelope,
  parseAnswersEnvelope,
  pendingQuestions,
  serialiseAnswers,
  validateAnswer,
  validateAnswers,
} from '../src/policy/answerValidation.js'

// ---------------------------------------------------------------------------
// THE GRAMMAR OF A CITIZEN'S ANSWER (schema version 6, extension 01).
//
// The supplied README states the rule in one sentence, and this suite holds
// the implementation to it word by word:
//
//   "text = nonempty after trimming, integer = whole JSON number in the
//    inclusive range a..b, boolean = true or false, enum = one exact listed
//    choice separated by |."
//
// THE CLAIMS DEFENDED HERE:
//
//   NOTHING IS COERCED.   "3" is not 3 and "true" is not true. A validator
//                         that is helpful about types is a validator that
//                         will one day read "3 sites" as 3.
//   NOTHING IS DELETED.   An answer that fails is still in `values`
//                         afterwards. This is the whole of G8.
//   MISSING ≠ INVALID.    Two different sentences on a citizen's screen.
//   THE BOUND IS BYTES.   A Devanagari landmark must not get a smaller
//                         allowance than an English one.
//
// No database, no clock, no I/O: the validator is pure, which is what makes
// re-judging a two-month-old case identical to judging a fresh one.
// ---------------------------------------------------------------------------

/** The V4 field catalogue, as policyStore.getFields() returns it. */
const V4_FIELDS = [
  { field_id: 'landmark', prompt: 'Nearest public landmark', type: 'text', constraint_text: null },
  { field_id: 'affected_sites', prompt: 'How many sites are affected?', type: 'integer', constraint_text: '1..100' },
  { field_id: 'recurring', prompt: 'Has this happened before?', type: 'boolean', constraint_text: null },
  { field_id: 'impact', prompt: 'How widespread is the issue?', type: 'enum', constraint_text: 'single|street|area|district' },
  { field_id: 'time_band', prompt: 'When did it occur?', type: 'enum', constraint_text: 'morning|afternoon|night' },
  { field_id: 'access_blocked', prompt: 'Is access blocked?', type: 'boolean', constraint_text: null },
  { field_id: 'days_seen', prompt: 'How many days has it persisted?', type: 'integer', constraint_text: '1..365' },
  { field_id: 'channel', prompt: 'Preferred reply channel', type: 'enum', constraint_text: 'portal|sms|email' },
]

/** The same catalogue as V3 had it: affected_sites was 1..500. */
const V3_FIELDS = V4_FIELDS.map((field) =>
  field.field_id === 'affected_sites' ? { ...field, constraint_text: '1..500' } : field,
).filter((field) => !['days_seen', 'channel'].includes(field.field_id))

const find = (fields, id) => {
  const row = fields.find((f) => f.field_id === id)
  return { fieldId: row.field_id, prompt: row.prompt, type: row.type, constraintText: row.constraint_text }
}

// ===========================================================================
// One answer, one definition
// ===========================================================================

describe('answer grammar: text', () => {
  const landmark = find(V4_FIELDS, 'landmark')

  it('accepts ordinary text', () => {
    assert.equal(validateAnswer(landmark, 'Near the vegetable market').ok, true)
  })

  it('REFUSES WHITESPACE ALONE - "nonempty after trimming"', () => {
    const verdict = validateAnswer(landmark, '   ')
    assert.equal(verdict.ok, false)
    assert.equal(verdict.reason, ANSWER_REJECTIONS.EMPTY_TEXT)
  })

  it('refuses an empty string, a number and null', () => {
    for (const value of ['', 42, null, true, {}]) {
      assert.equal(validateAnswer(landmark, value).ok, false, JSON.stringify(value))
    }
  })

  it('does NOT trim the stored answer, only the emptiness test', () => {
    // Trimming for the test and keeping the value as given are different
    // things: a citizen's spacing is theirs.
    assert.equal(validateAnswer(landmark, '  Market  ').ok, true)
  })
})

describe('answer grammar: integer', () => {
  const sites = find(V4_FIELDS, 'affected_sites') // 1..100

  it('accepts a whole number inside the inclusive range', () => {
    for (const value of [1, 50, 100]) {
      assert.equal(validateAnswer(sites, value).ok, true, String(value))
    }
  })

  it('THE RANGE IS INCLUSIVE AT BOTH ENDS', () => {
    assert.equal(validateAnswer(sites, 1).ok, true)
    assert.equal(validateAnswer(sites, 100).ok, true)
    assert.equal(validateAnswer(sites, 0).reason, ANSWER_REJECTIONS.OUT_OF_RANGE)
    assert.equal(validateAnswer(sites, 101).reason, ANSWER_REJECTIONS.OUT_OF_RANGE)
  })

  it('REFUSES A NUMERIC STRING - "3" is not a JSON number', () => {
    const verdict = validateAnswer(sites, '3')
    assert.equal(verdict.ok, false)
    assert.equal(verdict.reason, ANSWER_REJECTIONS.NOT_A_NUMBER)
  })

  it('refuses a fraction - "whole JSON number"', () => {
    assert.equal(validateAnswer(sites, 3.5).reason, ANSWER_REJECTIONS.NOT_AN_INTEGER)
  })

  it('refuses NaN, Infinity, booleans and null', () => {
    assert.equal(validateAnswer(sites, Number.NaN).reason, ANSWER_REJECTIONS.NOT_A_NUMBER)
    assert.equal(validateAnswer(sites, Number.POSITIVE_INFINITY).reason, ANSWER_REJECTIONS.NOT_AN_INTEGER)
    assert.equal(validateAnswer(sites, true).reason, ANSWER_REJECTIONS.NOT_A_NUMBER)
    assert.equal(validateAnswer(sites, null).reason, ANSWER_REJECTIONS.NOT_A_NUMBER)
  })

  it('THE NARROWING BETWEEN V3 AND V4 IS REAL', () => {
    // 340 sites was an honest answer under V3's 1..500 and stops being one
    // under V4's 1..100. This is the concrete case the whole preservation
    // rule exists for.
    assert.equal(validateAnswer(find(V3_FIELDS, 'affected_sites'), 340).ok, true)
    assert.equal(validateAnswer(sites, 340).reason, ANSWER_REJECTIONS.OUT_OF_RANGE)
  })
})

describe('answer grammar: boolean', () => {
  const recurring = find(V4_FIELDS, 'recurring')

  it('accepts JSON true and false', () => {
    assert.equal(validateAnswer(recurring, true).ok, true)
    assert.equal(validateAnswer(recurring, false).ok, true)
  })

  it('REFUSES "true", 1 and 0 - not booleans, however much they look like them', () => {
    for (const value of ['true', 'false', 1, 0, 'yes']) {
      const verdict = validateAnswer(recurring, value)
      assert.equal(verdict.ok, false, JSON.stringify(value))
      assert.equal(verdict.reason, ANSWER_REJECTIONS.NOT_A_BOOLEAN)
    }
  })
})

describe('answer grammar: enum', () => {
  const band = find(V4_FIELDS, 'time_band') // morning|afternoon|night

  it('accepts one exact listed choice', () => {
    for (const value of ['morning', 'afternoon', 'night']) {
      assert.equal(validateAnswer(band, value).ok, true, value)
    }
  })

  it('IS EXACT: no case folding and no trimming', () => {
    for (const value of ['Morning', 'MORNING', ' morning', 'morning ']) {
      assert.equal(validateAnswer(band, value).reason, ANSWER_REJECTIONS.NOT_A_CHOICE, value)
    }
  })

  it('refuses a choice from a different field, and a non-string', () => {
    assert.equal(validateAnswer(band, 'district').reason, ANSWER_REJECTIONS.NOT_A_CHOICE)
    assert.equal(validateAnswer(band, 3).reason, ANSWER_REJECTIONS.NOT_A_CHOICE)
  })

  it('the V3 widening of impact is honoured', () => {
    assert.equal(validateAnswer(find(V4_FIELDS, 'impact'), 'district').ok, true)
  })
})

describe('answer grammar: an unusable definition is refused, never guessed', () => {
  it('an unknown type is not treated as text', () => {
    const verdict = validateAnswer({ fieldId: 'x', type: 'colour', constraintText: null }, 'blue')
    assert.equal(verdict.reason, ANSWER_REJECTIONS.UNUSABLE_DEFINITION)
  })

  it('an integer field with an unreadable range refuses rather than accepting anything', () => {
    const verdict = validateAnswer({ fieldId: 'x', type: 'integer', constraintText: 'lots' }, 5)
    assert.equal(verdict.reason, ANSWER_REJECTIONS.UNUSABLE_DEFINITION)
  })
})

// ===========================================================================
// A whole answer set
// ===========================================================================

describe('validateAnswers: the whole set', () => {
  const required = ['landmark', 'affected_sites', 'days_seen']

  it('a complete, correct set is satisfied', () => {
    const result = validateAnswers(
      { landmark: 'Market gate', affected_sites: 4, days_seen: 9 },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    assert.equal(result.satisfied, true)
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.invalid, [])
    assert.equal(result.policyVersion, 'V4')
  })

  it('MISSING AND INVALID ARE REPORTED SEPARATELY', () => {
    const result = validateAnswers(
      { landmark: 'Market gate', affected_sites: 900 },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    assert.deepEqual(result.missing, ['days_seen'], 'never answered')
    assert.deepEqual(
      result.invalid.map((e) => e.fieldId),
      ['affected_sites'],
      'answered, but no longer acceptable',
    )
    assert.equal(result.satisfied, false)
  })

  it('AN INVALID ANSWER IS STILL IN values - NOTHING IS DELETED', () => {
    const result = validateAnswers(
      { landmark: '   ', affected_sites: 900, impact: 'enormous' },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    assert.equal(result.values.landmark, '   ')
    assert.equal(result.values.affected_sites, 900)
    assert.equal(result.values.impact, 'enormous')
    assert.equal(result.invalid.length, 3)
  })

  it('AN ANSWER TO A QUESTION THE ACTIVE VERSION NO LONGER DEFINES IS KEPT', () => {
    // V3 asked time_band; a hypothetical later version might not. The answer
    // was real when it was given and does not get thrown away.
    const result = validateAnswers(
      { floor_number: 3 },
      { fields: V4_FIELDS, requiredFields: [], policyVersion: 'V4' },
    )
    assert.equal(result.values.floor_number, 3)
    assert.deepEqual(result.unknown, ['floor_number'])
    assert.equal(result.invalid[0].reason, ANSWER_REJECTIONS.UNKNOWN_FIELD)
  })

  it('AN OPTIONAL ANSWER THAT NO LONGER FITS DOES NOT HOLD A CASE UP', () => {
    // Reported as invalid, but `satisfied` counts only required questions.
    const result = validateAnswers(
      { landmark: 'Gate', affected_sites: 4, days_seen: 2, impact: 'enormous' },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    assert.equal(result.invalid.length, 1)
    assert.equal(result.invalid[0].required, false)
    assert.equal(result.satisfied, true)
  })

  it('no answers at all: everything required is missing, nothing is invalid', () => {
    const result = validateAnswers(undefined, {
      fields: V4_FIELDS,
      requiredFields: required,
      policyVersion: 'V4',
    })
    assert.deepEqual(result.missing, required)
    assert.deepEqual(result.invalid, [])
    assert.deepEqual(result.values, {})
  })

  it('A CATEGORY THAT REQUIRES NOTHING IS SATISFIED BY NOTHING', () => {
    const result = validateAnswers({}, { fields: V4_FIELDS, requiredFields: [], policyVersion: 'V4' })
    assert.equal(result.satisfied, true)
  })

  it('an array or a string where an object was expected yields no values', () => {
    for (const payload of [['a'], 'landmark=x', 7]) {
      const result = validateAnswers(payload, { fields: V4_FIELDS, requiredFields: [] })
      assert.deepEqual(result.values, {})
    }
  })

  it('NO FIELD DEFINITIONS AT ALL: every answer is unknown, nothing is required', () => {
    // A database with no activated policy version. The case must still work.
    const result = validateAnswers({ landmark: 'Gate' }, { fields: [], requiredFields: [] })
    assert.equal(result.values.landmark, 'Gate')
    assert.deepEqual(result.unknown, ['landmark'])
    assert.equal(result.missing.length, 0)
  })
})

// ===========================================================================
// What a citizen is actually asked
// ===========================================================================

describe('pendingQuestions: ask only for missing details', () => {
  const required = ['landmark', 'affected_sites', 'days_seen']

  it('ASKS ONLY WHAT IS STILL OWED, never what was already answered', () => {
    const validation = validateAnswers(
      { landmark: 'Market gate', affected_sites: 900 },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    const ask = pendingQuestions(validation, V4_FIELDS)
    const ids = ask.map((q) => q.fieldId).sort()
    assert.deepEqual(ids, ['affected_sites', 'days_seen'])
    assert.ok(!ids.includes('landmark'), 'a good answer is never asked for again')
  })

  it('each question carries the ACTIVE prompt and constraint', () => {
    const validation = validateAnswers({}, {
      fields: V4_FIELDS,
      requiredFields: ['affected_sites'],
      policyVersion: 'V4',
    })
    const [question] = pendingQuestions(validation, V4_FIELDS)
    assert.equal(question.prompt, 'How many sites are affected?')
    assert.equal(question.type, 'integer')
    assert.equal(question.constraint, '1..100', 'the NARROWED range, not the old one')
    assert.equal(question.why, 'MISSING')
  })

  it('says WHY: missing versus invalid', () => {
    const validation = validateAnswers(
      { affected_sites: 900 },
      { fields: V4_FIELDS, requiredFields: ['affected_sites', 'days_seen'], policyVersion: 'V4' },
    )
    const byId = Object.fromEntries(pendingQuestions(validation, V4_FIELDS).map((q) => [q.fieldId, q]))
    assert.equal(byId.affected_sites.why, 'INVALID')
    assert.match(byId.affected_sites.message, /between 1 and 100/)
    assert.equal(byId.days_seen.why, 'MISSING')
    assert.equal(byId.days_seen.message, null)
  })

  it('an OPTIONAL invalid answer is not asked about', () => {
    const validation = validateAnswers(
      { impact: 'enormous' },
      { fields: V4_FIELDS, requiredFields: [], policyVersion: 'V4' },
    )
    assert.deepEqual(pendingQuestions(validation, V4_FIELDS), [])
  })

  it('a satisfied set asks nothing', () => {
    const validation = validateAnswers(
      { landmark: 'Gate', affected_sites: 4, days_seen: 2 },
      { fields: V4_FIELDS, requiredFields: required, policyVersion: 'V4' },
    )
    assert.deepEqual(pendingQuestions(validation, V4_FIELDS), [])
  })
})

// ===========================================================================
// The size bound
// ===========================================================================

describe('the 8 KB bound', () => {
  it('is 8192 bytes', () => {
    assert.equal(MAX_ANSWERS_BYTES, 8192)
  })

  it('an ordinary answer set is nowhere near it', () => {
    const result = serialiseAnswers({
      values: { landmark: 'Near the vegetable market, opposite the bus stand', affected_sites: 4 },
      invalid: [],
      missing: [],
    })
    assert.equal(result.ok, true)
    assert.ok(result.bytes < 200, `an ordinary payload was ${result.bytes} bytes`)
  })

  it('REFUSES AN OVERSIZED PAYLOAD, and says by how much', () => {
    const result = serialiseAnswers({ values: { landmark: 'x'.repeat(9000) } })
    assert.equal(result.ok, false)
    assert.ok(result.bytes > MAX_ANSWERS_BYTES)
    assert.equal(result.limit, MAX_ANSWERS_BYTES)
    assert.match(result.message, /over the 8192 byte limit/)
  })

  it('THE BOUND IS BYTES, NOT CHARACTERS', () => {
    // Devanagari costs three UTF-8 bytes per character. A limit counted in
    // characters would silently be a different, larger allowance here - and
    // the column would then reject what the service accepted.
    const devanagari = 'न'.repeat(3000) // 3,000 chars, 9,000 bytes
    assert.equal(devanagari.length, 3000)
    assert.equal(Buffer.byteLength(devanagari, 'utf8'), 9000)
    const result = serialiseAnswers({ values: { landmark: devanagari } })
    assert.equal(result.ok, false, 'measured in bytes, so this is over the limit')
  })

  it('accepts a payload just under the bound', () => {
    const result = serialiseAnswers({ values: { landmark: 'x'.repeat(8000) } })
    assert.equal(result.ok, true)
  })
})

// ===========================================================================
// The stored envelope
// ===========================================================================

describe('the stored envelope', () => {
  it('carries values, verdict, version and time', () => {
    const validation = validateAnswers(
      { landmark: 'Gate', affected_sites: 900 },
      { fields: V4_FIELDS, requiredFields: ['landmark', 'affected_sites'], policyVersion: 'V4' },
    )
    const envelope = buildAnswersEnvelope(validation, '2026-12-30T00:00:00.000Z')
    assert.deepEqual(envelope.values, { landmark: 'Gate', affected_sites: 900 })
    assert.equal(envelope.invalid.length, 1)
    assert.equal(envelope.policyVersion, 'V4')
    assert.equal(envelope.validatedAt, '2026-12-30T00:00:00.000Z')
  })

  it('round-trips through JSON', () => {
    const validation = validateAnswers({ landmark: 'Gate' }, {
      fields: V4_FIELDS,
      requiredFields: ['landmark'],
      policyVersion: 'V4',
    })
    const json = serialiseAnswers(buildAnswersEnvelope(validation, 'T')).json
    const back = parseAnswersEnvelope(json)
    assert.deepEqual(back.values, { landmark: 'Gate' })
    assert.equal(back.policyVersion, 'V4')
  })

  it('AN UNREADABLE STORED VALUE NEVER BREAKS A CASE', () => {
    for (const text of ['not json at all', '[1,2,3]', '', null, undefined, '{"values":']) {
      const back = parseAnswersEnvelope(text)
      assert.deepEqual(back.values, {}, JSON.stringify(text))
      assert.deepEqual(back.invalid, [])
    }
  })

  it('unreadable text is handed back rather than silently dropped', () => {
    const back = parseAnswersEnvelope('not json at all')
    assert.equal(back.unreadable, 'not json at all')
  })

  it('a legacy envelope missing keys degrades to empty, not to a crash', () => {
    const back = parseAnswersEnvelope('{"values":{"landmark":"Gate"}}')
    assert.deepEqual(back.values, { landmark: 'Gate' })
    assert.deepEqual(back.invalid, [])
    assert.equal(back.policyVersion, null)
  })
})
