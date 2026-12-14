import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Phase 3F Step 1 — scheduler safety.
//
// TWO INDEPENDENT CONCERNS, both about the SLA monitor.
//
// 1. SLA_SWEEP_MS VALIDATION. `Number('banana')` is NaN and Node does not
//    reject it: setInterval coerces NaN - and any negative number - to a 1 ms
//    delay. A typo in one environment variable would turn the 60-second sweep
//    into a loop that monopolises the event loop and hammers the database.
//    config.js is read once per process, so each value is checked in its own
//    child process, following the pattern in langfuseTimeoutConfig.test.js.
//
// 2. RE-ENTRANCY. runEscalationSweep() is fully synchronous, so the timer in
//    index.js and the admin route cannot currently interleave. The guard
//    exists so that remains true if the sweep ever becomes async. Proving a
//    guard works when overlap is structurally impossible needs real
//    re-entrancy, which is obtained here WITHOUT touching production code: the
//    injected lookups object exposes `ready` as a getter, and assessGrievance
//    reads it inside the loop, so the getter can call the sweep again.
//
// index.js is never imported and no timer is ever started. Temporary database
// only, guarded below.
// ---------------------------------------------------------------------------

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ===========================================================================
// 1. SLA_SWEEP_MS validation — one child process per value
// ===========================================================================

function loadConfigWith(value) {
  const script = `
    const { config } = await import('./src/config.js')
    process.stdout.write(JSON.stringify({ slaSweepMs: config.slaSweepMs }))
  `
  const env = { ...process.env, DATASET_AUTOLOAD: 'false' }
  delete env.SLA_SWEEP_MS
  if (value !== undefined) env.SLA_SWEEP_MS = value

  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: SERVER_ROOT,
    env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, `config.js exited ${result.status}: ${result.stderr}`)
  return { ...JSON.parse(result.stdout), stderr: String(result.stderr ?? '') }
}

