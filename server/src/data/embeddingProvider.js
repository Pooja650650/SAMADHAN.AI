import { config, isLoopbackUrl } from '../config.js'
import { MIN_NORM, norm } from './embeddings.js'
import { TIERS } from './knowledgeBase.js'

// ---------------------------------------------------------------------------
// EMBEDDING PROVIDER ADAPTER - provider-agnostic, dependency-free, fail-closed.
//
// Node 24 ships fetch, so this speaks HTTP directly. No dependency was added
// and none is needed, for the same reason observability/langfuse.js speaks
// OTLP by hand: complete control over every byte that leaves the process.
//
// NO DATABASE. This module imports no database module and holds no handle. It
// takes a string and returns a vector, which is what makes the Tier B rule
// below enforceable: it cannot read a chunk even if asked to.
//
// ---------------------------------------------------------------------------
// TIER B NEVER LEAVES THIS MACHINE
//
// embed() REQUIRES a `tier` argument. There is no default, because a default
// is a thing a caller forgets. When the tier is OFFICER and the configured
// base URL is not loopback, the call is refused BEFORE fetch is reached - so
// the refusal is a property of the control flow, not of a flag someone
// remembered to set.
//
// THE QUERY TEXT IS THE LEAK, NOT JUST THE DOCUMENT. An officer searching
// Tier B types words drawn from a real case. Sending that query to a remote
// provider publishes it just as surely as sending the resolution would, which
// is why the refusal covers query text and document text identically - there
// is only one path, and it checks the tier.
//
// ---------------------------------------------------------------------------
// NOTHING IS EVER FABRICATED
//
// There is no fallback vector, no zero vector, no random vector and no cached
// stand-in. Every failure returns { ok: false, reason } and the caller falls
// back to lexical retrieval. A fabricated embedding would rank real documents
// against noise while looking exactly like a working semantic search, which is
// strictly worse than having none - the same reasoning that leaves
// kb_chunks.embedding NULL after ingestion.
//
// NEVER THROWS. A provider problem is not a request-handling problem. Every
// path returns a result object, so retrieval degrades instead of failing.
// ---------------------------------------------------------------------------

/** Why an embedding could not be produced. Each is a named, safe degradation. */
export const EMBEDDING_REASONS = Object.freeze({
  /** No model and/or no dimension configured. Semantic retrieval is simply off. */
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  /** Tier B text with a non-loopback provider. Refused before any request. */
  TIER_B_REMOTE_REFUSED: 'TIER_B_REMOTE_REFUSED',
  INVALID_INPUT: 'INVALID_INPUT',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  HTTP_ERROR: 'HTTP_ERROR',
  /** A 2xx whose body could not be read or did not carry a vector. */
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  /** A vector arrived, but not of the configured dimension. */
  DIMENSION_MISMATCH: 'DIMENSION_MISMATCH',
  /** The vector carried a NaN or an Infinity. */
  NON_FINITE: 'NON_FINITE',
  /**
   * The provider answered with a vector that has no direction - all zeros, or
   * a norm below the floor at which direction is meaningful.
   *
   * Named separately because of WHERE the fault lies. Such a vector is finite
   * and correctly sized, so it passes every other check and reaches the search
   * - where cosine is undefined against it and EVERY corpus row is rejected.
   * Reported as corpus corruption, that sends an operator hunting for damaged
   * embeddings that do not exist. It is a provider fault and says so.
   */
  ZERO_NORM: 'ZERO_NORM',
  /** Too many calls already in flight. The caller uses lexical retrieval. */
  SATURATED: 'SATURATED',
})

/** Longest text this adapter will send. Mirrors the retrieval query bound. */
export const MAX_EMBED_CHARS = 2000

const failure = (reason, detail = {}) => Object.freeze({ ok: false, reason, ...detail })

/**
 * Is a usable provider configured?
 *
 * Requires BOTH a model and a dimension. Either one alone cannot produce a
 * vector that can be compared with anything stored, because semanticSearch
 * matches on both columns in SQL.
 */
export function isEmbeddingConfigured(settings = config.embedding) {
  return (
    typeof settings?.model === 'string' &&
    settings.model.trim() !== '' &&
    Number.isInteger(settings?.dimension) &&
    settings.dimension > 0 &&
    typeof settings?.baseUrl === 'string' &&
    settings.baseUrl.trim() !== ''
  )
}

/** Does the configured provider run on this machine? */
export function isLocalProvider(settings = config.embedding) {
  return isLoopbackUrl(settings?.baseUrl)
}

/**
 * May this tier be embedded with the configured provider?
 *
 * Tier A is approved public text and may go to any configured provider.
 * Tier B may go only to a loopback one. Exported so a caller can report the
 * degradation honestly BEFORE attempting a search, rather than discovering it
 * as a failure afterwards.
 */
export function canEmbedTier(tier, settings = config.embedding) {
  if (tier === TIERS.OFFICER) return isLocalProvider(settings)
  return tier === TIERS.PUBLIC
}

/** The endpoint for the configured request shape. */
function endpointFor(settings) {
  return settings.apiStyle === 'openai'
    ? `${settings.baseUrl}/embeddings`
    : `${settings.baseUrl}/api/embeddings`
}

/** The request body for the configured request shape. */
function bodyFor(settings, text) {
  return settings.apiStyle === 'openai'
    ? { model: settings.model, input: text }
    : { model: settings.model, prompt: text }
}

/**
 * Pull a vector out of whatever shape the provider answered with.
 *
 * Three shapes are accepted because three are in common use, and recognising
 * them costs nothing:
 *
 *   { embedding: [...] }              Ollama /api/embeddings
 *   { embeddings: [[...]] }           Ollama /api/embed
 *   { data: [{ embedding: [...] }] }  OpenAI-compatible
 *
 * Anything else yields null, which the caller reports as INVALID_RESPONSE. A
 * shape this function does not recognise is never guessed at.
 */
