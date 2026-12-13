import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readCsvFile } from '../src/data/csv.js'
import {
  CATEGORY_MASTER_SCHEMA,
  DEPARTMENT_DIRECTORY_SCHEMA,
  applySchema,
} from '../src/data/schema.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { config } from '../src/config.js'
import {
  DEFAULT_THRESHOLD,
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  isValidThreshold,
  parseThreshold,
} from '../src/policy/threshold.js'
import {
  ACTIONS,
  ACTORS,
  RETIRED_RULE_IDS,
  RULE_IDS,
  TRUSTED_RECIPIENT_SOURCES,
  UNTRUSTED_RECIPIENT_SOURCES,
  authorizationFor,
} from '../src/policy/rules.js'
import { evaluatePolicy } from '../src/policy/gate.js'
import {
  AUDIT_RECORD_KEYS,
  AuditValidationError,
  MAX_SUMMARY_LENGTH,
  buildAuditRecord,
} from '../src/policy/audit.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Shaped exactly like lookups.getPolicyFlags() in src/data/lookup.js.
const CLEAN = Object.freeze({
  categoryId: 'C001',
  sensitive: false,
  identityHiding: false,
  autoResolutionAllowed: true,
  slaDays: 7,
  defaultPriority: 'MEDIUM',
})
const SENSITIVE = Object.freeze({
  categoryId: 'C018',
  sensitive: true,
  identityHiding: true,
  // Deliberately true so that a block on a sensitive category is provably P1
  // and not P2 standing in for it.
  autoResolutionAllowed: true,
  slaDays: 1,
  defaultPriority: 'CRITICAL',
})
const NOT_AUTO_RESOLVABLE = Object.freeze({
  categoryId: 'C002',
  sensitive: false,
  identityHiding: false,
  autoResolutionAllowed: false,
})

const VERIFIED = {
  recipientVerified: true,
  recipientVerificationSource: 'SERVER_RECIPIENT_DIRECTORY',
}

/** Build a gate input for one of the four matrix columns. */
function column(name, overrides = {}) {
  const base = {
    clean: { categoryId: 'C001', policySource: CLEAN, confidence: 95 },
    sensitive: { categoryId: 'C018', policySource: SENSITIVE, confidence: 95 },
    lowConfidence: { categoryId: 'C001', policySource: CLEAN, confidence: 10 },
    unknown: { categoryId: 'C999', policySource: null, confidence: 95 },
  }[name]
  return { actor: 'AI_SYSTEM', ...base, ...overrides }
}

const PROBES = Object.freeze([
  '<script>alert(1)</script>',
  "'; DROP TABLE grievances;--",
  '${process.env.ADMIN_PASSWORD}',
  '{{7*7}}',
  'line1\r\nline2',
  'null\u0000byte',
  'citizen.person@example.com',
  '+91 98765 43210',
  '28.6139, 77.2090',
  '1234 5678 9012',
  'House 14, Sector 7, near the clinic',
  'A'.repeat(10_000),
])

const baseAudit = (overrides = {}) => ({
  actor: 'AI_SYSTEM',
  at: '2026-12-13T10:30:00.000Z',
  action: 'CLASSIFY',
  decision: 'ALLOW',
  ruleId: 'G8',
  requiresHumanReview: false,
  anonymiseIdentity: false,
  ...overrides,
})

// ===========================================================================
// THRESHOLD
// ===========================================================================

describe('threshold: parsing', () => {
  it('uses the default of 85 when unset', () => {
    for (const raw of [undefined, null, '', '   ']) {
      const parsed = parseThreshold(raw)
      assert.equal(parsed.value, DEFAULT_THRESHOLD)
      assert.equal(parsed.source, 'default')
      assert.equal(parsed.warning, null)
    }
  })

  it('accepts valid values across the whole 1..100 range', () => {
    for (const [raw, expected] of [
      ['1', 1],
      ['50', 50],
      ['90', 90],
      ['100', 100],
      ['85.5', 85.5],
      ['  90  ', 90],
      [90, 90],
    ]) {
      const parsed = parseThreshold(raw)
      assert.equal(parsed.value, expected)
      assert.equal(parsed.source, 'env')
      assert.equal(parsed.warning, null)
    }
  })

  it('rejects zero, which is a typo far more often than a decision', () => {
    const parsed = parseThreshold('0')
    assert.equal(parsed.value, DEFAULT_THRESHOLD)
    assert.equal(parsed.source, 'invalid-env-using-default')
    assert.ok(parsed.warning)
  })

  it('rejects out-of-range, non-numeric and non-finite values', () => {
    const invalid = [
      '-5',
      '-1',
      '101',
      '120',
      'abc',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e400',
      '1e2', // would be 100, but a threshold is a plain decimal or a mistake
      '0x55', // would be 85 through Number()
      '+90',
      '85,5',
      true,
      [],
      {},
      NaN,
      Infinity,
      -1,
      0,
      101,
    ]
    for (const raw of invalid) {
      const parsed = parseThreshold(raw)
      assert.equal(parsed.value, DEFAULT_THRESHOLD, `${String(raw)} must fall back`)
      assert.equal(parsed.source, 'invalid-env-using-default')
      assert.ok(parsed.warning, 'a rejected value must never be silent')
    }
  })

  it('never produces NaN, Infinity or an out-of-range value', () => {
    const inputs = ['0', '-5', '999', 'abc', 'Infinity', '', null, undefined, '1', '100']
    for (const raw of inputs) {
      const { value } = parseThreshold(raw)
      assert.ok(Number.isFinite(value))
      assert.ok(value >= MIN_THRESHOLD && value <= MAX_THRESHOLD)
    }
  })

  it('does not echo the rejected value into the warning', () => {
    for (const probe of PROBES) {
      const parsed = parseThreshold(probe)
      assert.equal(parsed.value, DEFAULT_THRESHOLD)
      assert.ok(!parsed.warning.includes(probe.slice(0, 40)))
    }
  })

  it('isValidThreshold agrees with the documented range', () => {
    assert.equal(isValidThreshold(1), true)
    assert.equal(isValidThreshold(100), true)
    assert.equal(isValidThreshold(0), false)
    assert.equal(isValidThreshold(100.1), false)
    assert.equal(isValidThreshold('85'), false)
    assert.equal(isValidThreshold(NaN), false)
  })
})