describe('3F-1: SLA_SWEEP_MS validation', () => {
  it('unset falls back to the 60000 ms default, silently', () => {
    const { slaSweepMs, stderr } = loadConfigWith(undefined)
    assert.equal(slaSweepMs, 60_000)
    assert.ok(!stderr.includes('SLA_SWEEP_MS'), 'an absent value is normal, not a misconfiguration')
  })

  it('an empty or whitespace value falls back silently', () => {
    for (const value of ['', '   ']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, 60_000, JSON.stringify(value))
      assert.ok(!stderr.includes('SLA_SWEEP_MS'))
    }
  })

  it('a valid in-range value is preserved exactly', () => {
    // '1' is deliberately NOT here: it is positive and finite, but a 1 ms
    // sweep is the hot loop this validation exists to prevent, so it is
    // clamped by the bounds test below rather than preserved.
    for (const value of ['1000', '30000', '120000', '2147483647']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, Number(value), value)
      assert.ok(!stderr.includes('SLA_SWEEP_MS'), 'an in-range value must not warn')
    }
  })

  it('an unusable value falls back to the default AND warns', () => {
    // These are the values that Node would otherwise coerce to a 1 ms delay.
    for (const value of ['banana', 'NaN', '0', '-1', '-60000', 'Infinity', '1e999']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, 60_000, `${value} must not be honoured`)
      assert.ok(stderr.includes('SLA_SWEEP_MS'), `${value} must warn`)
      assert.ok(stderr.includes('positive number of milliseconds'), value)
    }
  })

  it('the warning names the variable but never prints its value', () => {
    const { stderr } = loadConfigWith('super-secret-looking-value')
    assert.ok(stderr.includes('SLA_SWEEP_MS'))
    assert.ok(!stderr.includes('super-secret-looking-value'), 'the value must never be echoed')
  })

  // -------------------------------------------------------------------------
  // M-1: a value can be finite and positive and STILL produce a 1 ms timer.
  // setInterval overflows a 32-bit signed integer above 2^31-1 and rounds any
  // fraction below 1 up to 1, so the accepted range has to be clamped at both
  // ends, not merely checked for positivity.
  // -------------------------------------------------------------------------
  const MIN_MS = 1_000
  const MAX_MS = 2_147_483_647

  it('values below the 1000 ms floor are raised to it, with a warning', () => {
    for (const value of ['0.5', '1', '999']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, MIN_MS, `${value} must be raised to the floor`)
      assert.ok(stderr.includes('SLA_SWEEP_MS'), `${value} must warn`)
      assert.ok(stderr.includes('minimum sweep interval'), value)
    }
  })

  it('values above the 2147483647 ms ceiling are lowered to it, with a warning', () => {
    for (const value of ['2147483648', '3000000000', '1e10']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, MAX_MS, `${value} must be lowered to the ceiling`)
      assert.ok(stderr.includes('SLA_SWEEP_MS'), `${value} must warn`)
      assert.ok(stderr.includes('maximum a timer can honour'), value)
    }
  })

  it('the exact boundaries are honoured, not clamped', () => {
    for (const value of ['1000', '2147483647']) {
      const { slaSweepMs, stderr } = loadConfigWith(value)
      assert.equal(slaSweepMs, Number(value), `${value} is in range`)
      assert.ok(!stderr.includes('SLA_SWEEP_MS'), `${value} is valid and must not warn`)
    }
  })

  // -------------------------------------------------------------------------
  // L-1: the two CLAMP warnings must not echo the configured value.
  //
  // readSweepIntervalMs documents "Only the NAME of the variable is printed,
  // never its value". The privacy test above cannot prove that for the clamp
  // branches: it feeds a non-numeric value, which readPositiveMs rejects
  // before either clamp can run. So that guarantee was unguarded on exactly
  // the two branches this step added.
  //
  // The inputs below are chosen to be DISTINCTIVE - neither occurs inside any
  // number the messages legitimately print (1000, 2147483647, 60000) - so an
  // absence assertion cannot pass by accident of substring overlap. That
  // property is asserted rather than assumed, and each test carries a
  // positive control proving the absence check can actually detect a leak.
  // -------------------------------------------------------------------------

  /** Numbers the warnings legitimately contain; a probe value must avoid them. */
  const MESSAGE_NUMBERS = [String(MIN_MS), String(MAX_MS), '60000']

  function assertDistinctive(value) {
    for (const number of MESSAGE_NUMBERS) {
      assert.ok(
        !number.includes(value),
        `${value} appears inside ${number}, so an absence assertion would be meaningless`,
      )
    }
  }

  it('the MINIMUM clamp warning never echoes the configured value', () => {
    const value = '0.25'
    assertDistinctive(value)

    const { slaSweepMs, stderr } = loadConfigWith(value)

    // The clamp branch must genuinely have executed, otherwise the absence
    // assertion below would be testing a warning that was never produced.
    assert.equal(slaSweepMs, MIN_MS, 'the minimum clamp must have been applied')
    assert.ok(stderr.includes('minimum sweep interval'), 'the minimum branch must have run')
    assert.ok(stderr.includes('SLA_SWEEP_MS'), 'the warning must name the variable')

    assert.ok(!stderr.includes(value), 'the raw value must never be echoed')

    // Positive control: the identical predicate DOES fire on a string that
    // contains the value, so the assertion above is capable of failing.
    assert.ok(`${stderr} ${value}`.includes(value), 'the leak detector must have teeth')
  })

  it('the MAXIMUM clamp warning never echoes the configured value', () => {
    const value = '1234567890123'
    assertDistinctive(value)

    const { slaSweepMs, stderr } = loadConfigWith(value)

    assert.equal(slaSweepMs, MAX_MS, 'the maximum clamp must have been applied')
    assert.ok(stderr.includes('maximum a timer can honour'), 'the maximum branch must have run')
    assert.ok(stderr.includes('SLA_SWEEP_MS'), 'the warning must name the variable')

    assert.ok(!stderr.includes(value), 'the raw value must never be echoed')
    assert.ok(`${stderr} ${value}`.includes(value), 'the leak detector must have teeth')
  })

  it('an in-range FRACTIONAL value is honoured exactly by Node', () => {
    // 1000.5 is above the floor, so it is neither clamped nor warned about.
    // Asserted end to end because a fraction is the one in-range shape where
    // a silent coercion would be plausible.
    const { slaSweepMs, stderr } = loadConfigWith('1000.5')
    assert.equal(slaSweepMs, 1000.5)
    assert.ok(!stderr.includes('SLA_SWEEP_MS'), 'an in-range value must not warn')

    const timer = setInterval(() => {}, slaSweepMs)
    const effective = timer._idleTimeout
    clearInterval(timer)
    assert.equal(effective, 1000.5, 'Node must honour the fractional delay unchanged')
    assert.notEqual(effective, 1, 'and it must not become a 1 ms hot loop')
  })

  it('EVERY value in the M-1 table yields a delay setInterval truly honours', () => {
    // The decisive test. It does not merely check the number config returns;
    // it builds a real timer from that number and asserts Node did not coerce
    // it. An assertion like `>= 1` would pass on a 1 ms hot loop, which is
    // precisely the bug, so the effective delay is compared instead.
    const table = [
      ['0.5', MIN_MS],
      ['1', MIN_MS],
      ['999', MIN_MS],
      ['1000', 1_000],
      ['60000', 60_000],
      ['2147483647', MAX_MS],
      ['2147483648', MAX_MS],
      ['3000000000', MAX_MS],
      ['1e10', MAX_MS],
      [undefined, 60_000],
      ['', 60_000],
      ['banana', 60_000],
      ['-5', 60_000],
      ['0', 60_000],
    ]

    for (const [input, expected] of table) {
      const { slaSweepMs } = loadConfigWith(input)
      assert.equal(slaSweepMs, expected, `SLA_SWEEP_MS=${input}`)
      assert.ok(slaSweepMs >= MIN_MS, `${input} must never fall below ${MIN_MS} ms`)
      assert.ok(slaSweepMs <= MAX_MS, `${input} must never exceed ${MAX_MS} ms`)

      const timer = setInterval(() => {}, slaSweepMs)
      const effective = timer._idleTimeout
      clearInterval(timer)
      assert.equal(effective, slaSweepMs, `Node silently changed the delay for ${input}`)
      assert.notEqual(effective, 1, `${input} produced a 1 ms hot loop`)
    }
  })

  it('CONTROL: Node really does coerce these to 1 ms, which is why this matters', () => {
    // Pins the premise. If Node ever started rejecting these, the clamping
    // would still be correct but this reasoning would need revisiting.
    // Includes the overflow and fractional cases that readPositiveMs alone
    // accepts - the gap this follow-up closes.
    for (const bad of [Number('banana'), -5, 0.5, 2_147_483_648, 1e10]) {
      const timer = setInterval(() => {}, bad)
      assert.equal(timer._idleTimeout, 1, `${bad} is coerced to 1 ms`)
      clearInterval(timer)
    }
  })
})

