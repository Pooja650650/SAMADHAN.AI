import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// The citizen conversation: intent, extraction, typos, routing and integrity.
//
// WHAT THIS SUITE IS FOR. A browser session produced a complaint whose
// description read "hi hi name batao" and whose location read
// "electrity nanded", with no category at all. Every one of those came from a
// separate defect, and each has a test here named after the symptom.
//
// Isolated temporary database; NODE_ENV is set by the harness before any
// server module is imported. No webhook, so nothing leaves the process.
// ---------------------------------------------------------------------------

const { config, cleanup, openDatabase } = await createTemporaryDatabase({
  label: 'citizenconversation',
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
  extractCategory,
  extractLocation,
  fuzzyCategoryForToken,
  mergeDraft,
  missingFields: missingDraftFieldsOf,
  nextQuestionFor,
} = await import('../src/agents/complaintDraft.js')
const { smallTalkFor, guidanceFor } = await import('../src/agents/citizenReplies.js')
const { detectSmallTalk, hasComplaintSignal, looksLikeGeneralQuestion } = await import(
  '../src/agents/citizenIntent.js'
)

// ===========================================================================
// A. Identity, in four written forms
// ===========================================================================

describe('identity questions are recognised by shape, not by spelling', () => {
  it('ROMAN MARATHI VARIANTS THAT NO PHRASE LIST WOULD CATCH', () => {
    // The spellings from the reported session. A closed list of whole messages
    // cannot cover Roman Marathi; a possessive plus a name word can.
    for (const message of [
      'tumch nav ky ahe',
      'tuz nav kay',
      'tula mi ky mhanu',
      'tumcha nav kay aahe',
      'tuzha nav kay ahe',
      'tula mi ky mahnte tuz nav ky ahe',
    ]) {
      assert.equal(detectSmallTalk(message)?.id, 'identity', `${message} must be identity`)
    }
  })

  it('and the same question in English, Hindi, Marathi and Hinglish', () => {
    for (const message of [
      'what is your name',
      'who are you',
      'तुम्हारा नाम क्या है',
      'आप कौन हैं',
      'तुमचं नाव काय आहे',
      'तुझं नाव काय आहे',
      'name batao',
      'naam bataiye',
      'tumhara naam kya hai',
    ]) {
      assert.equal(detectSmallTalk(message)?.id, 'identity', `${message} must be identity`)
    }
  })

  it('a bare "name" is an identity question, not a complaint', () => {
    assert.equal(detectSmallTalk('name')?.id, 'identity')
    assert.equal(detectSmallTalk('nav')?.id, 'identity')
  })

  it('THE ASSISTANT NAMES ITSELF CONSISTENTLY IN EVERY LANGUAGE', () => {
    for (const language of ['en', 'hi', 'mr']) {
      const reply = smallTalkFor('who are you', language)
      assert.equal(reply.id, 'identity')
      assert.match(reply.text, /Samadhan AI|समाधान AI/)
    }
  })
})

// ===========================================================================
// B. Greetings, thanks, wellbeing, banter - and the veto
// ===========================================================================

describe('small talk is recognised, and never swallows a complaint', () => {
  it('greetings and thanks in every supported form', () => {
    const cases = [
      ['hi', 'greeting'], ['hello', 'greeting'], ['hey', 'greeting'],
      ['namaste', 'greeting'], ['namaskar', 'greeting'],
      ['नमस्ते', 'greeting'], ['नमस्कार', 'greeting'],
      ['thanks', 'thanks'], ['dhanyavad', 'thanks'], ['धन्यवाद', 'thanks'],
      ['how are you', 'wellbeing'], ['kaise ho', 'wellbeing'], ['kase ahat', 'wellbeing'],
      ['yed ahe ka tu', 'banter'],
    ]
    for (const [message, id] of cases) {
      assert.equal(detectSmallTalk(message)?.id, id, `${message} must be ${id}`)
    }
  })

  it('A MIXED MESSAGE STAYS A COMPLAINT - the veto', () => {
    // The requirement in one assertion. A greeting on the front of a real
    // complaint must not turn the complaint into chat.
    for (const message of [
      'Hi, paani nahi aa raha',
      'hello there is no water',
      'namaste kachra nahi uthaya',
      'hi, streetlight not working near bus stand',
    ]) {
      assert.equal(detectSmallTalk(message), null, `${message} must stay a complaint`)
      assert.equal(hasComplaintSignal(message), true)
    }
  })

  it('and a long sentence that merely starts with a greeting is not a greeting', () => {
    assert.equal(detectSmallTalk('hi i want to tell you about my ward and the road'), null)
  })

  it('an unrelated word is not small talk', () => {
    for (const message of ['the highway is broken', 'nanded', 'ward 5', 'electricity']) {
      assert.equal(detectSmallTalk(message), null)
    }
  })

  it('small talk is disjoint from confirmation and refusal', () => {
    for (const word of ['yes', 'haan', 'no', 'nahi']) {
      assert.equal(detectSmallTalk(word), null, `${word} must stay a decision`)
    }
  })
})

// ===========================================================================
// C. Independent category and location extraction
// ===========================================================================

describe('category and location are extracted independently', () => {
  const knownPlaces = ['Nanded', 'Latur', 'Bus Stand']

  it('BOTH FIELDS FROM ONE MESSAGE, IN FOUR WRITTEN FORMS', () => {
    const cases = [
      ['electricity problem in Nanded', 'Electricity', 'Nanded'],
      ['Nanded madhe pani yet nahi', 'Water Supply', 'Nanded'],
      ['streetlight not working near bus stand', 'Infrastructure', 'bus stand'],
      ['ward 5 madhe kachra uchalat nahi', 'Sanitation', 'ward 5'],
    ]
    for (const [message, category, location] of cases) {
      const draft = mergeDraft(null, message, { knownPlaces })
      assert.equal(draft.category, category, `${message} category`)
      assert.equal(draft.location.toLowerCase(), location.toLowerCase(), `${message} location`)
    }
  })

  it('A LANDMARK IN AN ADDRESS NEVER CHOOSES A DEPARTMENT', () => {
    // The regression this guard exists for: 'bus stop' is an Infrastructure
    // keyword, and reading it out of an address filed a complaint against a
    // department nobody chose.
    let draft = mergeDraft(null, 'there is a problem outside my house', {})
    assert.equal(draft.location, '', 'a generic noun is not an address')
    draft = mergeDraft(draft, 'Ward 7, near the bus stop', {
      expecting: nextQuestionFor(draft),
    })
    assert.equal(draft.category, null, 'the landmark must not have picked a department')
    assert.equal(draft.location, 'Ward 7, near the bus stop')
  })

  it('a category arriving in the ANSWER to the location question is still read', () => {
    // "electrity nanded" used to be filed whole as the location, so the word
    // that should have chosen a department ended up in the address.
    const started = mergeDraft(null, 'there is a problem', {})
    const next = mergeDraft(started, 'electrity nanded', {
      expecting: 'location',
      knownPlaces,
    })
    assert.equal(next.category, 'Electricity')
    assert.equal(next.location.toLowerCase(), 'nanded')
  })

  it('and with no known places it asks again rather than filing the wrong address', () => {
    const started = mergeDraft(null, 'there is a problem', {})
    const next = mergeDraft(started, 'electrity nanded', { expecting: 'location' })
    assert.equal(next.category, 'Electricity', 'the category is still read')
    assert.equal(next.location, '', 'but a problem word is not an address')
  })

  it('category and location may arrive in different messages', () => {
    let draft = mergeDraft(null, 'no water for three days', { knownPlaces })
    assert.equal(draft.category, 'Water Supply')
    assert.equal(draft.location, '')
    draft = mergeDraft(draft, 'Bhagyanagar, Nanded', { expecting: 'location', knownPlaces })
    assert.equal(draft.location, 'Bhagyanagar, Nanded')
    assert.equal(draft.category, 'Water Supply', 'unchanged')
  })

  it('A CITIZEN MAY CORRECT A FIELD THEY ALREADY GAVE', () => {
    let draft = mergeDraft(null, 'no water in Nanded', { knownPlaces })
    assert.equal(draft.location, 'Nanded')
    draft = mergeDraft(draft, 'actually it is in Latur', {
      expecting: nextQuestionFor(draft),
      knownPlaces,
    })
    assert.equal(draft.location, 'Latur')
    assert.match(draft.title, /Latur/, 'the title follows the correction')
  })

  it('NOTHING IS INVENTED when the message names neither', () => {
    const draft = mergeDraft(null, 'please help me', {})
    assert.equal(draft.category, null)
    assert.equal(draft.location, '')
  })

  it('extractLocation and extractCategory work on their own', () => {
    assert.equal(extractLocation('kachra in Latur', { knownPlaces }), 'Latur')
    assert.equal(extractLocation('nothing here', {}), null)
    assert.equal(extractCategory('bijli nahi hai'), 'Electricity')
    assert.equal(extractCategory('hello'), null)
  })
})

// ===========================================================================
// D. Bounded typo tolerance
// ===========================================================================

describe('typo tolerance is bounded and explainable', () => {
  it('COMMON MISSPELLINGS OF LONG CATEGORY WORDS ARE CORRECTED', () => {
    assert.equal(fuzzyCategoryForToken('electrity'), 'Electricity')
    assert.equal(fuzzyCategoryForToken('elecricity'), 'Electricity')
    assert.equal(fuzzyCategoryForToken('electricty'), 'Electricity')
    assert.equal(extractCategory('electrity problem'), 'Electricity')
  })

  it('SHORT WORDS GET NO TOLERANCE AT ALL', () => {
    // This is the safeguard that stops "later" becoming "water" and routing a
    // complaint to the wrong department.
    for (const word of ['later', 'water', 'elect', 'pani', 'mango', 'cricket']) {
      assert.equal(fuzzyCategoryForToken(word), null, `${word} must not fuzzy-match`)
    }
  })

  it('and correctly spelled words still classify exactly', () => {
    for (const [word, category] of [
      ['pani', 'Water Supply'], ['paani', 'Water Supply'], ['water', 'Water Supply'],
      ['bijli', 'Electricity'], ['kachra', 'Sanitation'], ['electricity', 'Electricity'],
    ]) {
      assert.equal(extractCategory(word), category, `${word}`)
    }
  })

  it('AN UNRELATED LONG WORD IS NOT FORCED INTO A CATEGORY', () => {
    for (const word of ['elephant', 'dictionary', 'restaurant', 'television']) {
      assert.equal(fuzzyCategoryForToken(word), null, `${word} must not match`)
    }
  })

  it('a correctly spelled keyword is left to the exact table', () => {
    // fuzzyCategoryForToken declines anything already in its own list, so the
    // two paths cannot disagree about a word they both know.
    assert.equal(fuzzyCategoryForToken('electricity'), null)
    assert.equal(fuzzyCategoryForToken('garbage'), null)
  })

  it('TYPO CORRECTION NEVER OVERRIDES A CLEARLY DIFFERENT CATEGORY', () => {
    // An exact keyword wins; the fuzzy pass only runs when nothing matched.
    assert.equal(extractCategory('kachra and electrity'), 'Sanitation')
  })
})

// ===========================================================================
// E. Model routing - structural, without needing a live model
// ===========================================================================

describe('the general-question path can reach the model', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'chat.js'), 'utf8')

  it('THE DECISION IS MADE BEFORE THE MERGE, NOT AFTER IT', () => {
    // THE DEFECT IN ONE ASSERTION. mergeDraft appends anything that is not a
    // yes or a no to the description, so when the model call sat after it the
    // route always returned first and the branch was dead code. Measured:
    // "hi", "name batao" and "kaise ho" all reported model reachable: false.
    const questionAt = source.indexOf('looksLikeGeneralQuestion(message')
    const converseAt = source.indexOf('await converseWithLlm(')
    const mergeAt = source.indexOf('mergeDraft(heldDraft, message')
    assert.ok(questionAt > -1 && converseAt > -1 && mergeAt > -1)
    assert.ok(questionAt < mergeAt, 'the question check must precede the merge')
    assert.ok(converseAt < mergeAt, 'and so must the model call')
  })

  it('there is exactly one model call on this route', () => {
    const calls = source.match(/await converseWithLlm\(/g) ?? []
    assert.equal(calls.length, 1, 'the dead second call must not come back')
  })

  it('a general question is detected without needing a model', () => {
    assert.equal(looksLikeGeneralQuestion('What can you do?'), true)
    assert.equal(looksLikeGeneralQuestion('kitne din lagenge'), true)
    // A problem description is never a general question, however it is phrased.
    assert.equal(
      looksLikeGeneralQuestion('paani nahi aa raha', { categoryHit: true }),
      false,
    )
  })

  it('THE MODEL CANNOT REACH THE DRAFT', () => {
    // Its reply is returned as prose and is never read back into a field, so
    // it cannot choose a category, a department or a submission.
    const branch = source.slice(
      source.indexOf('if (generalQuestion) {'),
      source.indexOf('// ---- 3. Complaint intake'),
    )
    assert.ok(branch.length > 0)
    assert.ok(!branch.includes('mergeDraft'), 'the model path must not merge')
    assert.ok(!branch.includes('readyToSubmit: true'), 'and must not submit')
    assert.ok(!branch.includes('createGrievance'))
    assert.match(branch, /reply: clean\(asked\.text/)
  })

  it('the English-only prose gate is still in that branch', () => {
    const branch = source.slice(
      source.indexOf('if (generalQuestion) {'),
      source.indexOf('// ---- 3. Complaint intake'),
    )
    assert.match(branch, /!isLlmEnabled\(\) \|\| !modelMayWrite\(language\)/)
  })
})