export function extractVector(payload) {
  if (payload === null || typeof payload !== 'object') return null

  if (Array.isArray(payload.embedding)) return payload.embedding
  if (Array.isArray(payload.embeddings) && Array.isArray(payload.embeddings[0])) {
    return payload.embeddings[0]
  }
  if (Array.isArray(payload.data) && payload.data[0] && Array.isArray(payload.data[0].embedding)) {
    return payload.data[0].embedding
  }
  return null
}

/**
 * Calls in flight, PER NODE PROCESS.
 *
 * The same bound llm.js applies, for the same reason: retrieval is awaited
 * inside an HTTP handler, so without a ceiling N concurrent officers mean N
 * concurrent outbound connections. Reaching the limit is never an error - the
 * caller falls back to lexical retrieval, which is always available. Nothing
 * is queued, so nobody waits for someone else's embedding.
 */
let inFlight = 0

/** Test seam only. Never called in production. */
export function inFlightCount() {
  return inFlight
}

/**
 * Embed one piece of text.
 *
 * @param {string} text
 * @param {object} options
 * @param {string} options.tier  REQUIRED. TIERS member; decides whether a
 *        remote provider may be contacted at all.
 * @param {object} [options.settings]  defaults to config.embedding
 * @param {function} [options.fetchImpl]  test seam; defaults to global fetch
 * @returns {Promise<Readonly<{ok: true, vector: Float32Array, model: string, dimension: number}
 *                           | {ok: false, reason: string}>>}
 */
export async function embed(text, options = {}) {
  const settings = options.settings ?? config.embedding

  // THE TIER CHECK IS FIRST, before configuration, before input validation and
  // long before fetch. A refusal must never depend on anything else holding.
  if (options.tier !== TIERS.PUBLIC && options.tier !== TIERS.OFFICER) {
    return failure(EMBEDDING_REASONS.INVALID_INPUT)
  }
  if (!canEmbedTier(options.tier, settings)) {
    return failure(EMBEDDING_REASONS.TIER_B_REMOTE_REFUSED)
  }

  if (!isEmbeddingConfigured(settings)) return failure(EMBEDDING_REASONS.NOT_CONFIGURED)

  if (typeof text !== 'string') return failure(EMBEDDING_REASONS.INVALID_INPUT)
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > MAX_EMBED_CHARS) {
    return failure(EMBEDDING_REASONS.INVALID_INPUT)
  }

  if (inFlight >= settings.maxConcurrent) return failure(EMBEDDING_REASONS.SATURATED)

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return failure(EMBEDDING_REASONS.NETWORK)

  inFlight += 1
  try {
    return await request(trimmed, settings, fetchImpl)
  } finally {
    inFlight -= 1
  }
}

/** The call itself. One attempt; a slot is already held. */
async function request(text, settings, fetchImpl) {
  let response
  try {
    response = await fetchImpl(endpointFor(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Only sent when one is configured. A local provider needs none, and
        // the test runner removes it entirely.
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify(bodyFor(settings, text)),
      signal: AbortSignal.timeout(settings.timeoutMs),
    })
  } catch (error) {
    const name = typeof error?.name === 'string' ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      return failure(EMBEDDING_REASONS.TIMEOUT)
    }
    return failure(EMBEDDING_REASONS.NETWORK)
  }

  if (!response?.ok) {
    // The body is NOT read. A provider's error body can echo the request back,
    // and the request body is the query text.
    const status = Number(response?.status)
    return failure(
      EMBEDDING_REASONS.HTTP_ERROR,
      Number.isInteger(status) ? { httpStatus: status } : {},
    )
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    return failure(EMBEDDING_REASONS.INVALID_RESPONSE)
  }

  const raw = extractVector(payload)
  if (!Array.isArray(raw) || raw.length === 0) return failure(EMBEDDING_REASONS.INVALID_RESPONSE)

  // THE DIMENSION IS VERIFIED, NEVER ADOPTED. A provider that answers with a
  // different size than the corpus was embedded at would otherwise be compared
  // against nothing, or - worse - silently re-define what "dimension" means
  // for this deployment.
  if (raw.length !== settings.dimension) {
    return failure(EMBEDDING_REASONS.DIMENSION_MISMATCH, {
      received: raw.length,
      expected: settings.dimension,
    })
  }

  const vector = new Float32Array(settings.dimension)
  for (let i = 0; i < raw.length; i += 1) {
    const value = raw[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return failure(EMBEDDING_REASONS.NON_FINITE)
    }
    vector[i] = value
  }

  // DEFENCE IN DEPTH, against the same MIN_NORM floor cosineSimilarity uses.
  // kbRetrieval refuses a directionless query vector too; rejecting it here as
  // well means the fault is named at the boundary where it was introduced,
  // and a degenerate provider response never reaches a corpus scan at all.
  if (norm(vector) < MIN_NORM) return failure(EMBEDDING_REASONS.ZERO_NORM)

  return Object.freeze({
    ok: true,
    vector,
    model: settings.model,
    dimension: settings.dimension,
  })
}

/**
 * What an operator should be told about semantic retrieval, without making a
 * request. Carries no credential and no URL - only facts about capability.
 */
export function describeProvider(settings = config.embedding) {
  return Object.freeze({
    configured: isEmbeddingConfigured(settings),
    local: isLocalProvider(settings),
    model: isEmbeddingConfigured(settings) ? settings.model : null,
    dimension: isEmbeddingConfigured(settings) ? settings.dimension : null,
    tierBSupported: canEmbedTier(TIERS.OFFICER, settings),
  })
}
