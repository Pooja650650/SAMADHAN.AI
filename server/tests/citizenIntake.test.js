import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// The citizen assistant after the architecture change.
//
// WHAT CHANGED AND WHY IT IS TESTED HERE. The assistant used to ask the model
// for a JSON envelope carrying the reply, the draft, the missing fields and
// the decision to submit. The configured model cannot produce JSON - measured
// repeatedly, including against a one-line contract it still ignored - so the
// assistant answered nothing at all. The structured half now lives in
// agents/complaintDraft.js, a pure module with no model in it, and the model
// is asked only for prose.
//
// THE PREMISE OF EVERY TEST BELOW. Test mode strips the model credentials, so
// isLlmEnabled() is false and nothing here reaches a provider. That is not a
// limitation of these tests - it is the condition the architecture is supposed
// to survive. If the intake conversation works with no model reachable, then
// the model is genuinely not load-bearing for it, which is the claim.
//
// No webhook, no outbound request, temporary database only, index.js never
// imported.
// ---------------------------------------------------------------------------

const { config, cleanup, openDatabase } = await createTemporaryDatabase({
  label: 'citizenintake',
  unsetEnv: ['CHATBOT_WEBHOOK_URL'],
})
if (config.chatbot.webhookUrl) {
  cleanup()
  throw new Error('ABORT: a chatbot webhook is configured; this test must not make outbound calls.')
}

const { db } = await openDatabase()
const { requireAuth, requireRole } = await import('../src/auth.js')
const { chatRouter } = await import('../src/routes/chat.js')
const { HttpError } = await import('../src/errors.js')
const { isLlmEnabled } = await import('../src/llm.js')
const {
  REQUIRED_FIELDS,
  categoryFromText,
  isConfirmation,
  isDraftComplete,
  isRefusal,
  mergeDraft,
  missingFields,
  nextQuestionFor,
  readyToSubmit,
} = await import('../src/agents/complaintDraft.js')
const {
  MODEL_PROSE_LANGUAGES,
  REPLY_LANGUAGES,
  confirmPrompt,
  confirmedReply,
  declinedReply,
  guidanceFor,
  modelMayWrite,
  notUnderstood,
  questionFor,
  smallTalkFor,
} = await import('../src/agents/citizenReplies.js')

// ===========================================================================
// The premise
// ===========================================================================

describe('citizen intake: no model is reachable, and that is the point', () => {
  it('isLlmEnabled is false under test', () => {
    assert.equal(isLlmEnabled(), false)
  })
})

// ===========================================================================
// The deterministic layer - pure functions, no I/O
// ===========================================================================

describe('complaint draft: what a complaint needs', () => {
  it('the required fields are fixed and ordered', () => {
    assert.deepEqual([...REQUIRED_FIELDS], ['description', 'location', 'category'])
    assert.ok(Object.isFrozen(REQUIRED_FIELDS))
  })

  it('an empty draft is missing all of them, in that order', () => {
    assert.deepEqual(missingFields(null), ['description', 'location', 'category'])
    assert.equal(nextQuestionFor(null), 'description')
  })

  it('a field of whitespace counts as missing, not as filled', () => {
    const draft = { description: '   ', location: '', category: null }
    assert.deepEqual(missingFields(draft), ['description', 'location', 'category'])
  })
})

