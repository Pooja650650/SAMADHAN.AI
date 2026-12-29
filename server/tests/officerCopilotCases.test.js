import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// The officer copilot talking about ONE case.
//
// WHY THIS NEEDED ITS OWN SUITE. The copilot's queue context is scoped in SQL,
// so it cannot return a case outside the officer's department however it is
// called. A case id arriving in a REQUEST BODY has no such property: it is a
// string a client chose, and the only thing between it and another
// department's complaint is an explicit check.
//
// Every test here is about that check - that it exists, that it reads the
// stored department rather than anything the request supplied, and that it
// runs BEFORE any case text is assembled into a prompt.
//
// Test mode strips the model credentials, so nothing here reaches a provider.
// That does not weaken these tests: authorisation is decided before the model
// is consulted, which is exactly the property being asserted.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'copilotcases' })

const { db } = await openDatabase()
const { requireAuth, requireRole, hashPassword } = await import('../src/auth.js')
const { authRouter } = await import('../src/routes/auth.js')
const { officerChatRouter } = await import('../src/routes/officerChat.js')
const { HttpError } = await import('../src/errors.js')
const { createGrievance } = await import('../src/repository.js')
const { buildOfficerSystem } = await import('../src/agents/conversation.js')

const openServers = new Set()

after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/officer-chat', requireAuth, requireRole('officer'), officerChatRouter)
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

const NOW = '2026-12-24T09:00:00.000Z'
const PASSWORD = 'copilot-case-probe-password'

const PEOPLE = {
  water: { email: 'cases-water@example.invalid', role: 'officer', departmentId: 'D002' },
  roads: { email: 'cases-roads@example.invalid', role: 'officer', departmentId: 'D005' },
}

for (const [label, person] of Object.entries(PEOPLE)) {
  db.prepare(
    `INSERT INTO users (id,name,email,password_hash,role,department_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    `u-cases-${label}-${crypto.randomUUID()}`,
    `Cases ${label}`,
    person.email,
    hashPassword(PASSWORD),
    person.role,
    person.departmentId,
    NOW,
    NOW,
  )
}

/** A complaint whose text would be unmistakable if it ever leaked into a reply. */
const OTHER_DEPARTMENT_SECRET = 'SECRET-ROADS-COMPLAINT-TEXT-c0ffee'

function seed(id, departmentId, over = {}) {
  createGrievance({
    id,
    userId: null,
    title: over.title ?? 'Pipeline leakage near the main road',
    description: over.description ?? 'Several houses have had no supply for three days.',
    citizen: 'Test Citizen',
    email: 'citizen@example.invalid',
    phone: '+91 90000 00000',
    category: over.category ?? 'Water Supply',
    department: over.department ?? 'Water Works',
    location: 'Ward 4',
    status: over.status ?? 'open',
    priority: over.priority ?? 'high',
    channel: 'Web',
    createdAt: NOW,
    updatedAt: NOW,
    slaHours: 48,
    dueAt: NOW,
    tags: [],
    departmentId,
  })
  return id
}

const MINE = seed('GRV-2026-9001', 'D002')
const THEIRS = seed('GRV-2026-9002', 'D005', {
  title: 'Road resurfacing request',
  description: OTHER_DEPARTMENT_SECRET,
  category: 'Infrastructure',
  department: 'Public Works',
})
const UNASSIGNED = seed('GRV-2026-9003', null, { title: 'Nobody owns this one' })

const signIn = async (base, email) => {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  assert.equal(response.status, 200, `${email} must sign in`)
  return (await response.json()).data.token
}

const ask = (base, token, body) =>
  fetch(`${base}/api/officer-chat/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })

// ===========================================================================
// Department isolation
// ===========================================================================

describe('officer copilot: a case id is authorised against the session', () => {
  it('an officer may put their OWN department’s case in context', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'Summarise this case.', grievanceId: MINE })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.data.caseId, MINE)
      assert.equal(body.data.departmentId, 'D002')
    })
  })

  it('ANOTHER DEPARTMENT’S CASE IS 403, NOT A QUIETLY EMPTY ANSWER', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'Summarise this case.', grievanceId: THEIRS })
      assert.equal(response.status, 403)
      const body = await response.json()
      assert.match(body.error, /another department/i)
      // And the refusal itself must not carry the complaint it refused.
      assert.ok(!JSON.stringify(body).includes(OTHER_DEPARTMENT_SECRET))
    })
  })

  it('the SAME case is allowed for the officer who does own it', async () => {
    // Proves the refusal above is about the department rather than about the
    // case being unreadable for some other reason.
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.roads.email)
      const response = await ask(base, token, { message: 'Summarise this case.', grievanceId: THEIRS })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).data.caseId, THEIRS)
    })
  })

  it('a case belonging to NO department is refused, not treated as everyone’s', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'Summarise.', grievanceId: UNASSIGNED })
      assert.equal(response.status, 403)
    })
  })

  it('an unknown case id is 404, and says nothing about other departments', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'Summarise.', grievanceId: 'GRV-2026-0000' })
      assert.equal(response.status, 404)
    })
  })

  it('A DEPARTMENT IN THE REQUEST BODY IS IGNORED', async () => {
    // The scope comes from req.user.departmentId, which auth.js reads from the
    // session's user record. Nothing in the body is read, so naming a
    // department - or a role - changes nothing.
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, {
        message: 'Summarise this case.',
        grievanceId: THEIRS,
        departmentId: 'D005',
        role: 'admin',
        user: { departmentId: 'D005', role: 'admin' },
      })
      assert.equal(response.status, 403, 'a body-supplied department must not grant access')
    })
  })

  it('no case id at all is still a valid conversation about the queue', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'What is in my queue?' })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).data.caseId, null)
    })
  })

  it('an empty-string case id is treated as none, not as a lookup', async () => {
    await withServer(async (base) => {
      const token = await signIn(base, PEOPLE.water.email)
      const response = await ask(base, token, { message: 'Hello', grievanceId: '' })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).data.caseId, null)
    })
  })
})

