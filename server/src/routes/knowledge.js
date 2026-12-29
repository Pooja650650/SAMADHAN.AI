import { Router } from 'express'
import { HttpError } from '../errors.js'
import {
  KNOWLEDGE_TIERS,
  MAX_QUERY_CHARS,
  RAG_REASONS,
  describeRetrieval,
  isKnowledgeTier,
  retrieveKnowledge,
  validateCitations,
} from '../data/rag.js'
import { getUserDepartmentId } from '../repository.js'

// ---------------------------------------------------------------------------
// KNOWLEDGE RETRIEVAL - OFFICER ONLY, by mount, and read-only by construction.
//
// Mounted in index.js behind requireAuth + requireRole('officer'), so the
// guarantee is structural rather than per-route. A citizen cannot reach this
// router at all, and an ADMIN cannot either: admins have no department, and
// Tier B is scoped by department, so admitting them would mean either an
// unscoped officer-only search or a route that silently does nothing. Neither
// is worth having, and decision D-5 already establishes that reading
// everything is not the same as being entitled to act on it.
//
// THIS FILE CONTAINS NO SQL AND NAMES NO KNOWLEDGE-BASE TABLE. Every access
// goes through data/rag.js, which owns tier binding, department scoping,
// current-version filtering, fusion and citation construction. A route that
// built its own query would have to re-derive all five, and the first one it
// got wrong would be a privacy incident rather than a bug.
//
// ---------------------------------------------------------------------------
// WHERE THE DEPARTMENT COMES FROM
//
// From the authenticated user id, read against the users table inside the
// request. NOT from the body, NOT from a header, NOT from a query parameter.
// `body.departmentId` is never read anywhere in this file - a caller may send
// it and it will be ignored, exactly as routes/duplicates.js resolves
// departments from the database rather than accepting them.
//
// NOTHING HERE DECIDES ANYTHING. There is no policy gate call, no grievance
// write, no status change, no suggestion, no link and no merge. The response
// is evidence and citations; what an officer does with it is a separate,
// separately authorised act.
// ---------------------------------------------------------------------------

export const knowledgeRouter = Router()

/** The officer's own department, read from the database by their user id. */
function requireOwnDepartment(req) {
  const departmentId = getUserDepartmentId(req.user.id)
  if (departmentId === null) {
    throw new HttpError(403, 'Your account is not assigned to a department.')
  }
  return departmentId
}

/**
 * The tier being searched. Exactly one, defaulting to the public corpus.
 *
 * An array, an unknown letter and a lower-case stray are all refused rather
 * than coerced: "exactly one tier per request" is the property the whole tier
 * separation rests on, so this is the wrong place to be accommodating.
 */
function readTier(raw) {
  if (raw === undefined || raw === null || raw === '') return KNOWLEDGE_TIERS.PUBLIC
  if (typeof raw !== 'string' || !isKnowledgeTier(raw)) {
    throw new HttpError(400, 'Tier must be exactly "A" (public) or "B" (officer-only).')
  }
  return raw
}

/** The query text, bounded before it reaches anything. */
function readQuery(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'A search query is required.')
  // Checked on the RAW length, so an oversized query is refused rather than
  // silently truncated into a different search than the one that was asked for.
  if (raw.length > MAX_QUERY_CHARS) {
    throw new HttpError(400, `A search query may be at most ${MAX_QUERY_CHARS} characters.`)
  }
  const query = raw.trim()
  if (query === '') throw new HttpError(400, 'A search query is required.')
  return query
}

/**
 * The officer-facing projection.
 *
 * Field by field from the retrieval result - never a spread of a row, so a
 * column added to kb_chunks later cannot begin appearing in a response. The
 * embedding is not here, and neither is anything the officer did not search
 * for: every row returned is already in their tier and their department.
 */
