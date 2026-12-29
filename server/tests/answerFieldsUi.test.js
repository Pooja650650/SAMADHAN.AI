import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// THE CITIZEN'S VIEW OF A LIVE SCHEMA CHANGE (extension 01, frontend).
//
// TWO KINDS OF CHECK, KEPT APART, exactly as citizenPortalUx.test.js does it:
//
//   * The pure helper (src/user/answerFields.js) is IMPORTED AND RUN.
//   * The screens are STATIC SOURCE ASSERTIONS. This repository has no
//     frontend test runner and adding one would be a new dependency. They
//     prove the source cannot do a given wrong thing. They do NOT prove what
//     React paints, how it looks, keyboard behaviour on a real phone, or how
//     Devanagari renders. Those need a browser and a person, and have not
//     been done.
//
// THE CLAIM THAT MATTERS MOST, and the one the static checks exist for:
//
//     NO QUESTION IS HARDCODED ANYWHERE IN THE FRONTEND.
//
// "Live means both take effect while the app is running, without a code
// change." A field id, prompt or range baked into a component would make that
// false the next time a policy version shipped a new question.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')

const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

/**
 * Source with comments removed.
 *
 * THE HARDCODING CHECKS BELOW RUN ON THIS, NOT ON THE RAW FILE. A comment that
 * EXPLAINS why a range comes from the API - "offers 1..100 because the API said
 * so" - is documentation doing its job; the same digits in an expression would
 * be the defect. Stripping comments is what makes the check mean "the code
 * cannot do this" rather than "nobody may mention it".
 */
const code = (relative) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ')

const {
  buildAnswersPayload,
  coerceAnswer,
  errorsByField,
  isBlank,
  isPayloadEmpty,
  outstandingCount,
  renderHints,
  retainDraft,
} = await import(pathToFileURL(path.join(frontend, 'user', 'answerFields.js')).href)

// ===========================================================================
// 1. Render hints: reading the API's constraint, never inventing one
// ===========================================================================

describe('renderHints: the constraint string becomes input attributes', () => {
  it('an integer range becomes min and max', () => {
    assert.deepEqual(renderHints('integer', '1..100'), { min: 1, max: 100, choices: [] })
  })

  it('THE NARROWED V4 RANGE IS WHAT GETS SHOWN', () => {
    // The component never remembers 1..500; it draws whatever arrived.
    assert.equal(renderHints('integer', '1..500').max, 500)
    assert.equal(renderHints('integer', '1..100').max, 100)
  })

  it('an enum becomes its choices, in order', () => {
    assert.deepEqual(renderHints('enum', 'morning|afternoon|night').choices, [
      'morning',
      'afternoon',
      'night',
    ])
  })

  it('the V3 widening of impact needs no frontend change', () => {
    assert.deepEqual(renderHints('enum', 'single|street|area|district').choices, [
      'single',
      'street',
      'area',
      'district',
    ])
  })

  it('AN UNREADABLE CONSTRAINT STILL RENDERS THE FIELD', () => {
    // Refusing to draw a question the policy requires would be worse than
    // drawing it as a plain box.
    for (const value of ['lots', '', null, undefined, '5..1']) {
      const hints = renderHints('integer', value)
      assert.equal(hints.min, null, JSON.stringify(value))
      assert.equal(hints.max, null)
    }
  })

  it('text and boolean take no hints', () => {
    assert.deepEqual(renderHints('text', null), { min: null, max: null, choices: [] })
    assert.deepEqual(renderHints('boolean', null), { min: null, max: null, choices: [] })
  })

  it('negative ranges are read correctly', () => {
    assert.deepEqual(renderHints('integer', '-5..5'), { min: -5, max: 5, choices: [] })
  })
})

// ===========================================================================
// 2. Coercion: an <input> gives a string; the API wants JSON
// ===========================================================================