// ===========================================================================
// The route, over HTTP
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

const NOW = '2026-12-25T10:30:00.000Z'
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

const citizen = makeUser('citizen', 'conversation')

const say = (base, body) =>
  fetch(`${base}/api/chat/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${citizen.token}` },
    body: JSON.stringify(body),
  })

const countGrievances = () => db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n

// ===========================================================================
// G. The reported conversation, replayed over HTTP
// ===========================================================================

describe('the reported browser conversation, turn for turn', () => {
  it('NO IDENTITY OR SMALL-TALK MESSAGE EVER ENTERS A COMPLAINT FIELD', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      let draft = null
      const replies = []

      for (const message of [
        'hi',
        'tumch nav ky ahe',
        'yed ahe ka tu',
        'tula mi ky mahnte tuz nav ky ahe',
        'name',
      ]) {
        const body = await (await say(base, { message, draft })).json()
        replies.push(body.data)
        draft = body.data.draft
      }

      for (const reply of replies) {
        assert.equal(reply.intent, 'smalltalk', 'every turn is recognised as chat')
        assert.equal(reply.draft, null, 'and none of them starts a complaint')
        assert.equal(reply.readyToSubmit, false)
        assert.ok(reply.reply.length > 0)
      }

      // The identity turns actually answer the question.
      assert.match(replies[1].reply, /Samadhan AI/)
      assert.match(replies[4].reply, /Samadhan AI/)
      assert.equal(countGrievances(), before, 'nothing was filed')
    })
  })

  it('and the old corrupted draft cannot be produced any more', async () => {
    await withServer(async (base) => {
      let draft = null
      for (const message of ['hi', 'electrity nanded', 'hi', 'name batao']) {
        const body = await (await say(base, { message, draft })).json()
        draft = body.data.draft
      }
      assert.ok(draft, 'the real complaint survived')
      assert.ok(!draft.description.includes('hi'), 'no greeting in the description')
      assert.ok(!draft.description.includes('name batao'), 'no identity question either')
      assert.equal(draft.category, 'Electricity', 'and the typo was understood')
    })
  })
})

