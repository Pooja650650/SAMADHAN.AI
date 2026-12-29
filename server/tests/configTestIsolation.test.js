import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnIsolatedNode } from '../testing/childProcess.js'

// ---------------------------------------------------------------------------
// H-1 REGRESSION: a developer's local .env must never reach the test suite.
//
// Loading server/.env during `npm test` broke hermeticity twice over:
// process.loadEnvFile re-populated variables a test had deliberately deleted,
// and any test that merely exercised the intake pipeline began exporting REAL
// traces to the live Langfuse project using real credentials. The same hazard
// applied to LLM_API_KEY, which would have turned rule-engine tests into
// billed model calls.
//
// config.js now skips the .env load entirely when NODE_TEST_CONTEXT is set -
// a variable Node itself defines in every `node --test` child process and
// nowhere else.
//
// These tests must keep passing whether or not a .env exists on the machine,
// which is the whole point. They read no credential value and assert only on
// presence and behaviour.
// ---------------------------------------------------------------------------

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENV_PATH = path.join(SERVER_ROOT, '.env')

// Absolute file URLs, so a probe written to a temp directory can still import
// the real modules under review.
const configUrl = pathToFileURL(path.join(SERVER_ROOT, 'src', 'config.js')).href
const langfuseUrl = pathToFileURL(
  path.join(SERVER_ROOT, 'src', 'observability', 'langfuse.js'),
).href

const { config } = await import('../src/config.js')
const { isTracingEnabled } = await import('../src/observability/langfuse.js')

describe('H-1: the test runner is detected', () => {
  it('NODE_TEST_CONTEXT is set by node --test', () => {
    assert.equal(typeof process.env.NODE_TEST_CONTEXT, 'string')
    assert.ok(process.env.NODE_TEST_CONTEXT.length > 0)
  })
})

describe('H-1: a local .env cannot activate live exports', () => {
  it('reports whether a real .env is present on this machine', () => {
    // Informational: the assertions below must hold either way.
    const present = fs.existsSync(ENV_PATH)
    assert.ok(typeof present === 'boolean')
  })

  it('config carries NO Langfuse credentials under the test runner', () => {
    // Even when server/.env holds real keys, they must not be loaded here.
    assert.equal(config.langfuse.secretKey, '', 'a secret key leaked into the test process')
    assert.equal(config.langfuse.projectId, '', 'a project id leaked into the test process')
  })

  it('tracing is therefore DISABLED by default in tests', () => {
    assert.equal(isTracingEnabled(), false)
  })

  it('a real .env on disk does not change that', () => {
    if (!fs.existsSync(ENV_PATH)) return // nothing to prove on a clean machine

    // The file genuinely contains active Langfuse credentials...
    const activeKeys = fs
      .readFileSync(ENV_PATH, 'utf8')
      .split('\n')
      .filter((line) => /^\s*LANGFUSE_(SECRET_KEY|PROJECT_ID)\s*=\s*\S/.test(line))

    if (activeKeys.length > 0) {
      // ...and yet none of them reached this process.
      assert.equal(config.langfuse.secretKey, '', 'the local .env leaked a secret into tests')
      assert.equal(isTracingEnabled(), false, 'the local .env enabled live tracing in tests')
    }
  })

  it('no credential VALUE from .env is present anywhere in config', () => {
    if (!fs.existsSync(ENV_PATH)) return

    const values = fs
      .readFileSync(ENV_PATH, 'utf8')
      .split('\n')
      .filter((line) => /^\s*LANGFUSE_(SECRET_KEY|PROJECT_ID)\s*=/.test(line))
      .map((line) => line.split('=').slice(1).join('=').trim())
      .filter((value) => value.length >= 8)

    const serialised = JSON.stringify(config)
    for (const value of values) {
      assert.ok(!serialised.includes(value), 'a .env credential value reached the config object')
    }
  })
})

describe('H-1: other local settings are isolated too', () => {
  it('LLM_API_KEY from .env cannot turn tests into billed model calls', () => {
    // Same class of bug: llm.js calls a real endpoint whenever a key exists.
    assert.equal(config.llm.apiKey, '', 'an LLM key leaked into the test process')
  })

  it('the chatbot webhook stays unconfigured', () => {
    assert.equal(config.chatbot.webhookUrl, '')
  })

  it('built-in defaults still apply, so config is usable', () => {
    assert.equal(config.langfuse.baseUrl, 'https://cloud.langfuse.com')
    assert.equal(config.langfuse.timeoutMs, 5000)
    assert.equal(config.dataset.autoLoad, false)
    assert.equal(config.policy.autoResolutionThreshold, 85)
  })
})