// ===========================================================================
// 2. Re-entrancy guard — against a real temporary database
// ===========================================================================

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-sweepguard-'))
const TEMP_DB = path.join(TEMP_ROOT, 'sweep-guard.db')

process.env.DATABASE_PATH = TEMP_DB
process.env.DATASET_AUTOLOAD = 'false'
delete process.env.LANGFUSE_SECRET_KEY
delete process.env.LLM_API_KEY

const { config } = await import('../src/config.js')
if (config.dbPath !== TEMP_DB || !config.dbPath.startsWith(TEMP_ROOT)) {
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
  throw new Error(`ABORT: config.dbPath (${config.dbPath}) is not inside the temp directory.`)
}

const { db, closeDatabase } = await import('../src/db.js')
const { createGrievance, getAuditRecords } = await import('../src/repository.js')
const { runEscalationSweep } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')

after(() => {
  resetLookups()
  closeDatabase()
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
})

const cat = (id, name, sub) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
})

const REAL_LOOKUPS = buildLookupsFromRows({
  categories: [
    cat('C001', 'Pothole', 'Road Surface'),
    cat('C002', 'Tanker', 'Drinking Water'),
    cat('C003', 'Garbage', 'Waste Collection'),
  ],
  departments: [{ department_id: 'D001', department_name: 'Public Works' }],
})