describe('coerceAnswer: the form-to-JSON boundary', () => {
  it('AN INTEGER FIELD SENDS A NUMBER, not the string the box produced', () => {
    assert.strictEqual(coerceAnswer('integer', '42'), 42)
    assert.strictEqual(coerceAnswer('integer', 42), 42)
    assert.strictEqual(coerceAnswer('integer', '-7'), -7)
  })

  it('A BOOLEAN FIELD SENDS true/false, not "true"/"false"', () => {
    assert.strictEqual(coerceAnswer('boolean', 'true'), true)
    assert.strictEqual(coerceAnswer('boolean', 'false'), false)
    assert.strictEqual(coerceAnswer('boolean', true), true)
  })

  it('NONSENSE IS PASSED THROUGH, NEVER GUESSED AT', () => {
    // "12abc" is not silently read as 12. The server refuses it and explains;
    // inventing an answer the citizen did not give would be worse.
    assert.strictEqual(coerceAnswer('integer', '12abc'), '12abc')
    assert.strictEqual(coerceAnswer('integer', '3.5'), '3.5')
    assert.strictEqual(coerceAnswer('boolean', 'maybe'), 'maybe')
  })

  it('blank means UNANSWERED, so nothing is sent for it', () => {
    for (const value of ['', '   ', null, undefined]) {
      assert.strictEqual(coerceAnswer('text', value), undefined, JSON.stringify(value))
      assert.strictEqual(coerceAnswer('integer', value), undefined)
      assert.strictEqual(coerceAnswer('boolean', value), undefined)
    }
  })

  it("a citizen's spacing is not rewritten", () => {
    assert.strictEqual(coerceAnswer('text', '  Market gate  '), '  Market gate  ')
  })

  it('an unsafe integer is not silently truncated', () => {
    const huge = '99999999999999999999'
    assert.strictEqual(coerceAnswer('integer', huge), huge)
  })

  it('isBlank agrees', () => {
    assert.equal(isBlank(''), true)
    assert.equal(isBlank('  '), true)
    assert.equal(isBlank(undefined), true)
    assert.equal(isBlank('x'), false)
    assert.equal(isBlank(false), false, 'false is an ANSWER, not an absence')
  })
})

// ===========================================================================
// 3. The payload
// ===========================================================================

describe('buildAnswersPayload: only what was filled in', () => {
  const questions = [
    { fieldId: 'landmark', type: 'text' },
    { fieldId: 'affected_sites', type: 'integer' },
    { fieldId: 'recurring', type: 'boolean' },
  ]

  it('ANSWERING TWO OF THREE SENDS TWO', () => {
    const payload = buildAnswersPayload(questions, { landmark: 'Gate', affected_sites: '4' })
    assert.deepEqual(payload, { landmark: 'Gate', affected_sites: 4 })
    assert.equal('recurring' in payload, false, 'unanswered stays genuinely unanswered')
  })

  it('false is sent, because false is an answer', () => {
    const payload = buildAnswersPayload(questions, { recurring: 'false' })
    assert.deepEqual(payload, { recurring: false })
  })

  it('an empty form produces an empty payload the caller can refuse to send', () => {
    const payload = buildAnswersPayload(questions, {})
    assert.deepEqual(payload, {})
    assert.equal(isPayloadEmpty(payload), true)
    assert.equal(isPayloadEmpty({ landmark: 'Gate' }), false)
  })

  it('a draft value for a question no longer asked is not sent', () => {
    const payload = buildAnswersPayload([{ fieldId: 'landmark', type: 'text' }], {
      landmark: 'Gate',
      time_band: 'morning',
    })
    assert.deepEqual(payload, { landmark: 'Gate' })
  })
})

// ===========================================================================
// 4. Keeping what the citizen typed
// ===========================================================================