describe('H-1: tests can still opt INTO tracing deliberately', () => {
  it('explicit process.env values are honoured, since nothing overwrites them', () => {
    // This is how langfuseEnabled / langfuseHierarchy / langfuseExporter work:
    // they set fake credentials and stub fetch. Proven here in a child import
    // would require a separate process, so assert the mechanism instead: the
    // config reads process.env directly, and .env no longer competes with it.
    assert.equal(process.env.LANGFUSE_SECRET_KEY, undefined)
    assert.equal(process.env.LANGFUSE_PROJECT_ID, undefined)
    // Nothing repopulated them - which is exactly what makes an explicit
    // in-test assignment reliable.
  })
})

// ---------------------------------------------------------------------------
// H-2 REGRESSION: credentials INHERITED from the parent process.
//
// Skipping the .env load was not enough. A child process inherits the parent
// shell's environment, so an exported credential - or a CI secret injected as
// an environment variable, which is how CI normally supplies them - reached
// config.js without ever touching the file, and was demonstrated to arm a real
// POST to the Langfuse ingestion endpoint from a test that merely ran intake.
//
// config.js now also CLEARS inherited credentials under the test runner,
// honouring a Langfuse secret only when it announces itself as a fixture with
// the `sk-lf-fake` prefix. Checking the VALUE rather than its source is what
// makes this complete: a real key cannot be used by a test however it arrives.
//
// Each case runs in its own child process with a polluted environment.
// ---------------------------------------------------------------------------

/**
 * Load config in a child process with extra environment variables set, and
 * report what survived. Values are never asserted on, only presence.
 */