const CREATED_AT = '2026-01-01T00:00:00.000Z'
const hoursAfter = (h) => new Date(CREATED_AT).getTime() + h * 3_600_000

db.prepare(
  `INSERT INTO users (id,name,email,password_hash,role,created_at,updated_at)
   VALUES ('ug','U','ug@example.invalid','x','citizen',?,?)`,
).run(CREATED_AT, CREATED_AT)

let counter = 0
function makeGrievance() {
  const id = `GRV-GUARD-${String(++counter).padStart(4, '0')}`
  createGrievance({
    id,
    userId: 'ug',
    title: 'Pothole on the road surface',
    description: 'A deep pothole has formed in the road surface near the junction.',
    citizen: 'Test Citizen',
    email: null,
    phone: null,
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    slaHours: 48,
    dueAt: new Date(hoursAfter(48)).toISOString(),
    sentiment: 'neutral',
    aiSummary: 'summary',
    aiConfidence: 90,
    assignedAgent: 'Triage Agent',
    assignedTo: 'Unassigned',
    tags: [],
    timeline: [],
  })
  return id
}

const countFor = (id) => ({
  timeline: db
    .prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE grievance_id=? AND actor='Escalation Agent'")
    .get(id).n,
  notifications: db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE grievance_id=?').get(id).n,
  audit: getAuditRecords(id).length,
  status: db.prepare('SELECT status FROM grievances WHERE id=?').get(id).status,
})

describe('3F-1: the sweep still behaves exactly as before', () => {
  it('a normal sweep escalates and is idempotent on repeat', () => {
    setLookups(REAL_LOOKUPS)
    try {
      const id = makeGrievance()
      const first = runEscalationSweep(hoursAfter(50))
      assert.ok(first.includes(id), 'the guard must not block an ordinary sweep')

      const before = countFor(id)
      const second = runEscalationSweep(hoursAfter(50))
      assert.ok(!second.includes(id), 'the level is still recorded at most once')
      assert.deepEqual(countFor(id), before, 'a repeat sweep writes nothing new')
      assert.equal(before.status, 'open', 'D3: the original status is preserved')
    } finally {
      resetLookups()
    }
  })

  it('consecutive sweeps are unaffected by the guard', () => {
    setLookups(REAL_LOOKUPS)
    try {
      // The guard must release between calls, not latch on. Deliberately
      // timing-independent: a SECOND grievance is created between the two
      // sweeps, so the later sweep has genuine work regardless of how the
      // escalation clock derives its levels. Sweeping twice over the same
      // case would prove nothing, because the timeline marker correctly
      // suppresses the repeat.
      const first = makeGrievance()
      const firstResult = runEscalationSweep(hoursAfter(50))
      assert.ok(firstResult.includes(first), 'the first sweep escalates the first case')

      const second = makeGrievance()
      const secondResult = runEscalationSweep(hoursAfter(50))
      assert.ok(
        secondResult.includes(second),
        'the second sweep still works - the guard was released, not latched on',
      )
    } finally {
      resetLookups()
    }
  })

  it('an idle sweep returns an empty array', () => {
    setLookups(REAL_LOOKUPS)
    try {
      assert.deepEqual(runEscalationSweep(hoursAfter(1)), [])
    } finally {
      resetLookups()
    }
  })
})