// ===========================================================================
// E/F over HTTP: routing and draft integrity
// ===========================================================================

describe('a general question is answered without harming the draft', () => {
  it('"What can you do?" is answered, and starts no complaint', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'What can you do?' })).json()
      assert.equal(body.data.draft, null)
      assert.ok(body.data.reply.length > 0)
      assert.ok(['guidance', 'smalltalk'].includes(body.data.intent))
    })
  })

  it('"How do I file a complaint?" gets a useful answer, not a complaint', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'How do I file a complaint?' })).json()
      assert.equal(body.data.intent, 'guidance')
      assert.equal(body.data.draft, null, 'asking how to file must not file')
      assert.match(body.data.reply, /describe the problem/i)
    })
  })

  it('AN INCOMPLETE DRAFT SURVIVES A GENERAL QUESTION', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      assert.ok(start.data.draft)

      const asked = await (
        await say(base, { message: 'What can you do?', draft: start.data.draft })
      ).json()
      assert.deepEqual(asked.data.draft, start.data.draft, 'the draft is carried through')
      assert.ok(!asked.data.draft.description.includes('What can you do'))
    })
  })

  it('with no model configured the fallback is deterministic, never an error', async () => {
    // isLlmEnabled() is false under test, which is the condition this branch
    // has to survive. The citizen still gets a sentence.
    assert.equal(isLlmEnabled(), false)
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'why is the sky blue?' })).json()
      assert.equal(body.status, undefined)
      assert.ok(body.data.reply.length > 0)
      assert.ok(['assistant-intake', 'assistant-guidance'].includes(body.data.source))
      assert.equal(body.data.draft, null)
    })
  })
})

