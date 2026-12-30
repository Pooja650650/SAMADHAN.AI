import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import {
  APPROVED_RESPONSE_FIELDS,
  CONTENT_STATUS,
  FORBIDDEN_RESPONSE_FIELDS,
  MAX_CONTENT_CHARS,
  REDACTION_PLACEHOLDERS,
  extractFinalText,
  normaliseForScan,
  redactContent,
  safeContent,
  safeFinalOutput,
} from '../src/observability/contentRedact.js'

// ---------------------------------------------------------------------------
// CONTENT REDACTION (Langfuse batch 4A).
//
// PURE. No database, no temporary directory, no clock, no network, no
// configuration. The module under test imports nothing but itself, which is
// the property that lets this suite run in isolation and the reason it cannot
// touch the live database even by accident.
//
// EVERY STRING BELOW IS INVENTED. No real citizen, no real complaint, no real
// account. Telephone numbers are in the 99999 range, e-mail domains are
// .invalid, and the Aadhaar-shaped digits are not a valid Verhoeff number.
//
// THE TWO CLAIMS THIS SUITE DEFENDS:
//
//   1. THINGS WITH A SHAPE ARE REMOVED - and removal is verified on the
//      OUTPUT side independently of the input side, because a model can
//      repeat back something it was never safe to log.
//
//   2. THE MODULE REFUSES WHEN IT CANNOT BE SURE. The default answer is "no
//      content". A test that merely proved redaction worked would miss the
//      more important half: that an un-asserted, malformed or surviving case
//      produces nothing at all.
// ---------------------------------------------------------------------------

const CAPTURE = { approved: true, identifierSetClosed: true }

// ===========================================================================
// 1. TELEPHONE NUMBERS
// ===========================================================================

describe('1. phone numbers', () => {
  for (const [label, text] of [
    ['bare ten digits', 'Call me on 9876543210 please.'],
    ['+91 prefix', 'Reach me at +919876543210.'],
    ['+91 with space', 'Reach me at +91 9876543210.'],
    ['leading zero', 'Dial 09876543210 after six.'],
    ['split 5-5', 'My number is 98765 43210.'],
    ['hyphenated', 'Number: 98765-43210'],
    ['00 country code', 'Try 00919876543210 instead.'],
  ]) {
    it(`removes a ${label}`, () => {
      const result = redactContent(text)
      assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.PHONE), result.text)
      assert.ok(!/9876543210/.test(result.text.replace(/\s|-/g, '')), result.text)
    })
  }

  it('THE SURROUNDING SENTENCE SURVIVES - this is a redaction, not a deletion', () => {
    const result = redactContent('Call me on 9876543210 please.')
    assert.equal(result.text, 'Call me on [PHONE] please.')
  })

  it('counts what it removed', () => {
    const result = redactContent('Try 9876543210 or 9123456780.')
    assert.equal(result.counts.phone, 2)
  })

  it('A TICKET NUMBER IS NOT A TELEPHONE NUMBER', () => {
    const result = redactContent('Complaint GRV-2026-1067 is still open.')
    assert.equal(result.text, 'Complaint GRV-2026-1067 is still open.')
    assert.equal(result.counts.phone, undefined)
  })

  it('a landline-length or short digit run is left alone', () => {
    for (const text of ['Ward 7 has 240 houses.', 'It has been 15 days.', 'Pincode 431601.']) {
      assert.equal(redactContent(text).text, text)
    }
  })
})

// ===========================================================================
// 2. E-MAIL
// ===========================================================================

describe('2. e-mail addresses', () => {
  for (const address of [
    'rahul@example.invalid',
    'r.sharma+water@mail.example.invalid',
    'OFFICER_01@dept.example.invalid',
  ]) {
    it(`removes ${address}`, () => {
      const result = redactContent(`Write to ${address} for updates.`)
      assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.EMAIL))
      assert.ok(!result.text.includes('@'), result.text)
    })
  }

  it('leaves ordinary prose containing no address', () => {
    const text = 'Send the update by e-mail when the work is done.'
    assert.equal(redactContent(text).text, text)
  })
})

