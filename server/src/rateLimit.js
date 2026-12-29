// ---------------------------------------------------------------------------
// Request throttling and baseline security headers.
//
// WHY THIS EXISTS. Until now the only middleware in front of the API was CORS
// and a 1 MB JSON body cap. POST /api/auth/login was completely unthrottled,
// which makes credential stuffing a matter of bandwidth: an attacker can try
// every password in a leaked list as fast as the event loop will accept them,
// and nothing in the application notices or slows down. The same is true of
// the routes that run the agent pipeline, where each request costs a model
// call rather than a database read.
//
// NO NEW DEPENDENCY. This server runs on exactly three runtime packages -
// cors, csv-parse and express - and express-rate-limit plus a store would be a
// fourth and a fifth for something a Map and a clock already do. The same
// reasoning observability/langfuse.js applies to the Langfuse SDK applies
// here.
//
// ---------------------------------------------------------------------------
// WHAT THIS IS NOT
//
// IT IS NOT AUTHENTICATION OR AUTHORIZATION. It counts requests. It never
// reads a session, never looks at a role, and never decides whether a caller
// may do something - auth.js and policy/gate.js keep that entirely.
//
// IT IS NOT A DEFENCE AGAINST A DISTRIBUTED FLOOD. Counting per client address
// in this process's memory helps against one noisy source and does nothing
// against ten thousand of them. That is a job for infrastructure in front of
// the application, and pretending otherwise here would be worse than saying so.
//
// IT IS A FIXED WINDOW, NOT A SLIDING ONE. A client may therefore send up to
// `limit` requests at the very end of one window and `limit` again at the very
// start of the next - a 2x burst across the boundary. A sliding log would fix
// that and costs memory proportional to requests rather than to clients. For
// the threat this guards against - thousands of attempts per minute - halving
// the effective rate at a boundary changes nothing, and the simpler structure
// is one a reviewer can verify by reading it.
//
// ---------------------------------------------------------------------------
// THE CLIENT ADDRESS IS NEVER TAKEN FROM A HEADER
//
// The key comes from `req.ip`, which Express derives from the socket unless
// `trust proxy` is configured. X-Forwarded-For is attacker-controlled: reading
// it by default would let anyone reset their own counter by varying one header,
// which is worse than no limiter at all because it would look like protection.
//
// A deployment behind a real proxy must set `trust proxy` explicitly, and
// until it does, every request appears to come from the proxy and shares one
// bucket. That is the fail-SAFE direction: over-counting throttles honest
// traffic and is visible immediately; under-counting is silent.
//
// NAT IS A KNOWN, ACCEPTED COST. Clients behind one public address share a
// bucket, so a busy office can throttle itself on the credential routes. The
// alternative - keying login attempts by the submitted e-mail - lets an
// attacker lock a named victim out of their own account, which is a worse
// outcome than a shared ceiling.
//
// This module holds counters in memory. It opens no socket, reads no database
// and writes no file.
// ---------------------------------------------------------------------------

/** The code returned with a throttled response. Stable; clients may match it. */
export const RATE_LIMITED_CODE = 'RATE_LIMITED'

/**
 * One fixed-window counter set.
 *
 * MEMORY IS BOUNDED, DELIBERATELY. An unbounded Map keyed by client address is
 * itself a denial-of-service vector: an attacker varying source addresses
 * would grow it without limit. Expired entries are dropped lazily on the key
 * being read, and when the map exceeds `maxKeys` it is swept; if it is still
 * over the cap afterwards the entries closest to expiry are evicted.
 *
 * EVICTION IS PERMISSIVE FOR THE EVICTED KEY - it starts a fresh window early.
 * The alternative, refusing new keys once full, would let an attacker fill the
 * map and have everyone else refused, turning the limiter into the outage. A
 * bounded map that occasionally forgives is the lesser failure, and it is
 * reported rather than silent.
 *
 * @param {object} options
 * @param {number} options.limit     requests permitted per window, >= 1
 * @param {number} options.windowMs  window length in milliseconds, >= 1
 * @param {number} [options.maxKeys] distinct clients tracked before sweeping
 * @param {() => number} [options.now] injectable clock; tests pass their own
 */
