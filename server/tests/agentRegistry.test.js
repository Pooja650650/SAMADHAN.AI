import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { spawnIsolatedNode } from '../testing/childProcess.js'

// ---------------------------------------------------------------------------
// Phase 3F Step 2B — agent registry completeness.
//
// The registry is only worth having if it cannot quietly drift from the code.
// So almost nothing here is asserted against the registry alone: metadata is
// checked against the REAL modules on disk (does the file exist, is that export
// actually a function, is it actually async, does it actually call fetch) and
// against labels SCANNED OUT OF THE PRODUCTION SOURCE. Comparing the registry
// to another value derived from the registry would prove nothing, and the
// existing roster test in agentsRoutes.test.js is exactly that mistake:
// it compares the route output to the constant the route is built from.
//
// NO DATABASE. These tests never set DATABASE_PATH, never import db.js or
// repository.js, never start a server and never read a dataset. The one child
// process spawned imports the registry alone, to prove that doing so is inert.
// ---------------------------------------------------------------------------

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ROOT = path.join(SERVER_ROOT, 'src')

const { AGENT_REGISTRY } = await import('../src/agents/registry.js')

const executable = () => AGENT_REGISTRY.filter((a) => a.status === 'executable')
const planned = () => AGENT_REGISTRY.filter((a) => a.status === 'planned')
const resolve = (relative) => path.join(SERVER_ROOT, relative)

// ---------------------------------------------------------------------------
// Source scanner: the independent side of the completeness check.
//
// It walks every .js file under src/ looking for recordAgentRun( call sites and
// reads the `agent:` property that follows. Two deliberate properties:
//
//   * the definition of recordAgentRun itself is skipped - it is the sink, not
//     a call site;
//   * a label that is NOT a plain string literal is collected separately and
//     fails the test rather than being ignored. A regex cannot resolve
//     `agent: someVariable`, and silently skipping it is how a scanner starts
//     lying. The failure message says what to do about it.
// ---------------------------------------------------------------------------

function listSourceFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function scanAgentRunLabels() {
  const literals = new Map() // label -> ["file:line", ...]
  const dynamic = []
  const files = listSourceFiles(SRC_ROOT)

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    const relative = path.relative(SERVER_ROOT, file).replace(/\\/g, '/')

    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes('recordAgentRun(')) continue
      // The sink, not a call site.
      if (/function\s+recordAgentRun/.test(lines[i])) continue

      let found = false
      for (let j = i; j < Math.min(i + 10, lines.length); j += 1) {
        const literal = lines[j].match(/agent:\s*'([^']+)'/)
        if (literal) {
          const site = `${relative}:${j + 1}`
          literals.set(literal[1], [...(literals.get(literal[1]) ?? []), site])
          found = true
          break
        }
        if (/agent:\s*[A-Za-z_$]/.test(lines[j])) {
          dynamic.push(`${relative}:${j + 1}: ${lines[j].trim()}`)
          found = true
          break
        }
      }
      if (!found) dynamic.push(`${relative}:${i + 1}: no agent property found within 10 lines`)
    }
  }

  return { literals, dynamic, fileCount: files.length }
}

const SCAN = scanAgentRunLabels()

