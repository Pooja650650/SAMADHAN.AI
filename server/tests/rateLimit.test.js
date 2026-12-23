import assert from 'node:assert/strict'
import express from 'express'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// M0-T4: request throttling and baseline security headers.
//
// NO DATABASE. src/rateLimit.js imports nothing at all - no config, no db, no
// network - so this file needs no fixture database and creates none.
// src/index.js is never imported: it calls app.listen() at module scope, so
// importing it would start a real server on the configured port. The mounting
// ORDER that index.js uses is asserted separately, from its source, in
// testArchitecture.test.js.
//
// THE CLOCK IS INJECTED. Nothing here sleeps. A window rollover is produced by
// moving a fake clock forward, so the suite is deterministic and fast.
// ---------------------------------------------------------------------------

import {
  RATE_LIMITED_CODE,
  clientKey,
  createRateLimiter,
  rateLimit,
  securityHeaders,
} from '../src/rateLimit.js'

const openServers = new Set()
after(() => {
  assert.equal(openServers.size, 0, 'every ephemeral test server must be closed')
})

/** A limiter on a clock the test owns. */
const fakeClock = (start = 1_000_000) => {
  let at = start
  return { now: () => at, advance: (ms) => { at += ms }, set: (v) => { at = v } }
}

// ===========================================================================
// 1. the counter itself
// ===========================================================================

describe('rateLimit: the fixed window', () => {
  it('allows exactly `limit` requests and refuses the next one', () => {
    const limiter = createRateLimiter({ limit: 3, windowMs: 1000, now: fakeClock().now })
    const outcomes = [1, 2, 3, 4].map(() => limiter.check('a').allowed)
    assert.deepEqual(outcomes, [true, true, true, false], 'the boundary must be at N, not N-1 or N+1')
  })

  it('reports remaining budget accurately, and never below zero', () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: fakeClock().now })
    assert.equal(limiter.check('a').remaining, 1)
    assert.equal(limiter.check('a').remaining, 0)
    assert.equal(limiter.check('a').remaining, 0, 'must not go negative once over')
    assert.equal(limiter.check('a').remaining, 0)
  })

  it('a new window restores the full budget', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: clock.now })
    limiter.check('a')
    limiter.check('a')
    assert.equal(limiter.check('a').allowed, false, 'exhausted')

    clock.advance(1000)
    assert.equal(limiter.check('a').allowed, true, 'the window must roll over')
    assert.equal(limiter.check('a').allowed, true)
    assert.equal(limiter.check('a').allowed, false, 'and then apply the same limit again')
  })

  it('the window does not roll over one millisecond early', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, now: clock.now })
    limiter.check('a')
    clock.advance(999)
    assert.equal(limiter.check('a').allowed, false, 'still inside the window')
    clock.advance(1)
    assert.equal(limiter.check('a').allowed, true, 'exactly at the boundary')
  })

  it('KEYS ARE ISOLATED: one client cannot exhaust another\'s budget', () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: fakeClock().now })
    limiter.check('attacker')
    limiter.check('attacker')
    assert.equal(limiter.check('attacker').allowed, false, 'the noisy client is throttled')
    assert.equal(limiter.check('citizen').allowed, true, 'and nobody else is')
    assert.equal(limiter.check('citizen').allowed, true)
  })

  it('Retry-After is a positive whole number of seconds', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ limit: 1, windowMs: 5000, now: clock.now })
    limiter.check('a')
    const refused = limiter.check('a')
    assert.equal(refused.allowed, false)
    assert.ok(Number.isInteger(refused.retryAfterSeconds))
    assert.ok(refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 5)

    // Never zero, even with a millisecond of window left: a Retry-After of 0
    // invites the retry the refusal just declined.
    clock.advance(4999)
    assert.equal(limiter.check('a').retryAfterSeconds, 1)
  })

  it('an allowed request reports no retry delay', () => {
    const limiter = createRateLimiter({ limit: 5, windowMs: 1000, now: fakeClock().now })
    assert.equal(limiter.check('a').retryAfterSeconds, 0)
  })
})

// ===========================================================================
// 2. memory is bounded - the limiter must not become the vulnerability
// ===========================================================================