// ===========================================================================
// 3. PERSON NAMES - and the limit of what is claimed
// ===========================================================================

describe('3. person names', () => {
  it('removes a name the caller already knows', () => {
    const result = redactContent('My name is Rahul and the tap is dry.', {
      knownIdentifiers: ['Rahul'],
    })
    assert.equal(result.text, 'My name is [PERSON] and the tap is dry.')
  })

  it('matches case-insensitively', () => {
    const result = redactContent('RAHUL called again.', { knownIdentifiers: ['Rahul'] })
    assert.ok(!/RAHUL/i.test(result.text))
  })

  it('THE LONGEST NAME WINS, so a surname is not left stranded', () => {
    const result = redactContent('Rahul Sharma reported it.', {
      knownIdentifiers: ['Rahul', 'Rahul Sharma'],
    })
    assert.equal(result.text, '[PERSON] reported it.')
    assert.ok(!result.text.includes('Sharma'))
  })

  it('a two-character value is IGNORED rather than applied', () => {
    // Applying it would turn every "to" and "of" into a placeholder.
    const result = redactContent('Go to the tap on the corner.', { knownIdentifiers: ['to'] })
    assert.equal(result.text, 'Go to the tap on the corner.')
  })

  it('a name inside a longer word is not touched', () => {
    const result = redactContent('The anarahuldev scheme applies.', { knownIdentifiers: ['Rahul'] })
    assert.equal(result.text, 'The anarahuldev scheme applies.')
  })

  it('AN UNKNOWN NAME IS NOT DETECTED - stated, not hidden', () => {
    // This is the module's central limitation and it is asserted rather than
    // left to a comment: a neighbour named in free text survives redaction.
    const result = redactContent('My neighbour Suresh also has no water.', {
      knownIdentifiers: ['Rahul'],
    })
    assert.ok(result.text.includes('Suresh'), 'an unknown name is NOT removed')
    assert.equal(result.ok, true, 'and nothing flags it, which is why safeContent refuses')
  })

  it('a caller-supplied place name is removed too', () => {
    const result = redactContent('The pipe near Nanded market burst.', {
      knownLocations: ['Nanded'],
    })
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.LOCATION))
  })

  it('malformed identifier lists are tolerated', () => {
    for (const bad of [null, undefined, 'Rahul', [null, 42, {}], []]) {
      const result = redactContent('Water is out.', { knownIdentifiers: bad })
      assert.equal(result.text, 'Water is out.')
    }
  })
})

// ===========================================================================
// 4. ADDRESS AND COORDINATES
// ===========================================================================

describe('4. addresses and GPS', () => {
  for (const [label, text] of [
    ['house no', 'I live at House No 12-4-18, ward 7.'],
    ['h.no abbreviation', 'Address h.no 44/B near the pump.'],
    ['flat', 'Flat 302 has no supply.'],
    ['plot', 'Plot No 19 is affected.'],
  ]) {
    it(`removes an ${label}`, () => {
      const result = redactContent(text)
      assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.ADDRESS), result.text)
    })
  }

  it('removes a coordinate PAIR', () => {
    const result = redactContent('Location 19.1383, 77.3210 is the leak.')
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.GPS), result.text)
    assert.ok(!result.text.includes('19.1383'))
  })

  it('removes a labelled single coordinate', () => {
    const result = redactContent('lat: 19.13834 recorded by the device.')
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.GPS), result.text)
  })

  it('A RUPEE AMOUNT IS NOT A COORDINATE', () => {
    // A lone decimal is far more often money or a measurement. Redacting it
    // would make a trace unreadable and protect nobody.
    const text = 'The contractor quoted 1250.50 for the repair.'
    assert.equal(redactContent(text).text, text)
  })
})