describe('draft integrity across the whole conversation', () => {
  it('a status lookup preserves an incomplete draft and never enters it', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      const lookup = await (
        await say(base, { message: 'GRV-2026-0000', draft: start.data.draft })
      ).json()
      assert.equal(lookup.data.intent, 'status')
      assert.deepEqual(lookup.data.draft, start.data.draft)
      assert.ok(!lookup.data.draft.description.includes('GRV-2026-0000'))
      assert.ok(!String(lookup.data.draft.location).includes('GRV-2026-0000'))
    })
  })

  it('a status lookup does not cancel a pending confirmation', async () => {
    await withServer(async (base) => {
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      const lookup = await (await say(base, { message: 'GRV-2026-0000', draft })).json()
      assert.equal(lookup.data.awaitingConfirmation, true)
      assert.equal(lookup.data.confirmed, false)
      assert.equal(lookup.data.readyToSubmit, false)
    })
  })

  it('SWITCHING LANGUAGE DOES NOT ERASE THE DRAFT', async () => {
    await withServer(async (base) => {
      const start = await (
        await say(base, { message: 'no water for three days', language: 'en' })
      ).json()
      const switched = await (
        await say(base, { message: 'नमस्ते', language: 'hi', draft: start.data.draft })
      ).json()
      assert.deepEqual(switched.data.draft, start.data.draft)
      assert.equal(switched.data.language, 'hi')
    })
  })

  it('AN INCOMPLETE DRAFT IS NEVER SUBMITTED, however emphatic the yes', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const response = await (
        await say(base, { message: 'yes', draft: { description: 'no water', location: '' } })
      ).json()
      assert.equal(response.data.confirmed, false)
      assert.equal(response.data.readyToSubmit, false)
      assert.equal(countGrievances(), before)
    })
  })

  it('explicit confirmation of a complete draft is still required and still works', async () => {
    await withServer(async (base) => {
      const draft = {
        title: 'Water Supply issue at Ward 9',
        description: 'no water',
        location: 'Ward 9',
        category: 'Water Supply',
      }
      assert.equal((await (await say(base, { message: 'hi', draft })).json()).data.readyToSubmit, false)
      const yes = await (await say(base, { message: 'yes', draft })).json()
      assert.equal(yes.data.confirmed, true)
      assert.equal(yes.data.readyToSubmit, true)
      // Still nothing written by this route.
      assert.equal(countGrievances(), 0)
    })
  })

  it('unrelated earlier chat never accumulates into complaint fields', async () => {
    await withServer(async (base) => {
      let draft = null
      for (const message of ['hi', 'thanks', 'how are you', 'who are you']) {
        draft = (await (await say(base, { message, draft })).json()).data.draft
      }
      assert.equal(draft, null, 'four chat turns produced no complaint at all')
    })
  })
})

// ===========================================================================
// False-positive fixes, from the read-only regression audit
// ===========================================================================

describe('HIGH-1: an address is never mistaken for a greeting', () => {
  it('COMMON PLACE NAMES CONTAINING A GREETING WORD', () => {
    // 'ram' and 'yo' sat in a flat greeting list, and any token match in a
    // message of four words or fewer made it a greeting. Small talk is decided
    // BEFORE intake, so a citizen answering "where is this happening?" with
    // "Ram Nagar" was greeted back and their location was never recorded - the
    // assistant then asked again, forever.
    for (const message of [
      'Ram Nagar', 'ram nagar', 'Shri Ram Colony', 'Ram Mandir Road',
      'Yo Nagar', 'Ramdas Peth', 'Ram Nagar Chowk',
    ]) {
      assert.equal(detectSmallTalk(message), null, `${message} is an address`)
    }
  })

  it('GENUINE GREETINGS STILL WORK, including the ambiguous ones in context', () => {
    for (const message of [
      'hi', 'hello', 'hey', 'namaste', 'namaskar', 'hi there', 'namaste ji',
      'नमस्ते', 'नमस्कार',
      // Ambiguous words count when the whole message is greeting material.
      'ram ram', 'good morning', 'yo',
    ]) {
      assert.equal(detectSmallTalk(message)?.id, 'greeting', `${message} is a greeting`)
    }
  })

  it('a place suffix vetoes small talk whatever else the message says', () => {
    // Defence in depth behind the ambiguity split.
    assert.equal(detectSmallTalk('hi nagar'), null)
    assert.equal(detectSmallTalk('hello colony'), null)
  })

  it('AND THE LOCATION IS ACTUALLY CAPTURED OVER HTTP', async () => {
    // The symptom, end to end: the answer must reach the draft rather than be
    // greeted back.
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      assert.deepEqual(start.data.missingFields, ['location'])

      const answered = await (
        await say(base, { message: 'Ram Nagar', draft: start.data.draft })
      ).json()
      assert.notEqual(answered.data.intent, 'smalltalk', 'not a greeting')
      assert.equal(answered.data.draft.location, 'Ram Nagar')
    })
  })

  it('a greeting mid-intake is still a greeting and still keeps the draft', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      const greeted = await (await say(base, { message: 'hi', draft: start.data.draft })).json()
      assert.equal(greeted.data.intent, 'smalltalk')
      assert.deepEqual(greeted.data.draft, start.data.draft)
    })
  })

  it('and a greeting while the CATEGORY is pending behaves the same', async () => {
    await withServer(async (base) => {
      let draft = (await (await say(base, { message: 'there is a problem' })).json()).data.draft
      draft = (await (await say(base, { message: 'Shivaji Nagar', draft })).json()).data.draft
      assert.deepEqual(missingDraftFieldsOf(draft), ['category'])

      const greeted = await (await say(base, { message: 'hello', draft })).json()
      assert.equal(greeted.data.intent, 'smalltalk')
      assert.deepEqual(greeted.data.draft, draft, 'draft untouched')
    })
  })
})