describe('retainDraft: nobody retypes what they already told us', () => {
  it('A REFUSED ANSWER STAYS IN ITS BOX', () => {
    // The whole point: the citizen is asked to CORRECT 900, so 900 must still
    // be there to correct.
    const draft = { affected_sites: '900', landmark: 'Gate' }
    const stillAsked = [{ fieldId: 'affected_sites', type: 'integer', why: 'INVALID' }]
    assert.deepEqual(retainDraft(draft, stillAsked), { affected_sites: '900' })
  })

  it('an accepted answer drops out of the draft with its question', () => {
    const draft = { landmark: 'Gate', days_seen: '3' }
    const stillAsked = [{ fieldId: 'days_seen' }]
    assert.deepEqual(retainDraft(draft, stillAsked), { days_seen: '3' })
  })

  it('A POLICY CHANGE THAT RESHAPES THE LIST LOSES NOTHING STILL RELEVANT', () => {
    const draft = { landmark: 'Gate', access_blocked: 'true' }
    const afterUpdate = [{ fieldId: 'landmark' }, { fieldId: 'days_seen' }]
    assert.deepEqual(retainDraft(draft, afterUpdate), { landmark: 'Gate' })
  })

  it('an empty question list clears the draft, and nothing throws', () => {
    assert.deepEqual(retainDraft({ a: 1 }, []), {})
    assert.deepEqual(retainDraft(undefined, undefined), {})
  })
})

describe('errorsByField: the server is the only author of an error', () => {
  it('indexes INVALID messages by field', () => {
    const errors = errorsByField([
      { fieldId: 'affected_sites', why: 'INVALID', message: 'expected a whole number between 1 and 100' },
      { fieldId: 'days_seen', why: 'MISSING', message: null },
    ])
    assert.deepEqual(errors, {
      affected_sites: 'expected a whole number between 1 and 100',
    })
    assert.equal('days_seen' in errors, false, 'unanswered is not an error')
  })

  it('an INVALID question with no message contributes nothing rather than a blank', () => {
    assert.deepEqual(errorsByField([{ fieldId: 'x', why: 'INVALID' }]), {})
  })

  it('tolerates junk', () => {
    assert.deepEqual(errorsByField(undefined), {})
    assert.deepEqual(errorsByField([null]), {})
  })
})

describe('outstandingCount', () => {
  it('is null when nothing is owed, so a caller renders nothing', () => {
    assert.equal(outstandingCount([]), null)
    assert.equal(outstandingCount(undefined), null)
    assert.equal(outstandingCount([{ fieldId: 'a' }, { fieldId: 'b' }]), 2)
  })
})

// ===========================================================================
// 5. Static source assertions
// ===========================================================================

describe('the frontend hardcodes NO policy question', () => {
  const sources = [
    'user/AnswerQuestions.jsx',
    'user/answerFields.js',
    'user/UserNewComplaint.jsx',
    'user/UserComplaintDetail.jsx',
  ]

  it('names no field id from any supplied version', () => {
    // Every field id in V2, V3 and V4. If one appears in a component, that
    // component has stopped being driven by the policy.
    const fieldIds = [
      'landmark',
      'affected_sites',
      'recurring',
      'impact',
      'time_band',
      'access_blocked',
      'days_seen',
      'channel',
    ]
    for (const relative of sources) {
      const body = code(relative)
      for (const fieldId of fieldIds) {
        assert.ok(
          !body.includes(`'${fieldId}'`) && !body.includes(`"${fieldId}"`),
          `${relative} must not name the policy field ${fieldId}`,
        )
      }
    }
  })

  it('names no prompt text and no enum choice', () => {
    const literals = [
      'Nearest public landmark',
      'How many sites are affected',
      'Has this happened before',
      'How widespread',
      'Preferred reply channel',
      'morning|afternoon|night',
      'portal|sms|email',
    ]
    for (const relative of sources) {
      const body = code(relative)
      for (const literal of literals) {
        assert.ok(!body.includes(literal), `${relative} must not hardcode "${literal}"`)
      }
    }
  })

  it('names no range from any version', () => {
    for (const relative of sources) {
      const body = code(relative)
      for (const range of ['1..500', '1..100', '1..365']) {
        assert.ok(!body.includes(range), `${relative} must not hardcode the range ${range}`)
      }
    }
  })
})