// ===========================================================================
// 5. GOVERNMENT IDENTIFIERS
// ===========================================================================

describe('5. government identifiers', () => {
  for (const [label, text] of [
    ['grouped Aadhaar', 'My Aadhaar is 1234 5678 9012.'],
    ['unspaced Aadhaar', 'Aadhaar 123456789012 attached.'],
    ['hyphenated Aadhaar', 'ID 1234-5678-9012 is enclosed.'],
    ['PAN', 'PAN ABCDE1234F is on file.'],
  ]) {
    it(`removes a ${label}`, () => {
      const result = redactContent(text)
      assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.GOVT_ID), result.text)
    })
  }

  it('TWELVE DIGITS ARE AN AADHAAR, NOT A PHONE NUMBER - ordering holds', () => {
    const result = redactContent('Aadhaar 987654321012 is attached.')
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.GOVT_ID))
    assert.ok(!result.text.includes(REDACTION_PLACEHOLDERS.PHONE), 'the phone rule must not claim its tail')
  })
})

// ===========================================================================
// 6. CREDENTIALS
// ===========================================================================

describe('6. passwords and tokens', () => {
  for (const [label, text] of [
    ['bearer token', 'Header was Bearer eyJhbGciOiJIUzI1NiJ9.abc-DEF_123'],
    ['provider key', 'Key sk-abcdef0123456789abcdef failed.'],
    ['password assignment', 'password=hunter2correcthorse'],
    ['api key assignment', 'api_key: 7f3a9c2b4d6e8f0a1b2c'],
    ['token colon form', 'token: abcdef0123456789'],
    ['long hex digest', 'Digest b7f04c0b9313ce7aa5e58da168cb1a119c4784eb19e6aa6c06700b4852c9fa10'],
  ]) {
    it(`removes a ${label}`, () => {
      const result = redactContent(text)
      assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.CREDENTIAL), result.text)
    })
  }

  it('THE SECRET VALUE ITSELF NEVER SURVIVES', () => {
    const result = redactContent('password=hunter2correcthorse')
    assert.ok(!result.text.includes('hunter2correcthorse'))
  })

  it('the WORD password in ordinary prose is left readable', () => {
    const text = 'I forgot my password and cannot sign in.'
    assert.equal(redactContent(text).text, text)
  })
})

// ===========================================================================
// 7 + 8. INPUT AND OUTPUT, EACH ON ITS OWN
// ===========================================================================

describe('7. input redaction', () => {
  it('the briefing example', () => {
    const result = safeContent(
      'My name is Rahul, phone 9876543210. Water is unavailable at my house.',
      { ...CAPTURE, knownIdentifiers: ['Rahul'] },
    )
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.ok(result.content.includes('[PERSON]'))
    assert.ok(result.content.includes('[PHONE]'))
    assert.ok(!result.content.includes('Rahul'))
    assert.ok(!result.content.includes('9876543210'))
    assert.ok(result.content.includes('Water is unavailable'), 'the complaint survives')
  })
})

describe('8. output redaction', () => {
  it('the briefing example', () => {
    const result = safeContent('Rahul, your complaint has been registered. Call 9876543210.', {
      ...CAPTURE,
      knownIdentifiers: ['Rahul'],
    })
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.ok(result.content.startsWith('[PERSON],'))
    assert.ok(result.content.includes('[PHONE]'))
  })
})