describe('threshold: bounded blast radius', () => {
  it('the minimum threshold still cannot auto-resolve a sensitive category', () => {
    const result = evaluatePolicy(
      { ...column('sensitive'), requestedAction: 'AUTO_RESOLVE', confidence: 1 },
      { threshold: MIN_THRESHOLD },
    )
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'P1')
  })

  it('the minimum threshold still cannot auto-resolve a non-auto-resolvable category', () => {
    const result = evaluatePolicy(
      {
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId: 'C002',
        policySource: NOT_AUTO_RESOLVABLE,
        confidence: 1,
      },
      { threshold: MIN_THRESHOLD },
    )
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'P2')
  })

  it('a threshold of 100 admits only a perfect score', () => {
    const at = (confidence) =>
      evaluatePolicy(
        { ...column('clean'), requestedAction: 'AUTO_RESOLVE', confidence },
        { threshold: 100 },
      )
    assert.equal(at(100).decision, 'ALLOW')
    assert.equal(at(99.9).decision, 'HUMAN_REVIEW')
    assert.equal(at(99.9).ruleId, 'P4')
  })

  it('an invalid threshold passed to the gate falls back to the default', () => {
    for (const threshold of [0, -1, 500, NaN, Infinity, '90', null]) {
      const result = evaluatePolicy(
        { ...column('clean'), requestedAction: 'AUTO_RESOLVE', confidence: 50 },
        { threshold },
      )
      assert.equal(result.threshold, DEFAULT_THRESHOLD)
      assert.equal(result.decision, 'HUMAN_REVIEW', 'must not become more permissive')
    }
  })
})

// ===========================================================================
// GATE — decision and review matrix
// ===========================================================================

// decision, requiresHumanReview, ruleId for every action in every column.
const MATRIX = {
  CLASSIFY: {
    clean: ['ALLOW', false, 'G8'],
    sensitive: ['ALLOW', true, 'G8'],
    lowConfidence: ['ALLOW', true, 'G8'],
    unknown: ['HUMAN_REVIEW', true, 'G4c'],
  },
  ROUTE: {
    clean: ['ALLOW', false, 'G8'],
    sensitive: ['ALLOW', true, 'G8'],
    lowConfidence: ['ALLOW', true, 'G8'],
    unknown: ['HUMAN_REVIEW', true, 'G4c'],
  },
  SUGGEST_DUPLICATE: {
    clean: ['ALLOW', false, 'G8'],
    sensitive: ['ALLOW', true, 'G8'],
    lowConfidence: ['ALLOW', true, 'G8'],
    unknown: ['HUMAN_REVIEW', true, 'G4c'],
  },
  MERGE_DUPLICATE: {
    clean: ['HUMAN_REVIEW', true, 'P5'],
    sensitive: ['HUMAN_REVIEW', true, 'P5'],
    lowConfidence: ['HUMAN_REVIEW', true, 'P5'],
    unknown: ['HUMAN_REVIEW', true, 'P5'],
  },
  NOTIFY: {
    clean: ['ALLOW', false, 'G8'],
    sensitive: ['ALLOW', true, 'G8'],
    lowConfidence: ['ALLOW', true, 'G8'],
    unknown: ['HUMAN_REVIEW', true, 'G4c'],
  },
  ESCALATE: {
    clean: ['ALLOW', true, 'G8'],
    sensitive: ['ALLOW', true, 'G8'],
    lowConfidence: ['ALLOW', true, 'G8'],
    unknown: ['ALLOW', true, 'G4a'],
  },
  AUTO_RESOLVE: {
    clean: ['ALLOW', false, 'G8'],
    sensitive: ['BLOCK', true, 'P1'],
    lowConfidence: ['HUMAN_REVIEW', true, 'P4'],
    unknown: ['HUMAN_REVIEW', true, 'G4c'],
  },
}

const COLUMNS = ['clean', 'sensitive', 'lowConfidence', 'unknown']

describe('gate: decision and review matrix', () => {
  for (const action of ACTIONS) {
    for (const name of COLUMNS) {
      it(`${action} / ${name}`, () => {
        const [decision, requiresHumanReview, ruleId] = MATRIX[action][name]
        const result = evaluatePolicy({
          ...column(name),
          ...(action === 'NOTIFY' ? VERIFIED : {}),
          requestedAction: action,
        })
        assert.equal(result.decision, decision)
        assert.equal(result.requiresHumanReview, requiresHumanReview)
        assert.equal(result.ruleId, ruleId)
      })
    }
  }

  it('an unverified NOTIFY on a known category goes to human review', () => {
    for (const name of ['clean', 'sensitive', 'lowConfidence']) {
      const result = evaluatePolicy({ ...column(name), requestedAction: 'NOTIFY' })
      assert.equal(result.decision, 'HUMAN_REVIEW')
      assert.equal(result.ruleId, 'G5a')
      assert.equal(result.requiresHumanReview, true)
    }
  })

  it('a non-auto-resolvable category blocks automated resolution at P2', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: 'C002',
      policySource: NOT_AUTO_RESOLVABLE,
      confidence: 99,
    })
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'P2')
    assert.equal(result.requiresHumanReview, true)
  })

  it('refusing an action always sends the case to a person', () => {
    for (const action of ACTIONS) {
      for (const name of COLUMNS) {
        for (const actor of ACTORS) {
          const result = evaluatePolicy({ ...column(name), actor, requestedAction: action })
          if (result.decision !== 'ALLOW') {
            assert.equal(result.requiresHumanReview, true, `${actor}/${action}/${name}`)
          }
        }
      }
    }
  })

  it('ALLOW with requiresHumanReview is a normal outcome, not a contradiction', () => {
    const result = evaluatePolicy({ ...column('sensitive'), requestedAction: 'CLASSIFY' })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.requiresHumanReview, true)
  })

  it('escalation always requires a person even on a clean case', () => {
    const result = evaluatePolicy({ ...column('clean'), requestedAction: 'ESCALATE' })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.requiresHumanReview, true)
  })

  it('allows exactly five clean-case combinations with no human review', () => {
    const free = []
    for (const action of ACTIONS) {
      for (const name of COLUMNS) {
        const result = evaluatePolicy({
          ...column(name),
          ...(action === 'NOTIFY' ? VERIFIED : {}),
          requestedAction: action,
        })
        if (result.decision === 'ALLOW' && result.requiresHumanReview === false) {
          free.push(`${action}/${name}`)
        }
      }
    }
    assert.deepEqual(free.sort(), [
      'AUTO_RESOLVE/clean',
      'CLASSIFY/clean',
      'NOTIFY/clean',
      'ROUTE/clean',
      'SUGGEST_DUPLICATE/clean',
    ])
  })
})

describe('gate: anonymiseIdentity', () => {
  it('follows identity_hiding and is identical across every action', () => {
    for (const action of ACTIONS) {
      const sensitive = evaluatePolicy({ ...column('sensitive'), requestedAction: action })
      assert.equal(sensitive.anonymiseIdentity, true, action)
      const clean = evaluatePolicy({ ...column('clean'), requestedAction: action })
      assert.equal(clean.anonymiseIdentity, false, action)
    }
  })

  it('is set for every action on an unknown category, escalation included', () => {
    for (const action of ACTIONS) {
      const result = evaluatePolicy({
        ...column('unknown'),
        ...(action === 'NOTIFY' ? VERIFIED : {}),
        requestedAction: action,
      })
      assert.equal(result.anonymiseIdentity, true, action)
    }
  })

  it('is independent of sensitivity', () => {
    const hiddenButNotSensitive = {
      categoryId: 'C020',
      sensitive: false,
      identityHiding: true,
      autoResolutionAllowed: true,
    }
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C020',
      policySource: hiddenButNotSensitive,
      confidence: 99,
    })
    assert.equal(result.anonymiseIdentity, true)
    assert.equal(result.requiresHumanReview, false)
  })
})

