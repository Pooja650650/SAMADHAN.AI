// Small typed wrapper around fetch. Every page goes through this module, so the
// API base URL, JSON handling, and error messages live in one place.

const API_BASE = import.meta.env.VITE_API_URL ?? '/api'
const TOKEN_KEY = 'samadhan.token'

// ---------------------------------------------------------------------------
// THE SESSION LIVES IN THE TAB, NOT IN THE BROWSER.
//
// This used to be localStorage, which is shared by every tab of an origin in
// one browser profile. Signing in as an officer in a second tab therefore did
// not produce a second session: it overwrote the first, and opening /login in
// that tab redirected straight to the admin dashboard, because AuthContext had
// already read the admin's token out of the shared store.
//
// sessionStorage is scoped to one browsing context. Three tabs can hold three
// roles at once, a reload keeps the tab signed in, and signing out of one tab
// leaves the others alone.
//
// NOTHING ABOUT AUTHENTICATION CHANGED. The server still issues one bearer
// token per sign-in, still allows a user several concurrent sessions, and
// still re-checks the role on every request. The only thing that moved is
// where the browser remembers the token.
//
// This is not a defence against XSS - sessionStorage is as readable to script
// as localStorage was. What it does reduce is persistence: the token is no
// longer written to disk and does not survive the browser closing.
// ---------------------------------------------------------------------------

export function getStoredToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function storeToken(token) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token)
    else sessionStorage.removeItem(TOKEN_KEY)
  } catch {
    // Storage can be unavailable in private browsing; the in-memory token still works.
  }
}

export function clearStoredToken() {
  storeToken(null)
}

// ---------------------------------------------------------------------------
// One-time removal of the pre-sessionStorage keys.
//
// REMOVED, NOT MIGRATED, AND THAT IS DELIBERATE. Adopting an old localStorage
// token into sessionStorage would look friendlier - nobody gets signed out -
// but it reintroduces the bug on the first day: open three tabs at once and
// all three adopt the same token, which is precisely the shared session this
// change exists to end.
//
// So anyone signed in when this ships signs in again, once, and the token that
// was sitting on disk is cleaned up rather than left behind.
//
// Only these two keys are touched. Nothing else in localStorage is read or
// removed.
// ---------------------------------------------------------------------------
function removeLegacySharedSession() {
  try {
    localStorage.removeItem('samadhan.token')
    localStorage.removeItem('samadhan.user')
  } catch {
    // Storage unavailable; there is nothing to clean up in that case either.
  }
}

removeLegacySharedSession()

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request(path, { method = 'GET', body, envelope = false } = {}) {
  let response

  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  const token = getStoredToken()
  if (token) headers.Authorization = `Bearer ${token}`

  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError(
      'Cannot reach the Samadhan API. Start it with "npm run dev:api" and try again.',
      0,
    )
  }

  const payload = await response.json().catch(() => null)

  if (!response.ok) {
    const credentialCheck =
      path.startsWith('/auth/login') ||
      path.startsWith('/auth/register') ||
      path.startsWith('/auth/password')
    if (response.status === 401 && token && !credentialCheck) {
      clearStoredToken()
      window.dispatchEvent(new Event('samadhan:auth-expired'))
    }
    throw new ApiError(
      payload?.error ?? `Request failed with status ${response.status}`,
      response.status,
      payload?.code ?? payload?.details?.code,
    )
  }

  // `envelope: true` keeps `meta` alongside `data`. Everything else gets the
  // unwrapped payload, which is what every existing caller expects.
  if (envelope) return payload
  return payload?.data ?? payload
}

