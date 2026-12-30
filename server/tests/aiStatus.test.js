import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  AI_STATUS,
  PROVIDER_LOCATION,
  RETRIEVAL_MODE,
  describeAiStatus,
  describeEmbedding,
  describeKnowledgeBase,
  describeLlm,
  describePublicAiStatus,
} from '../src/observability/aiStatus.js'

// ---------------------------------------------------------------------------
// AI CAPABILITY REPORTING.
//
// THE PROBLEM THIS SOLVES. Every AI capability here degrades silently and on
// purpose - no key means the rule engine answers, no embedding model means
// retrieval is lexical, an empty corpus means RAG finds nothing. All correct
// behaviour, and together they let the system report `ok: true` while doing
// almost none of what an operator believes it is doing. An audit found that
// a single unset environment variable switched off semantic retrieval with
// nothing anywhere reporting it.
//
// THE TWO CLAIMS:
//
//   1. IT REPORTS WHAT IS ACTUALLY HAPPENING, not what is configured.
//
//   2. IT NEVER LEAKS A SECRET. No key, no base URL, no raw environment
//      value, no filesystem path, no provider error text - asserted field by
//      field below, and asserted against the WHOLE serialised payload so a
//      field added later cannot quietly carry one.
//
// Under NODE_ENV=test, config.js deletes LLM_API_KEY and EMBEDDING_API_KEY,
// so these run in the "nothing configured" state. That is the branch most
// worth proving, because it is the one that is indistinguishable from a
// working system without this module.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))

/** Everything the payload must never contain, in any field, at any depth. */
const FORBIDDEN = [
  'apiKey',
  'api_key',
  'secret',
  'token',
  'password',
  'credential',
  'baseUrl',
  'base_url',
  'http://',
  'https://',
  'Bearer',
  'sk-',
  'C:\\',
  '/home/',
  '.env',
]

const serialise = (value) => JSON.stringify(value)

// ===========================================================================
// 1. NO SECRET EVER LEAVES THIS MODULE
// ===========================================================================