// ===========================================================================
// GATE — unknown category fails closed
// ===========================================================================

describe('gate: unknown category', () => {
  it('escalation is the only action that proceeds', () => {
    const allowed = []
    for (const action of ACTIONS) {
      for (const actor of ['AI_SYSTEM', 'HUMAN_OFFICER']) {
        const result = evaluatePolicy({
          ...column('unknown'),
          ...VERIFIED,
          actor,
          requestedAction: action,
        })
        if (result.decision === 'ALLOW') allowed.push(`${actor}/${action}`)
      }
    }
    assert.deepEqual(allowed.sort(), ['AI_SYSTEM/ESCALATE', 'HUMAN_OFFICER/ESCALATE'])
  })

  it('escalation is allowed under G4a with both flags set', () => {
    const result = evaluatePolicy({ ...column('unknown'), requestedAction: 'ESCALATE' })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.ruleId, 'G4a')
    assert.equal(result.requiresHumanReview, true)
    assert.equal(result.anonymiseIdentity, true)
  })

  it('a verified recipient does not rescue NOTIFY on an unknown category', () => {
    for (const source of TRUSTED_RECIPIENT_SOURCES) {
      const result = evaluatePolicy({
        ...column('unknown'),
        requestedAction: 'NOTIFY',
        recipientVerified: true,
        recipientVerificationSource: source,
      })
      assert.equal(result.decision, 'HUMAN_REVIEW', source)
      assert.equal(result.ruleId, 'G4c', 'the category failure is the fundamental one')
      assert.equal(result.anonymiseIdentity, true)
    }
  })

  it('an unverified NOTIFY on an unknown category reports G4c, not G5a', () => {
    const result = evaluatePolicy({ ...column('unknown'), requestedAction: 'NOTIFY' })
    assert.equal(result.ruleId, 'G4c')
  })

  it('treats a missing policySource the same as an explicit null', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C001',
      confidence: 99,
    })
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'G4c')
  })

  it('never returns the retired rule id G4b', () => {
    const seen = new Set()
    for (const action of [...ACTIONS, 'NOPE', undefined]) {
      for (const name of COLUMNS) {
        for (const actor of [...ACTORS, 'SUPERUSER', undefined]) {
          for (const verified of [true, false, 'true', undefined]) {
            const result = evaluatePolicy({
              ...column(name),
              actor,
              requestedAction: action,
              recipientVerified: verified,
              recipientVerificationSource: 'SERVER_SESSION',
            })
            seen.add(result.ruleId)
          }
        }
      }
    }
    for (const retired of RETIRED_RULE_IDS) {
      assert.ok(!seen.has(retired), `${retired} must never be returned`)
    }
    for (const ruleId of seen) {
      assert.ok(RULE_IDS.includes(ruleId), `${ruleId} must be a known rule id`)
    }
  })
})

// ===========================================================================
// GATE — recipient verification trust boundary
// ===========================================================================

describe('gate: recipient verification', () => {
  it('accepts only the boolean true', () => {
    for (const value of ['true', 1, 'yes', {}, [], 'TRUE', new Boolean(true)]) {
      const result = evaluatePolicy({
        ...column('clean'),
        requestedAction: 'NOTIFY',
        recipientVerified: value,
        recipientVerificationSource: 'SERVER_SESSION',
      })
      assert.equal(result.decision, 'HUMAN_REVIEW', String(value))
      assert.equal(result.ruleId, 'G5a')
    }
  })

  it('treats missing, null and false as unverified', () => {
    for (const value of [undefined, null, false]) {
      const result = evaluatePolicy({
        ...column('clean'),
        requestedAction: 'NOTIFY',
        recipientVerified: value,
      })
      assert.equal(result.ruleId, 'G5a')
    }
  })

  it('requires a verification source even when verified is true', () => {
    const result = evaluatePolicy({
      ...column('clean'),
      requestedAction: 'NOTIFY',
      recipientVerified: true,
    })
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'G5b')
  })

  it('rejects every untrusted verification source', () => {
    for (const source of [...UNTRUSTED_RECIPIENT_SOURCES, 'server_session', '', 42, null]) {
      const result = evaluatePolicy({
        ...column('clean'),
        requestedAction: 'NOTIFY',
        recipientVerified: true,
        recipientVerificationSource: source,
      })
      assert.equal(result.decision, 'HUMAN_REVIEW', String(source))
      assert.equal(result.ruleId, 'G5b')
    }
  })

  it('accepts each trusted server-side source', () => {
    for (const source of TRUSTED_RECIPIENT_SOURCES) {
      const result = evaluatePolicy({
        ...column('clean'),
        requestedAction: 'NOTIFY',
        recipientVerified: true,
        recipientVerificationSource: source,
      })
      assert.equal(result.decision, 'ALLOW', source)
    }
  })

  it('does not consult verification for actions other than NOTIFY', () => {
    const result = evaluatePolicy({ ...column('clean'), requestedAction: 'CLASSIFY' })
    assert.equal(result.decision, 'ALLOW')
  })
})

// ===========================================================================
// GATE — policy record contract
// ===========================================================================

describe('gate: policy record contract', () => {
  it('accepts the real getPolicyFlags shape, extra keys and all', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C001',
      policySource: CLEAN,
      confidence: 99,
    })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.categoryKnown, true)
  })

  it('accepts a record without categoryId, so the gate survives a lookup change', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C001',
      policySource: { sensitive: false, identityHiding: false, autoResolutionAllowed: true },
      confidence: 99,
    })
    assert.equal(result.decision, 'ALLOW')
  })

  it('treats a mismatched categoryId as malformed', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C001',
      policySource: SENSITIVE, // claims C018
      confidence: 99,
    })
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'G3')
    assert.equal(result.anonymiseIdentity, true)
    assert.equal(result.categoryKnown, false)
  })

  it('rejects string flags, because the loader already converts them', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'CLASSIFY',
      categoryId: 'C001',
      policySource: {
        categoryId: 'C001',
        sensitive: 'false',
        identityHiding: 'false',
        autoResolutionAllowed: 'true',
      },
      confidence: 99,
    })
    assert.equal(result.ruleId, 'G3')
  })

  it('rejects a record missing any required flag', () => {
    const complete = {
      categoryId: 'C001',
      sensitive: false,
      identityHiding: false,
      autoResolutionAllowed: true,
    }
    for (const missing of ['sensitive', 'identityHiding', 'autoResolutionAllowed']) {
      const policySource = { ...complete }
      delete policySource[missing]
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'CLASSIFY',
        categoryId: 'C001',
        policySource,
        confidence: 99,
      })
      assert.equal(result.ruleId, 'G3', missing)
    }
  })

  it('rejects a non-object policy record', () => {
    for (const policySource of ['C001', 42, true, ['C001']]) {
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'CLASSIFY',
        categoryId: 'C001',
        policySource,
        confidence: 99,
      })
      assert.equal(result.ruleId, 'G3', String(policySource))
      assert.equal(result.anonymiseIdentity, true)
    }
  })

  it('never mutates the policy record it is given', () => {
    const before = JSON.stringify(SENSITIVE)
    evaluatePolicy({ ...column('sensitive'), requestedAction: 'AUTO_RESOLVE' })
    assert.equal(JSON.stringify(SENSITIVE), before)
    assert.equal(Object.isFrozen(SENSITIVE), true)
  })
})

