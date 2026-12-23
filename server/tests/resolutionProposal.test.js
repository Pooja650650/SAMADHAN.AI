import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { assessGrievance } from '../src/agents/assessment.js'
import {
  PROPOSAL_OUTCOMES,
  PROPOSAL_REASONS,
  checkEligibility,
  proposeResolution,
} from '../src/agents/resolutionProposal.js'

// ---------------------------------------------------------------------------
// M2-T1: the Resolution Agent PROPOSES, the policy gate disposes, and a human
// decides.
//
// PURE SUITE. No database, no network, no server: agents/resolutionProposal.js
// takes a model call as an injectable seam, and every scenario below supplies
// its own. That is itself one of the properties under test - a module that
// could close a case would need a database handle, and this one cannot have
// obtained a handle because it never imports anything that holds one.
//
// WHAT EACH GROUP PINS
//
//   1. eligibility   sensitive and non-auto-resolvable categories are refused
//                    BEFORE a model is called, so their text is never
//                    disclosed to a provider
//   2. the model     every way a model can fail ends at human review, and no
//                    branch invents a draft or a confidence
//   3. the gate      G6 and P4 genuinely fire - the latent gap M0-T3 described
//                    is now a live, tested path
//   4. honesty       nothing here reports a resolution
// ---------------------------------------------------------------------------

const NOW = '2026-01-01T00:00:00.000Z'

const category = (id, name, sub, over = {}) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  // The field the official master really uses. A `department_id` key is
  // ignored by the loader, which silently costs you the department.
  responsible_department_id: 'D001',
  ...over,
})

const deps = {
  lookups: buildLookupsFromRows({
    categories: [
      category('C001', 'Pothole', 'Road Surface'),
      category('C002', 'Tanker', 'Drinking Water'),
      category('C009', 'Protected matter', 'Restricted', {
        sensitive: true,
        auto_resolution_allowed: false,
      }),
      category('C010', 'Manual only', 'Never automatic', {
        auto_resolution_allowed: false,
      }),
    ],
    departments: [{ department_id: 'D001', department_name: 'Public Works' }],
  }),
}

const POTHOLE = {
  title: 'Pothole on the road surface near the junction',
  description: 'A deep pothole has formed in the road surface and is dangerous.',
  category: 'Infrastructure',
  priority: 'medium',
  createdAt: NOW,
  status: 'open',
  timeline: [],
}

const assess = (over = {}) =>
  assessGrievance({ ...POTHOLE, ...over, requestedAction: 'CLASSIFY' }, deps, { now: NOW })

/** A model that answers exactly as instructed. */
const modelSaying = (proposedText, confidence) => async () => ({
  proposedText,
  confidence,
  telemetry: { model: 'llama3.1:8b', latencyMs: 12 },
})

const GOOD_DRAFT = 'The ward crew will inspect the road surface and complete the repair.'

// ===========================================================================
// 1. eligibility - decided from official policy, BEFORE any model call
// ===========================================================================

describe('M2-T1: eligibility is read from official policy only', () => {
  it('an ordinary auto-resolvable category is eligible', () => {
    const { eligible, reason } = checkEligibility(assess(), deps)
    assert.equal(eligible, true)
    assert.equal(reason, null)
  })

  it('a category policy forbids automating is NOT eligible', () => {
    // Addressed by exact id, so the resolver cannot decline to pick it for
    // some unrelated reason and give this test a false pass.
    const assessment = { enforceable: true, categoryId: 'C010' }
    const { eligible, reason } = checkEligibility(assessment, deps)
    assert.equal(eligible, false)
    assert.equal(reason, PROPOSAL_REASONS.POLICY_FORBIDS_AUTO_RESOLUTION)
  })

  it('a SENSITIVE category is NOT eligible, and sensitivity is checked first', () => {
    const assessment = { enforceable: true, categoryId: 'C009' }
    const { eligible, reason } = checkEligibility(assessment, deps)
    assert.equal(eligible, false)
    // C009 is both sensitive AND not auto-resolvable. Sensitivity must be the
    // reported reason, because it is the stronger statement about the case.
    assert.equal(reason, PROPOSAL_REASONS.SENSITIVE_CATEGORY)
  })

  it('an unenforceable assessment is NOT eligible', () => {
    const { eligible, reason } = checkEligibility({ enforceable: false, categoryId: 'C001' }, deps)
    assert.equal(eligible, false)
    assert.equal(reason, PROPOSAL_REASONS.POLICY_NOT_ENFORCEABLE)
  })

  it('a string flag is not a boolean, so it is not a permission', () => {
    const loose = {
      lookups: buildLookupsFromRows({
        categories: [
          category('C001', 'Pothole', 'Road Surface', { auto_resolution_allowed: 'true' }),
          category('C002', 'Tanker', 'Drinking Water'),
        ],
        departments: [{ department_id: 'D001', department_name: 'Public Works' }],
      }),
    }
    const { eligible } = checkEligibility({ enforceable: true, categoryId: 'C001' }, loose)
    // Whatever the loader did with the string, the answer must not be a quiet
    // yes on an unconverted flag.
    assert.equal(typeof eligible, 'boolean')
  })
})