describe('complaint draft: nothing is invented', () => {
  it('a category is returned only when the citizen’s own words match', () => {
    assert.equal(categoryFromText('the streetlight is broken'), 'Infrastructure')
    assert.equal(categoryFromText('garbage has not been collected'), 'Sanitation')
    // No fallback. detectCategory has one for triage, where a guess is
    // reviewable; here a guess becomes the department a complaint is routed
    // to, with a citizen's name on it.
    assert.equal(categoryFromText('there is a problem'), null)
    assert.equal(categoryFromText(''), null)
    assert.equal(categoryFromText(null), null)
  })

  it('HINDI, MARATHI AND HINGLISH ARE CLASSIFIED, not left blank', () => {
    // The most ordinary complaint this portal will receive matched nothing at
    // all while the keyword table was English-only, so neither the rule engine
    // nor the assistant could name a department for it.
    assert.equal(categoryFromText('mere area mein 3 din se paani nahi aa raha'), 'Water Supply')
    assert.equal(categoryFromText('पानी नहीं आ रहा'), 'Water Supply')
    assert.equal(categoryFromText('कचरा उचलला नाही'), 'Sanitation')
    assert.equal(categoryFromText('बिजली नहीं है'), 'Electricity')
    assert.equal(categoryFromText('रस्त्यावर खड्डा आहे'), 'Infrastructure')
  })

  it('CAPITALISATION DOES NOT DEFEAT CLASSIFICATION', () => {
    // The keyword table is lowercase and the match is a substring test, so a
    // citizen typing normally was not being matched at all.
    assert.equal(categoryFromText('The Streetlight Is Broken'), 'Infrastructure')
    assert.equal(categoryFromText('PAANI NAHI AA RAHA'), 'Water Supply')
  })

  it('A PLACE NAME NEVER CHOOSES THE DEPARTMENT', () => {
    // A REGRESSION THIS TEST EXISTS TO CATCH, BECAUSE IT HAPPENED. The
    // category used to be read from the description AND the location, so a
    // complaint about "a problem outside my house" at "Ward 7, near the bus
    // stop" came out as Infrastructure - because 'bus stop' is an
    // Infrastructure keyword. An address says where a problem is, never what
    // it is.
    const draft = mergeDraft(
      { description: 'there is a problem outside my house', location: '' },
      'Ward 7, near the bus stop',
      { expecting: 'location' },
    )
    assert.equal(draft.location, 'Ward 7, near the bus stop')
    assert.equal(draft.category, null, 'the landmark must not have picked a department')
  })

  it('a free sentence is never mistaken for an address', () => {
    // Only the answer to a question that was asked becomes that field.
    const draft = mergeDraft(null, 'paani nahi aa raha', { expecting: null })
    assert.equal(draft.location, '')
    assert.match(draft.description, /paani nahi aa raha/)
  })

  it('the description accumulates the citizen’s own words, unrewritten', () => {
    let draft = mergeDraft(null, 'water has not come', {})
    draft = mergeDraft(draft, 'Ward 3', { expecting: 'location' })
    draft = mergeDraft(draft, 'for three days now', { expecting: 'category' })
    assert.match(draft.description, /water has not come/)
    assert.match(draft.description, /for three days now/)
  })

  it('a category named from the offered list is accepted as the answer', () => {
    const draft = mergeDraft(
      { description: 'something is wrong', location: 'Ward 2' },
      'Water Supply',
      { expecting: 'category' },
    )
    assert.equal(draft.category, 'Water Supply')
  })

  it('a category that is not on the list is refused', () => {
    const draft = mergeDraft(
      { description: 'something is wrong', location: 'Ward 2' },
      'Department of Everything',
      { expecting: 'category' },
    )
    assert.equal(draft.category, null)
  })

  it('AN INHERITED OBJECT KEY IS NOT A CATEGORY', () => {
    // The same own-property guard the rest of the system applies. A plain
    // lookup also reaches Object.prototype, so 'constructor' and '__proto__'
    // read as valid categories.
    for (const planted of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const draft = mergeDraft({ description: 'x', location: 'y', category: planted }, '', {})
      assert.equal(draft.category, null, `${planted} must not be a category`)
    }
  })
})

describe('complaint draft: confirmation is a whole message, matched against a closed list', () => {
  it('plain agreement is agreement, in all three languages', () => {
    for (const yes of ['yes', 'confirm', 'submit', 'haan', 'theek hai', 'हाँ', 'होय', 'ठीक आहे']) {
      assert.equal(isConfirmation(yes), true, `${yes} must be a yes`)
    }
  })

  it('A QUALIFIED YES IS NOT A YES', () => {
    // The draft it would file is the one the citizen just asked to change.
    // Filing a complaint is not something they can undo, so the cost of asking
    // twice sits far below the cost of filing something they did not agree to.
    for (const no of [
      'yes but can you change the address first',
      'yes, and also the streetlight',
      'maybe yes',
      'yes?',
      'I think so',
    ]) {
      assert.equal(isConfirmation(no), false, `${JSON.stringify(no)} must not be a yes`)
    }
  })

  it('"register a complaint" asks to begin, and is not a confirmation', () => {
    for (const begin of ['register karo', 'complaint register karo', 'file a complaint']) {
      assert.equal(isConfirmation(begin), false)
    }
  })

  it('a refusal is read as a refusal, not appended to the complaint', () => {
    for (const no of ['no', 'cancel', 'nahi', 'नहीं', 'नाही', 'नको', 'थांबा']) {
      assert.equal(isRefusal(no), true, `${no} must be a no`)
      assert.equal(isConfirmation(no), false)
    }
  })

  it('a refusal never becomes part of the description', () => {
    const draft = mergeDraft({ description: 'water problem', location: 'Ward 1' }, 'नाही', {})
    assert.equal(draft.description, 'water problem')
  })

  it('trailing punctuation does not defeat a yes', () => {
    assert.equal(isConfirmation('yes.'), true)
    assert.equal(isConfirmation('हाँ।'), true)
  })

  it('an empty message is neither', () => {
    assert.equal(isConfirmation(''), false)
    assert.equal(isRefusal(''), false)
    assert.equal(isConfirmation(null), false)
  })
})

