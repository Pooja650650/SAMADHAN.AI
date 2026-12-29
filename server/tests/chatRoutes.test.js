import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// /api/chat - cross-citizen ticket isolation.
//
// CHATBOT_WEBHOOK_URL is deliberately left unset, so every assertion here
// exercises the DETERMINISTIC ticket-lookup branch (chat.js:150-173) or the
// documented 503. No outbound request is ever made.
//
// index.js is never imported. Temporary database only, guarded below.
// ---------------------------------------------------------------------------

const { config, cleanup, openDatabase } = await createTemporaryDatabase({
  label: 'chatroutes',
  unsetEnv: ['CHATBOT_WEBHOOK_URL'],
})
if (config.chatbot.webhookUrl) {
  cleanup()
  throw new Error('ABORT: a chatbot webhook is configured; this test must not make outbound calls.')
}

const { db } = await openDatabase()
const { requireAuth, requireRole } = await import('../src/auth.js')
const { chatRouter } = await import('../src/routes/chat.js')
const { createGrievance } = await import('../src/repository.js')
const { HttpError } = await import('../src/errors.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

// ---- the app, mounted as index.js:76 does ---------------------------------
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

const NOW = '2026-12-13T10:30:00.000Z'
const FUTURE = '2099-01-01T00:00:00.000Z'

function makeUser(role, label) {
  const id = `u-${label}-${crypto.randomUUID()}`
  const token = crypto.randomUUID()
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, label, `${id}@example.invalid`, 'x', role, NOW, NOW)
  db.prepare(
    'INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)',
  ).run(token, id, NOW, FUTURE)
  return { id, token }
}

const alice = makeUser('citizen', 'alice')
const bob = makeUser('citizen', 'bob')
const admin = makeUser('admin', 'admin')