function configWithInheritedEnv(extraEnv, nodeArgs = []) {
  const script = `
    const { config } = await import('./src/config.js')
    const lf = await import('./src/observability/langfuse.js')
    process.stdout.write(JSON.stringify({
      secretKeyPresent: config.langfuse.secretKey.length > 0,
      projectIdPresent: config.langfuse.projectId.length > 0,
      baseUrl: config.langfuse.baseUrl,
      llmKeyPresent: config.llm.apiKey.length > 0,
      tracingEnabled: lf.isTracingEnabled(),
    }))
  `
  const result = spawnIsolatedNode({
    script,
    label: 'configinherit',
    nodeArgs,
    env: extraEnv,
  })
  assert.equal(result.status, 0, `child exited ${result.status}: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

// Obviously-synthetic values. Shaped like real credentials on purpose, so the
// test proves shape alone does not grant access.
const INHERITED_REAL_LOOKING = Object.freeze({
  LANGFUSE_SECRET_KEY: 'sk-lf-00000000-1111-2222-3333-444444444444',
  LANGFUSE_PROJECT_ID: 'inheritedprojectid000001',
  LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
  LLM_API_KEY: 'sk-proj-inherited-model-key',
})

describe('H-2: inherited parent-environment credentials are neutralised', () => {
  it('an inherited LANGFUSE_SECRET_KEY does not reach config', () => {
    const r = configWithInheritedEnv({ NODE_ENV: 'test', ...INHERITED_REAL_LOOKING })
    assert.equal(r.secretKeyPresent, false, 'an inherited secret key survived into a test')
  })

  it('an inherited LANGFUSE_PROJECT_ID does not reach config', () => {
    const r = configWithInheritedEnv({ NODE_ENV: 'test', ...INHERITED_REAL_LOOKING })
    assert.equal(r.projectIdPresent, false, 'an inherited project id survived into a test')
  })

  it('an inherited LANGFUSE_BASE_URL is discarded for the built-in default', () => {
    const r = configWithInheritedEnv({
      NODE_ENV: 'test',
      ...INHERITED_REAL_LOOKING,
      LANGFUSE_BASE_URL: 'https://attacker.example.invalid',
    })
    assert.equal(r.baseUrl, 'https://cloud.langfuse.com', 'an inherited base URL survived')
  })

  it('an inherited LLM_API_KEY does not reach config', () => {
    // Otherwise rule-engine tests would become billed model calls.
    const r = configWithInheritedEnv({ NODE_ENV: 'test', ...INHERITED_REAL_LOOKING })
    assert.equal(r.llmKeyPresent, false, 'an inherited LLM key survived into a test')
  })

  it('tracing stays DISABLED with a full set of inherited credentials', () => {
    const r = configWithInheritedEnv({ NODE_ENV: 'test', ...INHERITED_REAL_LOOKING })
    assert.equal(r.tracingEnabled, false, 'inherited credentials enabled live tracing')
  })

  it('isolation holds under --test-isolation=none, where NODE_TEST_CONTEXT is unset', () => {
    // The gap NODE_TEST_CONTEXT alone did not cover. `--test` cannot be
    // combined with `--eval`, so this case runs a real throwaway test file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samadhan-isolation-'))
    const file = path.join(dir, 'probe.test.mjs')
    try {
      fs.writeFileSync(
        file,
        `import { test } from 'node:test'\n` +
          `test('probe', async () => {\n` +
          `  const { config } = await import(${JSON.stringify(configUrl)})\n` +
          `  const lf = await import(${JSON.stringify(langfuseUrl)})\n` +
          `  console.log('RESULT' + JSON.stringify({\n` +
          `    secretKeyPresent: config.langfuse.secretKey.length > 0,\n` +
          `    llmKeyPresent: config.llm.apiKey.length > 0,\n` +
          `    tracingEnabled: lf.isTracingEnabled(),\n` +
          `  }))\n` +
          `})\n`,
      )

      const result = spawnIsolatedNode({
        label: 'isolationnone',
        args: ['--test', '--test-isolation=none', file],
        env: INHERITED_REAL_LOOKING,
      })

      const line = String(result.stdout).split('\n').find((l) => l.includes('RESULT'))
      assert.ok(line, `no RESULT line; stderr: ${result.stderr}`)
      const r = JSON.parse(line.slice(line.indexOf('RESULT') + 'RESULT'.length))

      assert.equal(r.secretKeyPresent, false, 'secret survived under --test-isolation=none')
      assert.equal(r.llmKeyPresent, false, 'LLM key survived under --test-isolation=none')
      assert.equal(r.tracingEnabled, false, 'tracing was enabled under --test-isolation=none')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a real-shaped key is rejected no matter how plausible it looks', () => {
    for (const secret of [
      'sk-lf-1111aaaa-2222-3333-4444-555555555555',
      'sk-lf-production-key',
      'sk-lf-FAKE-uppercase-is-not-the-marker',
      'fake-sk-lf-wrong-order',
    ]) {
      const r = configWithInheritedEnv({
        NODE_ENV: 'test',
        LANGFUSE_SECRET_KEY: secret,
        LANGFUSE_PROJECT_ID: 'someprojectid0000000001',
      })
      assert.equal(r.tracingEnabled, false, `"${secret.slice(0, 12)}..." was accepted`)
    }
  })
})

describe('H-2: deliberate test fixtures still work', () => {
  it('a credential marked sk-lf-fake IS honoured, so tracing tests still run', () => {
    const r = configWithInheritedEnv({
      NODE_ENV: 'test',
      LANGFUSE_SECRET_KEY: 'sk-lf-fake-key-for-tests-only',
      LANGFUSE_PROJECT_ID: 'test-project-id',
    })
    assert.equal(r.secretKeyPresent, true, 'a fixture credential must survive')
    assert.equal(r.projectIdPresent, true)
    assert.equal(r.tracingEnabled, true, 'tracing tests must still be able to enable tracing')
  })

  it('every tracing test in the suite uses the fixture prefix', () => {
    // If a tracing test ever switched to a non-fixture key it would silently
    // stop exercising the exporter, so the convention is pinned here.
    const testsDir = path.join(SERVER_ROOT, 'tests')
    const setters = fs
      .readdirSync(testsDir)
      .filter((f) => f.endsWith('.test.js'))
      .map((f) => [f, fs.readFileSync(path.join(testsDir, f), 'utf8')])
      // Two shapes count as "configuring tracing for this process": a direct
      // assignment, and the env block handed to createTemporaryDatabase, which
      // is where the Phase 2 suites now set it. The second form is only
      // recognised in files that call the helper, so THIS file's deliberately
      // non-fixture inheritance fixtures are not mistaken for a tracing setup.
      .filter(
        ([, src]) =>
          /process\.env\.LANGFUSE_SECRET_KEY\s*=\s*['"]/.test(src) ||
          (/createTemporaryDatabase\(/.test(src) && /LANGFUSE_SECRET_KEY:\s*['"]/.test(src)),
      )

    assert.ok(setters.length >= 3, `expected the tracing suites, found ${setters.length}`)
    for (const [name, src] of setters) {
      const assigned = [...src.matchAll(/LANGFUSE_SECRET_KEY\s*[:=]\s*['"]([^'"]+)['"]/g)]
      for (const [, value] of assigned) {
        assert.ok(value.startsWith('sk-lf-fake'), `${name} uses a non-fixture key`)
      }
      // ...and each one mocks the network rather than reaching out.
      assert.match(src, /globalThis\.fetch\s*=|fetchImpl/, `${name} does not mock fetch`)
    }
  })
})

describe('H-1: production behaviour is unchanged', () => {
  it('the guard combines every test-runner signal, not NODE_TEST_CONTEXT alone', () => {
    // NODE_TEST_CONTEXT is unset under --test-isolation=none, so it cannot be
    // the only signal. All four are required for complete coverage.
    const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'config.js'), 'utf8')
    assert.match(source, /NODE_TEST_CONTEXT/)
    assert.match(source, /NODE_ENV === 'test'/)
    assert.match(source, /process\.execArgv\.some/)
    assert.match(source, /process\.argv\.some/)
    // loadEnvFile is still called in production - just guarded.
    assert.match(source, /process\.loadEnvFile/)
    assert.match(source, /if \(!isAutomatedTest\)/)
  })

  it('the test-only branch REMOVES credentials and outbound destinations, and sets nothing', () => {
    const source = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'config.js'), 'utf8')

    // The flag gates exactly one if/else: its definition plus that one use.
    assert.equal(source.split('isAutomatedTest').length - 1, 2)

    // Isolate the else-branch and confirm it only deletes.
    const branch = source.slice(source.indexOf('} else {'), source.indexOf('export const config'))
    // Direct deletes; the Langfuse trio goes through the named list, so it is
    // cleared by the loop rather than three statements.
    //
    // EMBEDDING_BASE_URL is the one entry here that is NOT a credential, and
    // it is deliberate. An embedding call sends the QUERY TEXT to whatever
    // address is configured, so an inherited remote URL would publish what a
    // test searched for even with no key attached - a strictly worse leak than
    // a billed call. It is removed only when it is not a loopback address, so
    // a test that stands up a stub server on 127.0.0.1 is unaffected. This
    // mirrors the existing treatment of an inherited LANGFUSE_BASE_URL.
    const deleted = [...branch.matchAll(/delete process\.env\.(\w+)/g)].map((m) => m[1])
    assert.deepEqual(deleted, ['LLM_API_KEY', 'EMBEDDING_API_KEY', 'EMBEDDING_BASE_URL'])
    assert.match(branch, /for \(const key of TEST_ISOLATED_LANGFUSE\) delete process\.env\[key\]/)

    // The branch only ever deletes; it never assigns a configuration value.
    assert.ok(!/config\s*=/.test(branch), 'the test branch must not build config')
    assert.equal(
      [...branch.matchAll(/process\.env\.\w+\s*=/g)].length,
      0,
      'the test branch must not SET any environment variable',
    )
  })

  it('a child spawned from a test STAYS isolated (defence in depth)', () => {
    // NODE_TEST_CONTEXT is inherited, so a helper process launched by a test
    // is still treated as a test and still clears credentials.
    const script = `
      const { config } = await import('./src/config.js')
      process.stdout.write(JSON.stringify({ llmKeyPresent: config.llm.apiKey.length > 0 }))
    `
    const result = spawnIsolatedNode({
      script,
      label: 'childisolated',
      env: { LLM_API_KEY: 'sk-proj-inherited-value' },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).llmKeyPresent, false)
  })

  it('production DOES honour configured credentials', () => {
    // The production path, simulated by stripping every test marker the
    // parent would otherwise pass down. Proves the isolation is test-only and
    // has not quietly disabled real configuration.
    //
    // This is the ONE child in the suite that is deliberately indistinguishable
    // from a real boot, so it is also the one that most needs an explicit
    // disposable DATABASE_PATH: stripTestMarkers removes the markers, and
    // spawnIsolatedNode still points the child at a throwaway file rather than
    // letting it resolve to the protected application database.
    const script = `
      const { config } = await import('./src/config.js')
      process.stdout.write(JSON.stringify({
        sawTestFlag: process.execArgv.some((a) => a.startsWith('--test')),
        llmKeyPresent: config.llm.apiKey.length > 0,
      }))
    `
    const result = spawnIsolatedNode({
      script,
      label: 'productionshaped',
      stripTestMarkers: true,
      env: { LLM_API_KEY: 'sk-proj-production-value' },
    })
    assert.equal(result.status, 0, result.stderr)
    const r = JSON.parse(result.stdout)
    assert.equal(r.sawTestFlag, false, 'this must be the production path')
    assert.equal(r.llmKeyPresent, true, 'production must still honour a configured LLM key')
  })
})