describe('HIGH-2: guidance never intercepts a real complaint', () => {
  const guidanceOf = (message) =>
    guidanceFor(message, 'en', { categoryHit: Boolean(extractCategory(message)) })?.id ?? null

  it('THE THREE REPORTED COMPLAINTS STAY COMPLAINTS', () => {
    for (const message of [
      'कधीपासून पाणी नाही',
      'kitne din se pani nahi hai',
      'how long has this water problem been going on',
    ]) {
      assert.equal(guidanceOf(message), null, `${message} must not be guidance`)
      assert.ok(extractCategory(message), 'and it names a category')
    }
  })

  it('GENUINE STANDALONE QUESTIONS STILL GET GUIDANCE', () => {
    assert.equal(guidanceOf('how long does it take'), 'timeline')
    assert.equal(guidanceOf('kitne din lagenge'), 'timeline')
    assert.equal(guidanceOf('what happens next'), 'after-filing')
    assert.equal(guidanceOf('how do i track my complaint'), 'track')
    assert.equal(guidanceOf('what can you do'), 'what-can-you-do')
    assert.equal(guidanceOf('How do I file a complaint?'), 'how-to-file')
  })

  it('BOTH CONDITIONS ARE REQUIRED, not either one', () => {
    // A CATEGORY ALONE IS NOT A VETO. "how long does it take" names no fault,
    // so even told the message mentions a category it still gets guidance.
    assert.equal(
      guidanceFor('how long does it take', 'en', { categoryHit: true })?.id,
      'timeline',
    )

    // A FAULT WORD ALONE IS NOT A VETO EITHER. "how do i track my complaint"
    // contains 'complaint' but names no civic category.
    assert.equal(hasComplaintSignal('how do i track my complaint'), true)
    assert.equal(extractCategory('how do i track my complaint'), null)
    assert.equal(guidanceOf('how do i track my complaint'), 'track')

    // ONLY TOGETHER DO THEY VETO.
    const both = 'kitne din se pani nahi hai'
    assert.ok(extractCategory(both))
    assert.equal(hasComplaintSignal(both), true)
    assert.equal(guidanceOf(both), null)
  })

  it('and the complaint continues into intake instead', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'kitne din se pani nahi hai' })).json()
      assert.equal(body.data.intent, 'draft', 'it starts a complaint')
      assert.equal(body.data.draft.category, 'Water Supply')
    })
  })

  it('an incomplete draft survives a genuine guidance question', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      const asked = await (
        await say(base, { message: 'how long does it take', draft: start.data.draft })
      ).json()
      assert.equal(asked.data.intent, 'guidance')
      assert.deepEqual(asked.data.draft, start.data.draft)
    })
  })
})

