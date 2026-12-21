import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Gate 4.4.5 - POST /api/knowledge/search over real HTTP.
//
// The REAL router behind the REAL requireAuth + requireRole('officer'),
// mounted exactly as index.js mounts it. index.js itself is never imported and
// no production server is started: each test opens an ephemeral listener on
// port 0 and closes it, the established pattern in myRoutes / authRoutes /
// duplicateSuggestionsApi.
//
// Temporary database only, established before the first DB-dependent import.
//
// NO PROVIDER IS CONFIGURED in a test process, so the semantic channel reports
// NOT_CONFIGURED and retrieval runs lexically. That is the realistic default
// and it is asserted rather than worked around. globalThis.fetch is a throwing
// recorder, asserted empty at the end.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'kbroute' })
const { db } = await openDatabase()

const outbound = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  // The test client itself must still work; only the SERVER must not call out.
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init)
  outbound.push(String(url))
  throw new Error('BLOCKED: the retrieval route must make no outbound request')
}

const { requireAuth, requireRole, createSessionForUser, hashPassword } = await import(
  '../src/auth.js'
)
const { knowledgeRouter } = await import('../src/routes/knowledge.js')
const { HttpError } = await import('../src/errors.js')
const { TIERS } = await import('../src/data/knowledgeBase.js')

const openServers = new Set()

