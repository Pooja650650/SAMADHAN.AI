// Small typed wrapper around fetch. Every page goes through this module, so the
// API base URL, JSON handling, and error messages live in one place.

const API_BASE = import.meta.env.VITE_API_URL ?? '/api'
const TOKEN_KEY = 'samadhan.token'

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function storeToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Storage can be unavailable in private browsing; the in-memory token still works.
  }
}

export function clearStoredToken() {
  storeToken(null)
}

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request(path, { method = 'GET', body } = {}) {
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

  return payload?.data ?? payload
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
  getDepartmentInsights: () => request('/insights/departments'),
  getAtRiskCases: () => request('/insights/at-risk'),

  // Admin only. Officer onboarding.
  createOfficer: (payload) => request('/officers', { method: 'POST', body: payload }),
  listOfficers: () => request('/officers'),

  // Admin-only "Needs Attention" queue. Same mount, same guarantee.
  getReviewQueue: () => request('/grievances/review-queue'),

  listAgentRuns: (limit = 25) => request(`/agents/runs?limit=${limit}`),

  runSlaSweep: () => request('/agents/sla-sweep', { method: 'POST' }),

  getSummary: () => request('/analytics/summary'),
}