describe('3F-2B: registry integrity', () => {
  it('Test 1 — every id is a non-empty unique string', () => {
    assert.ok(AGENT_REGISTRY.length > 0, 'the registry must not be empty')
    const ids = AGENT_REGISTRY.map((a) => a.id)
    for (const id of ids) {
      assert.equal(typeof id, 'string')
      assert.ok(id.trim().length > 0, 'an id must not be blank')
      assert.equal(id, id.trim(), `${id} must not carry surrounding whitespace`)
    }
    assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.join(', ')}`)

    const names = AGENT_REGISTRY.map((a) => a.name)
    assert.equal(new Set(names).size, names.length, 'two entries must not share a roster name')
  })

  it('Test 2 — every executable entry points at real, correctly described code', async () => {
    assert.ok(executable().length >= 5, 'the executable set must not have collapsed')

    let pathsChecked = 0
    for (const agent of executable()) {
      assert.ok(agent.executionPaths.length > 0, `${agent.id} must declare an execution path`)

      for (const p of agent.executionPaths) {
        const absolute = resolve(p.module)
        assert.ok(fs.existsSync(absolute), `${agent.id}/${p.id}: ${p.module} does not exist`)

        const loaded = await import(`../${p.module.replace(/^src\//, 'src/')}`)
        const fn = loaded[p.entryPoint]
        assert.equal(
          typeof fn,
          'function',
          `${agent.id}/${p.id}: ${p.module} does not export ${p.entryPoint}`,
        )

        // Declared mode must match what the function actually is.
        const actualMode = fn.constructor.name === 'AsyncFunction' ? 'async' : 'sync'
        assert.equal(p.mode, actualMode, `${agent.id}/${p.id}: mode is wrong`)

        // Declared external I/O must match whether the module can call out.
        const source = fs.readFileSync(absolute, 'utf8')
        assert.equal(
          p.externalIo,
          /\bfetch\(/.test(source),
          `${agent.id}/${p.id}: externalIo does not match the module's use of fetch()`,
        )

        pathsChecked += 1
      }

      // Exactly one default path, and the summary fields must describe it.
      const defaults = agent.executionPaths.filter((p) => p.default === true)
      assert.equal(defaults.length, 1, `${agent.id} must have exactly one default path`)
      assert.equal(agent.module, defaults[0].module, `${agent.id}: module must match the default`)
      assert.equal(agent.entryPoint, defaults[0].entryPoint, `${agent.id}: entryPoint mismatch`)

      const modes = new Set(agent.executionPaths.map((p) => p.mode))
      const expectedMode = modes.size > 1 ? 'mixed' : [...modes][0]
      assert.equal(agent.mode, expectedMode, `${agent.id}: summary mode is wrong`)

      assert.equal(
        agent.externalIo,
        agent.executionPaths.some((p) => p.externalIo === true),
        `${agent.id}: externalIo must be true when ANY path reaches the network`,
      )

      assert.ok(agent.triggers.length > 0, `${agent.id} must record where it is triggered`)
      assert.ok(agent.invokedFrom.length > 0, `${agent.id} must record its call sites`)
    }

    assert.ok(pathsChecked >= 6, `expected to verify at least 6 paths, checked ${pathsChecked}`)
  })

  it('Test 3 — planned entries are inert in every field', () => {
    const entries = planned()
    assert.ok(entries.length > 0, 'the planned set must not be empty while Insights is unbuilt')

    for (const agent of entries) {
      assert.equal(agent.module, null, `${agent.id}: planned entries have no module`)
      assert.equal(agent.entryPoint, null, `${agent.id}: planned entries have no entry point`)
      assert.equal(agent.mode, null, `${agent.id}: planned entries have no execution mode`)
      assert.equal(agent.externalIo, null, `${agent.id}: planned entries have no I/O profile`)
      assert.deepEqual(agent.executionPaths, [], `${agent.id}: planned entries have no paths`)
      assert.equal(agent.triggers.length, 0, `${agent.id}: planned entries have no triggers`)
    }

    // The specific one this step exists to tell the truth about.
    const insights = AGENT_REGISTRY.find((a) => a.id === 'insights')
    assert.ok(insights, 'insights must still be listed, as planned rather than silently dropped')
    assert.equal(insights.status, 'planned')
    assert.ok(
      !fs.existsSync(path.join(SRC_ROOT, 'agents', 'insights.js')),
      'insights is marked planned, so no implementation may exist',
    )
  })

  it('Test 4 — every agent_runs label in the source has exactly one registry entry', () => {
    // Guard the scanner itself: if it stops finding anything, the test below
    // would pass vacuously.
    assert.ok(SCAN.fileCount > 20, `scanned only ${SCAN.fileCount} source files`)
    assert.ok(SCAN.literals.size > 0, 'the scanner found no agent_runs labels at all')

    assert.deepEqual(
      SCAN.dynamic,
      [],
      'a recordAgentRun call uses a non-literal agent label. A regex cannot resolve it, so ' +
        'add an explicit registry entry and extend this test rather than letting it pass.',
    )

    for (const [label, sites] of SCAN.literals) {
      const matches = AGENT_REGISTRY.filter((a) => a.name === label)
      assert.equal(
        matches.length,
        1,
        `the source records agent runs as '${label}' at ${sites.join(', ')} but the registry ` +
          `has ${matches.length} entries with that name`,
      )
      assert.equal(matches[0].status, 'executable', `'${label}' really runs, so it is executable`)
    }
  })

  it('Test 4b — Policy Gate specifically is registered, with its real entry point', () => {
    // The review found the roster advertised a non-existent Insights Agent while
    // omitting the Policy Gate, which genuinely executes. This pins the fix.
    assert.ok(SCAN.literals.has('Policy Gate'), 'the source must still record a Policy Gate run')

    const gate = AGENT_REGISTRY.find((a) => a.name === 'Policy Gate')
    assert.ok(gate, 'Policy Gate must be registered')
    assert.equal(gate.id, 'policy-gate')
    assert.equal(gate.status, 'executable')
    assert.equal(gate.module, 'src/policy/gate.js', 'it lives in policy/, not in an agent module')
    assert.equal(gate.entryPoint, 'evaluatePolicy')
    assert.equal(gate.deterministic, true, 'the gate is deterministic and must say so')
    assert.equal(gate.externalIo, false)

    const source = fs.readFileSync(resolve(gate.module), 'utf8')
    assert.ok(!/Math\.random|Date\.now|fetch\(/.test(source), 'determinism claim must hold')
  })

  it('Test 5 — executable names match the source labels exactly, byte for byte', () => {
    const labels = [...SCAN.literals.keys()]
    for (const agent of executable()) {
      assert.ok(
        labels.includes(agent.name),
        `${agent.id} claims the label '${agent.name}', which no recordAgentRun call writes`,
      )
      // No normalising, no case folding: agentRunCounts() groups by raw text.
      const exact = labels.filter((l) => l === agent.name)
      assert.equal(exact.length, 1, `'${agent.name}' must match one label exactly`)
      assert.equal(agent.name, agent.name.trim(), 'a label must not carry padding')
    }
  })

  it('Test 6 — triage is ONE logical agent with two execution paths', () => {
    const triageEntries = AGENT_REGISTRY.filter((a) => a.name === 'Triage Agent')
    assert.equal(triageEntries.length, 1, 'rule and LLM triage must share one roster identity')

    const triage = triageEntries[0]
    assert.equal(triage.id, 'triage')
    assert.ok(
      !AGENT_REGISTRY.some((a) => a.id === 'triage-llm'),
      'a separate triage-llm identity must not exist',
    )

    const ids = triage.executionPaths.map((p) => p.id).sort()
    assert.deepEqual(ids, ['llm', 'rules'], 'both execution paths must be described')

    const rules = triage.executionPaths.find((p) => p.id === 'rules')
    assert.equal(rules.mode, 'sync')
    assert.equal(rules.externalIo, false)
    assert.equal(rules.default, true, 'the rule engine is the fallback and the default')
    assert.equal(rules.conditional, null)

    const llm = triage.executionPaths.find((p) => p.id === 'llm')
    assert.equal(llm.mode, 'async')
    assert.equal(llm.externalIo, true)
    assert.equal(llm.default, false)
    assert.match(llm.conditional, /isLlmEnabled\(\)/, 'the condition must name the real predicate')

    // The description must mirror reality: llm.js owns the decision.
    assert.ok(fs.existsSync(resolve(llm.module)), 'the LLM path module must exist')
    const llmSource = fs.readFileSync(resolve(llm.module), 'utf8')
    assert.ok(
      /export function isLlmEnabled/.test(llmSource),
      'isLlmEnabled must still live in the module the registry points at',
    )
  })

  it('Test 7 — the escalation actor string is unchanged', async () => {
    const { AGENT_NAMES } = await import('../src/constants.js')
    assert.equal(
      AGENT_NAMES.escalation,
      'Escalation Agent',
      'escalationClock.js and repository.js filter timeline events by this exact string; ' +
        'changing it would break per-level escalation idempotency for stored rows',
    )

    // The registry describes it and must agree, but constants.js remains the source.
    const escalation = AGENT_REGISTRY.find((a) => a.id === 'escalation')
    assert.equal(escalation.name, AGENT_NAMES.escalation)

    const clock = fs.readFileSync(path.join(SRC_ROOT, 'policy', 'escalationClock.js'), 'utf8')
    assert.ok(
      /ESCALATION_ACTOR\s*=\s*AGENT_NAMES\.escalation/.test(clock),
      'the clock must still take the actor from constants.js, not from the registry',
    )
    const repo = fs.readFileSync(path.join(SRC_ROOT, 'repository.js'), 'utf8')
    assert.ok(
      /actor === AGENT_NAMES\.escalation/.test(repo),
      'repository.js must still filter on the constant',
    )
  })

  it('Test 8 — no phantom agents: executable implies a real implementation', async () => {
    for (const agent of executable()) {
      assert.ok(agent.module, `${agent.id} is executable, so it must name a module`)
      assert.ok(fs.existsSync(resolve(agent.module)), `${agent.id}: ${agent.module} is missing`)
      const loaded = await import(`../${agent.module}`)
      assert.equal(
        typeof loaded[agent.entryPoint],
        'function',
        `${agent.id}: ${agent.entryPoint} is not an exported function`,
      )
    }

    // And the converse: nothing claims to run without appearing in the source.
    for (const agent of AGENT_REGISTRY) {
      if (agent.status === 'executable') continue
      assert.ok(
        !SCAN.literals.has(agent.name),
        `${agent.id} is not executable, yet '${agent.name}' is recorded as an agent run`,
      )
    }
  })

  it('Test 9 — the registry is deeply frozen and holds no functions', () => {
    assert.ok(Object.isFrozen(AGENT_REGISTRY), 'the array must be frozen')
    assert.throws(() => {
      AGENT_REGISTRY.push({ id: 'x' })
    }, 'a frozen array must reject push')

    const seen = []
    const walk = (value, trail) => {
      assert.notEqual(typeof value, 'function', `${trail} holds a function reference`)
      if (value === null || typeof value !== 'object') return
      assert.ok(Object.isFrozen(value), `${trail} is not frozen`)
      seen.push(trail)
      for (const [key, child] of Object.entries(value)) walk(child, `${trail}.${key}`)
    }

    AGENT_REGISTRY.forEach((agent, i) => walk(agent, `[${i}]`))
    assert.ok(seen.length >= 12, `expected to walk many nodes, walked ${seen.length}`)

    // Mutation must not take effect (frozen objects fail silently in sloppy mode,
    // so assert the value rather than the throw).
    const triage = AGENT_REGISTRY.find((a) => a.id === 'triage')
    try {
      triage.status = 'planned'
    } catch {
      // strict mode throws; either way the value must be unchanged
    }
    assert.equal(triage.status, 'executable', 'entry fields must be immutable')
  })

  it('Test 10 — the registry imports nothing, and importing it is inert', () => {
    const source = fs.readFileSync(path.join(SRC_ROOT, 'agents', 'registry.js'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

    // The distinction that matters: a module PATH held as data (`module:
    // 'src/llm.js'`) is metadata and is fine. A BINDING to that module is not.
    // So the check is on import syntax, not on the characters of a filename -
    // an earlier draft of this test confused the two and failed on the word
    // "repository.js" appearing in a description.
    assert.ok(!/^\s*import\s/m.test(code), 'the registry must have no import statements')
    assert.ok(!/\bfrom\s*['"]/.test(code), 'no module specifier may be bound')
    assert.ok(!/\bimport\s*\(/.test(code), 'no dynamic import')
    assert.ok(!/\brequire\s*\(/.test(code), 'no require')
    assert.ok(!/\bfetch\(|process\.env/.test(code), 'no network or environment access')

    // Positive control: the forbidden names DO appear as inert data, so the
    // syntax checks above are what is protecting us, not their absence.
    assert.ok(code.includes('src/llm.js'), 'the LLM path is still described as data')

    // Empirical control: import it alone, in a clean process, with DATABASE_PATH
    // pointed at a path that does not exist. If anything pulled in db.js, the
    // import would create or open a database; nothing must appear.
    //
    // The probe lives under the OS temp directory, never in the repository, so
    // a regression leaves nothing behind in the working tree.
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-registryprobe-'))
    const probeDb = path.join(probeRoot, 'registry-probe-must-not-exist.db')

    try {
      assert.ok(!fs.existsSync(probeDb), 'the probe path must start clean')

      const result = spawnIsolatedNode({
        script:
          "const m = await import('./src/agents/registry.js');" +
          'process.stdout.write(String(m.AGENT_REGISTRY.length))',
        databasePath: probeDb,
      })

      assert.equal(result.status, 0, `importing the registry alone failed: ${result.stderr}`)
      assert.equal(Number(result.stdout), AGENT_REGISTRY.length)
      assert.equal(result.stderr.trim(), '', 'a bare import must produce no warnings or output')
      assert.ok(!fs.existsSync(probeDb), 'importing the registry must not create a database')
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true })
    }
  })

  // -------------------------------------------------------------------------
  // M-1 / L-1: determinism metadata must be earned, for EVERY entry.
  //
  // The first version of this suite asserted `deterministic` once, for the
  // Policy Gate, and two entries shipped a false claim behind that gap:
  // routeGrievance and draftResolution both stamp new Date().toISOString() into
  // the event they return, so identical arguments produce different values.
  //
  // So the claim is now checked by RUNNING each pure path twice and comparing,
  // rather than by reading a constant. Execution is deliberately limited:
  //
  //   * a path with externalIo is NEVER executed - triageWithLlm would make a
  //     real HTTP call. Those are held to source evidence instead.
  //   * every executed entry point is a pure function taking plain objects.
  //     None of them import db.js or repository.js (asserted below), so calling
  //     one cannot touch a database, a file or a network socket.
  // -------------------------------------------------------------------------

  /**
   * Plain-object arguments for the pure entry points. Nothing here is a
   * database row, a request, or anything with a side effect.
   */
  const GRIEVANCE = Object.freeze({
    id: 'GRV-REG-0001',
    title: 'Pothole on the road surface',
    description: 'A deep pothole has formed in the road surface near the junction.',
    citizen: 'Test Citizen',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 1',
    status: 'open',
    priority: 'medium',
    createdAt: '2026-01-01T00:00:00.000Z',
    dueAt: '2026-01-03T00:00:00.000Z',
    slaHours: 48,
    timeline: [],
  })

  const FIXED_NOW = new Date('2026-01-04T00:00:00.000Z').getTime()

  /** entryPoint -> the arguments to call it with, twice. */
  const CALL_ARGS = Object.freeze({
    triageWithRules: [GRIEVANCE],
    routeGrievance: [GRIEVANCE, {}],
    // Explicit `now`, which is the qualified condition the metadata records.
    buildEscalationEvent: [GRIEVANCE, FIXED_NOW],
    draftResolution: [GRIEVANCE],
    // Explicit `now` again, which is the qualified condition this entry
    // records. The lookups stub stands in for the category master's
    // `escalation_hours`, which the V4 file gives as `12|6` for C001.
    assessOwnership: [
      { categoryId: 'C001', status: 'open', timeline: [], trigger: 'DISPUTE' },
      {
        lookups: {
          getPolicyFlags: (categoryId) => ({ categoryId, escalationHours: '12|6' }),
        },
      },
      { now: FIXED_NOW },
    ],
    // The task-level ladder, with the same explicit `now` and the same
    // lookups stub. The subject is ONE TASK - its own department, its own
    // status and its own overdue deadline - and its own escalation history,
    // which is empty here, so it is still with its duty officer.
    assessTaskOwnership: [
      {
        id: 'TSK-fixture',
        grievanceId: 'GRV-2026-0001',
        departmentId: 'D021',
        status: 'in_progress',
        categoryId: 'C001',
        dueAt: '2026-01-03T00:00:00.000Z',
      },
      [],
      'DEADLINE_MISSED',
      {
        lookups: {
          getPolicyFlags: (categoryId) => ({ categoryId, escalationHours: '12|6' }),
        },
      },
      { now: FIXED_NOW },
    ],
    // Explicit `now` once more, the qualified condition this entry records.
    // A case owed an answer, asked long enough ago for a reminder to be due.
    assessCitizenSilence: [
      {
        status: 'open',
        priority: 'medium',
        satisfied: false,
        cycleStartedAt: '2026-01-01T00:00:00.000Z',
        timeline: [],
      },
      { now: FIXED_NOW },
    ],
    evaluatePolicy: [
      {
        actor: 'AI_SYSTEM',
        requestedAction: 'CLASSIFY',
        categoryId: 'C001',
        policySource: { sensitive: false, identityHiding: false, autoResolutionAllowed: true },
        confidence: 90,
      },
      {},
    ],
  })

  /**
   * Run `fn` with the wall clock pinned to `iso`.
   *
   * WHY A STUBBED CLOCK RATHER THAN TWO CALLS IN A ROW. An earlier version of
   * this helper simply called the function twice and compared. That was
   * timing-dependent and therefore worthless: `new Date().toISOString()` has
   * millisecond resolution, so two immediate calls usually land in the SAME
   * millisecond and look identical, and the test passed or failed depending on
   * where the clock tick fell. Pinning the clock turns "does this output depend
   * on the wall clock" into an exact question with no sleeps and no flakiness.
   */
  const withClock = (iso, fn) => {
    const RealDate = Date
    class PinnedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(iso)
        else super(...args)
      }
      static now() {
        return new RealDate(iso).getTime()
      }
    }
    globalThis.Date = PinnedDate
    try {
      return fn()
    } finally {
      globalThis.Date = RealDate
    }
  }

  const CLOCK_A = '2026-03-01T10:00:00.000Z'
  const CLOCK_B = '2027-09-09T22:22:22.222Z'

  /**
   * True when the entry point reproduces its complete output exactly.
   *
   * Two independent ways to fail: a different result under the SAME clock
   * (randomness or hidden state), or a different result under a DIFFERENT clock
   * (a wall-clock timestamp in the output).
   */
  const repeats = async (modulePath, entryPoint, args) => {
    const loaded = await import(`../${modulePath}`)
    const call = (iso) => withClock(iso, () => JSON.stringify(loaded[entryPoint](...args)))

    const first = call(CLOCK_A)
    const again = call(CLOCK_A)
    const later = call(CLOCK_B)

    return first === again && first === later
  }

  it('M-1 — every entry earns its determinism claim, checked by execution', async () => {
    let executed = 0
    let evidenced = 0

    for (const agent of executable()) {
      for (const p of agent.executionPaths) {
        assert.equal(typeof p.deterministic, 'boolean', `${agent.id}/${p.id}: missing claim`)

        if (p.externalIo === true) {
          // Not executed, on purpose. Source evidence instead: a path that
          // calls out to a model may never be described as reproducible.
          const source = fs.readFileSync(resolve(p.module), 'utf8')
          assert.ok(/\bfetch\(/.test(source), `${agent.id}/${p.id}: expected a network call`)
          assert.equal(
            p.deterministic,
            false,
            `${agent.id}/${p.id}: a remote model is never deterministic`,
          )
          evidenced += 1
          continue
        }

        assert.ok(CALL_ARGS[p.entryPoint], `${agent.id}/${p.id}: no fixture for ${p.entryPoint}`)

        // Executing this must be inert: no database, no repository, no network.
        const source = fs.readFileSync(resolve(p.module), 'utf8')
        assert.ok(
          !/from '[^']*(db|repository)\.js'/.test(source) && !/\bfetch\(/.test(source),
          `${agent.id}/${p.id}: ${p.module} is not safe to execute in a unit test`,
        )

        const stable = await repeats(p.module, p.entryPoint, CALL_ARGS[p.entryPoint])

        if (p.deterministicWhen !== null) {
          // A QUALIFIED claim. The fixture deliberately supplies the stated
          // condition (an explicit `now`), so the call must be stable here -
          // but the path is still recorded as false, because it is not
          // deterministic unconditionally. Both directions of the qualification
          // are proven in the dedicated L-1 test below.
          assert.equal(
            p.deterministic,
            false,
            `${agent.id}/${p.id}: a qualified claim must be recorded as false`,
          )
          assert.equal(
            stable,
            true,
            `${agent.id}/${p.id}: the stated condition did not actually make it stable`,
          )
        } else {
          assert.equal(
            p.deterministic,
            stable,
            stable
              ? `${agent.id}/${p.id} repeats its output exactly, so deterministic must be true`
              : `${agent.id}/${p.id} returns a different value for identical arguments ` +
                  '(typically a wall-clock timestamp), so deterministic must be false',
          )
        }
        executed += 1
      }

      // The agent-level claim is the AND of its paths, and a qualified claim is
      // never allowed to read as an unqualified yes.
      const allStable = agent.executionPaths.every((p) => p.deterministic === true)
      const anyQualified = agent.executionPaths.some((p) => p.deterministicWhen !== null)
      assert.equal(
        agent.deterministic,
        allStable && !anyQualified,
        `${agent.id}: the agent-level claim must summarise its paths`,
      )
      if (agent.deterministic === true) {
        assert.equal(agent.deterministicWhen, null, `${agent.id}: an unqualified yes needs no when`)
      }
    }

    assert.ok(executed >= 5, `expected to execute at least 5 paths, executed ${executed}`)
    assert.ok(evidenced >= 1, `expected at least one evidence-only path, had ${evidenced}`)
  })

  it('M-1 — the specific entries the review found wrong are pinned', async () => {
    for (const id of ['routing', 'resolution']) {
      const agent = AGENT_REGISTRY.find((a) => a.id === id)
      assert.equal(agent.deterministic, false, `${id} stamps wall-clock time into its event`)

      // Proven, not asserted: two identical calls really do differ.
      const stable = await repeats(agent.module, agent.entryPoint, CALL_ARGS[agent.entryPoint])
      assert.equal(stable, false, `${id} was expected to vary between identical calls`)
    }

    const gate = AGENT_REGISTRY.find((a) => a.id === 'policy-gate')
    assert.equal(gate.deterministic, true, 'the gate must remain deterministic')
    assert.equal(
      await repeats(gate.module, gate.entryPoint, CALL_ARGS.evaluatePolicy),
      true,
      'the gate must actually repeat its output',
    )

    const triage = AGENT_REGISTRY.find((a) => a.id === 'triage')
    assert.equal(triage.deterministic, false, 'one model path denies the claim')
    const rules = triage.executionPaths.find((p) => p.id === 'rules')
    assert.equal(rules.deterministic, true, 'the rule engine itself is reproducible')
    assert.equal(
      triage.executionPaths.find((p) => p.id === 'llm').deterministic,
      false,
      'the model path is not',
    )

    const insights = AGENT_REGISTRY.find((a) => a.id === 'insights')
    assert.equal(insights.deterministic, null, 'a planned entry claims nothing')
    assert.equal(insights.deterministicWhen, null)
  })

  it('L-1 — escalation’s explicit-time qualification cannot silently vanish', async () => {
    const agent = AGENT_REGISTRY.find((a) => a.id === 'escalation')
    assert.equal(agent.deterministic, false, 'a qualified yes is recorded as false')
    assert.ok(agent.deterministicWhen, 'the qualification must be present')
    assert.match(agent.deterministicWhen, /now/, 'it must name the `now` argument')

    const { buildEscalationEvent } = await import('../src/agents/escalation.js')

    // The qualification, proven in both directions with a pinned clock so the
    // result cannot depend on how long the test took to run.
    const explicitA = withClock(CLOCK_A, () =>
      JSON.stringify(buildEscalationEvent(GRIEVANCE, FIXED_NOW)),
    )
    const explicitB = withClock(CLOCK_B, () =>
      JSON.stringify(buildEscalationEvent(GRIEVANCE, FIXED_NOW)),
    )
    assert.equal(explicitA, explicitB, 'with an explicit now the clock must be irrelevant')

    const defaultA = withClock(CLOCK_A, () => JSON.stringify(buildEscalationEvent(GRIEVANCE)))
    const defaultB = withClock(CLOCK_B, () => JSON.stringify(buildEscalationEvent(GRIEVANCE)))
    assert.notEqual(defaultA, defaultB, 'on the default parameter it must read the wall clock')

    // And the sweep really does supply it, which is why production is stable.
    const pipeline = fs.readFileSync(path.join(SRC_ROOT, 'agents', 'pipeline.js'), 'utf8')
    assert.match(
      pipeline,
      /buildEscalationEvent\(grievance,\s*now\)/,
      'the sweep must still pass an explicit now',
    )
  })

  it('every invokedFrom citation points at a real file that really uses the agent', () => {
    // Metadata that nobody checks is metadata that rots, which is the precise
    // failure this registry exists to avoid.
    //
    // LIMITATION, STATED RATHER THAN PAPERED OVER: the line NUMBER is checked
    // only for existence and for being real code, not for pointing at the exact
    // call. Insisting on the exact line would make every unrelated edit above it
    // fail this suite. So the enforced guarantee is file-level - the cited file
    // exists and genuinely references the entry point - and the line number is
    // documentation that is verified to be in range and non-blank.
    let citations = 0

    for (const agent of executable()) {
      for (const citation of agent.invokedFrom) {
        const match = citation.match(/^(.+):(\d+)$/)
        assert.ok(match, `${agent.id}: '${citation}' is not in file:line form`)

        const [, relative, lineNumber] = match
        const absolute = resolve(relative)
        assert.ok(fs.existsSync(absolute), `${agent.id}: cited file ${relative} does not exist`)

        const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/)
        const index = Number(lineNumber) - 1
        assert.ok(index >= 0 && index < lines.length, `${agent.id}: ${citation} is out of range`)

        const line = lines[index]
        assert.ok(line.trim().length > 0, `${agent.id}: ${citation} points at a blank line`)
        assert.ok(!/^\s*(\/\/|\*)/.test(line), `${agent.id}: ${citation} points at a comment`)
        assert.ok(line.includes('('), `${agent.id}: ${citation} is not a call site`)

        // The enforced part: this file really does use the entry point, either
        // directly or through a local helper such as classify().
        const source = fs.readFileSync(absolute, 'utf8')
        const usesIt =
          source.includes(agent.entryPoint) ||
          agent.executionPaths.some((p) => source.includes(p.entryPoint))
        assert.ok(
          usesIt,
          `${agent.id}: ${relative} is cited as a caller but never references ${agent.entryPoint}`,
        )

        citations += 1
      }
    }

    assert.ok(citations >= 9, `expected to verify at least 9 citations, checked ${citations}`)
  })

  it('documents what is deliberately NOT registered', async () => {
    const { NOT_REGISTERED_NOTE } = await import('../src/agents/registry.js')
    const ids = AGENT_REGISTRY.map((a) => a.id)

    for (const group of Object.values(NOT_REGISTERED_NOTE)) {
      for (const name of group) {
        assert.ok(!ids.includes(name), `${name} is documented as unregistered but appears as an id`)
        assert.ok(
          !AGENT_REGISTRY.some((a) => a.entryPoint === name),
          `${name} is documented as unregistered but is used as an entry point`,
        )
      }
    }

    // The retired predicate really is retired: no production call site.
    const files = listSourceFiles(SRC_ROOT)
    let calls = 0
    for (const file of files) {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (/^\s*(\*|\/\/)/.test(line)) continue
        if (/export function needsEscalation/.test(line)) continue
        if (/\bneedsEscalation\s*\(/.test(line)) calls += 1
      }
    }
    assert.equal(calls, 0, 'needsEscalation is documented as retired, so it must have no callers')
  })
})
