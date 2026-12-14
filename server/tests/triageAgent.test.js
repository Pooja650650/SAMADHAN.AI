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
    assert.deepEqual(Object.keys(r).sort(), [
      'aiConfidence', 'aiSummary', 'category', 'department', 'priority', 'sentiment', 'source', 'tags',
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

  it('confidence stays inside the documented 86..96 band', () => {
    for (const text of ['', 'a child at school sewage families again night', 'pothole']) {
      const r = triageWithRules(input({ title: text, description: text }))
      assert.ok(r.aiConfidence >= 86 && r.aiConfidence <= 96, `${r.aiConfidence} for "${text}"`)
      assert.ok(Number.isInteger(r.aiConfidence))
    }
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