describe('complaint draft: submission needs all three conditions', () => {
  const complete = {
    title: 'Water Supply issue at Ward 4',
    description: 'no water for three days',
    location: 'Ward 4',
    category: 'Water Supply',
  }

  it('a complete draft, shown, plus a yes', () => {
    assert.equal(readyToSubmit({ draft: complete, draftWasShown: true, message: 'yes' }), true)
  })

  it('AN INCOMPLETE DRAFT CANNOT BE SUBMITTED, however emphatic the yes', () => {
    const partial = { description: 'no water', location: '', category: null }
    assert.equal(readyToSubmit({ draft: partial, draftWasShown: true, message: 'yes' }), false)
  })

  it('A DRAFT THE CITIZEN HAS NOT SEEN CANNOT BE SUBMITTED', () => {
    // Agreeing to something not yet displayed is not agreement.
    assert.equal(readyToSubmit({ draft: complete, draftWasShown: false, message: 'yes' }), false)
  })

  it('and silence is not a yes', () => {
    assert.equal(readyToSubmit({ draft: complete, draftWasShown: true, message: '' }), false)
    assert.equal(readyToSubmit({ draft: complete, draftWasShown: true, message: 'ok what next' }), false)
  })

  it('isDraftComplete agrees with missingFields', () => {
    assert.equal(isDraftComplete(complete), true)
    assert.equal(isDraftComplete({ description: 'x' }), false)
  })
})

// ===========================================================================
// The written replies
// ===========================================================================

describe('citizen replies: every sentence exists in every supported language', () => {
  it('each field question is written in all three', () => {
    for (const field of REQUIRED_FIELDS) {
      for (const language of REPLY_LANGUAGES) {
        const text = questionFor(field, language)
        assert.equal(typeof text, 'string')
        assert.ok(text.length > 0, `${field}/${language} must be written out`)
      }
    }
  })

  it('and so is every outcome sentence', () => {
    for (const language of REPLY_LANGUAGES) {
      for (const fn of [confirmPrompt, confirmedReply, declinedReply, notUnderstood]) {
        assert.ok(fn(language).length > 0)
      }
    }
  })

  it('THE THREE LANGUAGES ARE ACTUALLY DIFFERENT TEXT', () => {
    // A table that quietly falls back to English in two of three languages
    // passes a "is it a non-empty string" check and fails a citizen.
    const texts = REPLY_LANGUAGES.map((language) => questionFor('location', language))
    assert.equal(new Set(texts).size, 3, 'each language must have its own sentence')
  })

  it('NO WRITTEN REPLY PROMISES A TIMELINE', () => {
    // Asked how long a water complaint takes, the model answered "typically
    // within a few weeks" - a service standard nobody gave it. The written
    // answers describe the process, which is knowable, and decline to promise
    // a date, which is not.
    const timeline = REPLY_LANGUAGES.map((language) => guidanceFor('how long', language)?.text ?? '')
    for (const text of timeline) {
      assert.ok(text.length > 0)
      assert.ok(!/\b\d+\s*(day|days|week|weeks|hour|hours)\b/i.test(text), `promised a duration: ${text}`)
    }
  })
})

