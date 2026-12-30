// ---------------------------------------------------------------------------
// WHAT IS THE AI ACTUALLY DOING RIGHT NOW?
//
// WHY THIS MODULE EXISTS. Every AI capability in this system degrades silently
// and on purpose: no model key means the rule engine answers, no embedding
// model means retrieval is lexical, an empty knowledge base means RAG finds
// nothing. Each of those is the RIGHT behaviour - a citizen is never blocked
// by a provider outage - but together they mean the system can be running
// perfectly while doing almost none of what an operator believes it is doing.
//
// An audit of this repository found exactly that: semantic retrieval could be
// switched off by a single missing environment variable with nothing anywhere
// reporting it. The health endpoint said `ok: true`.
//
// SO THIS REPORTS CAPABILITY, NOT CONFIGURATION. It answers "is semantic
// retrieval happening?" rather than "what is EMBEDDING_MODEL set to?" - and
// the difference matters, because the first is operationally useful and the
// second is a secret-adjacent value.
//
// WHAT IT WILL NEVER CONTAIN, AND THIS IS THE WHOLE SECURITY ARGUMENT:
//
//   NO API KEY. NO BASE URL. NO RAW ENVIRONMENT VALUE. NO FILESYSTEM PATH.
//   NO PROVIDER ERROR TEXT.
//
// A base URL is excluded even though it looks harmless, because an
// OpenAI-compatible URL can carry a credential in its userinfo and because it
// names internal infrastructure. What a reader gets instead is `local` or
// `remote`, which is the only part of it an operator can act on.
//
// A MODEL IDENTIFIER IS PUBLISHED, deliberately. 'qwen2.5:1.5b' is not a
// secret, it is the single most useful fact when an answer looks wrong, and
// it is already visible to anyone who can run `ollama list` on the host.
//
// TWO AUDIENCES, TWO SHAPES. The public health endpoint gets booleans and
// nothing else; the admin view gets the detail. Neither gets a secret.
//
// NOTHING HERE MAKES A REQUEST. Reporting must not itself cost a model call,
// or a monitor polling health would bill the provider once a minute.
// ---------------------------------------------------------------------------

import { config, isLoopbackUrl } from '../config.js'
import { describeProvider } from '../data/embeddingProvider.js'
import { countChunks } from '../data/knowledgeBase.js'
import { isLlmEnabled } from '../llm.js'

/** Status vocabulary. Closed, so a reader never has to interpret free text. */
export const AI_STATUS = Object.freeze({
  ENABLED: 'ENABLED',
  DISABLED: 'DISABLED',
  CONFIGURED: 'CONFIGURED',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
  /**
   * Cannot be established safely from here.
   *
   * Used rather than guessing. An unknown knowledge-base count reported as
   * zero would send an operator to re-ingest a corpus that was already there.
   */
  UNKNOWN: 'UNKNOWN',
})

/** How retrieval is actually running, as opposed to how it is implemented. */
export const RETRIEVAL_MODE = Object.freeze({
  LEXICAL: 'LEXICAL',
  HYBRID: 'HYBRID',
})

/** Where a provider lives. Never the URL itself. */
export const PROVIDER_LOCATION = Object.freeze({
  LOCAL: 'LOCAL',
  REMOTE: 'REMOTE',
})

/**
 * Local or remote, without ever revealing which host.
 *
 * This is the operationally meaningful half of a base URL: a remote provider
 * means citizen text leaves the machine, and that is a decision somebody needs
 * to be able to see.
 */
function locationOf(baseUrl) {
  return isLoopbackUrl(baseUrl) ? PROVIDER_LOCATION.LOCAL : PROVIDER_LOCATION.REMOTE
}

/**
 * The language model's capability, with no credential anywhere near it.
 *
 * `enabled` is the same flag every call site checks, so this cannot drift from
 * what the application actually does.
 */
export function describeLlm(settings = config.llm) {
  const enabled = isLlmEnabled()
  return Object.freeze({
    status: enabled ? AI_STATUS.ENABLED : AI_STATUS.DISABLED,
    // Reported ONLY when enabled: with no key the configured model name
    // describes an intention, not a capability, and publishing it would read
    // as though that model were answering.
    model: enabled ? (settings.model || null) : null,
    provider: enabled ? locationOf(settings.baseUrl) : null,
    // What happens INSTEAD when the model is unavailable. Named so an
    // operator reading a degraded system knows it is degraded by design.
    fallback: 'DETERMINISTIC_RULES',
  })
}