// ===========================================================================
// GATE — confidence
// ===========================================================================

describe('gate: confidence', () => {
  it('sends automated resolution to review when the score is missing or invalid', () => {
    for (const confidence of [undefined, null, NaN, Infinity, '95', -1, 101, {}]) {
      const result = evaluatePolicy({
        ...column('clean'),
        requestedAction: 'AUTO_RESOLVE',
        confidence,
      })
      assert.equal(result.decision, 'HUMAN_REVIEW', String(confidence))
      assert.equal(result.ruleId, 'G6')
    }
  })

  it('flags an invalid score on assistive actions without refusing them', () => {
    const result = evaluatePolicy({
      ...column('clean'),
      requestedAction: 'CLASSIFY',
      confidence: '95',
    })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.requiresHumanReview, true)
    assert.equal(result.confidenceState, 'invalid')
  })

  it('does not penalise an action that carries no score at all', () => {
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'ROUTE',
      categoryId: 'C001',
      policySource: CLEAN,
    })
    assert.equal(result.decision, 'ALLOW')
    assert.equal(result.requiresHumanReview, false)
    assert.equal(result.confidenceState, 'absent')
  })

  it('treats the threshold as inclusive', () => {
    const at = (confidence) =>
      evaluatePolicy({ ...column('clean'), requestedAction: 'AUTO_RESOLVE', confidence })
    assert.equal(at(85).decision, 'ALLOW')
    assert.equal(at(84.9).decision, 'HUMAN_REVIEW')
    assert.equal(at(84.9).ruleId, 'P4')
  })
})

// ===========================================================================
// GATE — actor and action authorization
// ===========================================================================

const ACTOR_EXPECTATIONS = {
  AI_SYSTEM: {
    CLASSIFY: ['ALLOW', 'G8'],
    ROUTE: ['ALLOW', 'G8'],
    SUGGEST_DUPLICATE: ['ALLOW', 'G8'],
    MERGE_DUPLICATE: ['HUMAN_REVIEW', 'P5'],
    NOTIFY: ['ALLOW', 'G8'],
    ESCALATE: ['ALLOW', 'G8'],
    AUTO_RESOLVE: ['ALLOW', 'G8'],
  },
  HUMAN_OFFICER: {
    CLASSIFY: ['ALLOW', 'G8'],
    ROUTE: ['ALLOW', 'G8'],
    SUGGEST_DUPLICATE: ['ALLOW', 'G8'],
    MERGE_DUPLICATE: ['HUMAN_REVIEW', 'P5'],
    NOTIFY: ['ALLOW', 'G8'],
    ESCALATE: ['ALLOW', 'G8'],
    AUTO_RESOLVE: ['BLOCK', 'A1'],
  },
  CITIZEN: {
    CLASSIFY: ['BLOCK', 'A1'],
    ROUTE: ['BLOCK', 'A1'],
    SUGGEST_DUPLICATE: ['BLOCK', 'A1'],
    MERGE_DUPLICATE: ['BLOCK', 'A1'],
    NOTIFY: ['BLOCK', 'A1'],
    ESCALATE: ['HUMAN_REVIEW', 'A2'],
    AUTO_RESOLVE: ['BLOCK', 'A1'],
  },
}

describe('gate: actor and action authorization', () => {
  for (const actor of ACTORS) {
    for (const action of ACTIONS) {
      it(`${actor} / ${action}`, () => {
        const [decision, ruleId] = ACTOR_EXPECTATIONS[actor][action]
        const result = evaluatePolicy({
          ...column('clean'),
          ...VERIFIED,
          actor,
          requestedAction: action,
        })
        assert.equal(result.decision, decision)
        assert.equal(result.ruleId, ruleId)
      })
    }
  }

  it('blocks an unrecognised action before anything else', () => {
    for (const action of ['RESOLVE', 'auto_resolve', '', null, 42, 'UNKNOWN_ACTION']) {
      const result = evaluatePolicy({ ...column('clean'), requestedAction: action })
      assert.equal(result.decision, 'BLOCK', String(action))
      assert.equal(result.ruleId, 'G1')
      assert.equal(result.requiresHumanReview, true)
    }
  })

  it('blocks an unrecognised actor', () => {
    for (const actor of ['SUPERUSER', 'admin', '', null, 42, 'UNKNOWN_ACTOR']) {
      const result = evaluatePolicy({
        ...column('clean'),
        actor,
        requestedAction: 'CLASSIFY',
      })
      assert.equal(result.decision, 'BLOCK', String(actor))
      assert.equal(result.ruleId, 'G2')
      assert.equal(result.requiresHumanReview, true)
    }
  })

  it('names the sentinels nothing: they are not actors or actions', () => {
    assert.ok(!ACTORS.includes('UNKNOWN_ACTOR'))
    assert.ok(!ACTIONS.includes('UNKNOWN_ACTION'))
    assert.equal(authorizationFor('UNKNOWN_ACTOR', 'CLASSIFY'), 'BLOCK')
    assert.equal(authorizationFor('AI_SYSTEM', 'UNKNOWN_ACTION'), 'BLOCK')
  })

  it('checks the action before the actor', () => {
    const result = evaluatePolicy({
      ...column('clean'),
      actor: 'SUPERUSER',
      requestedAction: 'NOPE',
    })
    assert.equal(result.ruleId, 'G1')
  })

  it('authorization precedes category policy', () => {
    const result = evaluatePolicy({
      ...column('sensitive'),
      actor: 'CITIZEN',
      requestedAction: 'AUTO_RESOLVE',
    })
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'A1', 'A1 must win over P1')
  })

  it('an unknown actor outranks the escalation exception', () => {
    const result = evaluatePolicy({
      ...column('unknown'),
      actor: 'SUPERUSER',
      requestedAction: 'ESCALATE',
    })
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'G2')
  })

  it('a citizen escalation is reviewed, never performed', () => {
    for (const name of COLUMNS) {
      const result = evaluatePolicy({
        ...column(name),
        actor: 'CITIZEN',
        requestedAction: 'ESCALATE',
      })
      assert.equal(result.decision, 'HUMAN_REVIEW', name)
      assert.equal(result.ruleId, 'A2')
    }
  })

  it('an officer cannot auto-resolve even a perfectly clean case', () => {
    const result = evaluatePolicy({
      ...column('clean'),
      actor: 'HUMAN_OFFICER',
      requestedAction: 'AUTO_RESOLVE',
      confidence: 100,
    })
    assert.equal(result.decision, 'BLOCK')
    assert.equal(result.ruleId, 'A1')
  })
})

