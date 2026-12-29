import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// The citizen chatbot, scenario by scenario, over HTTP.
//
// WHAT THIS FILE IS. Every conversation example required for the HackFusion
// readiness pass, run against the real router with the real auth middleware on
// an isolated temporary database. The other citizen suites test the units;
// this one tests the conversation a judge will actually type.
//
// WHAT IT CANNOT SHOW. isLlmEnabled() is false under test, so the open-ended
// model answer is exercised only through its deterministic fallback. That is
// the condition the design is supposed to survive - every scenario below must
// work with no model reachable - but it is not evidence about model prose.
//
// No webhook, no network, no live database, no real accounts, nothing filed.
// ---------------------------------------------------------------------------

const { config, cleanup, openDatabase } = await createTemporaryDatabase({
  label: 'citizenscenarios',
  unsetEnv: ['CHATBOT_WEBHOOK_URL'],
})
if (config.chatbot.webhookUrl) {
  cleanup()
  throw new Error('ABORT: a chatbot webhook is configured; this test must not make outbound calls.')
}

const { db } = await openDatabase()
const { requireAuth, requireRole } = await import('../src/auth.js')
const { chatRouter } = await import('../src/routes/chat.js')
const { myRouter } = await import('../src/routes/my.js')
const { HttpError } = await import('../src/errors.js')
const { createGrievance } = await import('../src/repository.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/chat', requireAuth, requireRole('citizen'), chatRouter)
  app.use('/api/my', requireAuth, requireRole('citizen'), myRouter)
  app.use((error, req, res, _next) => {
    const status = error instanceof HttpError ? error.status : 500
    res.status(status).json({ error: error.message })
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

const NOW = '2026-12-25T10:00:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeCitizen(label) {
  const id = `u-${label}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, label, `${id}@example.invalid`, 'x', 'citizen', NOW, NOW)
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(
    token,
    id,
    NOW,
    FUTURE,
  )
  return { id, token }
}

const asha = makeCitizen('asha')
const bilal = makeCitizen('bilal')

const say = (base, body, who = asha) =>
  fetch(`${base}/api/chat/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}` },
    body: JSON.stringify(body),
  })

const countGrievances = () => db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n

/** Run a list of messages as one conversation, carrying the draft. */
async function converse(base, messages, { who = asha, language = 'en' } = {}) {
  let draft = null
  const turns = []
  for (const message of messages) {
    const body = await (await say(base, { message, language, draft }, who)).json()
    turns.push(body.data)
    draft = body.data.draft
  }
  return { turns, draft }
}

// ===========================================================================
// Scenario 1-4: greetings, identity, general questions, how to file
// ===========================================================================

describe('scenario: the opening exchanges never start a complaint', () => {
  it('"Hi" is a greeting', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'Hi' })).json()
      assert.equal(body.data.intent, 'smalltalk')
      assert.equal(body.data.draft, null)
    })
  })

  it('"Who are you?" names the assistant', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'Who are you?' })).json()
      assert.equal(body.data.intent, 'smalltalk')
      assert.match(body.data.reply, /Samadhan AI/)
      assert.equal(body.data.draft, null)
    })
  })

  it('"Tumcha nav kay ahe?" - Roman Marathi identity', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'Tumcha nav kay ahe?' })).json()
      assert.equal(body.data.intent, 'smalltalk')
      assert.match(body.data.reply, /Samadhan AI/)
      assert.equal(body.data.draft, null)
    })
  })

  it('"tell me your name" - the phrasing that used to be eaten', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'tell me your name' })).json()
      assert.equal(body.data.intent, 'smalltalk')
      assert.equal(body.data.draft, null)
    })
  })

  it('"how do I file a complaint?" explains the process without filing one', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const body = await (await say(base, { message: 'how do I file a complaint?' })).json()
      assert.equal(body.data.intent, 'guidance')
      assert.equal(body.data.draft, null)
      assert.equal(countGrievances(), before)
    })
  })

  it('"how do I track my complaint?" points at the ticket lookup', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'how do I track my complaint?' })).json()
      assert.equal(body.data.intent, 'guidance')
      assert.match(body.data.reply, /GRV-/)
    })
  })

  it('an unrecognised message is answered, never merged blindly', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'why is the sky blue' })).json()
      assert.ok(body.data.reply.length > 0)
      assert.equal(body.data.draft, null, 'a stray question starts no complaint')
    })
  })
})

// ===========================================================================
// Scenario 5-8: extraction, multilingual, typos
// ===========================================================================

describe('scenario: category and location from real sentences', () => {
  const cases = [
    {
      name: 'Marathi Devanagari - "मला पाणी येत नाही"',
      message: 'मला पाणी येत नाही',
      language: 'mr',
      category: 'Water Supply',
    },
    {
      name: 'Roman Marathi - "Nanded madhe light nahi"',
      message: 'Nanded madhe light nahi',
      category: 'Electricity',
      location: 'Nanded',
    },
    {
      name: 'English - "electricity problem in Nanded"',
      message: 'electricity problem in Nanded',
      category: 'Electricity',
      location: 'Nanded',
    },
    {
      name: 'English - "streetlight not working near bus stand"',
      message: 'streetlight not working near bus stand',
      category: 'Infrastructure',
      location: 'bus stand',
    },
    {
      name: 'Roman Marathi - "ward 5 madhe kachra uchalat nahi"',
      message: 'ward 5 madhe kachra uchalat nahi',
      category: 'Sanitation',
      location: 'ward 5',
    },
    {
      name: 'Hinglish mixed - "Hi, paani nahi aa raha"',
      message: 'Hi, paani nahi aa raha',
      category: 'Water Supply',
    },
  ]

  for (const scenario of cases) {
    it(scenario.name, async () => {
      await withServer(async (base) => {
        const body = await (
          await say(base, { message: scenario.message, language: scenario.language ?? 'en' })
        ).json()
        assert.notEqual(body.data.intent, 'smalltalk', 'this is a complaint, not chat')
        assert.ok(body.data.draft, 'a draft was started')
        assert.equal(body.data.draft.category, scenario.category, 'category')
        if (scenario.location) {
          assert.equal(
            String(body.data.draft.location).toLowerCase(),
            scenario.location.toLowerCase(),
            'location',
          )
        }
      })
    })
  }

  it('"Ram Nagar" answers the location question, it is not a greeting', async () => {
    await withServer(async (base) => {
      const { turns, draft } = await converse(base, ['no water for three days', 'Ram Nagar'])
      assert.deepEqual(turns[0].missingFields, ['location'])
      assert.notEqual(turns[1].intent, 'smalltalk')
      assert.equal(draft.location, 'Ram Nagar')
      assert.equal(draft.category, 'Water Supply')
    })
  })

  it('a typo is understood where confidence allows', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'electrity problem in Nanded' })).json()
      assert.equal(body.data.draft.category, 'Electricity')
    })
  })
})

// ===========================================================================
// Scenario 9-11: corrections and draft preservation
// ===========================================================================

describe('scenario: corrections replace values, and the draft survives', () => {
  it('A LOCATION CORRECTION ACTUALLY REPLACES THE OLD VALUE', async () => {
    await withServer(async (base) => {
      const { draft } = await converse(base, [
        'no water in Nanded',
        'actually it is in Latur',
      ])
      assert.equal(draft.location, 'Latur')
      assert.match(draft.title, /Latur/, 'the title follows the correction')
    })
  })

  it('a greeting mid-intake leaves the draft untouched', async () => {
    await withServer(async (base) => {
      const { turns } = await converse(base, ['no water for three days', 'hi', 'thanks'])
      assert.equal(turns[1].intent, 'smalltalk')
      assert.equal(turns[2].intent, 'smalltalk')
      assert.deepEqual(turns[2].draft, turns[0].draft, 'two chat turns changed nothing')
    })
  })

  it('a guidance question mid-intake leaves the draft untouched', async () => {
    await withServer(async (base) => {
      const { turns } = await converse(base, [
        'no water for three days',
        'how long does it take',
      ])
      assert.equal(turns[1].intent, 'guidance')
      assert.deepEqual(turns[1].draft, turns[0].draft)
      assert.ok(!turns[1].draft.description.includes('how long'))
    })
  })

  it('MEDIUM-B1: THE DESCRIPTION AN OFFICER READS IS THE CORRECTED ONE', async () => {
    // The assertion whose absence let this ship. The suite checked location
    // and title after a correction and never checked the description, so a
    // draft that still said "Nanded" passed every test while a browser showed
    // the stale address on screen.
    await withServer(async (base) => {
      const { draft } = await converse(base, [
        'no water in Nanded for three days',
        'actually it is in Latur',
      ])
      assert.equal(draft.location, 'Latur')
      assert.ok(!/nanded/i.test(draft.description), `stale address: ${draft.description}`)
      assert.ok(!/actually/i.test(draft.description), `correction wording: ${draft.description}`)
      assert.match(draft.description, /Latur/)
      assert.match(draft.description, /three days/, 'the duration survives the correction')
      assert.equal(draft.description, 'no water in Latur for three days')
    })
  })

  it('a correction with a bare place name keeps the rest of the sentence', async () => {
    // No "in" marker, so the over-capture above cannot occur even without a
    // place list: the ward marker captures exactly the ward.
    await withServer(async (base) => {
      const { draft } = await converse(base, [
        'ward 7 has no water, pipeline broken',
        'actually it is ward 9',
      ])
      assert.equal(draft.location, 'ward 9')
      assert.match(draft.description, /pipeline broken/, 'the problem detail survives')
      assert.ok(!/ward 7/i.test(draft.description), draft.description)
      assert.ok(!/actually/i.test(draft.description), draft.description)
    })
  })

  it('and a guidance interruption before the correction changes nothing', async () => {
    // Routed over HTTP on purpose: guidance is answered BEFORE the draft merge
    // in chat.js, so only the real route proves the question never reaches the
    // complaint at all.
    await withServer(async (base) => {
      const { turns, draft } = await converse(base, [
        'no water in Nanded for three days',
        'how long does it take',
        'actually it is in Latur',
      ])
      assert.equal(turns[1].intent, 'guidance')
      assert.deepEqual(turns[1].draft, turns[0].draft, 'guidance left the draft alone')
      assert.ok(!/how long/i.test(draft.description), `guidance leaked: ${draft.description}`)
      assert.ok(!/nanded/i.test(draft.description))
      assert.equal(draft.location, 'Latur')
    })
  })

  it('AN UNRELATED QUESTION NEVER ENTERS A COMPLAINT FIELD', async () => {
    await withServer(async (base) => {
      const { draft } = await converse(base, [
        'kachra not collected',
        'who are you',
        'what can you do',
        'thanks',
      ])
      for (const noise of ['who are you', 'what can you do', 'thanks']) {
        assert.ok(!draft.description.toLowerCase().includes(noise), `"${noise}" leaked`)
      }
    })
  })
})

// ===========================================================================
// Scenario 12-13: status lookup
// ===========================================================================

describe('scenario: checking a ticket', () => {
  const TICKET = 'GRV-2026-7001'

  createGrievance({
    id: TICKET,
    userId: asha.id,
    title: 'Streetlight outage',
    description: 'The pole is faulty.',
    citizen: 'Asha',
    email: 'asha@example.invalid',
    phone: '+91 90000 00001',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'in-progress',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: NOW,
    tags: [],
  })

  it("a citizen sees their own ticket's status", async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: `status of ${TICKET}` })).json()
      assert.equal(body.data.intent, 'status')
      assert.ok(body.data.ticket)
      assert.equal(body.data.ticket.id, TICKET)
    })
  })

  it('ANOTHER CITIZEN CANNOT SEE IT', async () => {
    // Ownership is re-checked on every lookup, not inferred from the id.
    await withServer(async (base) => {
      const body = await (await say(base, { message: `status of ${TICKET}` }, bilal)).json()
      assert.equal(body.data.ticket, null)
      assert.match(body.data.reply, /not found in your account/i)
    })
  })

  it('and the lookup does not destroy a complaint in progress', async () => {
    await withServer(async (base) => {
      const { turns } = await converse(base, ['no water for three days', `status of ${TICKET}`])
      assert.equal(turns[1].intent, 'status')
      assert.deepEqual(turns[1].draft, turns[0].draft)
      assert.ok(!turns[1].draft.description.includes(TICKET))
    })
  })
})

// ===========================================================================
// Scenario 14-16: continuity, confirmation, refusal
// ===========================================================================

describe('scenario: finishing and confirming a complaint', () => {
  it('A COMPLETE CONVERSATION REACHES A CONFIRMABLE DRAFT', async () => {
    await withServer(async (base) => {
      const { turns, draft } = await converse(base, [
        'मला पाणी येत नाही',
        'Shivaji Nagar, Nanded',
      ], { language: 'mr' })

      assert.equal(draft.category, 'Water Supply')
      assert.equal(draft.location, 'Shivaji Nagar, Nanded')
      assert.ok(draft.title.length > 0)
      assert.equal(turns.at(-1).awaitingConfirmation, true)
      assert.equal(turns.at(-1).readyToSubmit, false, 'showing is not submitting')
    })
  })

  it('and only an explicit yes confirms it', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const { draft } = await converse(base, ['no water', 'Shivaji Nagar'])
      assert.ok(draft)

      // A qualified yes is not a yes.
      const hedged = await (
        await say(base, { message: 'yes but change the address first', draft })
      ).json()
      assert.equal(hedged.data.confirmed, false)
      assert.equal(hedged.data.readyToSubmit, false)

      // A plain yes is.
      const yes = await (await say(base, { message: 'yes', draft })).json()
      assert.equal(yes.data.confirmed, true)
      assert.equal(yes.data.readyToSubmit, true)

      // AND THIS ROUTE STILL WROTE NOTHING.
      assert.equal(countGrievances(), before, 'the chat endpoint never files')
    })
  })

  it('a refusal keeps the draft and files nothing', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const { draft } = await converse(base, ['kachra problem', 'Ward 3'])
      const no = await (await say(base, { message: 'no', draft })).json()
      assert.equal(no.data.confirmed, false)
      assert.equal(no.data.draft.location, 'Ward 3', 'the draft survives')
      assert.equal(countGrievances(), before)
    })
  })

  it('AN INCOMPLETE DRAFT CANNOT BE CONFIRMED', async () => {
    await withServer(async (base) => {
      const before = countGrievances()
      const partial = { description: 'no water', location: '' }
      const body = await (await say(base, { message: 'yes', draft: partial })).json()
      assert.equal(body.data.confirmed, false)
      assert.equal(body.data.readyToSubmit, false)
      assert.equal(countGrievances(), before)
    })
  })

  it('A CRAFTED CATEGORY FROM THE CLIENT IS REJECTED', async () => {
    await withServer(async (base) => {
      const body = await (
        await say(base, {
          message: 'ok',
          draft: { description: 'x', location: 'y', category: 'Department of Everything' },
        })
      ).json()
      assert.notEqual(body.data.draft?.category, 'Department of Everything')
    })
  })

  it('and a prototype key is not a category either', async () => {
    await withServer(async (base) => {
      for (const planted of ['__proto__', 'constructor', 'toString']) {
        const body = await (
          await say(base, {
            message: 'ok',
            draft: { description: 'x', location: 'y', category: planted },
          })
        ).json()
        assert.notEqual(body.data.draft?.category, planted)
      }
    })
  })
})

// ===========================================================================
// Scenario 17: sensitive handling, and the language contract
// ===========================================================================

describe('scenario: language and sensitive categories', () => {
  it('a Devanagari message is answered in that language even on the English default', async () => {
    await withServer(async (base) => {
      const body = await (
        await say(base, { message: 'पाणी नाही', language: 'en' })
      ).json()
      assert.ok(['hi', 'mr'].includes(body.data.language))
      assert.equal(body.data.languageDetection.overrodeSelection, true)
      assert.equal(body.data.languageDetection.selected, 'en')
    })
  })

  it('switching language does not erase the draft', async () => {
    await withServer(async (base) => {
      const first = await (
        await say(base, { message: 'no water for three days', language: 'en' })
      ).json()
      const second = await (
        await say(base, { message: 'नमस्ते', language: 'hi', draft: first.data.draft })
      ).json()
      assert.deepEqual(second.data.draft, first.data.draft)
      assert.equal(second.data.language, 'hi')
    })
  })

  it('A SENSITIVE-CATEGORY COMPLAINT IS STILL ACCEPTED FOR INTAKE', async () => {
    // The Policy Gate restricts AUTOMATED RESOLUTION for sensitive categories;
    // it does not stop a citizen reporting one. Intake must work, and the
    // restriction is applied later, by the gate, not by the chat route.
    await withServer(async (base) => {
      const body = await (
        await say(base, { message: 'a child was hurt near the school gate' })
      ).json()
      assert.equal(body.data.draft.category, 'Public Safety')
      assert.ok(body.data.reply.length > 0)
    })
  })

  it('the chat route never carries a policy decision of its own', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, { message: 'no water in Ward 2' })).json()
      const keys = Object.keys(body.data)
      for (const forbidden of ['policyDecision', 'gateDecision', 'ruleId', 'resolved']) {
        assert.ok(!keys.includes(forbidden), `chat must not emit ${forbidden}`)
      }
    })
  })
})