describe('rateLimit: bounded memory', () => {
  it('expired entries do not accumulate', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ limit: 5, windowMs: 1000, maxKeys: 4, now: clock.now })
    for (let i = 0; i < 4; i += 1) limiter.check(`client-${i}`)
    assert.equal(limiter.size(), 4)

    clock.advance(2000) // everything expires
    limiter.check('client-new')
    assert.ok(limiter.size() <= 4, `swept to ${limiter.size()}`)
  })

  it('NEVER exceeds maxKeys, however many distinct clients arrive', () => {
    const limiter = createRateLimiter({ limit: 5, windowMs: 60_000, maxKeys: 10, now: fakeClock().now })
    for (let i = 0; i < 5000; i += 1) limiter.check(`addr-${i}`)
    assert.ok(limiter.size() <= 10, `map grew to ${limiter.size()} with a cap of 10`)
  })

  it('an address flood cannot evict a client into being refused', () => {
    // Eviction is permissive by design: the worst it does to the evicted key
    // is give it a fresh window. It must never produce a false refusal.
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, maxKeys: 5, now: fakeClock().now })
    for (let i = 0; i < 1000; i += 1) limiter.check(`flood-${i}`)
    assert.equal(limiter.check('honest-citizen').allowed, true)
  })

  it('reset() forgets everything', () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, now: fakeClock().now })
    limiter.check('a')
    assert.equal(limiter.check('a').allowed, false)
    limiter.reset()
    assert.equal(limiter.size(), 0)
    assert.equal(limiter.check('a').allowed, true)
  })
})

// ===========================================================================
// 3. construction refuses nonsense rather than coercing it
// ===========================================================================

describe('rateLimit: configuration is validated, never coerced', () => {
  it('rejects a limit that is not a positive whole number', () => {
    for (const limit of [0, -1, 1.5, '5', null, undefined, NaN, Infinity]) {
      assert.throws(
        () => createRateLimiter({ limit, windowMs: 1000 }),
        /limit must be a positive whole number/,
        `limit ${JSON.stringify(limit)}`,
      )
    }
  })

  it('rejects a window that is not a positive number', () => {
    for (const windowMs of [0, -1, '1000', null, undefined, NaN, Infinity]) {
      assert.throws(
        () => createRateLimiter({ limit: 1, windowMs }),
        /windowMs must be a positive number/,
        `windowMs ${JSON.stringify(windowMs)}`,
      )
    }
  })

  it('rejects a maxKeys that is not a positive whole number', () => {
    for (const maxKeys of [0, -1, 2.5, '10', null, NaN]) {
      assert.throws(
        () => createRateLimiter({ limit: 1, windowMs: 1000, maxKeys }),
        /maxKeys must be a positive whole number/,
        `maxKeys ${JSON.stringify(maxKeys)}`,
      )
    }
  })
})

// ===========================================================================
// 4. the key comes from the socket, NEVER from a header
// ===========================================================================

describe('rateLimit: the client key cannot be forged', () => {
  it('uses req.ip', () => {
    assert.equal(clientKey({ ip: '203.0.113.7' }), '203.0.113.7')
  })

  it('falls back to the socket address, then to a shared bucket', () => {
    assert.equal(clientKey({ socket: { remoteAddress: '198.51.100.3' } }), '198.51.100.3')
    assert.equal(clientKey({}), 'unknown')
    assert.equal(clientKey(undefined), 'unknown')
    assert.equal(clientKey({ ip: '' }), 'unknown', 'an empty address must not become its own bucket')
  })

  it('IGNORES X-Forwarded-For and every other header', () => {
    // The attack this prevents: vary one header, reset your own counter.
    const forged = {
      ip: '203.0.113.7',
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'x-real-ip': '5.6.7.8',
        forwarded: 'for=9.10.11.12',
      },
    }
    assert.equal(clientKey(forged), '203.0.113.7', 'a header must never choose the bucket')
  })

  it('a varying X-Forwarded-For does not refill the budget', () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, now: fakeClock().now })
    const attempt = (xff) => limiter.check(clientKey({ ip: '203.0.113.7', headers: { 'x-forwarded-for': xff } }))
    attempt('1.1.1.1')
    attempt('2.2.2.2')
    assert.equal(attempt('3.3.3.3').allowed, false, 'still the same bucket')
  })
})

// ===========================================================================
// 5. over HTTP, against a real express app
// ===========================================================================

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1')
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

/** An app shaped like index.js: headers, then a limiter, then a route. */
function makeApp({ limit = 2, windowMs = 60_000, clock = fakeClock() } = {}) {
  const app = express()
  app.use(express.json())
  app.use(securityHeaders)
  // Mounted after the health route, exactly as index.js does.
  app.get('/api/health', (req, res) => res.json({ ok: true }))
  app.use('/api', rateLimit(createRateLimiter({ limit, windowMs, now: clock.now })))
  app.post('/api/auth/login', (req, res) => res.status(401).json({ error: 'Invalid credentials' }))
  app.get('/api/thing', (req, res) => res.json({ data: 'ok' }))
  return app
}

