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
  // `reason` is the server's own sub-code, carried so a screen can pick the
  // RIGHT sentence rather than a generic one. The complaint gate answers
  // every "say a bit more" case with one code and distinguishes them here, so
  // a citizen who named a problem with no place is asked for the place rather
  // than told to start again.
  constructor(message, status, code, reason = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.reason = reason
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
      payload?.details?.reason ?? null,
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

// ---------------------------------------------------------------------------
// BINARY TRANSFERS - uploads and image reads.
//
// WHY THESE DO NOT GO THROUGH request(). That helper sends JSON and parses
// JSON, which is right for every other endpoint and wrong for both of these: a
// photograph is raw bytes with an image media type, and the response to a file
// read is the image itself, not an envelope.
//
// AN UPLOAD USES XMLHttpRequest, NOT fetch, FOR ONE REASON: fetch cannot
// report how much of a request body has been sent, so a five-megabyte upload
// on a phone would be a frozen button with nothing to show for it. XHR exposes
// upload progress, which is the difference between "it is working" and "it is
// broken".
//
// THE TOKEN IS READ FRESH FOR EVERY CALL, exactly as request() does, so one
// tab never sends another tab's session.
//
// NO URL TO AN IMAGE IS EVER PUBLIC. Reading a photo is an authenticated
// request whose body becomes an object URL inside this tab; there is no
// address anyone could paste elsewhere.
// ---------------------------------------------------------------------------

/** Shared 401 handling, identical to request(): clear this tab and announce it. */
function handleUnauthorized(status, token) {
  if (status === 401 && token) {
    clearStoredToken()
    window.dispatchEvent(new Event('samadhan:auth-expired'))
  }
}

/**
 * Send raw bytes with progress.
 *
 * @param {string} path      API path, already including any query string
 * @param {Blob} blob        the bytes
 * @param {string} mimeType  the media type the server will verify against them
 * @param {(fraction: number) => void} [onProgress] 0..1, upload direction only
 * @returns {Promise<any>} the unwrapped `data` of the JSON reply
 */
function sendBytes(path, blob, mimeType, onProgress) {
  const token = getStoredToken()

  return new Promise((resolve, reject) => {
    const request_ = new XMLHttpRequest()
    request_.open('POST', `${API_BASE}${path}`)
    request_.setRequestHeader('Content-Type', mimeType)
    if (token) request_.setRequestHeader('Authorization', `Bearer ${token}`)

    if (typeof onProgress === 'function' && request_.upload) {
      request_.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total)
      }
    }

    request_.onload = () => {
      let payload = null
      try {
        payload = JSON.parse(request_.responseText)
      } catch {
        payload = null
      }

      if (request_.status >= 200 && request_.status < 300) {
        resolve(payload?.data ?? payload)
        return
      }

      handleUnauthorized(request_.status, token)
      reject(
        new ApiError(
          payload?.error ?? `Upload failed with status ${request_.status}`,
          request_.status,
          payload?.code,
        ),
      )
    }

    request_.onerror = () =>
      reject(new ApiError('Cannot reach the Samadhan API. Check your connection and try again.', 0))
    request_.onabort = () => reject(new ApiError('The upload was cancelled.', 0))

    request_.send(blob)
  })
}

/**
 * Read one stored image as a Blob, through the authenticated route.
 *
 * The caller turns it into an object URL for an <img> and revokes that URL
 * when the element goes away. An <img src> cannot carry an Authorization
 * header, which is exactly why the bytes are fetched here instead.
 */
