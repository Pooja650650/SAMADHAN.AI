import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// M-1: LANGFUSE_TIMEOUT_MS must be validated.
//
// Before the fix, `Number('banana')` produced NaN and AbortSignal.timeout(NaN)
// threw a RangeError inside the exporter. Nothing crashed - but every export
// failed with a vague "UNKNOWN" and tracing was silently off. A typo in one
// environment variable must not disable observability in silence.
//
// config.js is read once per process, so each value is checked in its own
// child process with a clean environment. Nothing here touches the network,
// the database or the live configuration of other suites.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Load config.js in a fresh process with one env var set.
 *
 * spawnSync is used rather than execFileSync because the warning goes to
 * STDERR via console.warn, and both streams are needed.
 */
function runConfig(value) {
  const script = `
    const { config } = await import('./src/config.js')
    process.stdout.write(JSON.stringify({ timeoutMs: config.langfuse.timeoutMs }))
  `
  const env = { ...process.env, DATASET_AUTOLOAD: 'false' }
  delete env.LANGFUSE_TIMEOUT_MS
  if (value !== undefined) env.LANGFUSE_TIMEOUT_MS = value

  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: SERVER_ROOT,
    env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, `config.js exited ${result.status}: ${result.stderr}`)
  return { ...JSON.parse(result.stdout), stderr: String(result.stderr ?? '') }
}

const loadConfigWith = (value) => runConfig(value)
const warningFor = (value) => runConfig(value).stderr

describe('M-1: LANGFUSE_TIMEOUT_MS validation', () => {
  it('unset falls back to the 5000 ms default', () => {
    assert.equal(loadConfigWith(undefined).timeoutMs, 5000)
  })

  it('a valid positive value is preserved exactly', () => {
    assert.equal(loadConfigWith('1200').timeoutMs, 1200)
    assert.equal(loadConfigWith('30000').timeoutMs, 30000)
    assert.equal(loadConfigWith('1').timeoutMs, 1)
  })

  it('non-numeric values fall back to 5000 instead of becoming NaN', () => {
    for (const bad of ['banana', 'abc', '5s', 'null', 'undefined', '12px']) {
      const { timeoutMs } = loadConfigWith(bad)
      assert.equal(timeoutMs, 5000, `LANGFUSE_TIMEOUT_MS=${bad}`)
      assert.ok(Number.isFinite(timeoutMs), 'must never be NaN')
    }
  })

  it('zero and negative values fall back to 5000', () => {
    for (const bad of ['0', '-1', '-5000']) {
      assert.equal(loadConfigWith(bad).timeoutMs, 5000, `LANGFUSE_TIMEOUT_MS=${bad}`)
    }
  })

  it('an empty or whitespace value falls back silently to the default', () => {
    assert.equal(loadConfigWith('').timeoutMs, 5000)
    assert.equal(loadConfigWith('   ').timeoutMs, 5000)
  })

  it('Infinity and NaN literals fall back to 5000', () => {
    for (const bad of ['Infinity', '-Infinity', 'NaN']) {
      const { timeoutMs } = loadConfigWith(bad)
      assert.equal(timeoutMs, 5000, bad)
      assert.ok(Number.isFinite(timeoutMs))
    }
  })

  it('the resolved value is always usable by AbortSignal.timeout', () => {
    for (const value of [undefined, 'banana', '0', '-1', 'NaN', '', '2500']) {
      const { timeoutMs } = loadConfigWith(value)
      assert.doesNotThrow(
        () => AbortSignal.timeout(timeoutMs),
        `AbortSignal.timeout rejected the resolved value for ${String(value)}`,
      )
    }
  })
})

describe('M-1: the warning is emitted and is safe', () => {
  it('an invalid value produces exactly one warning naming the variable', () => {
    const stderr = warningFor('banana')
    assert.match(stderr, /LANGFUSE_TIMEOUT_MS/)
    assert.match(stderr, /positive number of milliseconds/)
    assert.match(stderr, /default of 5000/)
    assert.equal((stderr.match(/LANGFUSE_TIMEOUT_MS/g) ?? []).length, 1, 'exactly one warning')
  })

  it('the warning never echoes the configured value', () => {
    // A shared helper could one day be used for a sensitive setting, so the
    // value is never printed - only the variable name.
    const stderr = warningFor('sk-lf-super-secret-value')
    assert.ok(!stderr.includes('sk-lf-super-secret-value'), 'the warning echoed the value')
    assert.match(stderr, /LANGFUSE_TIMEOUT_MS/)
  })

  it('a valid value produces no warning at all', () => {
    assert.ok(!warningFor('2500').includes('LANGFUSE_TIMEOUT_MS'))
  })

  it('an unset value produces no warning', () => {
    assert.ok(!warningFor(undefined).includes('LANGFUSE_TIMEOUT_MS'))
  })

  it('no warning ever contains a Langfuse secret key', () => {
    for (const value of ['banana', '-1', 'NaN']) {
      const stderr = warningFor(value)
      assert.ok(!stderr.includes('sk-lf-'), 'a secret appeared in a config warning')
    }
  })
})