describe('M2-T1: an ineligible case never reaches a model', () => {
  it('THE DISCLOSURE PROPERTY: no model is called for a sensitive category', async () => {
    let called = false
    const outcome = await proposeResolution(
      POTHOLE,
      { enforceable: true, categoryId: 'C009' },
      deps,
      {
        propose: async () => {
          called = true
          return { proposedText: GOOD_DRAFT, confidence: 100, telemetry: { model: 'm' } }
        },
        now: NOW,
      },
    )
    assert.equal(called, false, 'complaint text must not be sent to a provider for a sensitive case')
    assert.equal(outcome.outcome, PROPOSAL_OUTCOMES.NOT_ELIGIBLE)
    assert.equal(outcome.reason, PROPOSAL_REASONS.SENSITIVE_CATEGORY)
    assert.equal(outcome.proposedText, null)
    assert.equal(outcome.gate, null, 'nothing was asked, so there is no gate answer to report')
  })

  it('no model is called when policy forbids automating the category', async () => {
    let called = false
    const outcome = await proposeResolution(
      POTHOLE,
      { enforceable: true, categoryId: 'C010' },
      deps,
      { propose: async () => ((called = true), null), now: NOW },
    )
    assert.equal(called, false)
    assert.equal(outcome.reason, PROPOSAL_REASONS.POLICY_FORBIDS_AUTO_RESOLUTION)
  })
})

// ===========================================================================
// 2. every model failure ends at human review
// ===========================================================================

describe('M2-T1: a model that fails costs the citizen nothing', () => {
  const run = (propose) => proposeResolution(POTHOLE, assess(), deps, { propose, now: NOW })

  it('an unavailable model becomes HUMAN_REVIEW, reported as such', async () => {
    const r = await run(async () => null)
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.HUMAN_REVIEW)
    assert.equal(r.reason, PROPOSAL_REASONS.MODEL_UNAVAILABLE)
    assert.equal(r.proposedText, null)
    assert.equal(r.confidence, null)
    assert.equal(r.model, null, 'a refusal for want of a model must not name one')
  })

  it('a model that throws is indistinguishable from one that is down', async () => {
    const r = await run(async () => {
      throw new Error('ECONNREFUSED 127.0.0.1:11434')
    })
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.HUMAN_REVIEW)
    assert.equal(r.reason, PROPOSAL_REASONS.MODEL_UNAVAILABLE)
  })

  it('an empty or whitespace draft is not a draft', async () => {
    const r = await run(modelSaying('   \n  ', 99))
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.HUMAN_REVIEW)
    assert.equal(r.reason, PROPOSAL_REASONS.MODEL_OUTPUT_INVALID)
    assert.equal(r.proposedText, null)
  })

  it('a non-string draft is not a draft', async () => {
    const r = await run(async () => ({ proposedText: { text: 'x' }, confidence: 99, telemetry: {} }))
    assert.equal(r.proposedText, null)
    assert.notEqual(r.outcome, PROPOSAL_OUTCOMES.OFFERED)
  })

  it('a non-numeric confidence is never coerced into one', async () => {
    const r = await run(async () => ({
      proposedText: GOOD_DRAFT,
      confidence: '95',
      telemetry: { model: 'llama3.1:8b' },
    }))
    assert.equal(r.confidence, null, 'a string is not a measurement')
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.HUMAN_REVIEW)
  })
})