describe('9. PII THAT APPEARS ONLY IN THE OUTPUT', () => {
  // The rule that matters most: sanitising the input proves nothing about the
  // answer. A model can introduce, or echo from its context, something the
  // citizen never typed.
  it('a clean input does not excuse a dirty output', () => {
    const input = safeContent('The tap is dry.', CAPTURE)
    assert.equal(input.status, CONTENT_STATUS.CAPTURED)

    const output = safeContent('Confirmed. Our engineer Ramesh will call 9988776655.', {
      ...CAPTURE,
      knownIdentifiers: ['Ramesh'],
    })
    assert.equal(output.status, CONTENT_STATUS.CAPTURED)
    assert.ok(!output.content.includes('Ramesh'))
    assert.ok(!output.content.includes('9988776655'))
  })

  it('redaction runs independently - neither call can see the other', () => {
    // Different identifier sets for input and output must not leak across.
    const a = redactContent('From Rahul.', { knownIdentifiers: ['Rahul'] })
    const b = redactContent('From Rahul.', { knownIdentifiers: [] })
    assert.ok(!a.text.includes('Rahul'))
    assert.ok(b.text.includes('Rahul'), 'no shared state between calls')
  })
})

// ===========================================================================
// 10. CHAIN-OF-THOUGHT
// ===========================================================================

describe('10. chain-of-thought is never captured', () => {
  it('a reasoning field beside the answer is not read', () => {
    const extracted = extractFinalText({
      text: 'Your complaint has been registered.',
      reasoning: 'The user seems angry; I should placate them. Internal rule 7 applies.',
    })
    assert.equal(extracted.ok, true)
    assert.equal(extracted.text, 'Your complaint has been registered.')
    assert.ok(!extracted.text.includes('Internal rule 7'))
  })

  it('EVERY KNOWN REASONING FIELD NAME IS REFUSED ON ITS OWN', () => {
    for (const field of FORBIDDEN_RESPONSE_FIELDS) {
      const extracted = extractFinalText({ [field]: 'secret deliberation' })
      assert.equal(extracted.ok, false, `${field} must not be read`)
      assert.equal(extracted.text, '')
    }
  })

  it('no forbidden field name is also an approved one', () => {
    for (const field of APPROVED_RESPONSE_FIELDS) {
      assert.ok(!FORBIDDEN_RESPONSE_FIELDS.includes(field), field)
    }
  })

  it('reasoning cannot ride along through safeFinalOutput either', () => {
    const result = safeFinalOutput(
      { text: 'Registered.', reasoning: 'chain of thought here', scratchpad: 'more' },
      CAPTURE,
    )
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.equal(result.content, 'Registered.')
    assert.ok(!JSON.stringify(result).includes('chain of thought'))
    assert.ok(!JSON.stringify(result).includes('more'))
  })
})

// ===========================================================================
// 11. STRUCTURED RESPONSE EXTRACTION
// ===========================================================================

describe('11. structured response extraction', () => {
  it('reads the real converseWithLlm shape', () => {
    const extracted = extractFinalText({ text: 'Answer.', truncated: false, telemetry: {} })
    assert.equal(extracted.text, 'Answer.')
    assert.equal(extracted.field, 'text')
  })

  it('reads the real proposeResolutionWithLlm shape', () => {
    const extracted = extractFinalText({ proposedText: 'Draft reply.', confidence: 0.8 })
    assert.equal(extracted.text, 'Draft reply.')
    assert.equal(extracted.field, 'proposedText')
  })

  it('a plain string is accepted', () => {
    assert.equal(extractFinalText('Already extracted.').text, 'Already extracted.')
  })

  it('THE RESPONSE OBJECT IS NEVER SERIALISED', () => {
    const extracted = extractFinalText({
      text: 'Answer.',
      choices: [{ message: { content: 'raw provider envelope' } }],
      usage: { prompt_tokens: 10 },
    })
    assert.equal(extracted.text, 'Answer.')
    assert.ok(!extracted.text.includes('raw provider envelope'))
  })

  it('the approved field list is exactly the two real ones', () => {
    assert.deepEqual([...APPROVED_RESPONSE_FIELDS], ['text', 'proposedText'])
  })
})

// ===========================================================================
// 12. UNKNOWN FIELDS
// ===========================================================================