describe('rateLimit: over HTTP', () => {
  it('refuses with 429, a Retry-After header and the stable code', async () => {
    await withServer(makeApp({ limit: 2 }), async (base) => {
      const hit = () => fetch(`${base}/api/thing`)
      assert.equal((await hit()).status, 200)
      assert.equal((await hit()).status, 200)

      const refused = await hit()
      assert.equal(refused.status, 429)
      const retryAfter = Number(refused.headers.get('retry-after'))
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `Retry-After was ${retryAfter}`)

      const body = await refused.json()
      assert.equal(body.code, RATE_LIMITED_CODE)
    })
  })

  it('THE 429 BODY IS NO ORACLE: identical for a known and an unknown account', async () => {
    await withServer(makeApp({ limit: 1 }), async (base) => {
      const post = (email) =>
        fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: 'whatever' }),
        })

      await post('admin@samadhan.gov.in') // burn the single allowance
      const knownAccount = await post('admin@samadhan.gov.in')
      const unknownAccount = await post('nobody-at-all@example.invalid')

      assert.equal(knownAccount.status, 429)
      assert.equal(unknownAccount.status, 429)
      assert.deepEqual(
        await knownAccount.json(),
        await unknownAccount.json(),
        'a throttled login must not reveal whether the account exists',
      )
    })
  })

  it('the refusal body carries no e-mail, address or attempt count', async () => {
    await withServer(makeApp({ limit: 1 }), async (base) => {
      await fetch(`${base}/api/thing`)
      const raw = await (await fetch(`${base}/api/thing`)).text()
      for (const leak of ['@', '127.0.0.1', 'attempt', 'remaining', 'count']) {
        assert.ok(!raw.includes(leak), `the body leaked "${leak}": ${raw}`)
      }
    })
  })

  it('HEALTH IS EXEMPT: a monitor cannot exhaust the budget that guards logins', async () => {
    await withServer(makeApp({ limit: 2 }), async (base) => {
      for (let i = 0; i < 20; i += 1) {
        assert.equal((await fetch(`${base}/api/health`)).status, 200, `health probe ${i}`)
      }
      // The budget is untouched by those twenty probes.
      assert.equal((await fetch(`${base}/api/thing`)).status, 200)
      assert.equal((await fetch(`${base}/api/thing`)).status, 200)
      assert.equal((await fetch(`${base}/api/thing`)).status, 429)
    })
  })

  it('a rolled-over window admits the client again', async () => {
    const clock = fakeClock()
    await withServer(makeApp({ limit: 1, windowMs: 1000, clock }), async (base) => {
      assert.equal((await fetch(`${base}/api/thing`)).status, 200)
      assert.equal((await fetch(`${base}/api/thing`)).status, 429)
      clock.advance(1000)
      assert.equal((await fetch(`${base}/api/thing`)).status, 200)
    })
  })

  it('an allowed request is not altered by the limiter', async () => {
    await withServer(makeApp({ limit: 5 }), async (base) => {
      const response = await fetch(`${base}/api/thing`)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { data: 'ok' })
      assert.equal(response.headers.get('retry-after'), null)
    })
  })
})

// ===========================================================================
// 6. security headers
// ===========================================================================

describe('securityHeaders', () => {
  it('sets all three on an ordinary response', async () => {
    await withServer(makeApp(), async (base) => {
      const r = await fetch(`${base}/api/thing`)
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(r.headers.get('x-frame-options'), 'DENY')
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
    })
  })

  it('sets them on health, and on a 429, and on a 404', async () => {
    await withServer(makeApp({ limit: 1 }), async (base) => {
      const health = await fetch(`${base}/api/health`)
      await fetch(`${base}/api/thing`)
      const throttled = await fetch(`${base}/api/thing`)
      const missing = await fetch(`${base}/api/nothing-here`)

      assert.equal(throttled.status, 429)
      for (const [label, response] of [['health', health], ['429', throttled], ['404', missing]]) {
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff', label)
        assert.equal(response.headers.get('x-frame-options'), 'DENY', label)
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer', label)
      }
    })
  })

  it('calls next() so it never terminates a request', () => {
    let called = false
    const res = { setHeader() {} }
    securityHeaders({}, res, () => { called = true })
    assert.equal(called, true)
  })

  it('sets no Content-Security-Policy or HSTS, deliberately', async () => {
    // Documented in the module header: a CSP governs a document and this
    // origin serves JSON; HSTS belongs to whatever terminates TLS.
    await withServer(makeApp(), async (base) => {
      const r = await fetch(`${base}/api/thing`)
      assert.equal(r.headers.get('content-security-policy'), null)
      assert.equal(r.headers.get('strict-transport-security'), null)
    })
  })
})