// ===========================================================================
// GATE — duplicate merge
// ===========================================================================

describe('gate: duplicate merge', () => {
  it('is never allowed, for any actor, category or confidence', () => {
    for (const actor of ACTORS) {
      for (const name of COLUMNS) {
        for (const confidence of [0, 50, 85, 100, undefined, NaN]) {
          const result = evaluatePolicy({
            ...column(name),
            actor,
            requestedAction: 'MERGE_DUPLICATE',
            confidence,
          })
          assert.notEqual(result.decision, 'ALLOW', `${actor}/${name}/${confidence}`)
          assert.equal(result.requiresHumanReview, true)
        }
      }
    }
  })

  it('reports P5 for an authorised actor regardless of confidence', () => {
    for (const actor of ['AI_SYSTEM', 'HUMAN_OFFICER']) {
      for (const confidence of [0, 50, 85, 100]) {
        const result = evaluatePolicy({
          ...column('clean'),
          actor,
          requestedAction: 'MERGE_DUPLICATE',
          confidence,
        })
        assert.equal(result.decision, 'HUMAN_REVIEW')
        assert.equal(result.ruleId, 'P5')
      }
    }
  })
})

describe('gate: hostile input', () => {
  it('fails closed on a non-object input', () => {
    for (const input of [null, undefined, 'CLASSIFY', 42, []]) {
      const result = evaluatePolicy(input)
      assert.equal(result.decision, 'BLOCK')
      assert.equal(result.ruleId, 'G1')
    }
  })

  it('returns a frozen result', () => {
    const result = evaluatePolicy({ ...column('clean'), requestedAction: 'CLASSIFY' })
    assert.equal(Object.isFrozen(result), true)
  })

  it('is deterministic', () => {
    const input = { ...column('sensitive'), requestedAction: 'AUTO_RESOLVE' }
    const first = evaluatePolicy(input)
    const second = evaluatePolicy(input)
    assert.deepEqual({ ...first }, { ...second })
  })
})

// ===========================================================================
// AUDIT — mandatory fields
// ===========================================================================

describe('audit: mandatory fields', () => {
  it('builds a record from a valid context', () => {
    const record = buildAuditRecord(baseAudit())
    assert.equal(record.actor, 'AI_SYSTEM')
    assert.equal(record.action, 'CLASSIFY')
    assert.equal(record.decision, 'ALLOW')
    assert.equal(record.ruleId, 'G8')
    assert.equal(record.summary, 'Allowed: no policy rule required intervention.')
    assert.equal(record.requiresHumanReview, false)
    assert.equal(record.anonymiseIdentity, false)
  })

  it('rejects a missing or malformed mandatory field', () => {
    const fields = [
      'actor',
      'at',
      'action',
      'decision',
      'ruleId',
      'requiresHumanReview',
      'anonymiseIdentity',
    ]
    for (const field of fields) {
      for (const bad of [undefined, null, 42, {}, []]) {
        assert.throws(
          () => buildAuditRecord(baseAudit({ [field]: bad })),
          AuditValidationError,
          `${field} = ${String(bad)}`,
        )
      }
    }
  })

  it('rejects REJECT, which is not a decision this system can make', () => {
    assert.throws(() => buildAuditRecord(baseAudit({ decision: 'REJECT' })), AuditValidationError)
    assert.throws(() => buildAuditRecord(baseAudit({ decision: 'allow' })), AuditValidationError)
  })

  it('rejects a retired rule id', () => {
    for (const retired of RETIRED_RULE_IDS) {
      assert.throws(() => buildAuditRecord(baseAudit({ ruleId: retired })), AuditValidationError)
    }
  })

  it('rejects an unknown rule id', () => {
    for (const ruleId of ['G9', 'p1', '', 'P1 ']) {
      assert.throws(() => buildAuditRecord(baseAudit({ ruleId })), AuditValidationError)
    }
  })

  it('demands real booleans for the two flags', () => {
    for (const field of ['requiresHumanReview', 'anonymiseIdentity']) {
      for (const bad of ['true', 1, 0, 'false']) {
        assert.throws(() => buildAuditRecord(baseAudit({ [field]: bad })), AuditValidationError)
      }
    }
  })

  it('rejects a non-object context', () => {
    for (const context of [null, undefined, 'x', 42, []]) {
      assert.throws(() => buildAuditRecord(context), AuditValidationError)
    }
  })

  it('names the field but never the value in the error', () => {
    for (const probe of PROBES) {
      try {
        buildAuditRecord(baseAudit({ actor: probe, decision: 'ALLOW' }))
        assert.fail('should have thrown')
      } catch (error) {
        assert.ok(error instanceof AuditValidationError)
        assert.equal(error.field, 'actor')
        assert.ok(!error.message.includes(probe.slice(0, 40)), 'value leaked into the message')
      }
    }
  })

  it('has a summary template for every rule id', () => {
    for (const ruleId of RULE_IDS) {
      const record = buildAuditRecord(
        baseAudit({ ruleId, decision: 'HUMAN_REVIEW', requiresHumanReview: true }),
      )
      assert.ok(record.summary.length > 0, ruleId)
      assert.ok(record.summary.length <= MAX_SUMMARY_LENGTH, ruleId)
    }
  })
})

// ===========================================================================
// AUDIT — blocked unknown actors and actions
// ===========================================================================

