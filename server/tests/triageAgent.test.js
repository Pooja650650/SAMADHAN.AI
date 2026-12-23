import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Direct unit tests for the rule-based triage engine.
//
// agents/triage.js is pure: it imports only constants, touches no database, no
// network and no clock except in buildTriageEvent. Nothing here needs a
// fixture database or a mock.
//
// The pipeline suites already cover triage INDIRECTLY through runIntake. These
// tests pin the engine's own contract - the four detectors that the pipeline
// never calls directly, and the exact boundaries of the scoring rules - so a
// future change to the scoring cannot pass unnoticed.
// ---------------------------------------------------------------------------

import {
  buildTags,
  buildTriageEvent,
  detectCategory,
  detectPriority,
  detectSentiment,
  triageWithRules,
} from '../src/agents/triage.js'
import { DEPARTMENT_BY_CATEGORY, SLA_BY_PRIORITY } from '../src/constants.js'

// The engine matches lowercase keywords with String.includes, so every caller
// lowercases first. These tests do the same unless the point is the opposite.
const lower = (s) => s.toLowerCase()

describe('triage: detectCategory', () => {
  it('matches each category from its own vocabulary', () => {
    const cases = [
      ['a pothole on the road', 'Infrastructure'],
      ['the water tap is leaking', 'Water Supply'],
      ['garbage and sewage near the bin', 'Sanitation'],
      ['power outage, the transformer is sparking', 'Electricity'],
      ['stray dog chased a child near the school', 'Public Safety'],
    ]
    for (const [text, expected] of cases) {
      assert.equal(detectCategory(lower(text)), expected, text)
    }
  })

  it('returns the fallback when nothing matches', () => {
    assert.equal(detectCategory('aaaa bbbb cccc'), 'Infrastructure')
    assert.equal(detectCategory('aaaa bbbb cccc', 'Sanitation'), 'Sanitation')
  })

  it('the fallback wins only on a zero score, never over a real match', () => {
    // A single keyword beats the fallback.
    assert.equal(detectCategory('garbage', 'Infrastructure'), 'Sanitation')
  })

  it('picks the category with the most keyword hits', () => {
    // 'water', 'pipeline', 'leak' (3) beats 'road' (1).
    assert.equal(detectCategory('water pipeline leak beside the road'), 'Water Supply')
  })

  it('is case SENSITIVE: uppercase text matches nothing', () => {
    // Documents why every caller lowercases first. Not a defect - the engine's
    // contract is "give me lowercase text" - but a silent fallback otherwise.
    assert.equal(detectCategory('POTHOLE ON THE ROAD', 'Sanitation'), 'Sanitation')
    assert.equal(detectCategory('pothole on the road', 'Sanitation'), 'Infrastructure')
  })

  it('resolves a tie in declaration order', () => {
    // 'road' (Infrastructure) and 'water' (Water Supply) each score 1.
    // `score > best.score` keeps the first, and Infrastructure is declared first.
    assert.equal(detectCategory('road water'), 'Infrastructure')
  })

  it('handles empty text without throwing', () => {
    assert.equal(detectCategory(''), 'Infrastructure')
    assert.equal(detectCategory('', 'Electricity'), 'Electricity')
  })
})

describe('triage: detectPriority', () => {
  // score = critical*2 + high - low
  // critical >= 2 OR score >= 5 -> critical ; score >= 2 -> high
  // score <= -1 -> low ; otherwise medium
  it('returns critical on two critical words', () => {
    assert.equal(detectPriority('a child near the school'), 'critical')
  })

  it('returns critical when the weighted score reaches 5', () => {
    // 'fire' (critical, 2) + 'damage' 'danger' 'outage' (high, 3) = 5
    assert.equal(detectPriority('fire damage danger outage'), 'critical')
  })

  it('returns high at a score of exactly 2', () => {
    // two high words, no critical, no low
    assert.equal(detectPriority('sewage overflow'), 'high')
  })

  it('returns medium when nothing scores', () => {
    assert.equal(detectPriority('nothing noteworthy here'), 'medium')
    assert.equal(detectPriority(''), 'medium')
  })

  it('returns low when a low word outweighs everything', () => {
    assert.equal(detectPriority('minor cosmetic suggestion'), 'low')
  })

  it('a low word can pull a single high word back to medium', () => {
    // high(1) - low(1) = 0 -> medium
    assert.equal(detectPriority('damage minor'), 'medium')
  })

  it('one critical word alone is not enough for critical', () => {
    // critical(1)*2 = 2 -> high, not critical
    assert.equal(detectPriority('fire'), 'high')
  })

  it('only ever returns a recognised priority', () => {
    const allowed = ['critical', 'high', 'medium', 'low']
    for (const text of ['', 'child school fire', 'minor', 'sewage', 'random words']) {
      assert.ok(allowed.includes(detectPriority(text)), text)
    }
  })
})