// ===========================================================================
// The order of operations, read from the source
// ===========================================================================

describe('officer copilot: authorisation happens before anything is assembled', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(path.join(here, '..', 'src', 'routes', 'officerChat.js'), 'utf8')

  it('THE CASE IS AUTHORISED BEFORE THE MODEL IS EVEN CONSIDERED', () => {
    // Not after, and not while building the prompt. There must be no path on
    // which another department's complaint text has been read into a prompt by
    // the time the refusal happens.
    const focusAt = source.indexOf('gatherFocus(grievanceId.toUpperCase()')
    const enabledAt = source.indexOf('if (!isLlmEnabled())')
    const converseAt = source.indexOf('await converseWithLlm')
    assert.ok(focusAt > -1 && enabledAt > -1 && converseAt > -1)
    assert.ok(focusAt < enabledAt, 'the check must precede the availability branch')
    assert.ok(focusAt < converseAt, 'and certainly the model call')
  })

  it('the check compares the STORED department with the session department', () => {
    assert.match(source, /getGrievanceDepartmentId\(grievanceId\) !== departmentId/)
    assert.match(source, /req\.user\?\.departmentId/)
  })

  it('NOTHING IN THIS FILE READS A DEPARTMENT OR A ROLE FROM THE BODY', () => {
    assert.ok(!/body\.departmentId/.test(source))
    assert.ok(!/body\.role/.test(source))
    assert.ok(!/body\.user/.test(source))
  })

  it('AND NOTHING IN THIS FILE CAN WRITE', () => {
    // The guarantee the copilot rests on is structural: there is no write
    // function imported here, so there is nothing for a model - or an injected
    // instruction inside a complaint - to reach.
    for (const forbidden of [
      'updateGrievance',
      'updateStatus',
      'appendTimeline',
      'recordProposalDecision',
      'appendDuplicateDecision',
      'createGrievance',
      'db.prepare',
      'notify',
    ]) {
      assert.ok(!source.includes(forbidden), `the copilot must not import or call ${forbidden}`)
    }
  })

  it('it does not borrow the admin-only grievance route', () => {
    assert.ok(!source.includes("'/api/grievances"), 'GET /api/grievances/:id is admin-only')
  })
})

// ===========================================================================
// What the focused prompt contains
// ===========================================================================

describe('officer copilot: the focused prompt is grounded and bounded', () => {
  const focus = {
    id: 'GRV-2026-9001',
    title: 'Pipeline leakage near the main road',
    status: 'open',
    priority: 'high',
    category: 'Water Supply',
    ageDays: 12,
    description: 'Several houses have had no supply for three days.',
    duplicateOf: 'GRV-2026-9004',
    proposalState: 'awaiting-approval',
  }

  it('the case the officer opened is stated as the one being asked about', () => {
    const prompt = buildOfficerSystem({ departmentId: 'D002', cases: [], focus })
    assert.match(prompt, /THE CASE THE OFFICER IS ASKING ABOUT/)
    assert.match(prompt, /GRV-2026-9001/)
    assert.match(prompt, /open 12 days/)
    assert.match(prompt, /GRV-2026-9004/)
  })

  it('a sensitive case is flagged so no resolution is drafted for it', () => {
    const prompt = buildOfficerSystem({
      departmentId: 'D002',
      cases: [],
      focus: { ...focus, sensitive: true },
    })
    assert.match(prompt, /policy excludes from automated resolution/)
    assert.match(prompt, /do not draft a resolution for it and say why/)
  })

  it('NO FOCUS MEANS NO FOCUS SECTION, not an empty heading', () => {
    const prompt = buildOfficerSystem({ departmentId: 'D002', cases: [] })
    assert.ok(!prompt.includes('THE CASE THE OFFICER IS ASKING ABOUT'))
  })

  it('the no-write statements survive in the focused prompt too', () => {
    const prompt = buildOfficerSystem({ departmentId: 'D002', cases: [], focus })
    assert.match(prompt, /cannot resolve, close, reject or reassign/)
    assert.match(prompt, /cannot approve a drafted resolution/)
    assert.match(prompt, /Nothing you say takes effect by itself/)
  })

  it('THE QUEUE LISTING IS BOUNDED, so one prompt cannot grow without limit', () => {
    // Prompt evaluation is measurable time on this hardware - seconds, before
    // a single token of the answer. An unbounded queue listing would put a
    // department's whole backlog in front of every question.
    const many = Array.from({ length: 40 }, (_, index) => ({
      id: `GRV-2026-${9100 + index}`,
      title: `Case ${index}`,
      status: 'open',
    }))
    const prompt = buildOfficerSystem({ departmentId: 'D002', cases: many })
    const listed = (prompt.match(/GRV-2026-91\d\d/g) ?? []).length
    assert.equal(listed, 8, 'the queue listing is capped')
  })
})