const say = (base, message, token, language = 'en') =>
  fetch(`${base}/api/chat/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ message, language }),
  })

function seed(id, userId, over = {}) {
  createGrievance({
    id,
    userId,
    title: over.title ?? 'Streetlight outage',
    description: over.description ?? 'The pole is faulty.',
    citizen: over.citizen ?? 'Alice Example',
    email: over.email ?? 'alice@example.invalid',
    phone: over.phone ?? '+91 90000 00001',
    category: over.category ?? 'Infrastructure',
    department: 'Public Works',
    location: over.location ?? 'Ward 1',
    status: over.status ?? 'in-progress',
    priority: 'medium',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: '2026-12-15T10:30:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'Internal AI summary a citizen must never see.',
    aiConfidence: 93,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Officer Mehta',
    tags: [],
    timeline: [],
  })
  return id
}

/**
 * A grievance carrying an Escalation Agent event.
 *
 * repository.js:214 derives `escalated` from the status OR from an event by
 * that actor, and automatic escalation deliberately leaves the real status
 * alone - so this row is 'open' AND escalated at the same time. The history
 * reply must not count it twice.
 */
function seedEscalated(id, userId, over = {}) {
  createGrievance({
    id,
    userId,
    title: over.title ?? 'Escalated but still open',
    description: 'Something still open.',
    citizen: 'Alice Example',
    email: 'alice@example.invalid',
    phone: '+91 90000 00001',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 3',
    status: over.status ?? 'open',
    priority: 'high',
    channel: 'Web',
    createdAt: over.createdAt ?? NOW,
    updatedAt: over.createdAt ?? NOW,
    slaHours: 24,
    dueAt: '2026-12-14T10:30:00.000Z',
    sentiment: 'neutral',
    aiSummary: 'Internal.',
    aiConfidence: 80,
    assignedAgent: 'Escalation Agent',
    assignedTo: 'Officer Mehta',
    tags: [],
    timeline: [
      {
        at: NOW,
        actor: 'Escalation Agent',
        action: 'Escalated',
        note: 'SLA breach.',
        type: 'ai',
      },
    ],
  })
  return id
}

const ALICE_TICKET = seed('GRV-2026-7001', alice.id)
const BOB_TICKET = seed('GRV-2026-7002', bob.id, {
  title: 'Bob private harassment report',
  description: 'Bob confidential description',
  citizen: 'Bob Secret',
  email: 'bob.secret@example.invalid',
  phone: '+91 99999 88888',
  category: 'Harassment',
  location: 'Bob House 99',
  status: 'resolved',
})
const ORPHAN_TICKET = seed('GRV-2026-7003', null)

// ---------------------------------------------------------------------------
// Fixtures for the complaint-history branch.
//
// A SEPARATE CITIZEN, so the counts asserted below cannot be disturbed by the
// isolation fixtures above, and so Alice's own expectations stay readable.
// ---------------------------------------------------------------------------
const carol = makeUser('citizen', 'carol')
const dave = makeUser('citizen', 'dave') // files nothing, ever

seed('GRV-2026-7101', carol.id, { status: 'resolved', title: 'Pipeline leakage', createdAt: NOW })
seed('GRV-2026-7102', carol.id, { status: 'resolved', title: 'Blocked drain' })
seed('GRV-2026-7103', carol.id, { status: 'in-progress', title: 'Pothole on Ward 5 road' })
seed('GRV-2026-7104', carol.id, { status: 'open', title: 'Missed waste collection' })
seed('GRV-2026-7105', carol.id, { status: 'escalated', title: 'Exposed hazard' })
seed('GRV-2026-7106', carol.id, { status: 'open', title: 'Park lights out' })
// Status 'open' AND escalated at the same time - the double-counting trap.
seedEscalated('GRV-2026-7107', carol.id)
const CAROL_TOTAL = 7

// ---------------------------------------------------------------------------
// THE 800-ROW IMPORTED DATASET, represented by one unmistakable row.
//
// mock_grievance_history.csv is loaded into `grievance_history`, a REFERENCE
// table for analytics and precedent. It is not anybody's personal history, and
// no citizen owns a row in it. If a single field of it ever reaches a citizen
// reply, that is a data-boundary failure, so the probe string is chosen to be
// impossible to produce by accident.
// ---------------------------------------------------------------------------
const HISTORY_PROBE = 'ZZPROBE-imported-dataset-row-must-never-be-shown'
db.prepare(
  `INSERT INTO grievance_history
     (grievance_id, complaint_text, category_id, category, subcategory,
      department_id, status, priority, sla_days, sensitive, identity_hiding,
      ai_auto_closed, source_file, loaded_at)
   VALUES (?,?,?,?,?,?,?,?,?,0,0,0,?,?)`,
).run(
  'GRV-HIST-0001',
  HISTORY_PROBE,
  'C003',
  'Water Supply',
  'Pipeline leakage',
  'D002',
  'resolved',
  'HIGH',
  3,
  'mock_grievance_history.csv',
  NOW,
)

// ===========================================================================
// Authorization at the mount
// ===========================================================================

describe('chat routes: authorization', () => {
  it('401 without a token', async () => {
    await withServer(async (base) => {
      assert.equal((await say(base, `status of ${ALICE_TICKET}`, null)).status, 401)
      assert.equal((await fetch(`${base}/api/chat/status`)).status, 401)
    })
  })

  it('403 for an admin - /api/chat is citizen-only', async () => {
    await withServer(async (base) => {
      assert.equal((await say(base, `status of ${ALICE_TICKET}`, admin.token)).status, 403)
      const status = await fetch(`${base}/api/chat/status`, {
        headers: { authorization: `Bearer ${admin.token}` },
      })
      assert.equal(status.status, 403)
    })
  })
})

// ===========================================================================
// Cross-citizen isolation - the core of this file
// ===========================================================================

describe('chat routes: cross-citizen isolation', () => {
  it('a citizen can look up their OWN ticket', async () => {
    await withServer(async (base) => {
      const res = await say(base, `what is the status of ${ALICE_TICKET}?`, alice.token)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.data.source, 'status-lookup')
      assert.equal(body.data.intent, 'status')
      assert.ok(body.data.ticket, 'the owner must receive the ticket')
      assert.equal(body.data.ticket.id, ALICE_TICKET)
    })
  })

  it("a citizen gets NOTHING for another citizen's ticket", async () => {
    await withServer(async (base) => {
      const res = await say(base, `what is the status of ${BOB_TICKET}?`, alice.token)
      assert.equal(res.status, 200, 'the shape is preserved; only the payload is withheld')
      const body = await res.json()
      assert.equal(body.data.ticket, null, "another citizen's ticket must not be returned")
      assert.match(body.data.reply, /not found in your account/)
    })
  })

  it("no field of Bob's record appears in Alice's reply", async () => {
    await withServer(async (base) => {
      const raw = await (await say(base, `status of ${BOB_TICKET}`, alice.token)).text()
      for (const probe of ['Bob Secret', 'bob.secret@example.invalid', '99999 88888',
        'Bob House 99', 'Bob confidential', 'Bob private harassment', 'Harassment',
        'resolved', 'Officer Mehta', 'Internal AI summary']) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })

  it("a foreign ticket is indistinguishable from one that does not exist", async () => {
    await withServer(async (base) => {
      const foreign = await (await say(base, `status of ${BOB_TICKET}`, alice.token)).json()
      const missing = await (await say(base, 'status of GRV-2026-9999', alice.token)).json()
      // Only the echoed id differs; the outcome must be identical.
      assert.equal(foreign.data.ticket, missing.data.ticket)
      assert.equal(
        foreign.data.reply.replace(BOB_TICKET, 'X'),
        missing.data.reply.replace('GRV-2026-9999', 'X'),
        'no enumeration oracle',
      )
    })
  })

  it('an unowned ticket is withheld too', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of ${ORPHAN_TICKET}`, alice.token)).json()
      assert.equal(body.data.ticket, null)
    })
  })

  it('isolation holds in every supported language', async () => {
    await withServer(async (base) => {
      for (const language of ['en', 'hi', 'mr']) {
        const body = await (await say(base, `status of ${BOB_TICKET}`, alice.token, language)).json()
        assert.equal(body.data.ticket, null, `leaked in ${language}`)
        assert.equal(body.data.language, language)
      }
    })
  })

  it('the lookup is case-insensitive yet still ownership-checked', async () => {
    await withServer(async (base) => {
      const own = await (await say(base, `status of ${ALICE_TICKET.toLowerCase()}`, alice.token)).json()
      assert.equal(own.data.ticket?.id, ALICE_TICKET, 'a lowercase id must still match the owner')

      const foreign = await (await say(base, `status of ${BOB_TICKET.toLowerCase()}`, alice.token)).json()
      assert.equal(foreign.data.ticket, null, 'lowercasing must not bypass the ownership check')
    })
  })

  it('ownership is per-request: Bob can read his own ticket', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of ${BOB_TICKET}`, bob.token)).json()
      assert.equal(body.data.ticket.id, BOB_TICKET)
    })
  })
})

// ===========================================================================
// Response contract preserved
// ===========================================================================

describe('chat routes: response contract', () => {
  it('the status-lookup payload keeps its documented shape', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of ${ALICE_TICKET}`, alice.token)).json()
      // `languageDetection` joined this shape with M3-T3. It is reported
      // rather than applied silently: a citizen whose selected language was
      // overridden by what they actually wrote can see that it happened.
      //
      // `confirmed` and `awaitingConfirmation` joined it when this branch
      // stopped answering with draft: null. The client adopts the server's
      // draft on every reply, so a status lookup used to wipe a complaint in
      // progress; it now echoes the held draft and has to report its
      // confirmation state alongside it, exactly as the intake branches do.
      // Still an exact set: a field appearing here without a decision is how a
      // client ends up acting on something nobody specified.
      assert.deepEqual(Object.keys(body.data).sort(), [
        'awaitingConfirmation', 'confirmed', 'draft', 'intent', 'language',
        'languageDetection', 'missingFields', 'readyToSubmit', 'reply', 'source',
        'summary', 'ticket',
      ])
      assert.equal(body.data.readyToSubmit, false)
      // No draft was sent with this request, so none comes back - unchanged.
      assert.equal(body.data.draft, null)
      assert.deepEqual(body.data.missingFields, [])
      // AND A LOOKUP NEVER FILES ANYTHING, whatever draft it is carrying.
      assert.equal(body.data.confirmed, false)
      assert.equal(body.data.awaitingConfirmation, false)
    })
  })

  it('the detection block carries codes only, never the citizen’s message', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of ${ALICE_TICKET}`, alice.token)).json()
      const detection = body.data.languageDetection
      assert.deepEqual(Object.keys(detection).sort(), [
        'detected', 'overrodeSelection', 'script', 'selected', 'source',
      ])
      assert.ok(!JSON.stringify(detection).includes(ALICE_TICKET))
    })
  })

  it('a Marathi message is answered in Marathi even on the English default', async () => {
    await withServer(async (base) => {
      // The failure M3-T3 exists to fix, at the HTTP boundary: the selector
      // says English, the citizen wrote Marathi.
      const res = await fetch(`${base}/api/chat/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alice.token}` },
        body: JSON.stringify({
          message: `${ALICE_TICKET} ची सद्यस्थिती काय आहे, कृपया सांगा`,
          language: 'en',
        }),
      })
      const body = await res.json()
      assert.equal(body.data.language, 'mr', 'the reply language follows what they wrote')
      assert.equal(body.data.languageDetection.selected, 'en')
      assert.equal(body.data.languageDetection.overrodeSelection, true)
    })
  })

  it('the returned ticket is the 9-key citizen summary, not the admin record', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of ${ALICE_TICKET}`, alice.token)).json()
      assert.deepEqual(Object.keys(body.data.ticket).sort(), [
        'category', 'createdAt', 'department', 'escalated', 'id', 'priority',
        'status', 'title', 'updatedAt',
      ])
      for (const key of ['aiSummary', 'aiConfidence', 'assignedTo', 'assignedAgent',
        'email', 'phone', 'citizen', 'location', 'policyDecision', 'categoryId']) {
        assert.equal(body.data.ticket[key], undefined, `${key} must not reach a citizen`)
      }
    })
  })

  it('400 on an empty message', async () => {
    await withServer(async (base) => {
      assert.equal((await say(base, '   ', alice.token)).status, 400)
    })
  })

  it('A COMPLAINT WITHOUT A TICKET ID IS NOW ANSWERED, NOT REFUSED WITH 503', async () => {
    // WHAT THIS TEST USED TO ASSERT, AND WHY IT WAS CHANGED.
    //
    // It pinned a 503 with CHATBOT_NOT_CONFIGURED for any message that was not
    // a ticket lookup. That was correct for the code at the time and it
    // described a portal whose assistant never worked: the conversational half
    // lived in an n8n workflow outside this repository, CHATBOT_WEBHOOK_URL
    // was never set, and so every citizen who described a problem got an error
    // code.
    //
    // Complaint intake is now decided in agents/complaintDraft.js and phrased
    // from written sentences in agents/citizenReplies.js, neither of which
    // needs a model or a workflow. So this message gets a real reply. The 503
    // is not relaxed authorisation and not a weakened guard - it was a
    // not-implemented marker, and the thing is implemented.
    await withServer(async (base) => {
      const res = await say(base, 'my street light is broken, please help', alice.token)
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.notEqual(body.code, 'CHATBOT_NOT_CONFIGURED')
      assert.ok(body.data.reply.length > 0, 'the citizen gets a sentence')
      // And it got as far as understanding the problem without any model.
      assert.equal(body.data.draft.category, 'Infrastructure')
      assert.deepEqual(body.data.missingFields, ['location'])
      // Still nothing filed: that needs an explicit confirmation.
      assert.equal(body.data.readyToSubmit, false)
    })
  })

  it('GET /status reports an assistant that works and a model that is absent', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/chat/status`, {
        headers: { authorization: `Bearer ${alice.token}` },
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      // "Will a reply arrive?" - yes, which is what this field is asked.
      assert.equal(body.data.configured, true)
      assert.equal(body.data.transport, 'deterministic')
      // The separate, and separately true, fact.
      assert.equal(body.data.modelAvailable, false)
      assert.ok(Array.isArray(body.data.languages))
    })
  })
})

// ===========================================================================
// COMPLAINT HISTORY - "show me my complaints" is a question, not a complaint
//
// THE DEFECT THESE PIN. 'complaint', 'shikayat' and 'तक्रार' are FAULT TOKENS
// in citizenIntent.js, so hasComplaintSignal() vetoed small talk and the
// general-question path, and every phrasing of "show me my complaints" fell
// through to mergeDraft and became the description of a NEW complaint. The
// citizen asked a question and was asked for a location and a category.
// ===========================================================================

const HISTORY_ASKS = [
  'mere sare complaints refer kro',
  'meri kitni complaints solve hui hain?',
  'show all my complaints',
  'which of my complaints are resolved?',
  'माझ्या सर्व तक्रारींची स्थिती सांगा',
  'मेरी सारी शिकायतें दिखाओ',
]

describe('chat routes: complaint history', () => {
  it('A HISTORY QUESTION NEVER STARTS A COMPLAINT DRAFT', async () => {
    await withServer(async (base) => {
      for (const ask of HISTORY_ASKS) {
        const body = await (await say(base, ask, carol.token)).json()
        assert.equal(body.data.intent, 'history', ask)
        assert.equal(body.data.source, 'complaint-history', ask)
        assert.equal(body.data.draft, null, `${ask} must not build a draft`)
        assert.equal(body.data.readyToSubmit, false, ask)
        assert.equal(body.data.confirmed, false, ask)
        assert.deepEqual(body.data.missingFields, [], `${ask} must ask for no fields`)
        assert.equal(body.data.ticket, null, ask)
      }
    })
  })

  it('reports the real total and a breakdown that sums to it', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, 'show all my complaints', carol.token)).json()
      const reply = body.data.reply
      assert.match(reply, new RegExp(String(CAROL_TOTAL)), 'the total must appear')

      // Mutually exclusive status buckets: 2 resolved, 1 in progress,
      // 3 open (7104, 7106 and the escalated-but-open 7107), 1 escalated.
      assert.match(reply, /2 Resolved/)
      assert.match(reply, /1 In progress/)
      assert.match(reply, /3 Open/)
      assert.match(reply, /1 Escalated/)
      const sum = 2 + 1 + 3 + 1
      assert.equal(sum, CAROL_TOTAL, 'the fixture itself must not double-count')
    })
  })

  it('AN ESCALATED-BUT-OPEN CASE IS COUNTED ONCE, AND SAID SEPARATELY', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, 'show all my complaints', carol.token)).json()
      // GRV-2026-7107 has status 'open' and an Escalation Agent event, so the
      // derived flag is true while the status is not 'escalated'. It belongs
      // to the Open bucket, and the escalation is an additional note.
      assert.match(body.data.reply, /3 Open/, 'the escalated-but-open case is Open')
      assert.match(body.data.reply, /escalated for priority review/i)
    })
  })

  it('shows at most five complaints and says where the rest are', async () => {
    await withServer(async (base) => {
      const reply = (await (await say(base, 'show all my complaints', carol.token)).json()).data.reply
      const shown = (reply.match(/GRV-2026-71\d\d/g) ?? []).length
      assert.equal(shown, 5, 'exactly the latest five are listed')
      assert.match(reply, /and 2 more/i)
      assert.match(reply, /My Complaints/)
    })
  })

  it('each listed complaint carries id, title, category, department and status', async () => {
    await withServer(async (base) => {
      const reply = (await (await say(base, 'show all my complaints', carol.token)).json()).data.reply
      assert.match(reply, /GRV-2026-71\d\d · .+ · .+ · Public Works · (Open|Resolved|In progress|Escalated)/)
    })
  })

  it('replies in the language the citizen wrote in', async () => {
    await withServer(async (base) => {
      const hi = await (await say(base, 'मेरी सारी शिकायतें दिखाओ', carol.token, 'hi')).json()
      assert.equal(hi.data.language, 'hi')
      assert.match(hi.data.reply, /शिकायत/)

      const mr = await (await say(base, 'माझ्या सर्व तक्रारींची स्थिती सांगा', carol.token, 'mr')).json()
      assert.equal(mr.data.language, 'mr')
      assert.match(mr.data.reply, /तक्रार/)
    })
  })

  it('NO COMPLAINTS IS SAID PLAINLY, NEVER AS AN INVENTED LIST', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, 'show all my complaints', dave.token)).json()
      assert.equal(body.data.intent, 'history')
      assert.equal(body.data.draft, null)
      assert.ok(!/GRV-/.test(body.data.reply), 'no ticket id may be invented')
      assert.match(body.data.reply, /not filed any complaints/i)
    })
  })
})

describe('chat routes: complaint history is the citizen OWN data', () => {
  it("NOTHING OF ANOTHER CITIZEN APPEARS, in any phrasing", async () => {
    await withServer(async (base) => {
      for (const ask of HISTORY_ASKS) {
        const raw = await (await say(base, ask, carol.token)).text()
        for (const probe of [
          BOB_TICKET, 'Bob Secret', 'bob.secret@example.invalid', 'Bob House 99',
          'Bob confidential', 'Bob private harassment',
          ALICE_TICKET, ORPHAN_TICKET,
        ]) {
          assert.ok(!raw.includes(probe), `leaked ${probe} for "${ask}"`)
        }
      }
    })
  })

  it('and a citizen with no complaints is told so even while others have many', async () => {
    await withServer(async (base) => {
      const raw = await (await say(base, 'show all my complaints', dave.token)).text()
      assert.ok(!raw.includes('GRV-2026-71'), "Carol's complaints must not reach Dave")
    })
  })

  it('THE 800-ROW IMPORTED DATASET IS NEVER PERSONAL HISTORY', async () => {
    await withServer(async (base) => {
      // The probe row sits in grievance_history, the reference table the CSV
      // import writes to. listGrievances reads `grievances` and nothing else.
      for (const token of [carol.token, dave.token, alice.token]) {
        const raw = await (await say(base, 'show all my complaints', token)).text()
        assert.ok(!raw.includes(HISTORY_PROBE), 'an imported dataset row reached a citizen')
        assert.ok(!raw.includes('GRV-HIST-0001'), 'an imported dataset id reached a citizen')
      }
    })
  })

  it('internal AI fields are still stripped by toCitizenSummary', async () => {
    await withServer(async (base) => {
      const raw = await (await say(base, 'show all my complaints', carol.token)).text()
      for (const probe of ['Internal AI summary', 'aiConfidence', 'Officer Mehta']) {
        assert.ok(!raw.includes(probe), `leaked: ${probe}`)
      }
    })
  })
})

describe('chat routes: complaint history leaves everything else alone', () => {
  it('A HALF-WRITTEN COMPLAINT SURVIVES THE QUESTION, UNCHANGED', async () => {
    await withServer(async (base) => {
      const held = { description: 'water is not coming', location: '', category: '', title: '' }
      const res = await fetch(`${base}/api/chat/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${carol.token}` },
        body: JSON.stringify({ message: 'how many complaints do I have', language: 'en', draft: held }),
      })
      const body = await res.json()
      assert.equal(body.data.intent, 'history')
      assert.equal(body.data.draft.description, 'water is not coming', 'the draft must come back')
      assert.ok(body.data.missingFields.length > 0, 'and still know what it is waiting for')
      assert.equal(body.data.readyToSubmit, false)
    })
  })

  it('the ticket-ID lookup still wins over a history phrasing', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, `status of my complaint ${ALICE_TICKET}`, alice.token)).json()
      assert.equal(body.data.source, 'status-lookup')
      assert.equal(body.data.intent, 'status')
      assert.equal(body.data.ticket.id, ALICE_TICKET)
    })
  })

  it('a real complaint is still a complaint, even when it says "my complaint"', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, 'meri complaint hai ki paani nahi aa raha', carol.token)).json()
      assert.notEqual(body.data.intent, 'history', 'this must reach intake')
      assert.ok(body.data.draft, 'a draft must be started')
    })
  })

  it('ordinary intake is untouched', async () => {
    await withServer(async (base) => {
      const body = await (await say(base, 'street light not working near the bus stop', carol.token)).json()
      assert.notEqual(body.data.intent, 'history')
      assert.ok(body.data.draft)
    })
  })
})