/**
 * Semantic retrieval capability.
 *
 * Delegates to describeProvider(), which already refuses to carry a URL or a
 * key. `tierBSupported` is the privacy-relevant one: officer-tier text may
 * only be embedded by a provider on this machine.
 */
export function describeEmbedding(settings = config.embedding) {
  const provider = describeProvider(settings)
  return Object.freeze({
    status: provider.configured ? AI_STATUS.CONFIGURED : AI_STATUS.NOT_CONFIGURED,
    model: provider.model,
    dimension: provider.dimension,
    provider: provider.configured ? locationOf(settings.baseUrl) : null,
    /** Officer-tier text may be embedded only by a local provider. */
    sensitiveTextSupported: provider.tierBSupported,
  })
}

/**
 * How many knowledge chunks exist - a COUNT and nothing else.
 *
 * A COUNT IS NOT CONTENT. No text, no title, no source path leaves this
 * function, so reporting it cannot disclose anything about what the knowledge
 * base says - only whether it is there at all.
 *
 * NEVER GUESSES. With no database handle, or if the table does not exist yet,
 * the answer is UNKNOWN. Reporting an unknown corpus as empty would send an
 * operator to re-ingest one that was already loaded.
 */
export function describeKnowledgeBase(db = null) {
  if (!db || typeof db.prepare !== 'function') {
    return Object.freeze({ status: AI_STATUS.UNKNOWN, chunks: null })
  }
  try {
    const total = countChunks(db)
    return Object.freeze({
      status: total > 0 ? AI_STATUS.AVAILABLE : AI_STATUS.UNAVAILABLE,
      chunks: total,
    })
  } catch {
    // A missing table, a locked database - either way this is a reporting
    // function and must never be the thing that fails a health check.
    return Object.freeze({ status: AI_STATUS.UNKNOWN, chunks: null })
  }
}

/**
 * The detailed picture, for an administrator.
 *
 * THE RETRIEVAL MODE IS DERIVED, NOT CONFIGURED. It reports what retrieval
 * will actually do on the next request: hybrid when a semantic provider is
 * configured, lexical otherwise. That is the single fact the audit found
 * nothing was reporting.
 *
 * @param {object} [input]
 * @param {object} [input.db] a database handle, for the chunk count only
 */
export function describeAiStatus({ db = null } = {}) {
  const llm = describeLlm()
  const embedding = describeEmbedding()
  const knowledgeBase = describeKnowledgeBase(db)

  const semantic = embedding.status === AI_STATUS.CONFIGURED
  return Object.freeze({
    llm,
    embedding,
    retrieval: Object.freeze({
      mode: semantic ? RETRIEVAL_MODE.HYBRID : RETRIEVAL_MODE.LEXICAL,
      semanticAvailable: semantic,
      // Lexical retrieval needs no provider and no model, so it is the floor
      // the whole system degrades to and is always available.
      lexicalAvailable: true,
      fallback: RETRIEVAL_MODE.LEXICAL,
    }),
    // The RAG engine itself is code, so it is available whenever the process
    // is. Whether it FINDS anything depends on the knowledge base beside it,
    // which is reported separately rather than folded into one flag.
    rag: Object.freeze({
      status: AI_STATUS.AVAILABLE,
      grounded: knowledgeBase.status === AI_STATUS.AVAILABLE,
    }),
    knowledgeBase,
    // Semantic duplicate detection is a separate capability from semantic
    // retrieval and must not be inferred from it. It needs complaint-level
    // embeddings, which do not exist yet.
    semanticDuplicates: Object.freeze({
      status: AI_STATUS.UNAVAILABLE,
      reason: 'COMPLAINT_EMBEDDINGS_NOT_IMPLEMENTED',
      fallback: 'LEXICAL_DUPLICATE_DETECTION',
    }),
  })
}

/**
 * The minimal picture, for the unauthenticated health endpoint.
 *
 * DELIBERATELY POORER THAN THE ADMIN VIEW. /api/health is reachable without a
 * session, so it carries only what a load balancer or an uptime monitor needs:
 * whether the capability is on. No model name, no dimension, no counts - those
 * describe the deployment to anyone who asks.
 */
export function describePublicAiStatus() {
  const enabled = isLlmEnabled()
  const semantic = describeProvider().configured
  return Object.freeze({
    llm: enabled ? AI_STATUS.ENABLED : AI_STATUS.DISABLED,
    embedding: semantic ? AI_STATUS.CONFIGURED : AI_STATUS.NOT_CONFIGURED,
    retrieval: semantic ? RETRIEVAL_MODE.HYBRID : RETRIEVAL_MODE.LEXICAL,
  })
}