after(() => {
  globalThis.fetch = realFetch
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

// ---- the app, mounted exactly as index.js does ----------------------------
function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/knowledge', requireAuth, requireRole('officer'), knowledgeRouter)
  // Mirrors the handler in index.js, including the stable `code`, so the
  // assertions below check what a real client would actually receive.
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

const post = (base, route, token, body) =>
  fetch(`${base}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })

const get = (base, route, token) =>
  fetch(`${base}${route}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })

// ---- fixtures -------------------------------------------------------------

let userSeq = 0
function makeUser(role, departmentId = null) {
  userSeq += 1
  const id = `USR-${role}-${userSeq}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at, department_id)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    id, `${role} ${userSeq}`, `${role}${userSeq}@example.invalid`,
    hashPassword('password-value'), role, now, now, departmentId,
  )
  return createSessionForUser(id)
}

let shaSeq = 0
const NOW = '2026-12-21T10:00:00.000Z'

// Every seeded chunk leaves its embedding NULL. No provider is configured
// under the test runner, so the semantic channel is unavailable by design and
// this suite exercises the realistic lexical-only path end to end.
function seedChunk({ text, tier = TIERS.PUBLIC, departmentId = null, title, sourceFile }) {
  shaSeq += 1
  const documentId = Number(
    db
      .prepare(
        `INSERT INTO kb_documents
           (title, source_file, source_type, sha256, tier, version, supersedes_document_id,
            category_id, department_id, language, chunk_count, ingested_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, ?, 'en', 1, ?)`,
      )
      .run(
        title ?? `Doc ${shaSeq}`,
        sourceFile ?? `doc-${shaSeq}.txt`,
        tier === TIERS.OFFICER ? 'grievance_history' : 'text',
        String(shaSeq).padStart(64, 'b'),
        tier,
        departmentId,
        NOW,
      ).lastInsertRowid,
  )
  const chunkId = Number(
    db
      .prepare(
        `INSERT INTO kb_chunks
           (document_id, ordinal, text, token_count, tier, category_id, department_id,
            embedding, embedding_model, embedding_dim, created_at)
         VALUES (?, 0, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?)`,
      )
      .run(documentId, text, Math.max(1, text.split(/\s+/).length), tier, departmentId, NOW)
      .lastInsertRowid,
  )
  return { documentId, chunkId }
}

const officerD001 = makeUser('officer', 'D001')
const officerD002 = makeUser('officer', 'D002')
const officerNoDept = makeUser('officer', null)
const citizenToken = makeUser('citizen')
const adminToken = makeUser('admin')

// Tier A: one citywide document and one belonging to D001.
const publicDoc = seedChunk({
  text: 'household waste is collected daily in every ward of the city',
  title: 'Waste collection policy',
  sourceFile: 'waste-policy.txt',
})
const d001Annexe = seedChunk({
  text: 'waste collection annexe for the sanitation department schedule',
  departmentId: 'D001',
})

// Tier B: one resolution per department.
const officerDocD001 = seedChunk({
  text: 'the ward team cleared the blocked drain and restored normal service',
  tier: TIERS.OFFICER,
  departmentId: 'D001',
  title: 'Resolution H-4001',
  sourceFile: 'grievance_history:H-4001',
})
seedChunk({
  text: 'the ward team cleared the blocked drain and restored normal service',
  tier: TIERS.OFFICER,
  departmentId: 'D002',
  title: 'Resolution H-4002',
  sourceFile: 'grievance_history:H-4002',
})

// ===========================================================================

describe('4.4.5 route: authentication and role', () => {
  it('refuses an anonymous caller', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', null, { query: 'waste' })
      assert.equal(r.status, 401)
    })
  })

  it('refuses a citizen', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', citizenToken, { query: 'waste' })
      assert.equal(r.status, 403)
      const body = await r.json()
      assert.ok(!JSON.stringify(body).includes('waste is collected'))
    })
  })

  it('refuses an ADMIN - reading everything is not the same as being scoped', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', adminToken, { query: 'waste' })
      assert.equal(r.status, 403)
    })
  })

  it('refuses an officer with no department', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerNoDept, { query: 'waste' })
      assert.equal(r.status, 403)
      assert.match((await r.json()).error, /not assigned to a department/)
    })
  })

  it('admits an officer who has one', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      assert.equal(r.status, 200, await r.text())
    })
  })

  it('guards the status route the same way', async () => {
    await withServer(async (base) => {
      assert.equal((await get(base, '/api/knowledge/status', null)).status, 401)
      assert.equal((await get(base, '/api/knowledge/status', citizenToken)).status, 403)
      const ok = await get(base, '/api/knowledge/status', officerD001)
      assert.equal(ok.status, 200)
      const { data } = await ok.json()
      assert.equal(data.lexicalIndex, true)
      // No provider configured under the test runner.
      assert.equal(data.semantic, false)
      assert.equal(data.model, null)
    })
  })
})

describe('4.4.5 route: input validation', () => {
  it('requires a query', async () => {
    await withServer(async (base) => {
      for (const body of [{}, { query: '' }, { query: '   ' }, { query: 42 }, { query: null }]) {
        const r = await post(base, '/api/knowledge/search', officerD001, body)
        assert.equal(r.status, 400, JSON.stringify(body))
      }
    })
  })

  it('refuses an oversized query rather than truncating it', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'x'.repeat(2001),
      })
      assert.equal(r.status, 400)
      assert.match((await r.json()).error, /at most 2000 characters/)
    })
  })

  it('refuses anything that is not exactly one known tier', async () => {
    await withServer(async (base) => {
      for (const tier of ['C', 'a', 'b', 'AB', ['A'], ['A', 'B'], 1, {}]) {
        const r = await post(base, '/api/knowledge/search', officerD001, {
          query: 'waste',
          tier,
        })
        assert.equal(r.status, 400, JSON.stringify(tier))
        assert.match((await r.json()).error, /Tier must be exactly/)
      }
    })
  })

  it('defaults to the public tier when none is given', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      const { data } = await r.json()
      assert.equal(data.tier, TIERS.PUBLIC)
    })
  })

  it('a hostile query is handled, not executed', async () => {
    await withServer(async (base) => {
      for (const query of [
        'waste" OR 1=1 --',
        "'; DROP TABLE kb_chunks; --",
        'waste MATCH "x"',
        'NEAR(waste collection)',
        'kb_chunks:*',
      ]) {
        const r = await post(base, '/api/knowledge/search', officerD001, { query })
        assert.equal(r.status, 200, `${query}: ${await r.text()}`)
      }
      // The corpus is intact.
      assert.ok(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n >= 4)
    })
  })
})

describe('4.4.5 route: the department comes from the session, never the body', () => {
  it('ignores a departmentId supplied in the body', async () => {
    await withServer(async (base) => {
      // An officer in D001 asks to be treated as D002.
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'blocked drain restored',
        tier: TIERS.OFFICER,
        departmentId: 'D002',
      })
      const { data } = await r.json()
      assert.equal(r.status, 200, JSON.stringify(data))

      assert.equal(data.departmentId, 'D001', 'the session department must win')
      for (const row of data.results) assert.equal(row.departmentId, 'D001')
      const serialised = JSON.stringify(data)
      assert.ok(!serialised.includes('H-4002'), 'another department’s case leaked')
    })
  })

  it('two officers in different departments see different Tier B evidence', async () => {
    await withServer(async (base) => {
      const query = { query: 'blocked drain restored', tier: TIERS.OFFICER }

      const first = await (await post(base, '/api/knowledge/search', officerD001, query)).json()
      const second = await (await post(base, '/api/knowledge/search', officerD002, query)).json()

      const titles = (payload) => payload.data.results.map((row) => row.title)
      assert.deepEqual(titles(first), ['Resolution H-4001'])
      assert.deepEqual(titles(second), ['Resolution H-4002'])

      assert.ok(!JSON.stringify(first).includes('H-4002'))
      assert.ok(!JSON.stringify(second).includes('H-4001'))
    })
  })
})

describe('4.4.5 route: tier scoping through the API', () => {
  it('a Tier A search returns public and own-department documents only', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collection schedule daily ward',
      })
      const { data } = await r.json()

      const ids = data.results.map((row) => row.chunkId).sort((a, b) => a - b)
      assert.deepEqual(ids, [publicDoc.chunkId, d001Annexe.chunkId].sort((a, b) => a - b))
      for (const row of data.results) assert.equal(row.tier, TIERS.PUBLIC)
    })
  })

  it('a Tier A search never returns a Tier B document', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'blocked drain restored service ward team',
        tier: TIERS.PUBLIC,
      })
      const { data } = await r.json()
      for (const row of data.results) assert.equal(row.tier, TIERS.PUBLIC)
      const serialised = JSON.stringify(data)
      assert.ok(!serialised.includes('H-4001'), 'a grievance identifier reached a Tier A search')
      assert.ok(!serialised.includes('grievance_history'))
    })
  })

  it('a Tier B search returns only Tier B', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'blocked drain restored',
        tier: TIERS.OFFICER,
      })
      const { data } = await r.json()
      assert.ok(data.results.length > 0)
      for (const row of data.results) assert.equal(row.tier, TIERS.OFFICER)
      assert.deepEqual(data.results.map((row) => row.chunkId), [officerDocD001.chunkId])
    })
  })

  it('an officer with no department cannot reach Tier B at all', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerNoDept, {
        query: 'blocked drain',
        tier: TIERS.OFFICER,
      })
      assert.equal(r.status, 403)
    })
  })
})

describe('4.4.5 route: the response shape', () => {
  it('returns evidence and citations, and claims no answer', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      const payload = await r.json()

      assert.equal(payload.meta.answered, false, 'the API must never claim to have answered')
      assert.equal(payload.data.evidenceOnly, true)
      assert.equal(payload.meta.count, payload.data.results.length)
      assert.equal(payload.data.citations.length, payload.data.results.length)

      // Every citation is backed by a returned record.
      const returned = new Set(payload.data.results.map((row) => row.chunkId))
      for (const citation of payload.data.citations) {
        assert.ok(returned.has(citation.chunkId))
      }
    })
  })

  it('states the retrieval mode and the degradation honestly', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      const { data } = await r.json()

      // No embedding provider is configured in a test process.
      assert.equal(data.mode, 'LEXICAL_ONLY')
      assert.equal(data.degraded, true)
      assert.equal(data.confidence, 'LOW')
      assert.equal(data.channels.lexical.status, 'OK')
      assert.equal(data.channels.semantic.status, 'UNAVAILABLE')
      assert.equal(data.channels.semantic.reason, 'NOT_CONFIGURED')
    })
  })

  it('never exposes an embedding or an unexpected column', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      const { data } = await r.json()
      assert.ok(data.results.length > 0)

      for (const row of data.results) {
        assert.deepEqual(
          Object.keys(row).sort(),
          [
            'categoryId', 'chunkId', 'departmentId', 'documentId', 'lexicalRank', 'ordinal',
            'relevance', 'rrfScore', 'semanticRank', 'similarity', 'sourceFile', 'sourceType',
            'text', 'tier', 'title', 'version',
          ],
        )
      }
      assert.ok(!JSON.stringify(data).includes('embedding'))
    })
  })

  it('a search that matches nothing is a 200 with a stated reason', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'zebra quasar xylophone nonexistent',
      })
      assert.equal(r.status, 200)
      const { data, meta } = await r.json()
      assert.deepEqual(data.results, [])
      assert.deepEqual(data.citations, [])
      assert.equal(data.reason, 'NO_RESULTS')
      assert.equal(data.confidence, 'NONE')
      assert.equal(meta.count, 0)
    })
  })
})

// ===========================================================================
// Gate 4.5.4 - a failed retrieval is not an empty one
// ===========================================================================

describe('4.5.4 L-2: honest HTTP status for a real outage', () => {
  /**
   * Take the lexical index away for the duration of one call, then restore it
   * with the PRODUCTION repair path. With no provider configured either, both
   * channels are genuinely down - a real outage, not a simulated one.
   */
  async function withoutLexicalIndex(fn) {
    const { repairKnowledgeBaseIndex } = await import('../src/data/knowledgeBase.js')
    db.exec('DROP TRIGGER IF EXISTS kb_chunks_fts_insert')
    db.exec('DROP TABLE IF EXISTS kb_chunks_fts')
    try {
      return await fn()
    } finally {
      // Rebuilds the table, the trigger and the index over existing chunks.
      repairKnowledgeBaseIndex(db)
    }
  }

  it('a genuine dual-channel outage returns 503 RETRIEVAL_UNAVAILABLE', async () => {
    await withoutLexicalIndex(async () => {
      await withServer(async (base) => {
        const r = await post(base, '/api/knowledge/search', officerD001, {
          query: 'waste collected daily',
        })
        const body = await r.json()

        assert.equal(r.status, 503, 'a broken index must not look like an empty corpus')
        assert.equal(body.code, 'RETRIEVAL_UNAVAILABLE')
        assert.equal(body.error, 'Knowledge retrieval is unavailable.')
      })
    })
  })

  it('the outage response leaks no internal detail', async () => {
    await withoutLexicalIndex(async () => {
      await withServer(async (base) => {
        const r = await post(base, '/api/knowledge/search', officerD001, {
          query: 'waste collected daily',
        })
        const text = await r.text()

        for (const leak of [
          'kb_chunks', 'kb_documents', 'SELECT', 'sqlite', 'INDEX_MISSING',
          'NOT_CONFIGURED', 'ALL_CHANNELS_UNAVAILABLE', 'at Object', 'node:',
        ]) {
          assert.ok(!text.includes(leak), `the error body leaked "${leak}"`)
        }
      })
    })
  })

  it('the index really was restored, so later tests see a working system', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'waste collected daily',
      })
      assert.equal(r.status, 200)
      const { data } = await r.json()
      assert.equal(data.channels.lexical.status, 'OK')
      assert.ok(data.results.length > 0)
    })
  })

  it('NO_RESULTS is still a 200 - "nothing on this subject" is an answer', async () => {
    await withServer(async (base) => {
      const r = await post(base, '/api/knowledge/search', officerD001, {
        query: 'zebra quasar xylophone nonexistent',
      })
      assert.equal(r.status, 200)
      const { data } = await r.json()
      assert.equal(data.reason, 'NO_RESULTS')
    })
  })

  it('NO_SEARCHABLE_TERMS is a 200, never a 503', async () => {
    // THE INTERACTION THIS GUARDS. Before L-3, a stop-word query produced
    // ALL_CHANNELS_UNAVAILABLE; mapping failures onto 5xx without fixing that
    // first would have turned "the and of" into a service-outage alarm.
    await withServer(async (base) => {
      for (const query of ['the and of to is', 'a an it', 'the the the']) {
        const r = await post(base, '/api/knowledge/search', officerD001, { query })
        const { data } = await r.json()

        assert.equal(r.status, 200, `"${query}" must not raise a 5xx`)
        assert.equal(data.reason, 'NO_SEARCHABLE_TERMS')
        assert.equal(data.channels.lexical.status, 'NOT_APPLICABLE')
        assert.deepEqual(data.results, [])
      }
    })
  })

  it('authentication and department checks are unchanged by the new mapping', async () => {
    await withoutLexicalIndex(async () => {
      await withServer(async (base) => {
        // A citizen is still refused at the mount, BEFORE any retrieval runs,
        // so an outage can never become a way past the guard.
        assert.equal(
          (await post(base, '/api/knowledge/search', citizenToken, { query: 'waste' })).status,
          403,
        )
        assert.equal(
          (await post(base, '/api/knowledge/search', null, { query: 'waste' })).status,
          401,
        )
        assert.equal(
          (await post(base, '/api/knowledge/search', officerNoDept, { query: 'waste' })).status,
          403,
        )
      })
    })
  })
})

describe('4.4.5 route: no workflow side effects', () => {
  it('a search changes no grievance, timeline, audit or suggestion row', async () => {
    const counts = () => ({
      grievances: db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n,
      timeline: db.prepare('SELECT COUNT(*) AS n FROM timeline_events').get().n,
      audit: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
      suggestions: db.prepare('SELECT COUNT(*) AS n FROM duplicate_suggestions').get().n,
      decisions: db.prepare('SELECT COUNT(*) AS n FROM duplicate_decisions').get().n,
      agentRuns: db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get().n,
      notifications: db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n,
      documents: db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n,
      chunks: db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n,
    })

    const before = counts()
    await withServer(async (base) => {
      for (const tier of [TIERS.PUBLIC, TIERS.OFFICER]) {
        await post(base, '/api/knowledge/search', officerD001, {
          query: 'blocked drain waste collection',
          tier,
        })
      }
    })
    assert.deepEqual(counts(), before, 'retrieval must leave every table untouched')
  })
})

describe('4.4.5 route: the server made no outbound request', () => {
  it('nothing left the process', () => {
    assert.deepEqual(outbound, [], `the route contacted: ${outbound.join(', ')}`)
  })
})