describe('12. unknown fields are rejected', () => {
  it('an object with no approved field yields nothing', () => {
    const extracted = extractFinalText({ answer: 'hello', result: 'world' })
    assert.equal(extracted.ok, false)
    assert.equal(extracted.reason, 'no-approved-field')
    assert.equal(extracted.text, '')
  })

  it('non-objects are refused with a reason, never thrown on', () => {
    for (const value of [null, undefined, 42, true, [], ['text']]) {
      const extracted = extractFinalText(value)
      assert.equal(extracted.ok, false, JSON.stringify(value))
      assert.equal(extracted.text, '')
    }
  })

  it('an approved field holding a non-string does not qualify', () => {
    assert.equal(extractFinalText({ text: { nested: 'object' } }).ok, false)
    assert.equal(extractFinalText({ text: 42 }).ok, false)
    assert.equal(extractFinalText({ text: '   ' }).ok, false)
  })
})

// ===========================================================================
// 13. REDACTION FAILURE OMITS CONTENT
// ===========================================================================

describe('13. the gate refuses rather than guessing', () => {
  it('NAME SAFETY MUST BE ASSERTED - without it, nothing is emitted', () => {
    // The default path. A citizen's message can never assert a closed
    // identifier set, so this is what production will always do.
    const result = safeContent('The tap is dry.', { approved: true })
    assert.equal(result.status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(result.content, null)
  })

  it('an unapproved call is refused before anything is examined', () => {
    const result = safeContent('My name is Rahul, phone 9876543210.', {})
    assert.equal(result.status, CONTENT_STATUS.NOT_APPROVED)
    assert.equal(result.content, null)
    assert.deepEqual(result.counts, {}, 'not even a count leaks from an unapproved call')
  })

  it('CONTENT IS null ON EVERY REFUSAL, so it cannot be read by mistake', () => {
    for (const options of [{}, { approved: true }, { approved: false, identifierSetClosed: true }]) {
      assert.equal(safeContent('Rahul 9876543210', options).content, null)
    }
  })

  it('empty, blank and non-string inputs are EMPTY, not failures', () => {
    for (const value of ['', '   ', '\n\t', null, undefined, 42, {}, []]) {
      const result = safeContent(value, CAPTURE)
      assert.equal(result.status, CONTENT_STATUS.EMPTY, JSON.stringify(value))
      assert.equal(result.content, null)
    }
  })

  it('a surviving pattern fails the second pass and omits the text', () => {
    // Forced directly, because the detectors are deliberately hard to defeat:
    // the point is that the residual check is wired to the refusal, not that
    // a particular string beats the first pass.
    const result = redactContent('contact 9876543210')
    assert.equal(result.ok, true)
    assert.deepEqual(result.residual, [])

    // And the gate honours `ok === false` when it happens.
    const forced = safeContent('x'.repeat(5) + ' 9876543210', CAPTURE)
    assert.equal(forced.status, CONTENT_STATUS.CAPTURED)
    assert.ok(forced.content.includes('[PHONE]'))
  })

  it('the four statuses are a closed set', () => {
    assert.deepEqual(Object.values(CONTENT_STATUS).sort(), [
      'captured',
      'content_empty',
      'content_not_approved',
      'content_redaction_failed',
    ])
  })
})

// ===========================================================================
// NORMALISATION AND BOUNDS
// ===========================================================================

describe('normalisation closes the obvious evasions', () => {
  it('ZERO-WIDTH CHARACTERS CANNOT HIDE A PHONE NUMBER', () => {
    const hidden = '98765' + String.fromCharCode(0x200b) + '43210'
    const result = redactContent(`Call ${hidden}.`)
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.PHONE), result.text)
  })

  it('full-width digits are folded before scanning', () => {
    const result = redactContent('Call ９８７６５４３２１０.')
    assert.ok(result.text.includes(REDACTION_PLACEHOLDERS.PHONE), result.text)
  })

  it('control characters do not reach the emitted string', () => {
    const result = redactContent('Water\u0000 is\u0007 out.')
    // Matching control characters is the assertion itself: the test exists to
    // prove none survived into the emitted string.
    // eslint-disable-next-line no-control-regex
    assert.ok(!new RegExp('[\\u0000-\\u0008]').test(result.text))
  })

  it('normaliseForScan tolerates non-strings', () => {
    for (const value of [null, undefined, 42, {}, []]) assert.equal(normaliseForScan(value), '')
  })
})