describe('AnswerQuestions.jsx: the contract it keeps', () => {
  const body = read('user/AnswerQuestions.jsx')

  it('renders every one of the four field types', () => {
    for (const type of ['boolean', 'enum', 'integer']) {
      assert.ok(body.includes(`question.type === '${type}'`), `handles ${type}`)
    }
    // text is the final fallback, so every type is drawable.
    assert.ok(body.includes('type="text"'), 'text falls through to a plain input')
    assert.ok(body.includes('type="number"'), 'integer uses a number input')
    assert.ok(body.includes('<select'), 'boolean and enum use a select')
  })

  it('MIN AND MAX COME FROM THE API, through renderHints', () => {
    assert.ok(body.includes('renderHints(question.type, question.constraint)'))
    assert.ok(body.includes('min={hints.min ?? undefined}'))
    assert.ok(body.includes('max={hints.max ?? undefined}'))
  })

  it('THE PROMPT IS THE API\'S, with the field id as a last resort only', () => {
    assert.ok(body.includes('question.prompt || question.fieldId'))
  })

  it('SHOWS THE SERVER\'S OWN ERROR SENTENCE for a refused answer', () => {
    assert.ok(body.includes('errorsByField(next)'), 'errors come from the reply')
    assert.ok(body.includes('error || '), 'the server sentence wins over the generic one')
  })

  it('KEEPS THE DRAFT across a submit', () => {
    assert.ok(body.includes('retainDraft(current, next)'))
  })

  it('KEEPS THE DRAFT when the request fails', () => {
    const catchBlock = body.slice(body.indexOf('} catch (requestError)'), body.indexOf('} finally'))
    assert.ok(!catchBlock.includes('setDraft'), 'a failure must never clear what was typed')
    assert.ok(!catchBlock.includes('setPending'), 'nor the questions being answered')
  })

  it('clears a stale field error as soon as that field is edited', () => {
    assert.ok(body.includes('setServerErrors((current)'))
  })

  it('REFUSES TO SEND AN EMPTY FORM rather than posting nothing', () => {
    assert.ok(body.includes('isPayloadEmpty(payload)'))
    assert.ok(body.includes("t('answers.err.empty')"))
  })

  it('renders nothing at all when nothing is owed and nothing was submitted', () => {
    assert.ok(body.includes('if (pending.length === 0)'))
    assert.ok(body.includes('if (!savedOnce) return null'))
  })

  it('every visible string goes through the translator', () => {
    // No bare English in JSX text position.
    for (const key of [
      'answers.title',
      'answers.intro',
      'answers.save',
      'answers.saving',
      'answers.choose',
      'answers.yes',
      'answers.no',
      'answers.allDone',
      'answers.err.empty',
      'answers.err.save',
      'answers.why.missing',
      'answers.why.invalid',
    ]) {
      assert.ok(body.includes(`'${key}'`), `uses ${key}`)
    }
  })
})

describe('the intake screen', () => {
  const body = read('user/UserNewComplaint.jsx')

  it('ASKS THE QUESTIONS ONLY AFTER THE COMPLAINT IS REGISTERED', () => {
    const created = body.indexOf('setCreated(result)')
    const asked = body.indexOf('api.getMyGrievanceQuestions')
    assert.ok(created > -1 && asked > created, 'the ticket exists before anything is asked')
  })

  it('A FAILED QUESTION FETCH NEVER BREAKS THE SUBMISSION', () => {
    const region = body.slice(body.indexOf('api.getMyGrievanceQuestions'))
    assert.ok(region.slice(0, 220).includes('catch'), 'the fetch is guarded')
  })

  it('clears the questions when the citizen starts another complaint', () => {
    // Sliced FROM the function, not from the first match anywhere in the file:
    // geo.clear() also appears earlier, which would have produced an empty
    // slice and a test that passed or failed for the wrong reason.
    const start = body.indexOf('function startAnother')
    assert.ok(start > -1, 'startAnother exists')
    const fn = body.slice(start, body.indexOf('geo.clear()', start))
    assert.ok(fn.includes('setQuestions([])'), 'a second complaint starts with no stale questions')
  })

  it('renders the block only when something is actually owed', () => {
    assert.ok(body.includes('questions.length > 0 && ('))
  })
})