describe('MEDIUM-3: a category word is a complaint signal for small talk too', () => {
  // `categoryHit` used to be computed AFTER the small-talk branch, so small
  // talk was the one classifier that could not see it while guidance and the
  // general-question check both could. A short complaint opener whose only
  // signal is a category word was therefore read as a greeting, and the
  // citizen was greeted back and asked to describe the problem they had just
  // named. The route now computes it once, above all three.
  const classify = (message) =>
    smallTalkFor(message, 'en', { categoryHit: Boolean(extractCategory(message)) })

  it('A COMPLAINT OPENER IS NOT A GREETING', () => {
    for (const message of ['hi streetlight', 'hi pani', 'namaste kachra', 'hello garbage']) {
      assert.ok(extractCategory(message), `${message} names a category`)
      assert.equal(classify(message), null, `${message} must not be small talk`)
    }
  })

  it('including a misspelt one, through the fuzzy path', () => {
    assert.equal(extractCategory('hi electrity'), 'Electricity')
    assert.equal(classify('hi electrity'), null)
  })

  it('NORMAL GREETINGS ARE UNAFFECTED', () => {
    for (const message of ['hi', 'hello', 'namaste', 'नमस्ते', 'hi there', 'ram ram']) {
      assert.equal(classify(message)?.id, 'greeting', `${message} is still a greeting`)
    }
  })

  it('and so are identity, thanks and wellbeing', () => {
    assert.equal(classify('who are you')?.id, 'identity')
    assert.equal(classify('tumch nav ky ahe')?.id, 'identity')
    assert.equal(classify('thanks')?.id, 'thanks')
    assert.equal(classify('kaise ho')?.id, 'wellbeing')
  })

  it('COMPLAINT DETECTION IS UNCHANGED for the longer phrasings', () => {
    // These never depended on the category signal - they carry a fault word.
    for (const message of [
      'Hi, paani nahi aa raha',
      'hello there is no water',
      'namaste kachra nahi uthaya',
    ]) {
      assert.equal(classify(message), null, `${message} stays a complaint`)
    }
  })

  it('and addresses are still not small talk', () => {
    for (const message of ['Ram Nagar', 'Shri Ram Colony', 'Yo Nagar']) {
      assert.equal(classify(message), null)
    }
  })

  it('THE ROUTE COMPUTES THE CATEGORY ONCE, ABOVE ALL THREE CLASSIFIERS', () => {
    // Order is the whole fix. One declaration, before small talk, reused by
    // guidance and the general-question check - so the three cannot disagree
    // about whether a message names a civic problem.
    const here = path.dirname(fileURLToPath(import.meta.url))
    const route = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'chat.js'), 'utf8')

    const declarations = route.match(/const categoryHit = /g) ?? []
    assert.equal(declarations.length, 1, 'declared exactly once')

    const at = route.indexOf('const categoryHit = ')
    const smallTalkAt = route.indexOf('smallTalkFor(message, language')
    const guidanceAt = route.indexOf('guidanceFor(message, language')
    const questionAt = route.indexOf('looksLikeGeneralQuestion(message')

    assert.ok(at > -1 && smallTalkAt > -1 && guidanceAt > -1 && questionAt > -1)
    assert.ok(at < smallTalkAt, 'before small talk')
    assert.ok(at < guidanceAt, 'before guidance')
    assert.ok(at < questionAt, 'before the general-question check')

    // And every one of them actually receives it.
    assert.match(route, /smallTalkFor\(message, language, \{ categoryHit \}\)/)
    assert.match(route, /guidanceFor\(message, language, \{ categoryHit \}\)/)
    assert.match(route, /looksLikeGeneralQuestion\(message, \{ categoryHit \}\)/)
  })

  it('OVER HTTP: a complaint opener starts a complaint, a greeting does not', async () => {
    await withServer(async (base) => {
      const opener = await (await say(base, { message: 'hi pani' })).json()
      assert.notEqual(opener.data.intent, 'smalltalk')
      assert.equal(opener.data.draft.category, 'Water Supply')

      const greeting = await (await say(base, { message: 'hi' })).json()
      assert.equal(greeting.data.intent, 'smalltalk')
      assert.equal(greeting.data.draft, null)
    })
  })
})

describe('"light" means a power cut, and only when the sense is fixed', () => {
  // "Nanded madhe light nahi" - the most common way an Indian citizen reports
  // a power cut - classified as NOTHING, so the assistant kept asking which
  // department a power cut belonged to. 'light' was in no keyword list.
  it('THE POWER-CUT PHRASINGS CLASSIFY', () => {
    for (const message of [
      'Nanded madhe light nahi',
      'light nahi',
      'no light in my area',
      'light gayi',
      'light band aahe',
      'power cut since morning',
      'current nahi aa raha',
      'लाइट नहीं है',
    ]) {
      assert.equal(extractCategory(message), 'Electricity', message)
    }
  })

  it('ADDED AS PHRASES, SO THE BARE WORD CANNOT COLLIDE', () => {
    // Matching is a substring test. A lone 'light' would fire inside every
    // one of these.
    for (const message of [
      'flight delay at airport',
      'highlight the issue',
      'delight',
      'lightly damaged',
    ]) {
      assert.notEqual(extractCategory(message), 'Electricity', message)
    }
  })

  it('and a streetlight is still Infrastructure, not Electricity', () => {
    // Both lists can match; a tie is won by the category declared first.
    assert.equal(extractCategory('streetlight not working'), 'Infrastructure')
    assert.equal(
      extractCategory('street light not working near bus stand'),
      'Infrastructure',
    )
  })

  it('end to end, the required example yields both fields', () => {
    const draft = mergeDraft(null, 'Nanded madhe light nahi', { knownPlaces: ['Nanded'] })
    assert.equal(draft.category, 'Electricity')
    assert.equal(draft.location, 'Nanded')
  })
})