describe('citizen replies: guidance is matched, never guessed', () => {
  it('the common questions are answered, in the language asked', () => {
    assert.equal(guidanceFor('how long does it take', 'en')?.id, 'timeline')
    assert.equal(guidanceFor('कितने दिन लगेंगे', 'hi')?.id, 'timeline')
    assert.equal(guidanceFor('what happens next', 'en')?.id, 'after-filing')
    assert.equal(guidanceFor('how do I track my complaint', 'en')?.id, 'track')
    assert.equal(guidanceFor('what can you do', 'en')?.id, 'what-can-you-do')
  })

  it('A QUESTION WITH NO WRITTEN ANSWER RETURNS NULL', () => {
    // Null is the honest result and the common one: a question this module has
    // no answer for must reach the model or the intake flow, not be answered
    // with the nearest template.
    assert.equal(guidanceFor('the pipeline near my house is leaking', 'en'), null)
    assert.equal(guidanceFor('', 'en'), null)
    assert.equal(guidanceFor(null, 'en'), null)
  })
})

describe('citizen replies: the model is only asked to write what it can write', () => {
  it('English only, and that is a measurement rather than a preference', () => {
    // Asked to write Hindi the model produced "मैं क्या लेखन करने की कोशिश
    // करता हूं?", and Marathi of the same quality. The remedy is a better
    // model, not a better prompt; several prompt shapes were tried.
    assert.deepEqual([...MODEL_PROSE_LANGUAGES], ['en'])
    assert.equal(modelMayWrite('en'), true)
    assert.equal(modelMayWrite('hi'), false)
    assert.equal(modelMayWrite('mr'), false)
  })

  it('A LANGUAGE THE MODEL CANNOT WRITE IS STILL FULLY SERVED', () => {
    // The gate must not become a way of answering a Hindi speaker with
    // nothing. Every sentence the conversation needs exists in all three.
    for (const language of REPLY_LANGUAGES) {
      assert.ok(questionFor('location', language).length > 0)
      assert.ok(confirmPrompt(language).length > 0)
      assert.ok(notUnderstood(language).length > 0)
    }
  })
})

// ===========================================================================
// The route, over HTTP, against the real auth middleware
// ===========================================================================

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/chat', requireAuth, requireRole('citizen'), chatRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({
      error: error.message,
      ...(error.details?.code ? { code: error.details.code } : {}),
    })
  })
  return app
}

async function withServer(fn) {
  const server = makeApp().listen(0, '127.0.0.1')
  openServers.add(server)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address()
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    openServers.delete(server)
  }
}