function toOfficerResult(result) {
  return {
    tier: result.tier,
    departmentId: result.departmentId,
    mode: result.mode,
    degraded: result.degraded,
    confidence: result.confidence,
    reason: result.reason,
    evidenceOnly: result.evidenceOnly,
    channels: result.channels,
    results: result.results.map((row) => ({
      chunkId: row.chunkId,
      documentId: row.documentId,
      ordinal: row.ordinal,
      // Stated per row, not just once on the envelope. An officer reading a
      // mixed-looking list must be able to see that every item really is the
      // tier they asked for, and a client can refuse to render Tier B.
      tier: row.tier,
      title: row.title,
      sourceFile: row.sourceFile,
      sourceType: row.sourceType,
      version: row.version,
      categoryId: row.categoryId,
      departmentId: row.departmentId,
      text: row.text,
      rrfScore: row.rrfScore,
      lexicalRank: row.lexicalRank,
      semanticRank: row.semanticRank,
      relevance: row.relevance,
      similarity: row.similarity,
    })),
    citations: result.citations,
  }
}

/**
 * POST /api/knowledge/search
 *
 * Body: { query: string, tier?: 'A' | 'B' }
 * `departmentId` in the body is IGNORED; see the header.
 */
knowledgeRouter.post('/search', async (req, res) => {
  const body = req.body ?? {}
  const query = readQuery(body.query)
  const tier = readTier(body.tier)

  // Read for BOTH tiers. Tier B cannot be searched without it, and Tier A uses
  // it to include this department's own public annexes alongside citywide
  // documents - so an officer with no department is refused either way rather
  // than quietly receiving a differently-scoped search.
  const departmentId = requireOwnDepartment(req)

  const result = await retrieveKnowledge({ tier, query, departmentId })

  // A FAILED RETRIEVAL IS NOT AN EMPTY ONE, and must not look like one.
  //
  // `ok: false` means the search could not be carried out at all. Returning
  // 200 with an empty list for that made a total outage byte-for-byte
  // identical to "there is nothing on this subject", so a client reading
  // meta.count could not tell a broken index from an empty corpus.
  //
  // NOTE WHAT IS *NOT* HERE: NO_RESULTS and NO_SEARCHABLE_TERMS both carry
  // ok:true and fall through to the 200 below, because neither is a failure.
  // A query of nothing but stop words is an ordinary thing for a person to
  // type and must never raise a 5xx.
  if (!result.ok) {
    if (result.reason === RAG_REASONS.ALL_CHANNELS_UNAVAILABLE) {
      throw new HttpError(503, 'Knowledge retrieval is unavailable.', {
        code: 'RETRIEVAL_UNAVAILABLE',
      })
    }
    if (result.reason === RAG_REASONS.TIER_CONTAMINATION) {
      throw new HttpError(503, 'Knowledge retrieval produced an inconsistent result.', {
        code: 'RETRIEVAL_INCONSISTENT',
      })
    }
    // Everything else is a refused request. The route validates tier, query
    // and department before this point, so reaching here means the service
    // refused something the route thought acceptable - a client fault, and
    // reported as one WITHOUT naming the internal reason.
    throw new HttpError(400, 'The search request could not be processed.', {
      code: 'RETRIEVAL_REFUSED',
    })
  }

  // DEFENCE IN DEPTH, cheap and worth it. rag.js builds citations from the
  // rows it returned, so this can only ever fail if that stopped being true.
  const checked = validateCitations(result.citations, result.results)
  if (checked.fabricated > 0) {
    throw new HttpError(503, 'Knowledge retrieval produced an inconsistent result.', {
      code: 'RETRIEVAL_INCONSISTENT',
    })
  }

  // A retrieval that found nothing is a 200 with an empty list and a stated
  // reason, not an error: "there is nothing on this" is a real answer, and a
  // 404 here would be indistinguishable from a missing route.
  res.json({
    data: toOfficerResult(result),
    meta: {
      count: result.results.length,
      query,
      tier,
      // Never a fabricated answer: the API returns evidence only.
      answered: false,
    },
  })
})

/**
 * GET /api/knowledge/status
 *
 * Capability only - whether lexical and semantic retrieval are available at
 * all. Carries no credential, no base URL and no document.
 */
knowledgeRouter.get('/status', (req, res) => {
  res.json({ data: describeRetrieval() })
})