describe('audit: blocked unknown actors and actions', () => {
  const blocked = (overrides) =>
    buildAuditRecord(
      baseAudit({ decision: 'BLOCK', requiresHumanReview: true, ...overrides }),
    )

  it('records an unrecognised action as UNKNOWN_ACTION under G1', () => {
    const record = blocked({ ruleId: 'G1', action: '<script>alert(1)</script>' })
    assert.equal(record.action, 'UNKNOWN_ACTION')
    assert.equal(record.decision, 'BLOCK')
    assert.equal(record.ruleId, 'G1')
    assert.equal(record.summary, 'Blocked: the requested action was not recognised.')
  })

  it('records an unrecognised actor as UNKNOWN_ACTOR under G2', () => {
    const record = blocked({ ruleId: 'G2', actor: "'; DROP TABLE users;--" })
    assert.equal(record.actor, 'UNKNOWN_ACTOR')
    assert.equal(record.decision, 'BLOCK')
    assert.equal(record.ruleId, 'G2')
    assert.equal(record.summary, 'Blocked: the requesting actor was not recognised.')
  })

  it('covers both fields at once, because G1 precedes G2', () => {
    const record = blocked({ ruleId: 'G1', actor: 'SUPERUSER', action: 'DELETE_EVERYTHING' })
    assert.equal(record.actor, 'UNKNOWN_ACTOR')
    assert.equal(record.action, 'UNKNOWN_ACTION')
  })

  it('leaks no part of the original values', () => {
    for (const probe of PROBES) {
      const record = blocked({ ruleId: 'G1', actor: probe, action: probe })
      const serialised = JSON.stringify(record)
      assert.ok(!serialised.includes(probe.slice(0, 40)), `leaked: ${probe.slice(0, 20)}`)
      assert.equal(record.actor, 'UNKNOWN_ACTOR')
      assert.equal(record.action, 'UNKNOWN_ACTION')
    }
  })

  it('refuses the sentinels outside the G1/G2 block licence', () => {
    assert.throws(
      () => buildAuditRecord(baseAudit({ actor: 'SUPERUSER', decision: 'ALLOW', ruleId: 'G8' })),
      AuditValidationError,
    )
    assert.throws(
      () =>
        buildAuditRecord(
          baseAudit({ actor: 'SUPERUSER', decision: 'BLOCK', requiresHumanReview: true, ruleId: 'P1' }),
        ),
      AuditValidationError,
    )
    assert.throws(
      () =>
        buildAuditRecord(
          baseAudit({ actor: 'SUPERUSER', decision: 'HUMAN_REVIEW', requiresHumanReview: true, ruleId: 'G1' }),
        ),
      AuditValidationError,
    )
  })

  it('round-trips a real blocked gate decision into a record', () => {
    for (const [actor, action] of [
      ['SUPERUSER', 'CLASSIFY'],
      ['AI_SYSTEM', 'DELETE_EVERYTHING'],
    ]) {
      const result = evaluatePolicy({ ...column('clean'), actor, requestedAction: action })
      assert.equal(result.decision, 'BLOCK')
      const record = buildAuditRecord({
        actor,
        action,
        at: '2026-12-13T10:30:00.000Z',
        decision: result.decision,
        ruleId: result.ruleId,
        requiresHumanReview: result.requiresHumanReview,
        anonymiseIdentity: result.anonymiseIdentity,
      })
      assert.equal(record.decision, 'BLOCK')
      assert.ok(record.actor === 'UNKNOWN_ACTOR' || record.action === 'UNKNOWN_ACTION')
    }
  })
})

// ===========================================================================
// AUDIT — timestamps
// ===========================================================================

describe('audit: timestamps', () => {
  it('accepts both canonical forms and normalises to milliseconds', () => {
    assert.equal(
      buildAuditRecord(baseAudit({ at: '2026-12-13T10:30:00.000Z' })).at,
      '2026-12-13T10:30:00.000Z',
    )
    assert.equal(
      buildAuditRecord(baseAudit({ at: '2026-12-13T10:30:00Z' })).at,
      '2026-12-13T10:30:00.000Z',
    )
  })

  it('always stores a millisecond form that round-trips', () => {
    for (const at of ['2026-12-13T10:30:00Z', '2026-12-13T10:30:00.123Z', '2024-02-29T00:00:00Z']) {
      const record = buildAuditRecord(baseAudit({ at }))
      assert.match(record.at, /\.\d{3}Z$/)
      assert.equal(new Date(record.at).toISOString(), record.at)
    }
  })

  it('accepts a real leap day and rejects an imaginary one', () => {
    assert.ok(buildAuditRecord(baseAudit({ at: '2024-02-29T00:00:00Z' })))
    assert.throws(
      () => buildAuditRecord(baseAudit({ at: '2026-02-29T00:00:00Z' })),
      AuditValidationError,
    )
  })

  it('rejects impossible calendar dates', () => {
    for (const at of [
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-32T00:00:00Z',
      '2026-00-10T00:00:00Z',
      '2026-12-00T00:00:00Z',
    ]) {
      assert.throws(() => buildAuditRecord(baseAudit({ at })), AuditValidationError, at)
    }
  })

  it('rejects impossible times', () => {
    for (const at of ['2026-12-13T25:00:00Z', '2026-12-13T10:60:00Z', '2026-12-13T10:30:60Z']) {
      assert.throws(() => buildAuditRecord(baseAudit({ at })), AuditValidationError, at)
    }
  })

  it('rejects timezone offsets, demanding UTC', () => {
    for (const at of [
      '2026-12-13T10:30:00+05:30',
      '2026-12-13T10:30:00-08:00',
      '2026-12-13T10:30:00+00:00',
      '2026-12-13T10:30:00.000+05:30',
    ]) {
      assert.throws(() => buildAuditRecord(baseAudit({ at })), AuditValidationError, at)
    }
  })

  it('rejects a missing timezone and other near-miss formats', () => {
    for (const at of [
      '2026-12-13T10:30:00',
      '2026-12-13 10:30:00Z',
      '2026-12-13',
      '2026-12-13T10:30Z',
      '2026-12-13T10:30:00.1Z',
      '2026-12-13T10:30:00.123456Z',
      '2026-12-13T10:30:00.000z',
      ' 2026-12-13T10:30:00.000Z ',
      '+012026-12-13T10:30:00.000Z',
    ]) {
      assert.throws(() => buildAuditRecord(baseAudit({ at })), AuditValidationError, at)
    }
  })

  it('rejects non-string timestamps', () => {
    for (const at of [new Date(), Date.now(), 0, '', null, undefined]) {
      assert.throws(() => buildAuditRecord(baseAudit({ at })), AuditValidationError)
    }
  })

  it('names only the field when a timestamp is rejected', () => {
    try {
      buildAuditRecord(baseAudit({ at: '2026-02-30T00:00:00Z' }))
      assert.fail('should have thrown')
    } catch (error) {
      assert.equal(error.field, 'at')
      assert.ok(!error.message.includes('2026-02-30'))
    }
  })
})

// ===========================================================================
// AUDIT — optional fields
// ===========================================================================