describe('triage: detectSentiment', () => {
  it('angry takes precedence over frustrated', () => {
    // 'unsafe' is angry, 'waiting' is frustrated; angry is checked first.
    assert.equal(detectSentiment('unsafe and waiting'), 'angry')
  })

  it('detects each sentiment from a single word', () => {
    assert.equal(detectSentiment('this is unacceptable'), 'angry')
    assert.equal(detectSentiment('i am frustrated'), 'frustrated')
    assert.equal(detectSentiment('please look into this'), 'neutral')
  })

  it('empty text is neutral', () => {
    assert.equal(detectSentiment(''), 'neutral')
  })

  it('only ever returns a recognised sentiment', () => {
    for (const text of ['', 'angry', 'waiting', 'nothing']) {
      assert.ok(['angry', 'frustrated', 'neutral'].includes(detectSentiment(text)), text)
    }
  })
})

describe('triage: buildTags', () => {
  it('always leads with the category and the priority label', () => {
    const tags = buildTags('', 'Water Supply', 'high')
    assert.equal(tags[0], 'water supply')
    assert.equal(tags[1], 'high priority')
  })

  it('adds a signal tag when its vocabulary appears', () => {
    assert.ok(buildTags('a child was hurt', 'Public Safety', 'critical').includes('public safety'))
    assert.ok(buildTags('sewage and illness', 'Sanitation', 'high').includes('health risk'))
    assert.ok(buildTags('many families affected', 'Water Supply', 'high').includes('multiple households'))
    assert.ok(buildTags('this happened again', 'Infrastructure', 'medium').includes('repeat complaint'))
    assert.ok(buildTags('dark at night', 'Infrastructure', 'high').includes('night visibility'))
  })

  it('caps the list at five tags', () => {
    const tags = buildTags(
      'a child at school, sewage illness, many families, again and again, dark at night',
      'Public Safety',
      'critical',
    )
    assert.equal(tags.length, 5)
  })

  it('de-duplicates, so a category that equals a signal appears once', () => {
    const tags = buildTags('a child near the school', 'Public Safety', 'critical')
    assert.equal(new Set(tags).size, tags.length)
    assert.equal(tags.filter((t) => t === 'public safety').length, 1)
  })

  it('returns only the two base tags when no signal matches', () => {
    assert.deepEqual(buildTags('', 'Electricity', 'low'), ['electricity', 'low priority'])
  })
})