describe('MEDIUM-B1: a corrected complaint reads as corrected', () => {
  // FOUND IN A BROWSER, NOT HERE. The structured location and the title both
  // followed a correction, so every assertion this suite had went on passing -
  // while the DESCRIPTION an officer actually reads still said:
  //
  //   "no water in Nanded for three days actually it is in Latur"
  //
  // The withdrawn address was still stated as a current fact, and the
  // correction sentence had become part of the complaint. The missing
  // assertion was the description, so it is the first one here.
  const KNOWN = { knownPlaces: ['Nanded', 'Latur', 'Parbhani'] }
  const converse = (messages, options = KNOWN) =>
    messages.reduce((draft, message) => mergeDraft(draft, message, options), null)

  it('THE SUPERSEDED PLACE IS GONE FROM THE DESCRIPTION', () => {
    const draft = converse(['no water in Nanded for three days', 'actually it is in Latur'])
    assert.ok(!/nanded/i.test(draft.description), `still names Nanded: ${draft.description}`)
  })

  it('AND THE CORRECTION WORDING IS NOT PART OF THE COMPLAINT', () => {
    const draft = converse(['no water in Nanded for three days', 'actually it is in Latur'])
    assert.ok(!/actually/i.test(draft.description), draft.description)
  })

  it('while the problem and the duration survive intact', () => {
    // Rewritten in place rather than deleted - deleting the word would leave
    // "no water in for three days".
    const draft = converse(['no water in Nanded for three days', 'actually it is in Latur'])
    assert.equal(draft.description, 'no water in Latur for three days')
    assert.match(draft.description, /three days/)
    assert.equal(draft.location, 'Latur')
    assert.equal(draft.category, 'Water Supply')
    assert.equal(draft.title, 'Water Supply issue at Latur')
  })

  it('a correction that also reports something new keeps the new fact', () => {
    const draft = converse([
      'no water in Nanded for three days',
      'actually it is in Latur and the pipe is broken',
    ])
    assert.match(draft.description, /Latur/)
    assert.match(draft.description, /pipe is broken/)
    assert.ok(!/nanded/i.test(draft.description), draft.description)
    assert.ok(!/actually/i.test(draft.description), draft.description)
  })

  it('two corrections in a row land on the last one', () => {
    const draft = converse([
      'no water in Nanded',
      'actually it is in Latur',
      'sorry, change it to Parbhani',
    ])
    assert.equal(draft.location, 'Parbhani')
    assert.equal(draft.description, 'no water in Parbhani')
    assert.ok(!/nanded|latur/i.test(draft.description), draft.description)
  })

  it('a correction does not disturb the category', () => {
    const draft = converse(['kachra not collected in Nanded', 'actually it is in Latur'])
    assert.equal(draft.category, 'Sanitation')
    assert.equal(draft.location, 'Latur')
  })

  it('and it never invents a mention that was not written', () => {
    // The place may have been given as a bare answer to the location question,
    // which is not appended to the description at all. Rewriting must not add
    // it just because a correction arrived.
    let draft = mergeDraft(null, 'no water for three days', KNOWN)
    draft = mergeDraft(draft, 'Shivaji Nagar, Nanded', { ...KNOWN, expecting: 'location' })
    draft = mergeDraft(draft, 'actually it is in Latur', KNOWN)
    assert.equal(draft.description, 'no water for three days')
    assert.equal(draft.location, 'Latur')
  })

  it('AN ORDINARY COMPLAINT WITH NO CORRECTION IS UNCHANGED', () => {
    // The whole risk of this fix is regressing the normal path.
    assert.equal(
      converse(['electricity problem in Nanded']).description,
      'electricity problem in Nanded',
    )
    let draft = mergeDraft(null, 'no water for three days', KNOWN)
    draft = mergeDraft(draft, 'Shivaji Nagar, Nanded', { ...KNOWN, expecting: 'location' })
    assert.equal(draft.description, 'no water for three days')
    assert.equal(draft.location, 'Shivaji Nagar, Nanded')
  })

  it('THE OVER-CAPTURE IS FIXED: a duration is not part of the address', () => {
    // THIS ASSERTION USED TO PIN THE DEFECT. It expected "Nanded for three
    // days", because the "in" marker took a fixed four-word window and nothing
    // looked for where the address ended. Inverting it is the point of the fix.
    //
    // It was invisible on a configured portal: a known place is matched first
    // and returns before the marker step runs. Only a fresh install, with no
    // history and therefore no place list, reached the broken path.
    assert.equal(extractLocation('no water in Nanded for three days', {}), 'Nanded')

    // AND THE CONSEQUENCE FOR B1, which is why the two were ever connected:
    // rewriting the old place no longer takes the duration with it.
    let draft = mergeDraft(null, 'no water in Nanded for three days', {})
    draft = mergeDraft(draft, 'actually it is in Latur', {})
    assert.equal(draft.location, 'Latur')
    assert.equal(draft.description, 'no water in Latur for three days')

    // The configured portal, which was always correct, still is.
    const ok = converse(['no water in Nanded for three days', 'actually it is in Latur'])
    assert.equal(ok.description, 'no water in Latur for three days')
  })

  it('every duration and time phrasing stops the address', () => {
    assert.equal(extractLocation('no water in Nanded since morning', {}), 'Nanded')
    assert.equal(extractLocation('garbage in Latur from yesterday', {}), 'Latur')
    assert.equal(extractLocation('power cut in Parbhani for 2 days', {}), 'Parbhani')
    assert.equal(extractLocation('leak in Nanded until tomorrow', {}), 'Nanded')
    assert.equal(extractLocation('no water in Nanded because the pump failed', {}), 'Nanded')
  })

  it('AND THE MARKER-BEFORE WINDOW NO LONGER EATS THE VERB', () => {
    // "paani nahi aa raha Nanded madhe" filed "aa raha Nanded" as the address.
    assert.equal(extractLocation('paani nahi aa raha Nanded madhe', {}), 'Nanded')
    assert.equal(extractLocation('Nanded madhe light nahi', {}), 'Nanded')
    assert.equal(extractLocation('Latur mein bijli nahi hai', {}), 'Latur')
    assert.equal(
      extractLocation('kachra uchalat nahi Shivaji Nagar madhye', {}),
      'Shivaji Nagar',
    )
  })

  it('a multi-word place is still kept whole', () => {
    // The fix must not shorten an address that really is several words.
    assert.equal(extractLocation('leak in Shivaji Nagar Nanded', {}), 'Shivaji Nagar Nanded')
    assert.equal(extractLocation('pothole near bus stand', {}), 'bus stand')
    assert.equal(extractLocation('problem at MG Road', {}), 'MG Road')
  })

  it('Devanagari is unaffected', () => {
    assert.equal(extractLocation('नांदेड मध्ये पाणी नाही', {}), 'नांदेड')
    assert.equal(extractLocation('लातूर में बिजली नहीं है', {}), 'लातूर')
    assert.equal(extractLocation('मला पाणी येत नाही', {}), null, 'no place named')
  })

  it('the generic-noun guard still refuses to invent an address', () => {
    assert.equal(extractLocation('there is a problem outside my house', {}), null)
    assert.equal(extractLocation('mere area mein paani nahi', {}), null)
    assert.equal(extractLocation('no water in my house', {}), null)
  })

  it('and the ward forms are untouched', () => {
    assert.equal(extractLocation('ward 5 madhe kachra uchalat nahi', {}), 'ward 5')
    assert.equal(extractLocation('ward no 5', {}), 'ward no 5')
    assert.equal(extractLocation('sector no 12 problem', {}), 'sector no 12')
  })

  it('STILL LIMITED, AND SAID SO: a comma is not treated as a boundary', () => {
    // Fixing this would equally cut "in Shivaji Nagar, Nanded" down to
    // "Shivaji Nagar", and with no place list nothing can tell a second place
    // from a new clause. Pinned so the trade-off stays visible.
    assert.equal(
      extractLocation('no water in Nanded, pipeline broken', {}),
      'Nanded, pipeline broken',
    )
  })

  it('and a correction cue with no new place changes nothing', () => {
    // "sorry" is a cue, but there is no place in the message to correct to.
    const draft = converse(['no water in Nanded for three days', 'sorry'])
    assert.equal(draft.location, 'Nanded')
    assert.match(draft.description, /Nanded/)
  })
})