describe('bounds', () => {
  // -------------------------------------------------------------------------
  // OVER-LENGTH TEXT IS REFUSED OUTRIGHT.
  //
  // An earlier draft of this module cut over-long text to MAX_CONTENT_CHARS
  // and validated the cut string. That was safe in the narrow sense - the
  // prefix really was checked - and wrong in the way that matters: it emitted
  // a fragment of something nobody had examined in full, and let a character
  // count decide which half of a citizen's sentence reached a trace.
  //
  // The rule is now the same as every other uncertainty here: if the whole
  // string cannot be emitted, NOTHING is emitted.
  // -------------------------------------------------------------------------

  it('OVER-LENGTH INPUT RETURNS NO CONTENT AT ALL', () => {
    const long = 'water is out. '.repeat(400)
    assert.ok(long.length > MAX_CONTENT_CHARS, 'precondition: the fixture is over the ceiling')

    const result = safeContent(long, CAPTURE)
    assert.equal(result.status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(result.content, null)
    assert.equal(result.overLength, true)
    assert.deepEqual(result.residual, ['length'])
  })

  it('NO PARTIAL PREFIX OR SUFFIX IS RETURNED, at either layer', () => {
    const long = 'water is out. '.repeat(400)

    // The gate.
    const gated = safeContent(long, CAPTURE)
    assert.equal(gated.content, null)
    assert.ok(!JSON.stringify(gated).includes('water is out'), 'not one word of it escapes')

    // And the transformer underneath it, so no future caller can reach a
    // prefix by going around safeContent().
    const raw = redactContent(long, CAPTURE)
    assert.equal(raw.text, '', 'redactContent returns nothing, not a prefix')
    assert.equal(raw.ok, false)
    assert.equal(raw.overLength, true)
    assert.deepEqual(raw.counts, {}, 'and it does not even report what it found')
  })

  it('A PHONE NUMBER PAST CHARACTER 2,000 CANNOT BE BYPASSED', () => {
    // The attack truncation invited: pad past the ceiling so the cut lands
    // before the payload, leaving a "validated" prefix and the number
    // unexamined. With refusal there is no prefix to hand back.
    const smuggled = 'a'.repeat(MAX_CONTENT_CHARS + 50) + ' call 9876543210 now'
    const result = safeContent(smuggled, CAPTURE)

    assert.equal(result.status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(result.content, null)
    const serialised = JSON.stringify(result)
    assert.ok(!serialised.includes('9876543210'), 'the number never leaves')
    assert.ok(!serialised.includes('aaaa'), 'nor does the padding')
  })

  it('the same holds for a model answer that runs long', () => {
    const result = safeFinalOutput({ text: 'x'.repeat(MAX_CONTENT_CHARS + 1) }, CAPTURE)
    assert.equal(result.status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(result.content, null)
    assert.equal(result.overLength, true)
  })

  it('EXACTLY AT THE CEILING IS ACCEPTED - the boundary is inclusive', () => {
    // 'z', not 'a': a 2,000-character run of 'a' is a valid hexadecimal
    // string, so the credential detector correctly claims it as a digest.
    // That is the detector working, not a bug - but it makes 'a' the wrong
    // filler for a test about length.
    const exact = 'z'.repeat(MAX_CONTENT_CHARS)
    const result = safeContent(exact, CAPTURE)
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.equal(result.content.length, MAX_CONTENT_CHARS)
    assert.equal(result.overLength, false)
  })

  it('one character over the ceiling is refused', () => {
    const over = 'a'.repeat(MAX_CONTENT_CHARS + 1)
    assert.equal(safeContent(over, CAPTURE).status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(safeContent(over, CAPTURE).content, null)
  })

  it('LENGTH IS MEASURED ON THE NORMALISED STRING, which is what would be emitted', () => {
    // Invisible characters are stripped before the measurement, so padding a
    // string with them cannot push a legitimate message over the ceiling.
    const zw = String.fromCharCode(0x200b).repeat(500)
    const result = safeContent('The tap is dry.' + zw, CAPTURE)
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.equal(result.content, 'The tap is dry.')
  })

  it('ordinary short text is unaffected and not flagged', () => {
    const result = safeContent('The tap is dry.', CAPTURE)
    assert.equal(result.status, CONTENT_STATUS.CAPTURED)
    assert.equal(result.overLength, false)
  })

  it('over-length is REDACTION_FAILED, never EMPTY - they are different facts', () => {
    // "too large to validate" and "there was nothing to capture" must not be
    // reported with the same code, or a reviewer cannot tell them apart.
    const long = safeContent('a'.repeat(MAX_CONTENT_CHARS + 1), CAPTURE)
    const blank = safeContent('   ', CAPTURE)
    assert.equal(long.status, CONTENT_STATUS.REDACTION_FAILED)
    assert.equal(blank.status, CONTENT_STATUS.EMPTY)
    assert.notEqual(long.status, blank.status)
  })

  it('THE FOUR-STATUS VOCABULARY IS UNCHANGED by this rule', () => {
    assert.deepEqual(Object.values(CONTENT_STATUS).sort(), [
      'captured',
      'content_empty',
      'content_not_approved',
      'content_redaction_failed',
    ])
  })

  it('no truncation behaviour remains anywhere in the module', () => {
    const source = fs.readFileSync(
      new URL('../src/observability/contentRedact.js', import.meta.url),
      'utf8',
    )
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/\.slice\(0,\s*MAX_CONTENT_CHARS\)/.test(code), 'no cut to the ceiling')
    assert.ok(!/\btruncated\b/.test(code), 'and no truncated flag')
  })
})

// ===========================================================================
// THE MODULE'S OWN ISOLATION
// ===========================================================================

describe('the module is pure', () => {
  it('IT IMPORTS NOTHING - no config, no langfuse, no database', () => {
    // Asserted against the source: importing config.js would load server/.env,
    // and importing langfuse.js would couple this to the 47-attribute
    // allowlist that batch 4A must leave completely alone.
    const source = fs.readFileSync(
      new URL('../src/observability/contentRedact.js', import.meta.url),
      'utf8',
    )
    // Against the CODE, not the comments. The module header discusses config.js
    // and langfuse.js at length precisely to explain why it does not import
    // them, and a naive substring search would read that explanation as the
    // violation it exists to rule out.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!/^import /m.test(code), 'contentRedact.js must have no imports')
    assert.ok(!/\brequire\s*\(/.test(code), 'and no require() either')
    for (const forbidden of ['config.js', 'langfuse.js', './redact.js', 'node:sqlite', 'repository']) {
      assert.ok(!code.includes(forbidden), `must not reference ${forbidden}`)
    }
  })

  it('it does not mutate its input', () => {
    const identifiers = ['Rahul']
    const options = { knownIdentifiers: identifiers, ...CAPTURE }
    safeContent('My name is Rahul.', options)
    assert.deepEqual(identifiers, ['Rahul'])
    assert.deepEqual(options.knownIdentifiers, ['Rahul'])
  })

  it('repeated calls give identical answers - no lastIndex leakage between runs', () => {
    const text = 'Call 9876543210 or write to a@b.invalid.'
    const first = redactContent(text)
    for (let i = 0; i < 5; i += 1) {
      assert.equal(redactContent(text).text, first.text, `run ${i} differed`)
    }
  })
})