describe('audit: optional fields', () => {
  it('keeps valid values', () => {
    const record = buildAuditRecord(
      baseAudit({
        agent: 'triage-agent',
        model: 'gpt-4o-mini',
        confidence: 92.5,
        categoryId: 'C018',
        recordId: 'GRV-2026-1037',
        traceId: 'a1b2c3d4-e5f6',
        recipientVerifiedAsserted: true,
        recipientVerificationSource: 'SERVER_SESSION',
      }),
    )
    assert.equal(record.agent, 'triage-agent')
    assert.equal(record.model, 'gpt-4o-mini')
    assert.equal(record.confidence, 92.5)
    assert.equal(record.categoryId, 'C018')
    assert.equal(record.recordId, 'GRV-2026-1037')
    assert.equal(record.traceId, 'a1b2c3d4-e5f6')
    assert.equal(record.recipientVerifiedAsserted, true)
    assert.equal(record.recipientVerificationSource, 'SERVER_SESSION')
    assert.deepEqual(record.droppedFields, [])
  })

  it('treats absent as absent, not as invalid', () => {
    const record = buildAuditRecord(baseAudit({ agent: null, model: undefined }))
    assert.equal(record.agent, null)
    assert.equal(record.model, null)
    assert.deepEqual(record.droppedFields, [])
  })

  it('nulls an invalid value and names the field as dropped', () => {
    const invalid = {
      agent: 'Triage Agent',
      model: '28.6139',
      confidence: '92',
      categoryId: 'C001; DROP TABLE',
      recordId: 'GRV 2026 1037',
      traceId: 'trace@example.com',
      recipientVerifiedAsserted: 'true',
      recipientVerificationSource: 'REQUEST_BODY',
    }
    const record = buildAuditRecord(baseAudit(invalid))
    for (const field of Object.keys(invalid)) {
      assert.equal(record[field], null, field)
      assert.ok(record.droppedFields.includes(field), field)
    }
    assert.deepEqual(record.droppedFields, [...record.droppedFields].sort())
  })

  it('rejects an out-of-range or non-finite confidence', () => {
    for (const confidence of [-1, 101, NaN, Infinity, '85']) {
      const record = buildAuditRecord(baseAudit({ confidence }))
      assert.equal(record.confidence, null, String(confidence))
      assert.ok(record.droppedFields.includes('confidence'))
    }
  })

  it('accepts only trusted verification sources', () => {
    for (const source of TRUSTED_RECIPIENT_SOURCES) {
      assert.equal(
        buildAuditRecord(baseAudit({ recipientVerificationSource: source }))
          .recipientVerificationSource,
        source,
      )
    }
    for (const source of UNTRUSTED_RECIPIENT_SOURCES) {
      const record = buildAuditRecord(baseAudit({ recipientVerificationSource: source }))
      assert.equal(record.recipientVerificationSource, null, source)
    }
  })

  it('keeps the record usable when an optional field is malformed', () => {
    const record = buildAuditRecord(baseAudit({ traceId: 'A'.repeat(500) }))
    assert.equal(record.traceId, null)
    assert.equal(record.ruleId, 'G8')
    assert.equal(record.actor, 'AI_SYSTEM')
  })
})

// ===========================================================================
// AUDIT — hostile payloads
// ===========================================================================

const OPTIONAL_STRING_FIELDS = [
  'agent',
  'model',
  'categoryId',
  'recordId',
  'traceId',
  'recipientVerificationSource',
]

describe('audit: hostile payloads', () => {
  it('drops every probe from every optional string field', () => {
    for (const field of OPTIONAL_STRING_FIELDS) {
      for (const probe of PROBES) {
        const record = buildAuditRecord(baseAudit({ [field]: probe }))
        assert.equal(record[field], null, `${field} <- ${probe.slice(0, 20)}`)
        assert.ok(record.droppedFields.includes(field))
      }
    }
  })

  it('leaks no probe into the serialised record, whatever the field', () => {
    for (const field of OPTIONAL_STRING_FIELDS) {
      for (const probe of PROBES) {
        const serialised = JSON.stringify(buildAuditRecord(baseAudit({ [field]: probe })))
        assert.ok(!serialised.includes(probe.slice(0, 40)), `${field} leaked`)
      }
    }
  })

  it('throws when a probe lands in a mandatory string field', () => {
    for (const field of ['actor', 'at', 'action', 'decision', 'ruleId']) {
      for (const probe of PROBES) {
        assert.throws(
          () => buildAuditRecord(baseAudit({ [field]: probe })),
          AuditValidationError,
          `${field} <- ${probe.slice(0, 20)}`,
        )
      }
    }
  })

  it('ignores a caller-supplied summary entirely', () => {
    const record = buildAuditRecord(baseAudit({ summary: '<script>alert(1)</script>' }))
    assert.equal(record.summary, 'Allowed: no policy rule required intervention.')
    assert.equal(record.unknownFieldCount, 1)
  })

  it('drops narrative and personal context without naming it', () => {
    const record = buildAuditRecord(
      baseAudit({
        reasoning: 'the citizen at House 14 reported a leak',
        complaintText: 'water has been leaking for 3 days',
        citizenEmail: 'citizen.person@example.com',
        citizenPhone: '+91 98765 43210',
        locality: '28.6139, 77.2090',
        rawLlmResponse: '{"category":"C001"}',
      }),
    )
    const serialised = JSON.stringify(record)
    for (const needle of [
      'House 14',
      'leaking',
      'citizen.person@example.com',
      '98765',
      '28.6139',
      'rawLlmResponse',
      'citizenEmail',
    ]) {
      assert.ok(!serialised.includes(needle), `leaked: ${needle}`)
    }
    assert.equal(record.unknownFieldCount, 6)
  })

  it('counts unknown keys without ever recording their names', () => {
    const context = baseAudit()
    for (let i = 0; i < 200; i += 1) context[`extra_${i}`] = 'x'
    context['someone@example.com'] = 'x'
    const record = buildAuditRecord(context)
    const serialised = JSON.stringify(record)
    assert.equal(record.unknownFieldCount, 201)
    assert.ok(!serialised.includes('someone@example.com'))
    assert.ok(!serialised.includes('extra_0'))
  })

  it('refuses prototype-reaching key names', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const context = baseAudit()
      Object.defineProperty(context, key, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      })
      assert.throws(() => buildAuditRecord(context), AuditValidationError, key)
    }
    assert.equal({}.polluted, undefined)
    assert.equal(Object.prototype.polluted, undefined)
  })

  it('truncates any summary to the documented limit', () => {
    const record = buildAuditRecord(
      baseAudit({ ruleId: 'P1', decision: 'BLOCK', requiresHumanReview: true, categoryId: 'C018' }),
    )
    assert.ok(record.summary.length <= MAX_SUMMARY_LENGTH)
    assert.ok(record.summary.includes('C018'))
  })

  it('renders a rejected category id as "unknown" rather than interpolating it', () => {
    const record = buildAuditRecord(
      baseAudit({
        ruleId: 'P1',
        decision: 'BLOCK',
        requiresHumanReview: true,
        categoryId: 'C001; DROP TABLE',
      }),
    )
    assert.ok(record.summary.includes('unknown'))
    assert.ok(!record.summary.includes('DROP TABLE'))
  })

  it('renders a rejected confidence as "unavailable"', () => {
    const record = buildAuditRecord(
      baseAudit({ ruleId: 'P4', decision: 'HUMAN_REVIEW', requiresHumanReview: true, confidence: '12' }),
    )
    assert.ok(record.summary.includes('unavailable'))
  })
})

