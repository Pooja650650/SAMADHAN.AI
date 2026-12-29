import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { spawnIsolatedNode } from '../testing/childProcess.js'

// ---------------------------------------------------------------------------
// Phase 4 Step 1 - validation of the three duplicate-detection settings.
//
// All three are safety-relevant in the same direction: a bad value must make
// the system look LESS hard for duplicates, never more, and must never make it
// silently stop looking altogether. DUPLICATE_MIN_SCORE is the one that could
// do real damage - a value above 1 is unreachable by any Dice coefficient, so
// it would disable observation completely while appearing configured - which
// is why it is range-checked rather than merely parsed.
//
// config.js is read once per process, so each value is checked in its own
// child process with a clean environment. Nothing here touches the network,
// the database or the configuration of any other suite - and spawnIsolatedNode
// hands each child its own disposable DATABASE_PATH, so "nothing touches the
// database" is a property of the environment rather than of this script.
// ---------------------------------------------------------------------------

const KEYS = ['DUPLICATE_WINDOW_DAYS', 'DUPLICATE_MAX_CANDIDATES', 'DUPLICATE_MIN_SCORE']

/** Load config.js in a fresh process with one duplicate setting applied. */
function runConfig(key, value) {
  const script = `
    const { config } = await import('./src/config.js')
    process.stdout.write(JSON.stringify(config.duplicate))
  `
  const result = spawnIsolatedNode({
    script,
    label: 'duplicateconfig',
    unsetEnv: KEYS,
    env: key !== undefined && value !== undefined ? { [key]: value } : {},
  })
  assert.equal(result.status, 0, `config.js exited ${result.status}: ${result.stderr}`)
  return { ...JSON.parse(result.stdout), stderr: String(result.stderr ?? '') }
}

const defaults = () => runConfig()
const withValue = (key, value) => runConfig(key, value)

describe('duplicate settings - defaults', () => {
  it('unset values fall back to the documented conservative defaults', () => {
    const duplicate = defaults()
    assert.equal(duplicate.windowDays, 7)
    assert.equal(duplicate.maxCandidates, 5)
    assert.equal(duplicate.minScore, 0.6)
  })

  it('the defaults are silent - a normal boot prints no duplicate warning', () => {
    assert.ok(!defaults().stderr.includes('DUPLICATE_'))
  })

  it('an empty or whitespace value falls back silently', () => {
    for (const key of KEYS) {
      for (const blank of ['', '   ']) {
        const duplicate = withValue(key, blank)
        assert.ok(!duplicate.stderr.includes(key), `${key}=${JSON.stringify(blank)} warned`)
        assert.deepEqual(
          { windowDays: duplicate.windowDays, maxCandidates: duplicate.maxCandidates, minScore: duplicate.minScore },
          { windowDays: 7, maxCandidates: 5, minScore: 0.6 },
        )
      }
    }
  })
})

describe('duplicate settings - valid values are honoured exactly', () => {
  it('DUPLICATE_WINDOW_DAYS accepts whole positive days', () => {
    assert.equal(withValue('DUPLICATE_WINDOW_DAYS', '1').windowDays, 1)
    assert.equal(withValue('DUPLICATE_WINDOW_DAYS', '30').windowDays, 30)
    assert.equal(withValue('DUPLICATE_WINDOW_DAYS', '365').windowDays, 365)
  })

  it('DUPLICATE_MAX_CANDIDATES accepts whole positive counts', () => {
    assert.equal(withValue('DUPLICATE_MAX_CANDIDATES', '1').maxCandidates, 1)
    assert.equal(withValue('DUPLICATE_MAX_CANDIDATES', '20').maxCandidates, 20)
  })

  it('DUPLICATE_MIN_SCORE accepts any fraction in (0, 1]', () => {
    assert.equal(withValue('DUPLICATE_MIN_SCORE', '0.75').minScore, 0.75)
    assert.equal(withValue('DUPLICATE_MIN_SCORE', '1').minScore, 1)
    assert.equal(withValue('DUPLICATE_MIN_SCORE', '0.01').minScore, 0.01)
  })

  it('a valid value never warns', () => {
    assert.ok(!withValue('DUPLICATE_WINDOW_DAYS', '14').stderr.includes('DUPLICATE_WINDOW_DAYS'))
    assert.ok(!withValue('DUPLICATE_MIN_SCORE', '0.8').stderr.includes('DUPLICATE_MIN_SCORE'))
  })
})

describe('duplicate settings - invalid values fall back safely', () => {
  const NONSENSE = ['banana', 'abc', '7d', 'null', 'undefined', 'NaN', 'Infinity', '12px']

  it('DUPLICATE_WINDOW_DAYS rejects nonsense, zero, negatives and fractions', () => {
    for (const bad of [...NONSENSE, '0', '-1', '-7', '2.5', '0.5']) {
      assert.equal(withValue('DUPLICATE_WINDOW_DAYS', bad).windowDays, 7, `value ${bad}`)
    }
  })

  it('DUPLICATE_MAX_CANDIDATES rejects nonsense, zero, negatives and fractions', () => {
    for (const bad of [...NONSENSE, '0', '-5', '1.5']) {
      assert.equal(withValue('DUPLICATE_MAX_CANDIDATES', bad).maxCandidates, 5, `value ${bad}`)
    }
  })

  it('DUPLICATE_MIN_SCORE rejects anything outside (0, 1], not just non-numbers', () => {
    // 40 and 100 matter most: both parse, and both would silently disable
    // duplicate observation because no Dice coefficient can ever reach them.
    for (const bad of [...NONSENSE, '0', '-0.5', '1.1', '40', '100']) {
      assert.equal(withValue('DUPLICATE_MIN_SCORE', bad).minScore, 0.6, `value ${bad}`)
    }
  })

  it('every rejection is reported exactly once, naming the variable', () => {
    for (const key of KEYS) {
      const stderr = withValue(key, 'banana').stderr
      assert.ok(stderr.includes(key), `${key} was rejected silently`)
      assert.equal(stderr.split(key).length - 1, 1, `${key} warned more than once`)
      assert.ok(stderr.includes('[config]'), 'the warning must be attributed to config')
    }
  })

  it('a rejected value is NEVER printed - only the variable name', () => {
    // These settings are not secret, but the readers are a shared convention
    // and the rule is the same everywhere: name the field, never the value.
    // A deliberately ordinary marker, not a credential-shaped one: a literal
    // that merely LOOKS like a key costs a repository scan a false positive
    // for no extra assurance here.
    const marker = 'must-never-be-echoed-0a1b2c'
    for (const key of KEYS) {
      const stderr = withValue(key, marker).stderr
      assert.ok(stderr.includes(key))
      assert.ok(!stderr.includes(marker), `${key} echoed its rejected value`)
    }
  })

  it('one bad value never disturbs the other two', () => {
    const duplicate = withValue('DUPLICATE_MIN_SCORE', 'banana')
    assert.equal(duplicate.minScore, 0.6)
    assert.equal(duplicate.windowDays, 7)
    assert.equal(duplicate.maxCandidates, 5)
  })
})