describe('LOW-2: a numbered ward is returned as the citizen wrote it', () => {
  it('THE LITERAL MATCH, NOT A REBUILT ONE', () => {
    // It used to rebuild "ward no 5" as "ward 5" - the citizen's address with
    // a word removed.
    assert.equal(extractLocation('ward no 5', {}), 'ward no 5')
    assert.equal(extractLocation('sector no 12 problem', {}), 'sector no 12')
    assert.equal(extractLocation('ward 5', {}), 'ward 5')
  })

  it('AND THE LANDMARK GUARD CAN THEREFORE STRIP IT', () => {
    // The caller removes the extracted location from the message before
    // classifying it. A rebuilt string is not present in the text, so the
    // removal silently did nothing.
    const message = 'ward no 5'
    const location = extractLocation(message, {})
    assert.equal(message.replace(location, ' ').trim(), '', 'fully removable')
  })

  it('the marker path is unchanged', () => {
    assert.equal(extractLocation('ward 5 madhe kachra uchalat nahi', {}), 'ward 5')
  })
})

describe('MEDIUM-1: "me" is a pronoun in English and a marker in Hinglish', () => {
  it('EVERY NATURAL PHRASING OF THE IDENTITY QUESTION', () => {
    for (const message of [
      'tell me your name',
      'give me your name',
      'please tell me your name',
      'what is your name',
    ]) {
      assert.equal(hasComplaintSignal(message), false, `${message} is not a complaint`)
      assert.equal(detectSmallTalk(message)?.id, 'identity', `${message} is identity`)
    }
  })

  it('AND A REAL HINGLISH PLACE MARKER STILL COUNTS', () => {
    assert.equal(hasComplaintSignal('Nanded me paani nahi'), true)
    assert.equal(
      extractLocation('Nanded me paani nahi', { knownPlaces: ['Nanded'] }),
      'Nanded',
    )
    assert.equal(hasComplaintSignal('Latur me kachra'), true)
  })

  it('the disqualifying verb list is what separates them', () => {
    // "tell me" is a pronoun; "Nanded me" is a marker. Only the preceding
    // word differs.
    assert.equal(hasComplaintSignal('tell me'), false)
    assert.equal(hasComplaintSignal('nanded me'), true)
  })
})

describe('MEDIUM-2: complaint words are matched as tokens, not substrings', () => {
  it('THE FOUR REPORTED FALSE POSITIVES', () => {
    for (const message of ['nainital', 'fixture', 'bandra', 'repairing shop timings']) {
      assert.equal(hasComplaintSignal(message), false, `${message} is not a complaint`)
    }
  })

  it('and they survive as location answers', async () => {
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      const answered = await (
        await say(base, { message: 'Bandra', draft: start.data.draft })
      ).json()
      assert.equal(answered.data.draft.location, 'Bandra')
    })
  })

  it('GENUINE COMPLAINT WORDS STILL SIGNAL', () => {
    for (const message of [
      'please repair the road',
      'fix the streetlight',
      'pipe band hai',
      'pani nahi aa raha',
      'gutter is blocked',
      'gas leak',
      'the road is broken',
    ]) {
      assert.equal(hasComplaintSignal(message), true, `${message} is a complaint`)
    }
  })

  it('Devanagari stems still match, because they inflect', () => {
    // 'टूट' has to reach टूटा / टूटी / टूटले, and these stems do not appear
    // inside Roman place names - which is where every reported collision was.
    assert.equal(hasComplaintSignal('रस्ता टूटा आहे'), true)
    assert.equal(hasComplaintSignal('पाणी नाही'), true)
  })
})

describe('guidance is available during intake, not only before it', () => {
  it('a question mid-intake is answered and the draft is carried', async () => {
    // It used to be gated on there being no draft, so this question fell
    // through to the merge and was appended to the complaint.
    await withServer(async (base) => {
      const start = await (await say(base, { message: 'no water for three days' })).json()
      const asked = await (
        await say(base, { message: 'how long does it take', draft: start.data.draft })
      ).json()
      assert.equal(asked.data.intent, 'guidance')
      assert.deepEqual(asked.data.draft, start.data.draft)
      assert.ok(!asked.data.draft.description.includes('how long'))
    })
  })

  it('and guidance still answers the four original topics', () => {
    assert.equal(guidanceFor('how long does it take', 'en')?.id, 'timeline')
    assert.equal(guidanceFor('what happens next', 'en')?.id, 'after-filing')
    assert.equal(guidanceFor('how do i track my complaint', 'en')?.id, 'track')
    assert.equal(guidanceFor('what can you do', 'en')?.id, 'what-can-you-do')
  })
})