// ===========================================================================
// AUDIT — record shape
// ===========================================================================

describe('audit: record shape', () => {
  it('always has exactly the eighteen documented keys', () => {
    const records = [
      buildAuditRecord(baseAudit()),
      buildAuditRecord(
        baseAudit({ decision: 'BLOCK', ruleId: 'G1', requiresHumanReview: true, action: 'NOPE' }),
      ),
      buildAuditRecord(
        baseAudit({ decision: 'BLOCK', ruleId: 'G2', requiresHumanReview: true, actor: 'NOPE' }),
      ),
      buildAuditRecord(baseAudit({ agent: 'triage-agent', traceId: 'bad trace' })),
    ]
    for (const record of records) {
      assert.deepEqual(Object.keys(record).sort(), [...AUDIT_RECORD_KEYS].sort())
      assert.equal(Object.keys(record).length, 18)
    }
  })

  it('is frozen and cannot be mutated', () => {
    const record = buildAuditRecord(baseAudit())
    assert.equal(Object.isFrozen(record), true)
    try {
      record.decision = 'BLOCK'
    } catch {
      // strict mode throws; either way the value must not change
    }
    assert.equal(record.decision, 'ALLOW')
    assert.equal(Object.isFrozen(record.droppedFields), true)
  })

  it('has a null prototype', () => {
    assert.equal(Object.getPrototypeOf(buildAuditRecord(baseAudit())), null)
  })

  it('never leaves a mandatory field null', () => {
    const record = buildAuditRecord(baseAudit())
    for (const field of [
      'actor',
      'at',
      'action',
      'decision',
      'ruleId',
      'summary',
      'requiresHumanReview',
      'anonymiseIdentity',
      'droppedFields',
      'unknownFieldCount',
    ]) {
      assert.notEqual(record[field], null, field)
      assert.notEqual(record[field], undefined, field)
    }
  })
})

// ===========================================================================
// GATE against the real category master
// ===========================================================================

// Reads the development CSVs only. No database is opened and nothing is
// loaded; this is the same in-memory path lookup.test.js uses.
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const realLookups = buildLookupsFromRows({
  categories: applySchema(
    CATEGORY_MASTER_SCHEMA,
    readCsvFile(path.join(PROJECT_ROOT, 'grievance_category_master.csv'), {
      requiredColumns: CATEGORY_MASTER_SCHEMA.required,
    }).rows,
  ),
  departments: applySchema(
    DEPARTMENT_DIRECTORY_SCHEMA,
    readCsvFile(path.join(PROJECT_ROOT, 'department_directory.csv'), {
      requiredColumns: DEPARTMENT_DIRECTORY_SCHEMA.required,
    }).rows,
  ),
})

describe('gate: the real category master', () => {
  it('accepts getPolicyFlags output for all 30 categories', () => {
    const categories = realLookups.getAllCategories()
    assert.equal(categories.length, 30)
    for (const category of categories) {
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'CLASSIFY',
        categoryId: category.category_id,
        policySource: realLookups.getPolicyFlags(category.category_id),
        confidence: 99,
      })
      assert.equal(result.ruleId, 'G8', category.category_id)
      assert.equal(result.categoryKnown, true)
    }
  })

  it('blocks automated resolution on every sensitive category', () => {
    const sensitive = realLookups
      .getAllCategories()
      .filter((category) => category.sensitive)
      .map((category) => category.category_id)
    assert.deepEqual(sensitive, ['C010', 'C017', 'C018', 'C026', 'C030'])
    for (const categoryId of sensitive) {
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId,
        policySource: realLookups.getPolicyFlags(categoryId),
        confidence: 100,
      })
      assert.equal(result.decision, 'BLOCK', categoryId)
      assert.equal(result.ruleId, 'P1')
      assert.equal(result.anonymiseIdentity, true)
    }
  })

  it('never auto-resolves a category the master forbids', () => {
    for (const category of realLookups.getAllCategories()) {
      const flags = realLookups.getPolicyFlags(category.category_id)
      if (flags.autoResolutionAllowed) continue
      const result = evaluatePolicy({
        actor: 'AI_SYSTEM',
        requestedAction: 'AUTO_RESOLVE',
        categoryId: category.category_id,
        policySource: flags,
        confidence: 100,
      })
      assert.equal(result.decision, 'BLOCK', category.category_id)
      assert.ok(['P1', 'P2'].includes(result.ruleId))
    }
  })

  it('fails closed on a category id the master does not contain', () => {
    assert.equal(realLookups.getPolicyFlags('C999'), null)
    const result = evaluatePolicy({
      actor: 'AI_SYSTEM',
      requestedAction: 'AUTO_RESOLVE',
      categoryId: 'C999',
      policySource: realLookups.getPolicyFlags('C999'),
      confidence: 100,
    })
    assert.equal(result.decision, 'HUMAN_REVIEW')
    assert.equal(result.ruleId, 'G4c')
  })
})

describe('config: the wired threshold', () => {
  it('is always finite and inside the documented range', () => {
    assert.ok(Number.isFinite(config.policy.autoResolutionThreshold))
    assert.ok(config.policy.autoResolutionThreshold >= MIN_THRESHOLD)
    assert.ok(config.policy.autoResolutionThreshold <= MAX_THRESHOLD)
    assert.ok(
      ['default', 'env', 'invalid-env-using-default'].includes(config.policy.thresholdSource),
    )
  })
})

// ===========================================================================
// GATE + AUDIT together
// ===========================================================================

describe('gate and audit together', () => {
  it('every gate outcome produces a valid audit record', () => {
    let built = 0
    for (const action of [...ACTIONS, 'NOPE']) {
      for (const name of COLUMNS) {
        for (const actor of [...ACTORS, 'SUPERUSER']) {
          const result = evaluatePolicy({
            ...column(name),
            ...VERIFIED,
            actor,
            requestedAction: action,
          })
          const record = buildAuditRecord({
            actor,
            action,
            at: '2026-12-13T10:30:00.000Z',
            decision: result.decision,
            ruleId: result.ruleId,
            requiresHumanReview: result.requiresHumanReview,
            anonymiseIdentity: result.anonymiseIdentity,
            categoryId: column(name).categoryId,
            confidence: 95,
          })
          assert.equal(record.decision, result.decision)
          assert.equal(record.ruleId, result.ruleId)
          assert.ok(record.summary.length > 0)
          built += 1
        }
      }
    }
    assert.equal(built, 8 * 4 * 4)
  })
})