describe('1. the payload carries no secret and no infrastructure detail', () => {
  it('THE ADMIN PAYLOAD CONTAINS NONE OF THE FORBIDDEN STRINGS', () => {
    const text = serialise(describeAiStatus())
    for (const forbidden of FORBIDDEN) {
      assert.ok(!text.includes(forbidden), `admin payload leaked ${forbidden}: ${text}`)
    }
  })

  it('THE PUBLIC PAYLOAD CONTAINS NONE OF THEM EITHER', () => {
    const text = serialise(describePublicAiStatus())
    for (const forbidden of FORBIDDEN) {
      assert.ok(!text.includes(forbidden), `public payload leaked ${forbidden}`)
    }
  })

  it('NO URL IS PUBLISHED, only LOCAL or REMOTE', () => {
    // A base URL can carry a credential in its userinfo and names internal
    // infrastructure. The location is the only part an operator can act on.
    const llm = describeLlm({ model: 'test-model', baseUrl: 'http://127.0.0.1:11434/v1' })
    assert.ok(!('baseUrl' in llm), 'the URL must not be a field')
    assert.ok(
      llm.provider === null || Object.values(PROVIDER_LOCATION).includes(llm.provider),
      `provider must be a location label, got ${llm.provider}`,
    )
  })

  it('A REMOTE PROVIDER IS REPORTED AS REMOTE, WITHOUT NAMING IT', () => {
    const remote = describeLlm({ model: 'm', baseUrl: 'https://api.example.invalid/v1' })
    const text = serialise(remote)
    assert.ok(!text.includes('example.invalid'), 'the host must not appear')
  })

  it('THE MODULE READS NO ENVIRONMENT VARIABLE DIRECTLY', () => {
    // Everything comes through config.js, which is where the test-isolation
    // rules live. Reading process.env here would bypass them.
    const source = fs.readFileSync(path.join(here, '..', 'src', 'observability', 'aiStatus.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    assert.ok(!code.includes('process.env'), 'must not read process.env')
  })

  it('REPORTING MAKES NO REQUEST - a monitor must not bill the provider', () => {
    const source = fs.readFileSync(path.join(here, '..', 'src', 'observability', 'aiStatus.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
    for (const forbidden of ['fetch(', 'embed(', 'converseWithLlm', 'await ']) {
      assert.ok(!code.includes(forbidden), `reporting must not call ${forbidden}`)
    }
  })
})

// ===========================================================================
// 2. DISABLED / NOT CONFIGURED - the branch that looks like a working system
// ===========================================================================

describe('2. nothing configured is reported as nothing configured', () => {
  it('a disabled model is DISABLED and names no model', () => {
    const llm = describeLlm({ model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' })
    // isLlmEnabled() is false under the test runner: config.js deletes the key.
    assert.equal(llm.status, AI_STATUS.DISABLED)
    assert.equal(llm.model, null, 'a configured name without a key is an intention, not a capability')
    assert.equal(llm.provider, null)
    assert.equal(llm.fallback, 'DETERMINISTIC_RULES')
  })

  it('an unconfigured embedding provider is NOT_CONFIGURED', () => {
    const embedding = describeEmbedding({ model: '', dimension: null, baseUrl: 'http://127.0.0.1:11434' })
    assert.equal(embedding.status, AI_STATUS.NOT_CONFIGURED)
    assert.equal(embedding.model, null)
    assert.equal(embedding.dimension, null)
  })

  it('A MODEL WITHOUT A DIMENSION IS NOT CONFIGURED - both are required', () => {
    // semanticSearch matches on model AND dimension, so either alone produces
    // a vector that can never be compared with anything stored.
    const half = describeEmbedding({ model: 'bge-m3', dimension: null, baseUrl: 'http://127.0.0.1:11434' })
    assert.equal(half.status, AI_STATUS.NOT_CONFIGURED)
  })

  it('A DIMENSION WITHOUT A MODEL IS NOT CONFIGURED EITHER', () => {
    const half = describeEmbedding({ model: '', dimension: 1024, baseUrl: 'http://127.0.0.1:11434' })
    assert.equal(half.status, AI_STATUS.NOT_CONFIGURED)
  })

  it('RETRIEVAL IS REPORTED AS LEXICAL WHEN SEMANTIC IS OFF', () => {
    // This is the exact fact the audit found nothing was reporting.
    const status = describeAiStatus()
    assert.equal(status.retrieval.mode, RETRIEVAL_MODE.LEXICAL)
    assert.equal(status.retrieval.semanticAvailable, false)
    assert.equal(status.retrieval.lexicalAvailable, true, 'lexical is the floor and is always there')
    assert.equal(status.retrieval.fallback, RETRIEVAL_MODE.LEXICAL)
  })
})

// ===========================================================================
// 3. CONFIGURED - reported honestly, still without secrets
// ===========================================================================

describe('3. a configured provider is described, not exposed', () => {
  const CONFIGURED = { model: 'bge-m3', dimension: 1024, baseUrl: 'http://127.0.0.1:11434' }

  it('reports the model and dimension', () => {
    const embedding = describeEmbedding(CONFIGURED)
    assert.equal(embedding.status, AI_STATUS.CONFIGURED)
    assert.equal(embedding.model, 'bge-m3')
    assert.equal(embedding.dimension, 1024)
    assert.equal(embedding.provider, PROVIDER_LOCATION.LOCAL)
  })

  it('A LOCAL PROVIDER MAY EMBED SENSITIVE TEXT; A REMOTE ONE MAY NOT', () => {
    // The privacy control that already exists in embeddingProvider.js,
    // surfaced so an operator can see it rather than discover it.
    assert.equal(describeEmbedding(CONFIGURED).sensitiveTextSupported, true)
    const remote = { model: 'bge-m3', dimension: 1024, baseUrl: 'https://api.example.invalid' }
    assert.equal(describeEmbedding(remote).sensitiveTextSupported, false)
  })
})

// ===========================================================================
// 4. THE KNOWLEDGE BASE - a count, never content, never a guess
// ===========================================================================

describe('4. knowledge-base reporting', () => {
  it('NO DATABASE MEANS UNKNOWN, NOT EMPTY', () => {
    // Reporting an unknown corpus as empty would send an operator to
    // re-ingest one that was already loaded.
    for (const handle of [null, undefined, {}, 'not a db', 42]) {
      const kb = describeKnowledgeBase(handle)
      assert.equal(kb.status, AI_STATUS.UNKNOWN, String(handle))
      assert.equal(kb.chunks, null)
    }
  })

  it('A FAILING QUERY DEGRADES TO UNKNOWN AND NEVER THROWS', () => {
    // A health check must not be the thing that fails.
    const exploding = {
      prepare() {
        throw new Error('no such table: kb_chunks')
      },
    }
    const kb = describeKnowledgeBase(exploding)
    assert.equal(kb.status, AI_STATUS.UNKNOWN)
    assert.equal(kb.chunks, null)
  })

  it('THE ERROR TEXT IS NEVER PUBLISHED', () => {
    const exploding = {
      prepare() {
        throw new Error('SQLITE_CANTOPEN: C:\\secret\\path\\samadhan.db')
      },
    }
    const text = serialise(describeKnowledgeBase(exploding))
    assert.ok(!text.includes('secret'), text)
    assert.ok(!text.includes('C:\\'), text)
  })

  it('an unknown corpus means RAG is reported as NOT grounded', () => {
    const status = describeAiStatus({ db: null })
    assert.equal(status.knowledgeBase.status, AI_STATUS.UNKNOWN)
    assert.equal(status.rag.grounded, false, 'grounding must not be assumed')
    assert.equal(status.rag.status, AI_STATUS.AVAILABLE, 'the engine itself is code and is present')
  })
})

// ===========================================================================
// 5. THE TWO AUDIENCES
// ===========================================================================

describe('5. public and admin views differ in the right direction', () => {
  it('THE PUBLIC VIEW IS STRICTLY POORER', () => {
    const pub = describePublicAiStatus()
    assert.deepEqual(Object.keys(pub).sort(), ['embedding', 'llm', 'retrieval'])
    // No model, no dimension, no counts: /api/health needs no session.
    const text = serialise(pub)
    assert.ok(!text.includes('chunks'), 'no corpus size on an unauthenticated endpoint')
    assert.ok(!text.includes('dimension'), 'no dimension either')
  })

  it('the admin view carries the operational detail', () => {
    const admin = describeAiStatus()
    assert.deepEqual(
      Object.keys(admin).sort(),
      ['embedding', 'knowledgeBase', 'llm', 'rag', 'retrieval', 'semanticDuplicates'],
    )
  })

  it('both agree about whether the model is on', () => {
    const pub = describePublicAiStatus()
    const admin = describeAiStatus()
    assert.equal(pub.llm, admin.llm.status, 'two reports of one fact must not disagree')
    assert.equal(pub.retrieval, admin.retrieval.mode)
  })
})

// ===========================================================================
// 6. SEMANTIC DUPLICATES ARE NOT CLAIMED
// ===========================================================================

describe('6. a capability that does not exist is reported as absent', () => {
  it('SEMANTIC DUPLICATE DETECTION IS UNAVAILABLE AND SAYS WHY', () => {
    // It needs complaint-level embeddings, which do not exist. Inferring it
    // from the embedding provider being configured would be a false claim -
    // the two are different capabilities.
    const status = describeAiStatus()
    assert.equal(status.semanticDuplicates.status, AI_STATUS.UNAVAILABLE)
    assert.equal(status.semanticDuplicates.reason, 'COMPLAINT_EMBEDDINGS_NOT_IMPLEMENTED')
    assert.equal(status.semanticDuplicates.fallback, 'LEXICAL_DUPLICATE_DETECTION')
  })

  it('every status value comes from the closed vocabulary', () => {
    const known = new Set([
      ...Object.values(AI_STATUS),
      ...Object.values(RETRIEVAL_MODE),
      ...Object.values(PROVIDER_LOCATION),
      'DETERMINISTIC_RULES',
      'LEXICAL_DUPLICATE_DETECTION',
      'COMPLAINT_EMBEDDINGS_NOT_IMPLEMENTED',
    ])
    const walk = (value) => {
      if (typeof value === 'string') {
        assert.ok(known.has(value), `free text in the payload: ${value}`)
      } else if (value && typeof value === 'object') {
        for (const inner of Object.values(value)) walk(inner)
      }
    }
    walk(describeAiStatus())
  })
})