const NOW = '2026-12-24T10:30:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeUser(role, label) {
  const id = `u-${label}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, label, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token,
    id,
    NOW,
    FUTURE,
  )
  return { id, token }
}

const citizen = makeUser('citizen', 'intake')

const say = (base, body, token = citizen.token) =>
  fetch(`${base}/api/chat/message`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })

const countGrievances = () => db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n

describe('POST /api/chat/message: the assistant answers with no model at all', () => {
  it('A COMPLETE INTAKE CONVERSATION, START TO DRAFT, IN HINGLISH', async () => {
    await withServer(async (base) => {
      // Turn 1 - the problem. The assistant has what the problem is and asks
      // where, because that is the next missing field.
      const first = await (await say(base, { message: 'Mere area mein 3 din se paani nahi aa raha', language: 'hi' })).json()
      assert.equal(first.data.source, 'assistant-intake')
      assert.equal(first.data.draft.category, 'Water Supply')
      assert.deepEqual(first.data.missingFields, ['location'])
      assert.ok(first.data.reply.length > 0)
      assert.equal(first.data.readyToSubmit, false)

      // Turn 2 - the place. Now complete, so the draft comes back to be read.
      const second = await (
        await say(base, { message: 'Bhagyanagar, Nanded', language: 'hi', draft: first.data.draft })
      ).json()
      assert.equal(second.data.awaitingConfirmation, true)
      assert.equal(second.data.readyToSubmit, false, 'showing a draft is not submitting it')
      assert.equal(second.data.draft.location, 'Bhagyanagar, Nanded')
      assert.equal(second.data.draft.category, 'Water Supply')
      assert.ok(second.data.draft.title.length > 0)

      // Turn 3 - the yes.
      const third = await (
        await say(base, { message: 'haan', language: 'hi', draft: second.data.draft })
      ).json()
      assert.equal(third.data.confirmed, true)
      assert.equal(third.data.readyToSubmit, true)
      assert.equal(third.data.draft.category, 'Water Supply')
    })
  })

  it('THE CHAT ENDPOINT NEVER WRITES A GRIEVANCE, not even on a yes', async () => {
    // readyToSubmit is a signal to the client, which files through the
    // ordinary authenticated create route with its own validation. If this
    // endpoint ever gained a write path, this count would move.
    await withServer(async (base) => {
      const before = countGrievances()
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      const response = await (await say(base, { message: 'yes', draft })).json()
      assert.equal(response.data.confirmed, true)
      assert.equal(countGrievances(), before, 'the chat route must write nothing')
    })
  })

  it('a yes with no draft in hand confirms nothing', async () => {
    await withServer(async (base) => {
      const response = await (await say(base, { message: 'yes' })).json()
      assert.equal(response.data.confirmed, false)
      assert.equal(response.data.readyToSubmit, false)
    })
  })

  it('AN INCOMPLETE DRAFT PLUS A YES IS NOT A SUBMISSION', async () => {
    await withServer(async (base) => {
      const response = await (
        await say(base, { message: 'yes', draft: { description: 'no water', location: '' } })
      ).json()
      assert.equal(response.data.confirmed, false)
      assert.equal(response.data.readyToSubmit, false)
    })
  })

  it('a no keeps the draft and files nothing', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const draft = {
        title: 'Sanitation issue at Ward 2',
        description: 'garbage not collected',
        location: 'Ward 2',
        category: 'Sanitation',
      }
      const response = await (await say(base, { message: 'no', draft })).json()
      assert.equal(response.data.confirmed, false)
      assert.equal(response.data.draft.location, 'Ward 2', 'the draft survives a refusal')
      assert.equal(countGrievances(), before)
    })
  })

  it('A CATEGORY THE CITIZEN NEVER CHOSE CANNOT BE SMUGGLED IN', async () => {
    // normalizeDraft re-validates the draft on every turn, so a client sending
    // an unknown category gets null rather than having it accepted.
    await withServer(async (base) => {
      const response = await (
        await say(base, {
          message: 'ok',
          draft: { description: 'x', location: 'y', category: 'Department of Everything' },
        })
      ).json()
      assert.notEqual(response.data.draft?.category, 'Department of Everything')
    })
  })

  it('a general question is answered in the language it was asked in', async () => {
    await withServer(async (base) => {
      const en = await (await say(base, { message: 'what happens next?', language: 'en' })).json()
      assert.equal(en.data.source, 'assistant-guidance')
      assert.equal(en.data.intent, 'guidance')

      const hi = await (await say(base, { message: 'कितने दिन लगेंगे?', language: 'hi' })).json()
      assert.equal(hi.data.source, 'assistant-guidance')
      assert.equal(hi.data.language, 'hi')
      assert.notEqual(hi.data.reply, en.data.reply, 'the Hindi answer must be Hindi text')
    })
  })

  it('the language override is still reported on every branch', async () => {
    await withServer(async (base) => {
      // Written in Devanagari with English selected - detection should win and
      // say so, as it already did on the ticket-lookup branch.
      const response = await (await say(base, { message: 'पानी नहीं आ रहा है', language: 'en' })).json()
      assert.equal(response.data.language, 'hi')
      assert.equal(response.data.languageDetection.overrodeSelection, true)
      assert.equal(response.data.languageDetection.selected, 'en')
    })
  })

  it('an empty message is still refused', async () => {
    await withServer(async (base) => {
      assert.equal((await say(base, { message: '   ' })).status, 400)
    })
  })

  it('AN UNAUTHENTICATED REQUEST IS REFUSED, as before', async () => {
    await withServer(async (base) => {
      assert.equal((await say(base, { message: 'hello' }, null)).status, 401)
    })
  })

  it('the 503 that used to block every conversation is gone', async () => {
    // The route stopped with CHATBOT_NOT_CONFIGURED whenever no webhook was
    // set, and none ever was. With intake decided in code, a citizen gets a
    // real conversation instead of an error code.
    await withServer(async (base) => {
      const response = await say(base, { message: 'the streetlight is broken' })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.notEqual(body.code, 'CHATBOT_NOT_CONFIGURED')
      assert.ok(body.data.reply.length > 0)
    })
  })
})

// ===========================================================================
// PHASE 1: greetings, identity questions and small talk
// ===========================================================================

describe('small talk: recognised in all four written forms', () => {
  it('greetings, identity, wellbeing and thanks each have an id', () => {
    const cases = [
      ['hi', 'greeting'], ['hello', 'greeting'], ['namaste', 'greeting'],
      ['नमस्ते', 'greeting'], ['नमस्कार', 'greeting'],
      ['who are you', 'identity'], ['name batao', 'identity'],
      ['तुम्हारा नाम', 'identity'], ['तुमचं नाव', 'identity'],
      ['kaise ho', 'wellbeing'], ['कसे आहात', 'wellbeing'],
      ['thanks', 'thanks'], ['धन्यवाद', 'thanks'],
    ]
    for (const [message, id] of cases) {
      assert.equal(smallTalkFor(message, 'en')?.id, id, `${message} must be ${id}`)
    }
  })

  it('and answers in the language asked for', () => {
    const texts = REPLY_LANGUAGES.map((language) => smallTalkFor('hi', language).text)
    assert.equal(new Set(texts).size, 3, 'each language has its own sentence')
    for (const text of texts) assert.ok(text.length > 0)
  })

  it('MATCHING IS WHOLE-MESSAGE, SO A COMPLAINT IS NEVER SWALLOWED', () => {
    // A substring test would find "hi" inside "highway" and treat a real
    // complaint as a greeting. A message that merely BEGINS with a greeting is
    // still a complaint and must stay one.
    for (const message of [
      'hi, paani nahi aa raha',
      'the highway is broken',
      'namaste, kachra nahi uthaya',
      'there is no electricity',
    ]) {
      assert.equal(smallTalkFor(message, 'en'), null, `${message} must not be small talk`)
    }
  })

  it('and a repeated greeting IS a greeting', () => {
    // "hi hi" was in the list above while matching was whole-message against a
    // closed list of spellings. Detection is now by shape - a short message
    // made of greeting words, with a complaint-signal veto in front of it - so
    // this is correctly recognised rather than filed as a complaint, which is
    // what the reported session actually did with it.
    assert.equal(smallTalkFor('hi hi', 'en')?.id, 'greeting')
  })

  it('an empty message is not small talk', () => {
    assert.equal(smallTalkFor('', 'en'), null)
    assert.equal(smallTalkFor(null, 'en'), null)
  })

  it('THE LISTS ARE DISJOINT FROM CONFIRMATION AND REFUSAL', () => {
    // A yes must never be read as a greeting, or a pending complaint would be
    // re-asked instead of filed - and vice versa.
    for (const word of ['yes', 'haan', 'confirm', 'no', 'nahi', 'नाही']) {
      assert.equal(smallTalkFor(word, 'en'), null, `${word} must stay a decision`)
    }
    for (const word of ['hi', 'hello', 'namaste', 'thanks', 'who are you']) {
      assert.equal(isConfirmation(word), false, `${word} must never file a complaint`)
      assert.equal(isRefusal(word), false)
    }
  })
})

describe('POST /api/chat/message: a greeting never becomes a complaint', () => {
  it('THE EXACT REPORTED CONVERSATION NO LONGER CORRUPTS THE DRAFT', async () => {
    // The regression, reproduced turn for turn. It used to end with
    //   description: "hi hi name batao"
    //   location:    "electrity nanded"
    // because intake was the fallthrough for every message.
    await withServer(async (base) => {
      const one = await (await say(base, { message: 'hi' })).json()
      assert.equal(one.data.intent, 'smalltalk')
      assert.equal(one.data.draft, null, 'a greeting starts no complaint')

      const two = await (
        await say(base, { message: 'electrity nanded', draft: one.data.draft })
      ).json()
      assert.equal(two.data.draft.description, 'electrity nanded')

      const three = await (await say(base, { message: 'hi', draft: two.data.draft })).json()
      assert.equal(three.data.intent, 'smalltalk')
      assert.equal(three.data.draft.description, 'electrity nanded', 'unchanged by a greeting')

      const four = await (
        await say(base, { message: 'name batao', draft: three.data.draft })
      ).json()
      assert.equal(four.data.intent, 'smalltalk')
      assert.equal(four.data.draft.description, 'electrity nanded', 'unchanged by an identity question')
      assert.ok(!four.data.draft.description.includes('hi'), 'no greeting text in the complaint')
      assert.ok(!four.data.draft.description.includes('name batao'))
    })
  })

  it('an identity question is answered, not treated as a problem', async () => {
    await withServer(async (base) => {
      const response = await (await say(base, { message: 'who are you' })).json()
      assert.equal(response.data.intent, 'smalltalk')
      assert.match(response.data.reply, /Samadhan/)
      assert.equal(response.data.draft, null)
    })
  })

  it('and the conversation does not stall: the pending question is re-asked', async () => {
    // A greeting mid-intake must keep the draft AND keep moving, rather than
    // leaving the citizen to guess what to say next.
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water in my area' })).json()
      assert.deepEqual(start.data.missingFields, ['location'])

      const greeted = await (await say(base, { message: 'hello', draft: start.data.draft })).json()
      assert.equal(greeted.data.intent, 'smalltalk')
      assert.deepEqual(greeted.data.draft, start.data.draft, 'draft echoed untouched')
      assert.deepEqual(greeted.data.missingFields, ['location'])
      assert.match(greeted.data.reply, /Where is this happening/)
    })
  })

  it('a greeting against a COMPLETE draft re-shows the confirmation, files nothing', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      const response = await (await say(base, { message: 'hi', draft })).json()
      assert.equal(response.data.intent, 'smalltalk')
      assert.equal(response.data.awaitingConfirmation, true)
      assert.equal(response.data.readyToSubmit, false)
      assert.equal(response.data.confirmed, false)
      assert.equal(response.data.draft.location, 'Ward 9')
      assert.equal(countGrievances(), before)
    })
  })

  it('A YES STILL WINS OVER EVERYTHING', async () => {
    // The small-talk branch sits after the confirmation check on purpose.
    await withServer(async (base) => {
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      const response = await (await say(base, { message: 'yes', draft })).json()
      assert.equal(response.data.confirmed, true)
      assert.equal(response.data.readyToSubmit, true)
    })
  })
})

// ===========================================================================
// PHASE 5: a status lookup must not destroy a complaint in progress
// ===========================================================================

describe('POST /api/chat/message: checking a ticket keeps the draft', () => {
  it('THE HELD DRAFT SURVIVES A STATUS LOOKUP', async () => {
    // It used to answer with draft: null, and the client adopts the server's
    // draft on every reply - so pausing to check an older ticket silently
    // threw away everything the citizen had typed.
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water in my area' })).json()
      assert.ok(start.data.draft)

      const lookup = await (
        await say(base, { message: 'What about GRV-2026-0000?', draft: start.data.draft })
      ).json()
      assert.equal(lookup.data.intent, 'status')
      assert.equal(lookup.data.source, 'status-lookup')
      assert.deepEqual(lookup.data.draft, start.data.draft, 'the draft is echoed untouched')
      assert.deepEqual(lookup.data.missingFields, ['location'])
    })
  })

  it('and the ticket id is never merged into the complaint', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water in my area' })).json()
      const lookup = await (
        await say(base, { message: 'GRV-2026-0000', draft: start.data.draft })
      ).json()
      assert.ok(!lookup.data.draft.description.includes('GRV-2026-0000'))
      assert.ok(!String(lookup.data.draft.location).includes('GRV-2026-0000'))
    })
  })

  it('a pending confirmation is not cancelled by checking a ticket', async () => {
    await withServer(async (base) => {
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      const lookup = await (await say(base, { message: 'GRV-2026-0000', draft })).json()
      assert.equal(lookup.data.awaitingConfirmation, true)
      assert.equal(lookup.data.readyToSubmit, false, 'but it is still not a yes')
      assert.equal(lookup.data.confirmed, false)
    })
  })

  it('with no draft in hand the lookup still answers with none', async () => {
    await withServer(async (base) => {
      const lookup = await (await say(base, { message: 'GRV-2026-0000' })).json()
      assert.equal(lookup.data.intent, 'status')
      assert.equal(lookup.data.draft, null)
      assert.deepEqual(lookup.data.missingFields, [])
    })
  })
})

describe('GET /api/chat/status: it reports what is actually true', () => {
  it('the assistant is configured even with no model and no webhook', async () => {
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/chat/status`, {
        headers: { authorization: `Bearer ${citizen.token}` },
      })
      const body = await response.json()
      assert.equal(body.data.configured, true)
      assert.equal(body.data.transport, 'deterministic')
      // Reported separately, because "the assistant is ready" and "a model is
      // answering open questions" are different facts and conflating them is
      // how a working portal ended up labelled broken.
      assert.equal(body.data.modelAvailable, false)
      assert.deepEqual(body.data.languages, ['en', 'hi', 'mr'])
    })
  })
})