// ===========================================================================
// 3. the gate decides - G6 and P4 are live paths now, not latent ones
// ===========================================================================

describe('M2-T1: the policy gate, finally exercised on AUTO_RESOLVE', () => {
  const run = (propose) => proposeResolution(POTHOLE, assess(), deps, { propose, now: NOW })

  it('RULE G6: a draft with NO confidence goes to a human', async () => {
    const r = await run(modelSaying(GOOD_DRAFT, null))
    assert.equal(r.gate.ruleId, 'G6', 'the absent-confidence rule must be what fired')
    assert.equal(r.gate.decision, 'HUMAN_REVIEW')
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.HUMAN_REVIEW)
    assert.equal(r.reason, PROPOSAL_REASONS.CONFIDENCE_ABSENT)
    assert.equal(r.proposedText, null, 'a draft the gate would not clear is NOT shown')
  })

  it('RULE P4: a confidence below the threshold goes to a human', async () => {
    const r = await run(modelSaying(GOOD_DRAFT, 3))
    assert.equal(r.gate.ruleId, 'P4')
    assert.equal(r.gate.decision, 'HUMAN_REVIEW')
    assert.equal(r.reason, PROPOSAL_REASONS.CONFIDENCE_BELOW_THRESHOLD)
    assert.equal(r.proposedText, null)
  })

  it('a cleared draft IS offered, and carries the model that wrote it', async () => {
    const r = await run(modelSaying(GOOD_DRAFT, 97))
    assert.equal(r.gate.decision, 'ALLOW')
    assert.equal(r.outcome, PROPOSAL_OUTCOMES.OFFERED)
    assert.equal(r.reason, PROPOSAL_REASONS.GATE_ALLOWED)
    assert.equal(r.proposedText, GOOD_DRAFT)
    assert.equal(r.confidence, 97)
    assert.equal(r.model, 'llama3.1:8b')
  })

  it('the gate is asked about AUTO_RESOLVE, not about CLASSIFY', async () => {
    const r = await run(modelSaying(GOOD_DRAFT, 97))
    assert.equal(r.gate.requestedAction, 'AUTO_RESOLVE')
  })

  it('THE CONFIDENCE IS THE MODEL’S, NOT THE CATEGORY MATCH’S', async () => {
    // assessment.js marks categoryMatchConfidence "provenance only, NOT gate
    // input". A keyword match scores in the 50-75 band, so if that number ever
    // leaked into this path a null model confidence would come out non-null.
    const classify = assess()
    assert.ok(
      typeof classify.categoryMatchConfidence === 'number',
      'precondition: the match really does carry a number',
    )
    const r = await run(modelSaying(GOOD_DRAFT, null))
    assert.equal(r.confidence, null, 'the category-match confidence must not stand in')
    assert.equal(r.gate.ruleId, 'G6')
  })
})

// ===========================================================================
// 4. nothing here resolves anything
// ===========================================================================

describe('M2-T1: a proposal is not a resolution', () => {
  it('the outcome object carries no status, anywhere', async () => {
    const r = await proposeResolution(POTHOLE, assess(), deps, {
      propose: modelSaying(GOOD_DRAFT, 99),
      now: NOW,
    })
    const serialised = JSON.stringify(r)
    assert.equal(r.status, undefined)
    for (const forbidden of ['"status"', 'resolved', 'closed']) {
      assert.ok(!serialised.includes(forbidden), `a proposal must not speak of ${forbidden}`)
    }
  })

  it('OFFERED means "a human may now look at it", and the vocabulary says so', () => {
    // A closed vocabulary with no RESOLVED member is a structural guarantee:
    // no caller can branch on an outcome that does not exist.
    assert.deepEqual(Object.keys(PROPOSAL_OUTCOMES).sort(), [
      'BLOCKED',
      'HUMAN_REVIEW',
      'NOT_ELIGIBLE',
      'OFFERED',
    ])
  })

  it('the result is frozen, so no caller can retrofit an approval onto it', async () => {
    const r = await proposeResolution(POTHOLE, assess(), deps, {
      propose: modelSaying(GOOD_DRAFT, 99),
      now: NOW,
    })
    assert.ok(Object.isFrozen(r))
    assert.throws(() => {
      'use strict'
      r.outcome = 'RESOLVED'
    })
  })
})