async function requestBlob(path) {
  const token = getStoredToken()
  let response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
  } catch {
    throw new ApiError('Cannot reach the Samadhan API. Check your connection and try again.', 0)
  }

  if (!response.ok) {
    handleUnauthorized(response.status, token)
    const payload = await response.json().catch(() => null)
    throw new ApiError(
      payload?.error ?? `That photo could not be loaded (status ${response.status})`,
      response.status,
      payload?.code,
    )
  }

  return response.blob()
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
  // --- the parts one complaint was split into (schema version 7) -----------
  //
  // A complaint can report several problems at once - a burst pipe AND a
  // damaged footpath - and each is routed to its own department under the one
  // reference number. This reads them back.
  //
  // A SEPARATE CALL RATHER THAN A FIELD ON THE DETAIL. The detail route does
  // carry the same block, but as a SIBLING of `data`, and request() unwraps to
  // `data` for every existing caller. Reading it here keeps that unwrapping
  // untouched, so no existing screen changes shape.
  getMyGrievanceIssues: (id) => request(`/my/grievances/${encodeURIComponent(id)}/issues`),
  // THE OFFICIAL CATEGORY MASTER, as the signed-in role is allowed to see it.
  //
  // Mounted at /api/categories behind requireAuth (index.js), so a citizen
  // receives the citizen projection: categoryId, category, subcategory,
  // department, slaDays, sensitive and requiredFields. No second hardcoded
  // list exists in this app - the complaint form renders whatever the active
  // policy version put in the master.
  //
  // ENVELOPE, because `ready` and `total` travel beside the rows and a form
  // that cannot tell "no categories" from "not loaded yet" would show the
  // citizen an empty dropdown with no explanation.
  listCategories: () => requestEnvelope('/categories'),

  createMyGrievance: (payload) => request('/my/grievances', { method: 'POST', body: payload }),

  // --- the policy's dynamic intake questions (extension 01) ----------------
  //
  // READ, THEN ANSWER. The questions are fetched rather than taken from the
  // submit response on purpose: they are recomputed against whatever policy is
  // ACTIVE at the moment of the call, so a citizen returning after an update
  // is told what the NEW rules ask for. Reading writes nothing.
  getMyGrievanceQuestions: (id) =>
    request(`/my/grievances/${encodeURIComponent(id)}/questions`),
  answerMyGrievance: (id, answers) =>
    request(`/my/grievances/${encodeURIComponent(id)}/answers`, {
      method: 'POST',
      body: { answers },
    }),
  updateMyGrievance: (id, payload) =>
    request(`/my/grievances/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  deleteMyGrievance: (id) =>
    request(`/my/grievances/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reopenMyGrievance: (id, reason) =>
    request(`/my/grievances/${encodeURIComponent(id)}/reopen`, {
      method: 'POST',
      body: { reason },
    }),
  // Citizen evidence. Every one of these is scoped by the server to the
  // signed-in citizen's OWN complaint; nothing here nominates an owner.
  //
  // `location` and `capturedAt` are OPTIONAL and are only ever present when
  // the citizen asked for them to be: this function sends what it is given and
  // never reads a position itself.
  //
  // `role` IS OPTIONAL AND IS A LABEL, NOT A VERDICT. 'complaint' or 'before'
  // is all a citizen may send; the server refuses 'after', because the claim
  // that a repair happened belongs to the department that carried it out.
  // Omitting it is still correct and still means "unlabelled".
  uploadMyEvidence: ({
    grievanceId,
    blob,
    mimeType,
    fileName,
    location,
    capturedAt,
    role,
    onProgress,
  }) =>
    sendBytes(
      `/my/grievances/${encodeURIComponent(grievanceId)}/evidence${toQuery({
        filename: fileName,
        capturedAt,
        role,
        lat: location?.latitude,
        lng: location?.longitude,
        accuracy: location?.accuracyM,
        source: location?.source,
      })}`,
      blob,
      mimeType,
      onProgress,
    ),
  listMyEvidence: (grievanceId) =>
    request(`/my/grievances/${encodeURIComponent(grievanceId)}/evidence`),
  getMyEvidenceBlob: (evidenceId) =>
    requestBlob(`/my/evidence/${encodeURIComponent(evidenceId)}/file`),
  withdrawMyEvidence: (evidenceId) =>
    request(`/my/evidence/${encodeURIComponent(evidenceId)}`, { method: 'DELETE' }),

  listMyNotifications: () => request('/my/notifications'),
  markNotificationRead: (id) =>
    request(`/my/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' }),
  markAllNotificationsRead: () =>
    request('/my/notifications/read-all', { method: 'POST' }),

  // Shared real-time in-app notifications (citizen, officer, admin — scoped to session user)
  listNotifications: (limit = 50) => request(`/notifications${toQuery({ limit })}`),
  markUserNotificationRead: (id) =>
    request(`/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' }),
  markAllUserNotificationsRead: () =>
    request('/notifications/read-all', { method: 'POST' }),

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

  // --- Live policy versions (admin only) ------------------------------------
  //
  // ENVELOPES ARE KEPT ON THREE OF THE FOUR, deliberately. `meta` carries what
  // the screen cannot work out for itself: whether any version has ever been
  // activated (an empty `data` and "never activated" look identical without
  // it), and the lookup counts actually in force after a change.
  //
  // THE DRY RUN IS A GET AND THE ACTIVATION IS A POST, which is the whole
  // safety story in one line: validating writes nothing, and the only call
  // that can change policy is the one that says so.
  getActivePolicy: () => requestEnvelope('/policy/active'),

  listPolicyVersions: () => requestEnvelope('/policy/versions'),

  // Unwrapped: `data` already carries ok, counts, rules and errors.
  validatePolicyVersion: (version) =>
    request(`/policy/validate/${encodeURIComponent(version)}`),

  activatePolicyVersion: (version) =>
    request('/policy/activate', { method: 'POST', body: { version }, envelope: true }),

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
  // Evidence on a case in the officer's OWN department.
  //
  // THE ENVELOPE IS KEPT, and that is the whole point of this wrapper. `meta`
  // carries `restricted`, which the server sets for a sensitive or
  // identity-hidden category: the data array is then empty for a reason, and
  // an unwrapped array could not tell that apart from "nothing was attached".
  //
  // Reading a file is an authenticated request whose body becomes an object
  // URL inside this tab. There is no address anyone could paste elsewhere.
  listDepartmentEvidence: (grievanceId) =>
    requestEnvelope(`/my-department/grievances/${encodeURIComponent(grievanceId)}/evidence`),
  getDepartmentEvidenceBlob: (evidenceId) =>
    requestBlob(`/my-department/evidence/${encodeURIComponent(evidenceId)}/file`),

  // --- field verification (extension 04) -----------------------------------
  //
  // AN OFFICER'S OWN PHOTOGRAPH OF A COMPLETED REPAIR.
  //
  // The 'after' picture is a departmental claim, so it is uploaded on a
  // departmental route and the server records the officer as the uploader.
  // `role` must be 'before' or 'after' here; 'complaint' is refused, because
  // the complaint is the citizen's own statement of their problem.
  uploadDepartmentEvidence: ({
    grievanceId,
    blob,
    mimeType,
    fileName,
    location,
    capturedAt,
    role,
    taskId,
    onProgress,
  }) =>
    sendBytes(
      `/my-department/grievances/${encodeURIComponent(grievanceId)}/evidence${toQuery({
        filename: fileName,
        capturedAt,
        role,
        taskId,
        lat: location?.latitude,
        lng: location?.longitude,
        accuracy: location?.accuracyM,
        source: location?.source,
      })}`,
      blob,
      mimeType,
      onProgress,
    ),

  // WHAT THE EVIDENCE APPEARS TO SHOW, PLUS EVERY FINDING ALREADY RECORDED.
  //
  // READ-ONLY. Opening a case computes a preview and writes no history, so an
  // officer may look as often as they like without leaving a trail of
  // conclusions nobody drew.
  getVerification: (grievanceId) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/verification`),

  // RECORD a finding. APPEND-ONLY: running the check again writes a new row and
  // never rewrites the last one, so what was concluded before stays readable.
  runVerification: (grievanceId, payload) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/verification`, {
      method: 'POST',
      body: payload ?? {},
    }),

  // A PERSON'S DECISION, recorded against a finding. The note is required by
  // the server and is never defaulted here: a review with a sentence the
  // browser invented would be worse than one an officer was made to write.
  // The outcome is NOT rewritten by this - the system's observation stands.
  reviewVerification: (verificationId, payload) =>
    request(`/my-department/verification/${encodeURIComponent(verificationId)}/review`, {
      method: 'POST',
      body: payload,
    }),

  // ASKING FOR MORE PROOF IS A FIRST-CLASS ACTION, not a failure state. It is
  // recorded on the case and closes nothing.
  requestMoreEvidence: (grievanceId, payload) =>
    request(
      `/my-department/grievances/${encodeURIComponent(grievanceId)}/verification/request-evidence`,
      { method: 'POST', body: payload },
    ),

  // --- the department's answer to the routing ------------------------------
  //
  // OFFICER ONLY, OWN DEPARTMENT ONLY, re-checked by the server against the
  // stored department on every request. Reading is free of consequence:
  // opening a case asks the question and records nothing.
  //
  // ACCEPTING MOVES THE CASE TO IN PROGRESS. RETURNING CLOSES NOTHING - the
  // complaint keeps its status, its reference number and its deadline, and
  // what changes is that an administrator is asked to re-route it. The reason
  // is required by the server and is never defaulted here: a sentence the
  // browser invented would reach both an administrator and the citizen.
  getIntakeDecision: (grievanceId) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/intake-decision`),

  decideIntake: (grievanceId, decision, reason) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/intake-decision`, {
      method: 'POST',
      body: { decision, reason },
    }),

  // --- adversarial text (extension 02) -------------------------------------
  //
  // WHETHER A SECURITY CHECK FIRED ON THIS COMPLAINT. Reason codes and counts
  // only; the matched sentence is never carried, and the citizen has no route
  // to any of it.
  // Extension 07. Officer-scoped: the server answers 403 for a case outside
  // the signed-in officer's own department.
  getEscalationHistory: (grievanceId) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/escalations`),

  getSecurityReview: (grievanceId) =>
    request(`/my-department/grievances/${encodeURIComponent(grievanceId)}/security-review`),

  // --- linked department tasks (extension 03) ------------------------------
  //
  // OFFICER ONLY, OWN DEPARTMENT ONLY. Every one of these is mounted behind
  // requireRole('officer') and then re-checks the department of the specific
  // task, read from the database. Nothing here carries an owner: a task is
  // claimed by the acting officer or not at all, so there is no field for a
  // caller to nominate somebody else.
  //
  // ENVELOPE, because the board's counts travel in `meta` beside the rows and
  // a header that recomputed them could disagree with the list beneath it.
  listDepartmentTasks: () => requestEnvelope('/my-department/tasks'),
  getDepartmentTask: (taskId) =>
    request(`/my-department/tasks/${encodeURIComponent(taskId)}`),
  claimDepartmentTask: (taskId) =>
    request(`/my-department/tasks/${encodeURIComponent(taskId)}/claim`, { method: 'POST' }),
  // `status` is one of the API's own values; the SERVER decides whether the
  // transition is legal from where the task actually is.
  setDepartmentTaskStatus: (taskId, payload) =>
    request(`/my-department/tasks/${encodeURIComponent(taskId)}/status`, {
      method: 'POST',
      body: payload,
      envelope: true,
    }),
  // The reason is required by the route and is never defaulted here: a
  // transfer with a reason the browser invented would be worse than one the
  // officer was made to write.
  transferDepartmentTask: (taskId, payload) =>
    request(`/my-department/tasks/${encodeURIComponent(taskId)}/transfer`, {
      method: 'POST',
      body: payload,
    }),

  // The WHOLE chain for one case, including the other department's task a
  // local one is waiting on - which the board alone cannot show. Scoped by
  // the server to complaints routed to this officer's department.
  listDepartmentGrievanceTasks: (grievanceId) =>
    requestEnvelope(`/my-department/grievances/${encodeURIComponent(grievanceId)}/tasks`),

  // ADMIN ONLY, and READ-ONLY. This is the only task endpoint an
  // administrator has: there is no admin claim, status or transfer anywhere.
  getGrievanceTasks: (grievanceId) =>
    requestEnvelope(`/grievances/${encodeURIComponent(grievanceId)}/tasks`),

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

  // The recurring-hotspot surface (Extension 06). Read-only: it returns a
  // proposal for officer review but creates nothing and changes no record.
  // An officer receives only their own department's patterns; the server enforces
  // that scope, so the client never sends a department. windowDays is clamped
  // server-side (30..1095); omit it for the default 730-day look-back.
  getHotspots: (windowDays) => {
    const params = new URLSearchParams()
    if (typeof windowDays === 'number' && Number.isFinite(windowDays)) {
      params.set('windowDays', String(windowDays))
    }
    const qs = params.toString()
    return request(`/insights/hotspots${qs ? `?${qs}` : ''}`)
  },

  // Admin only. Officer onboarding.
  // UNWRAPPED. The server assigns the officer role itself and never reads a
  // role from this body; sending one would be ignored. No session is created,
  // so the new officer signs in through the ordinary login.
  createOfficer: (payload) => request('/officers', { method: 'POST', body: payload }),
  listOfficers: () => request('/officers'),
  // Name, email and department only. role, id and password are not fields the
  // server reads from this body at all, so no spelling of them reaches the
  // database. Admin-only by mount.
  updateOfficer: (id, payload) =>
    request(`/officers/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),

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
