/**
 * Deterministic, conservative multi-issue extraction for one complaint.
 *
 * This module does NOT guess categories or departments. It only proposes
 * candidate issue segments. Policy/category resolution happens later via the
 * existing resolver and policy modules.
 *
 * Output is auditable and stable for the same input.
 */
const MAX_ISSUES = 5
const MAX_TEXT = 4000

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function normalizeForKey(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function hashKey(value) {
  // Small deterministic FNV-1a 32-bit hex; stable across runs, no deps.
  let hash = 0x811c9dc5
  const text = normalizeForKey(value)
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function splitCandidates(text) {
  const raw = cleanText(text)
  if (!raw) return []
  // Split on strong separators first. Keep it conservative; avoid splitting
  // ordinary descriptive commas.
  const parts = raw
    .split(/(?:\r?\n|[.;!?]+|\b(?:and also|also|plus|along with|as well as|together with|additionally)\b|\b(?:ani|aṇi|aani|आणि|व|तसेच|साथ ही|और|तथा|इसके अलावा)\b)/iu)
    .map((part) => cleanText(part))
    .filter((part) => part.length >= 8)
  // If no meaningful split, return whole text.
  if (parts.length <= 1) return [raw]
  return parts
}

function looksLikeIssue(text) {
  const normalized = normalizeForKey(text)
  if (!normalized) return false
  // Require at least one content token.
  const tokens = normalized.split(' ').filter((t) => t.length >= 3)
  return tokens.length >= 2
}

export function issueKeyFor({ categoryId = null, departmentId = null, text = '' } = {}) {
  const cat = typeof categoryId === 'string' ? categoryId.trim() : ''
  const dept = typeof departmentId === 'string' ? departmentId.trim() : ''
  const norm = normalizeForKey(text).slice(0, 200)
  if (cat || dept) return `cat:${cat || 'none'}|dept:${dept || 'none'}|txt:${hashKey(norm)}`
  return `unresolved|txt:${hashKey(norm || text)}`
}

export function extractIssueCandidates(input = {}) {
  const description = cleanText(input.description).slice(0, MAX_TEXT)
  const title = cleanText(input.title).slice(0, 300)

  // THE TITLE IS A SUMMARY, NOT AN EXTRA ISSUE.
  //
  // Citizens title a complaint with a short restatement of what it is about -
  // "Pothole on the main road" above the paragraph describing that pothole.
  // Concatenating the two and splitting the result would turn that one problem
  // into two, inflate the issue count of ordinary complaints, and (because the
  // short title rarely resolves on its own) drag them into human review for no
  // reason. The description is the citizen's account of what is wrong, so it
  // is what gets segmented; the title is used only when there is no
  // description at all.
  const full = description || title
  if (!full) {
    return Object.freeze({ issues: Object.freeze([]), uncertain: true, reason: 'EMPTY_TEXT' })
  }

  const parts = splitCandidates(full)
  const seen = new Set()
  const issues = []
  for (const part of parts) {
    if (!looksLikeIssue(part)) continue
    const key = normalizeForKey(part)
    if (seen.has(key)) continue
    seen.add(key)
    issues.push({
      text: part,
      source: 'AI_DETECTED',
      normalized: key,
      seedKey: issueKeyFor({ text: part }),
    })
    if (issues.length >= MAX_ISSUES) break
  }

  // Conservative fallback: if splitting produced nothing usable, keep whole complaint.
  if (issues.length === 0) {
    return Object.freeze({
      issues: Object.freeze([
        {
          text: full.slice(0, 500),
          source: 'AI_DETECTED',
          normalized: normalizeForKey(full),
          seedKey: issueKeyFor({ text: full }),
        },
      ]),
      uncertain: false,
      reason: null,
    })
  }

  // If the complaint was split into many tiny fragments, be conservative.
  const uncertain = issues.length > MAX_ISSUES
  return Object.freeze({ issues: Object.freeze(issues), uncertain, reason: uncertain ? 'TOO_MANY_SEGMENTS' : null })
}

export function dedupeIssueCandidates(issues = []) {
  const out = []
  const seen = new Set()
  for (const issue of Array.isArray(issues) ? issues : []) {
    const key = typeof issue?.seedKey === 'string' && issue.seedKey ? issue.seedKey : issueKeyFor(issue)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...issue, seedKey: key })
  }
  return out
}