// ---------------------------------------------------------------------------
// TWO SHAPES, AND WHY.
//
// `request` unwraps the envelope: a handler that answers { data, meta } gives
// the caller `data` and nothing else. That is right for the great majority of
// endpoints and every caller below assumes it.
//
// A few endpoints carry a `meta` block the screen genuinely needs - whether
// the official history is loaded at all, for instance, which is a different
// statement from "no department has a problem". `requestEnvelope` returns the
// whole payload for those, so the meaning is not thrown away on the way in.
//
// Mixing the two silently is how three officer screens came to read
// `response.data` off an already-unwrapped array and render empty for ever.
// Each wrapper below says which shape it returns.
// ---------------------------------------------------------------------------
async function requestEnvelope(path) {
  return request(path, { envelope: true })
}

function toQuery(filters = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, value)
  }
  const query = params.toString()
  return query ? `?${query}` : ''
}

export const api = {
  // Authentication
  register: (payload) => request('/auth/register', { method: 'POST', body: payload }),
  login: (payload) => request('/auth/login', { method: 'POST', body: payload }),
  logout: () => request('/auth/logout', { method: 'POST' }),
  me: () => request('/auth/me'),
  updateProfile: (payload) => request('/auth/profile', { method: 'PATCH', body: payload }),
  changePassword: (payload) => request('/auth/password', { method: 'PATCH', body: payload }),

  // Citizen-owned data
  mySummary: () => request('/my/summary'),
  listMyGrievances: (filters) => request(`/my/grievances${toQuery(filters)}`),
  getMyGrievance: (id) => request(`/my/grievances/${encodeURIComponent(id)}`),
  createMyGrievance: (payload) => request('/my/grievances', { method: 'POST', body: payload }),
  reopenMyGrievance: (id, reason) =>
    request(`/my/grievances/${encodeURIComponent(id)}/reopen`, {
      method: 'POST',
      body: { reason },
    }),
  listMyNotifications: () => request('/my/notifications'),
  markNotificationRead: (id) =>
    request(`/my/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' }),
  markAllNotificationsRead: () =>
    request('/my/notifications/read-all', { method: 'POST' }),

  // Citizen chatbot bridge (n8n / AI agent)
  getChatStatus: () => request('/chat/status'),
  sendChatMessage: (payload) => request('/chat/message', { method: 'POST', body: payload }),

  // Officer copilot. A SEPARATE endpoint from the citizen assistant, not a
  // parameter on it: /api/chat is mounted citizen-only and its context is a
  // citizen's own complaints. This one is officer-only and is scoped to the
  // officer's own department by the server, from their session.
  getOfficerChatStatus: () => request('/officer-chat/status'),
  sendOfficerChatMessage: (payload) =>
    request('/officer-chat/message', { method: 'POST', body: payload }),

  // Existing admin dashboard
  listGrievances: (filters) => request(`/grievances${toQuery(filters)}`),

  getGrievance: (id) => request(`/grievances/${encodeURIComponent(id)}`),

  createGrievance: (payload) => request('/grievances', { method: 'POST', body: payload }),

  updateStatus: (id, status, note) =>
    request(`/grievances/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: { status, note },
    }),

  addNote: (id, note) =>
    request(`/grievances/${encodeURIComponent(id)}/notes`, {
      method: 'POST',
      body: { note },
    }),

  runTriage: (id) =>
    request(`/grievances/${encodeURIComponent(id)}/triage`, { method: 'POST' }),

  draftResolution: (id) =>
    request(`/grievances/${encodeURIComponent(id)}/resolution-draft`, { method: 'POST' }),

  // Admin-only. The server mounts this behind requireAuth + requireAdmin, and
  // there is no equivalent under /api/my, so a citizen session cannot read it.
  getAuditRecords: (id) => request(`/grievances/${encodeURIComponent(id)}/audit`),

  // Admin-only, read-only. Possible duplicates for an officer to read; there
  // is no confirm, dismiss, link or merge call, because none exists.
  getDuplicateSuggestions: (id) =>
    request(`/grievances/${encodeURIComponent(id)}/duplicates`),

  // --- Stage 2B-3: the decision surface -------------------------------------
  //
  // Admin and officer both reach these; the SERVER decides what each may do.
  // `actionable` in the response is advisory for rendering only - submitting a
  // decision is re-authorised from the database on every request.
  // The officer's OWN department case list, whatever state a case is in.
  //
  // NO departmentId IS SENT. The server takes the scope from the session
  // (routes/myDepartment.js), so passing one here would be ignored at best and
  // misleading at worst - it would read as though the page chose the scope.
  // The envelope is kept because `meta` carries total/hasMore for paging.
  listMyDepartmentGrievances: (filters = {}) =>
    request(`/my-department/grievances${toQuery(filters)}`, { envelope: true }),

  // Officer: their own department. Admin: every department, read-only.
  getPendingDuplicates: () => request('/duplicates/pending'),

  listDuplicateDecisionsFor: (grievanceId) =>
    request(`/duplicates/grievance/${encodeURIComponent(grievanceId)}`),

  getDuplicateDecisionHistory: (suggestionId) =>
    request(`/duplicates/${encodeURIComponent(suggestionId)}/history`),

  // Officer only, own department only. There is no merge or close call here,
  // and none exists anywhere: a decision records a judgement, nothing more.
  decideDuplicate: (suggestionId, decision, requestKey) =>
    request(`/duplicates/${encodeURIComponent(suggestionId)}/decision`, {
      method: 'POST',
      body: { decision, requestKey },
    }),

  // --- M2-T1: drafted resolutions awaiting an officer -----------------------
  //
  // Admin and officer both reach these and the SERVER decides what each may
  // do: an admin reads every department and may decide nothing, an officer
  // answers only inside their own. Rendering a button is never what authorises
  // a decision - the route re-checks the department from the database on every
  // request.
  getProposalQueue: () => request('/proposals'),

  getProposal: (grievanceId) => request(`/proposals/${encodeURIComponent(grievanceId)}`),

  // Officer only, own department only. APPROVING RESOLVES THE CASE; rejecting
  // leaves it open. See routes/proposals.js for why that is not automatic
  // closure.
  decideProposal: (grievanceId, decision) =>
    request(`/proposals/${encodeURIComponent(grievanceId)}/decision`, {
      method: 'POST',
      body: { decision },
    }),

  // --- M3-T2: predictive insights -------------------------------------------
  //
  // Arithmetic over the official history, not a prediction. Every entry
  // carries the sample size, median and SLA that produced its level, and a
  // department with too little history is reported as unjudgeable rather than
  // as low risk.
  // ENVELOPE: the screen needs meta.historyLoaded, because "the history was
  // never loaded" and "no department has a problem" must not look the same.
  getDepartmentInsights: () => requestEnvelope('/insights/departments'),
  // UNWRAPPED: an array of at-risk cases.
  getAtRiskCases: () => request('/insights/at-risk'),

  // Admin only. Officer onboarding.
  // UNWRAPPED. The server assigns the officer role itself and never reads a
  // role from this body; sending one would be ignored. No session is created,
  // so the new officer signs in through the ordinary login.
  createOfficer: (payload) => request('/officers', { method: 'POST', body: payload }),
  listOfficers: () => request('/officers'),

  // Reference data, readable by any authenticated role. UNWRAPPED to the array.
  listDepartments: () => request('/departments'),

  // Admin-only "Needs Attention" queue. Same mount, same guarantee.
  getReviewQueue: () => request('/grievances/review-queue'),

  // The roster the server actually runs, with a real run count per agent.
  // `request` unwraps `data`, so the envelope's `recentRuns` and `llmEnabled`
  // are not returned here; the activity log is fetched separately below.
  listAgents: () => request('/agents'),
  listAgentRuns: (limit = 25) => request(`/agents/runs?limit=${limit}`),

  runSlaSweep: () => request('/agents/sla-sweep', { method: 'POST' }),

  getSummary: () => request('/analytics/summary'),
}