export function createRateLimiter({ limit, windowMs, maxKeys = 10_000, now = Date.now }) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new TypeError('[rateLimit] limit must be a positive whole number')
  }
  if (!Number.isFinite(windowMs) || windowMs < 1) {
    throw new TypeError('[rateLimit] windowMs must be a positive number')
  }
  if (!Number.isInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError('[rateLimit] maxKeys must be a positive whole number')
  }

  /** @type {Map<string, {count: number, resetAt: number}>} */
  const buckets = new Map()

  /**
   * Reduce the map to at most `target` entries.
   *
   * `target` rather than `maxKeys` because every caller sweeps IMMEDIATELY
   * BEFORE inserting: sweeping down to maxKeys and then adding one leaves
   * maxKeys + 1, which is how the first version of this breached its own cap
   * by exactly one on every insert.
   */
  const sweep = (at, target) => {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= at) buckets.delete(key)
    }
    if (buckets.size <= target) return
    // Still over after dropping everything expired: evict closest to expiry
    // first, so the clients with the least remaining window pay for it.
    const byExpiry = [...buckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt)
    for (const [key] of byExpiry) {
      if (buckets.size <= target) break
      buckets.delete(key)
    }
  }

  return {
    /**
     * Count one request against `key`.
     *
     * @returns {{allowed: boolean, remaining: number, resetAt: number, retryAfterSeconds: number}}
     */
    check(key) {
      const at = now()
      const existing = buckets.get(key)

      if (existing === undefined || existing.resetAt <= at) {
        // Room for the entry about to be written, so the cap holds AFTER the
        // insert rather than before it.
        if (buckets.size >= maxKeys) sweep(at, maxKeys - 1)
        const resetAt = at + windowMs
        buckets.set(key, { count: 1, resetAt })
        return { allowed: true, remaining: limit - 1, resetAt, retryAfterSeconds: 0 }
      }

      existing.count += 1
      const allowed = existing.count <= limit
      return {
        allowed,
        remaining: Math.max(0, limit - existing.count),
        resetAt: existing.resetAt,
        // Always at least 1: a Retry-After of 0 invites an immediate retry.
        retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((existing.resetAt - at) / 1000)),
      }
    },

    /** How many clients are currently tracked. For tests and diagnostics. */
    size() {
      return buckets.size
    },

    /** Forget every counter. For tests; never called by the application. */
    reset() {
      buckets.clear()
    },
  }
}

/**
 * The bucket key for a request.
 *
 * `req.ip` only, never a header - see the module header. Falls back to a fixed
 * string when Express cannot determine an address, so an unidentifiable caller
 * shares one bucket rather than escaping the limiter entirely.
 */
export function clientKey(req) {
  const ip = req?.ip ?? req?.socket?.remoteAddress
  return typeof ip === 'string' && ip.length > 0 ? ip : 'unknown'
}

/**
 * Express middleware that applies one limiter.
 *
 * THE REFUSAL IS WRITTEN HERE RATHER THAN THROWN as an HttpError, because the
 * response needs a Retry-After header and the shared error handler has no way
 * to attach one.
 *
 * THE BODY CARRIES NO ORACLE. It is byte-identical whether the address was
 * attempting a known account, an unknown one, or no account at all; it echoes
 * no e-mail, no user id and no count of previous attempts. A throttled login
 * must not become a way to ask "does this account exist?".
 */
export function rateLimit(limiter, { keyOf = clientKey } = {}) {
  return function rateLimitMiddleware(req, res, next) {
    const outcome = limiter.check(keyOf(req))
    if (outcome.allowed) return next()

    res.setHeader('Retry-After', String(outcome.retryAfterSeconds))
    return res.status(429).json({
      error: 'Too many requests. Please wait a moment and try again.',
      code: RATE_LIMITED_CODE,
    })
  }
}

/**
 * Baseline response headers, applied to every response including /api/health.
 *
 * Three headers, each closing a specific hole, and nothing speculative:
 *
 *   X-Content-Type-Options  stops a browser sniffing a JSON error body as
 *                           HTML or script when the content type is wrong.
 *   X-Frame-Options         this API is never meant to be framed; refusing
 *                           removes clickjacking as a question.
 *   Referrer-Policy         a grievance URL carries a reference number, and a
 *                           Referer header would hand it to any third party a
 *                           page later links to.
 *
 * DELIBERATELY ABSENT: Content-Security-Policy and HSTS. A CSP governs what a
 * DOCUMENT may load and this origin serves JSON; writing one here would be
 * decoration that a reviewer might mistake for protection of the React app,
 * which is served separately. HSTS belongs to whatever terminates TLS, and
 * setting it from an origin that also answers on plain http in development is
 * how people lock themselves out of their own dev server.
 */
export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  next()
}