describe('the complaint detail screen: where a live policy change shows up', () => {
  const body = read('user/UserComplaintDetail.jsx')

  it('RE-READS THE QUESTIONS ON EVERY VISIT', () => {
    // This is what makes a V3 or V4 activation visible on a complaint filed
    // under V2, without the citizen re-filing anything.
    assert.ok(body.includes('api.getMyGrievanceQuestions(id)'))
    const load = body.slice(body.indexOf('const load = useCallback'), body.indexOf('useEffect(() => {'))
    assert.ok(load.includes('setQuestions'), 'refilled by the loader, not once at mount')
  })

  it('a question-list failure never stops a citizen reading their case', () => {
    const load = body.slice(body.indexOf('const load = useCallback'), body.indexOf('useEffect(() => {'))
    const guarded = load.slice(load.indexOf('api.getMyGrievanceQuestions'))
    assert.ok(load.includes('catch'), 'guarded')
    assert.ok(guarded.includes('setQuestions([])') || load.includes('setQuestions([])'))
  })

  it('renders the block only when something is owed', () => {
    assert.ok(body.includes('questions.length > 0 && ('))
  })
})

describe('the API client', () => {
  const body = read('api/client.js')

  it('exposes exactly the two endpoints the server defines', () => {
    assert.ok(body.includes('/questions'), 'the read')
    assert.ok(body.includes('/answers'), 'the write')
    assert.ok(body.includes('getMyGrievanceQuestions'))
    assert.ok(body.includes('answerMyGrievance'))
  })

  it('sends answers under the `answers` key the route requires', () => {
    const region = body.slice(body.indexOf('answerMyGrievance'))
    assert.ok(region.slice(0, 260).includes('body: { answers }'))
  })

  it('ENCODES THE ID, so a crafted reference number cannot alter the path', () => {
    const region = body.slice(body.indexOf('getMyGrievanceQuestions'))
    assert.ok(region.slice(0, 400).includes('encodeURIComponent(id)'))
  })

  it('leaves createMyGrievance untouched for its three existing callers', () => {
    assert.ok(
      body.includes("createMyGrievance: (payload) => request('/my/grievances', { method: 'POST', body: payload })"),
      'the existing contract is unchanged',
    )
  })
})

describe('no backend logic was copied into the browser', () => {
  it('the frontend contains no validation vocabulary of its own', () => {
    // The server owns the verdict. A rejection reason appearing here would
    // mean a second opinion that drifts the moment a policy version changes.
    const body = read('user/answerFields.js') + read('user/AnswerQuestions.jsx')
    for (const token of [
      'OUT_OF_RANGE',
      'NOT_A_CHOICE',
      'NOT_AN_INTEGER',
      'NOT_A_BOOLEAN',
      'EMPTY_TEXT',
      'UNKNOWN_FIELD',
    ]) {
      assert.ok(!body.includes(token), `the browser must not re-implement ${token}`)
    }
  })

  it('answerFields.js is pure: no fetch, no storage, no React', () => {
    const body = read('user/answerFields.js')
    for (const token of ['fetch(', 'localStorage', 'useState', 'import {']) {
      assert.ok(!body.includes(token), `answerFields.js must not use ${token}`)
    }
  })
})