describe('3F-1: re-entrancy guard', () => {
  it('a sweep entered DURING a sweep declines and escalates nothing', () => {
    const id = makeGrievance()
    let reentryResult = 'not-called'
    let reentries = 0

    // Real re-entrancy, with no production code changed: assessGrievance
    // reads `lookups.ready` inside the loop, so this getter runs mid-sweep.
    const reentrantLookups = {
      get ready() {
        if (reentries === 0) {
          reentries += 1
          reentryResult = runEscalationSweep(hoursAfter(50))
        }
        return true
      },
      getPolicyFlags: (categoryId) => REAL_LOOKUPS.getPolicyFlags(categoryId),
      getCategory: (categoryId) => REAL_LOOKUPS.getCategory(categoryId),
      getAllCategories: () => REAL_LOOKUPS.getAllCategories(),
      getSubcategories: (name) => REAL_LOOKUPS.getSubcategories(name),
      getDepartment: (departmentId) => REAL_LOOKUPS.getDepartment?.(departmentId) ?? null,
      counts: REAL_LOOKUPS.counts,
      loadedAt: REAL_LOOKUPS.loadedAt,
    }

    setLookups(reentrantLookups)
    try {
      const outer = runEscalationSweep(hoursAfter(50))

      assert.equal(reentries, 1, 'the re-entrant call must actually have happened')
      assert.notEqual(reentryResult, 'not-called')
      assert.deepEqual(reentryResult, [], 'the overlapping sweep escalated nothing')
      assert.ok(Array.isArray(outer), 'the outer sweep still returns normally')

      // The decisive assertion: whatever the outer sweep did, the inner call
      // added nothing, so no case was escalated twice.
      const counts = countFor(id)
      assert.ok(counts.timeline <= 1, `expected at most one escalation event, got ${counts.timeline}`)
      assert.ok(
        counts.notifications <= 1,
        `expected at most one notification, got ${counts.notifications}`,
      )
    } finally {
      resetLookups()
    }
  })

  it('the guard is released after a sweep that THROWS', () => {
    // A stuck guard would silently disable the SLA monitor for the life of
    // the process - worse than the problem it prevents.
    const exploding = {
      get ready() {
        throw new Error('lookups exploded mid-sweep')
      },
      getPolicyFlags: () => null,
      getCategory: () => null,
    }
    setLookups(exploding)
    try {
      makeGrievance()
      // assessGrievance swallows a bad lookups object rather than throwing,
      // so this may or may not throw; either way the guard must be released.
      try {
        runEscalationSweep(hoursAfter(50))
      } catch {
        // tolerated: the point is the state of the guard afterwards
      }
    } finally {
      resetLookups()
    }

    setLookups(REAL_LOOKUPS)
    try {
      const id = makeGrievance()
      const escalated = runEscalationSweep(hoursAfter(50))
      assert.ok(
        escalated.includes(id),
        'the sweep must still work after an earlier failure - the guard was released',
      )
    } finally {
      resetLookups()
    }
  })

  it('the guard is process-local only, and says so', async () => {
    // Documented limitation: a second application instance sharing this
    // database has no coordination at all. This asserts the guard is module
    // state, not a database lock, so the limitation cannot be forgotten.
    const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'agents', 'pipeline.js'), 'utf8')
    assert.match(source, /let sweepInFlight = false/)
    assert.match(source, /PROCESS-LOCAL/)
    assert.ok(
      !/sweep_locks|FOR UPDATE|advisory/i.test(source),
      'no database-backed lock is implied',
    )
  })

  it('the sweep is still SYNCHRONOUS, which is what makes overlap impossible today', () => {
    // If this ever fails, the guard above stops being belt-and-braces and
    // becomes load-bearing - which is exactly why it was written first.
    const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'agents', 'pipeline.js'), 'utf8')
    const start = source.indexOf('export function runEscalationSweep')
    assert.notEqual(start, -1)
    // Comments are stripped first: the guard's own comment explains what
    // would happen if the sweep became `async`, and matching that word would
    // make this test fail for the wrong reason.
    const body = source
      .slice(start)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/.*$/gm, '')
    assert.ok(!/\basync\b/.test(body), 'runEscalationSweep and its helpers must stay synchronous')
    assert.ok(!/\bawait\b/.test(body), 'no await may appear in the sweep')
    assert.ok(/function runEscalationSweepInner/.test(body), 'the comment stripper kept real code')
    assert.equal(
      typeof runEscalationSweep(hoursAfter(1)),
      'object',
      'it returns an array, not a promise',
    )
    assert.ok(Array.isArray(runEscalationSweep(hoursAfter(1))))
  })
})