describe('triage: triageWithRules', () => {
  const input = (over = {}) => ({
    title: 'Pothole on the main road',
    description: 'A deep pothole has formed near the bus stop.',
    location: 'Ward 7',
    ...over,
  })

  it('derives a complete, well-formed result', () => {
    const r = triageWithRules(input())
    // aiConfidence is deliberately absent - see the dedicated test below.
    assert.deepEqual(Object.keys(r).sort(), [
      'aiSummary', 'category', 'department', 'priority', 'sentiment', 'source', 'tags',
    ])
    assert.equal(r.source, 'rules')
    assert.equal(r.category, 'Infrastructure')
    assert.equal(r.department, DEPARTMENT_BY_CATEGORY.Infrastructure)
  })

  it('respectExplicit (default) keeps the citizen-supplied category and priority', () => {
    const r = triageWithRules(input({ category: 'Sanitation', priority: 'low' }))
    assert.equal(r.category, 'Sanitation')
    assert.equal(r.priority, 'low')
    assert.equal(r.department, DEPARTMENT_BY_CATEGORY.Sanitation)
  })

  it('respectExplicit:false re-derives both from the text', () => {
    const r = triageWithRules(input({ category: 'Sanitation', priority: 'low' }), {
      respectExplicit: false,
    })
    assert.equal(r.category, 'Infrastructure', 'the text is about a pothole')
    assert.notEqual(r.priority, 'low')
  })

  it('falls back to Unassigned for a department it does not know', () => {
    const r = triageWithRules(input({ category: 'Nonexistent Category' }))
    assert.equal(r.department, 'Unassigned')
  })

  it('prefers an explicitly supplied department over Unassigned', () => {
    const r = triageWithRules(input({ category: 'Nonexistent', department: 'Revenue' }))
    assert.equal(r.department, 'Revenue')
  })

  // M0-T3: this replaced a test that asserted "confidence stays inside the
  // documented 86..96 band". That band was the tell: a value derived from
  // `86 + min(10, tags.length * 2)` could never drop below 88, so it could
  // never fall under the 85 auto-resolution threshold, and the confidence gate
  // it was fed to could never refuse a rule-engine classification. The old
  // test pinned the defect in place and read as if it proved something.
  it('reports NO confidence, whatever the text contains', () => {
    const texts = [
      '',
      'a child at school sewage families again night', // every tag signal at once
      'pothole',
      'water leak near the school at night again for residents',
    ]
    for (const text of texts) {
      const r = triageWithRules(input({ title: text, description: text }))
      assert.equal(r.aiConfidence, undefined, `"${text}" produced a confidence`)
      assert.equal(Object.hasOwn(r, 'aiConfidence'), false, 'the key must be absent, not undefined')
    }
  })

  it('and the tag count cannot be read back out as a confidence by another name', () => {
    // Renaming the number would relocate the defect, not remove it.
    const r = triageWithRules(input())
    const suspects = Object.keys(r).filter((k) => /confidence|score|certainty|probability/i.test(k))
    assert.deepEqual(suspects, [], `these look like a confidence: ${suspects.join(', ')}`)
  })

  // -------------------------------------------------------------------------
  // The LATENT auto-resolution gap this change closes.
  //
  // READ THE SCOPE BEFORE READING THE ASSERTIONS. The gate's confidence rules
  // G6 and P4 live inside `if (action === 'AUTO_RESOLVE')` (policy/gate.js),
  // and NOTHING IN PRODUCTION REQUESTS AUTO_RESOLVE TODAY - the pipeline asks
  // for CLASSIFY at pipeline.js:499 and :792. So this test does not describe
  // what happens to a complaint today; on CLASSIFY the outcome is ALLOW/G8
  // both before and after this change. What it pins is the hole that WOULD
  // have opened the moment anything did request automated resolution.
  //
  // A RESOLVING LOOKUP FIXTURE IS ESSENTIAL HERE, and its absence is why the
  // first version of this test was worthless. With `{ lookups: null }` the
  // category never resolves, rule G4c fires first, and HUMAN_REVIEW comes back
  // for a reason that has nothing to do with confidence - so the assertions
  // passed with the fabricated value still in place and could not detect the
  // defect they were named for. Two real categories are supplied below so the
  // chain actually reaches the confidence rules.
  // -------------------------------------------------------------------------
  describe('the latent AUTO_RESOLVE gap', () => {
    const category = (id, name, sub) => ({
      category_id: id,
      category: name,
      subcategory: sub,
      sensitive: false,
      identity_hiding: false,
      auto_resolution_allowed: true,
      sla_days: 5,
      default_priority: 'medium',
    })

    const assessAutoResolve = async (aiConfidence) => {
      const { assessGrievance } = await import('../src/agents/assessment.js')
      const { buildLookupsFromRows } = await import('../src/data/lookup.js')
      const lookups = buildLookupsFromRows({
        categories: [
          category('C001', 'Pothole', 'Road Surface'),
          category('C002', 'Tanker', 'Drinking Water'),
        ],
        departments: [{ department_id: 'D001', department_name: 'Public Works' }],
      })
      return assessGrievance(
        {
          title: 'Pothole on the road surface near the junction',
          description: 'A deep pothole has formed in the road surface.',
          category: 'Infrastructure',
          priority: 'medium',
          createdAt: '2026-01-01T00:00:00.000Z',
          aiConfidence,
          status: 'open',
          timeline: [],
          requestedAction: 'AUTO_RESOLVE',
        },
        { lookups },
        { now: '2026-01-01T00:00:00.000Z' },
      )
    }

    it('the fixture really does resolve a category, or everything below is vacuous', async () => {
      const assessment = await assessAutoResolve(undefined)
      assert.equal(assessment.categoryId, 'C001', 'the category must resolve, not fall to G4c')
      assert.equal(assessment.enforceable, true, 'policy must actually have been applied')
    })

    it('THE DISCRIMINATOR: the old fabricated value would have been AUTO-RESOLVED', async () => {
      // 90 is exactly what `86 + Math.min(10, tags.length * 2)` produced for
      // two tags. If anyone restores that formula, the test below starts
      // receiving this value and fails - which is the whole point.
      const assessment = await assessAutoResolve(90)
      assert.equal(assessment.decision, 'ALLOW')
      assert.equal(assessment.ruleId, 'G8')
      assert.equal(assessment.requiresHumanReview, false)
    })

    it('a rule-engine result now reaches G6 and is refused instead', async () => {
      const r = triageWithRules(input())
      const assessment = await assessAutoResolve(r.aiConfidence) // absent, by construction

      assert.equal(assessment.confidence, null, 'no confidence may reach the gate')
      assert.equal(assessment.confidenceRejected, true)
      assert.equal(assessment.decision, 'HUMAN_REVIEW')
      assert.equal(assessment.ruleId, 'G6', 'the confidence rule must be the one that fired')
      assert.equal(assessment.requiresHumanReview, true)
    })
  })

  it('the summary names the location, tone, priority and SLA target', () => {
    const r = triageWithRules(input())
    assert.match(r.aiSummary, /Ward 7/)
    assert.match(r.aiSummary, new RegExp(`${SLA_BY_PRIORITY[r.priority]}-hour`))
    assert.match(r.aiSummary, new RegExp(r.sentiment))
  })

  it('missing title and description do not throw', () => {
    const r = triageWithRules({ location: 'Ward 1' })
    assert.ok(r.category)
    assert.ok(['critical', 'high', 'medium', 'low'].includes(r.priority))
  })

  it('does not mutate its input', () => {
    const original = input({ category: 'Sanitation' })
    const snapshot = JSON.stringify(original)
    triageWithRules(original, { respectExplicit: false })
    assert.equal(JSON.stringify(original), snapshot)
  })

  it('SAFETY: produces no status, decision or resolution field', () => {
    // Triage classifies. It must never imply an outcome.
    const r = triageWithRules(input())
    for (const key of ['status', 'decision', 'resolved', 'closed', 'autoResolve', 'merge']) {
      assert.equal(r[key], undefined, `${key} must not appear in a triage result`)
    }
  })
})

describe('triage: buildTriageEvent', () => {
  const result = () => triageWithRules({
    title: 'Pothole', description: 'deep pothole', location: 'Ward 7',
  })

  it('is an AI timeline event attributed to the Triage Agent', () => {
    const e = buildTriageEvent(result())
    assert.equal(e.actor, 'Triage Agent')
    assert.equal(e.type, 'ai')
    assert.match(e.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('capitalises the priority in the action text', () => {
    const r = { ...result(), priority: 'critical', aiSummary: 's' }
    assert.equal(buildTriageEvent(r).action, 'Classified as Critical')
  })

  it('uses the supplied note, or the summary when none is given', () => {
    const r = result()
    assert.equal(buildTriageEvent(r, 'custom note').note, 'custom note')
    assert.equal(buildTriageEvent(r).note, r.aiSummary)
  })

  it('SAFETY: the event never claims a resolution', () => {
    const e = buildTriageEvent(result())
    assert.match(e.action, /^Classified as /)
    assert.ok(!/resolv|closed|reject/i.test(e.action))
  })
})
