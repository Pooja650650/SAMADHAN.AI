import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Direct unit tests for the resolution agent.
//
// agents/resolution.js is pure: no imports, no database, no network, only the
// event timestamp reads the clock. No fixture database is needed.
//
// WHAT THIS AGENT IS. It DRAFTS a citizen-facing update for an officer to
// review. It is wired to POST /api/grievances/:id/resolution-draft, which
// returns the text and records an agent run - it does NOT write the text to
// the grievance, change its status, or close it. The safety tests below pin
// exactly that, because "Resolution Agent" is a name that invites the
// assumption that it resolves something.
//
// D-1 REGRESSION. A category that is an Object.prototype key ('constructor',
// '__proto__', 'toString', 'valueOf', 'hasOwnProperty') made
// PLAYBOOKS[grievance.category] return a function, which `??` did not catch
// and `.map` then rejected with a TypeError. Fixed with an own-property check;
// the last describe block in this file is the regression suite.
// ---------------------------------------------------------------------------

import { draftResolution } from '../src/agents/resolution.js'
import { DEPARTMENT_BY_CATEGORY } from '../src/constants.js'

const grievance = (over = {}) => ({
  id: 'GRV-2026-1042',
  citizen: 'Rekha Sharma',
  title: 'Streetlight outage on Lane 4',
  category: 'Infrastructure',
  department: 'Public Works',
  slaHours: 24,
  ...over,
})

describe('resolution: playbook selection', () => {
  it('every official category has its own three-step playbook', () => {
    for (const category of Object.keys(DEPARTMENT_BY_CATEGORY)) {
      const { text } = draftResolution(grievance({ category }))
      assert.match(text, /^1\. /m, category)
      assert.match(text, /^2\. /m, category)
      assert.match(text, /^3\. /m, category)
      assert.ok(!/^4\. /m.test(text), `${category} should have exactly three steps`)
    }
  })

  it('each category produces a DIFFERENT playbook', () => {
    const texts = Object.keys(DEPARTMENT_BY_CATEGORY).map(
      (category) => draftResolution(grievance({ category })).text,
    )
    assert.equal(new Set(texts).size, texts.length, 'playbooks must not be interchangeable')
  })

  it('uses the category-specific wording', () => {
    assert.match(draftResolution(grievance({ category: 'Water Supply' })).text, /water quality/i)
    assert.match(draftResolution(grievance({ category: 'Sanitation' })).text, /collection or cleaning crew/i)
    assert.match(draftResolution(grievance({ category: 'Electricity' })).text, /electrical crew/i)
    assert.match(draftResolution(grievance({ category: 'Public Safety' })).text, /safety team/i)
    assert.match(draftResolution(grievance({ category: 'Infrastructure' })).text, /ward maintenance crew/i)
  })

  it('an unknown category falls back to the generic playbook', () => {
    const { text } = draftResolution(grievance({ category: 'Animal Control' }))
    assert.match(text, /Review the complaint with the responsible department\./)
    assert.match(text, /Agree on a fix and a timeline with the citizen\./)
    assert.match(text, /Verify the outcome before closing the case\./)
  })

  it('the generic fallback is used for any unrecognised category, not a guess', () => {
    // SAFETY: the agent must not invent a department-specific procedure for a
    // category it does not know.
    const a = draftResolution(grievance({ category: 'Something Entirely New' })).text
    const b = draftResolution(grievance({ category: 'Another Unknown' })).text
    const generic = draftResolution(grievance({ category: 'Animal Control' })).text
    assert.equal(a.replace('Something Entirely New'.toLowerCase(), ''), generic.replace('animal control', ''))
    assert.equal(b.replace('another unknown', ''), generic.replace('animal control', ''))
  })
})

describe('resolution: the drafted letter', () => {
  it('returns exactly a text and an event', () => {
    assert.deepEqual(Object.keys(draftResolution(grievance())).sort(), ['event', 'text'])
  })

  it('addresses the citizen by name and quotes the title and reference', () => {
    const { text } = draftResolution(grievance())
    assert.match(text, /^Dear Rekha Sharma,/)
    assert.match(text, /"Streetlight outage on Lane 4" \(GRV-2026-1042\)/)
  })

  it('SAFETY: the reference number is reproduced exactly', () => {
    for (const id of ['GRV-2026-1042', 'GRV-2025-0001', 'GRV-2026-9999']) {
      assert.ok(draftResolution(grievance({ id })).text.includes(id), id)
    }
  })

  it('names the owning department and the SLA target', () => {
    const { text } = draftResolution(grievance({ department: 'Water Board', slaHours: 12 }))
    assert.match(text, /Your case is with Water Board/)
    assert.match(text, /target response time is 12 hours/)
  })

  it('is signed by the grievance cell', () => {
    assert.match(draftResolution(grievance()).text, /— Samadhan Grievance Cell$/)
  })

  it('numbers the steps from 1 in playbook order', () => {
    const lines = draftResolution(grievance()).text
      .split('\n')
      .filter((line) => /^\d+\. /.test(line))
    assert.deepEqual(lines.map((line) => line.slice(0, 3)), ['1. ', '2. ', '3. '])
  })

  it('does not mutate the grievance it is given', () => {
    const input = grievance()
    const snapshot = JSON.stringify(input)
    draftResolution(input)
    assert.equal(JSON.stringify(input), snapshot)
  })

  it('returns a plain string, never a template object', () => {
    assert.equal(typeof draftResolution(grievance()).text, 'string')
  })
})

describe('resolution: the timeline event', () => {
  it('is an AI event attributed to the Resolution Agent', () => {
    const { event } = draftResolution(grievance())
    assert.deepEqual(Object.keys(event).sort(), ['action', 'actor', 'at', 'note', 'type'])
    assert.equal(event.actor, 'Resolution Agent')
    assert.equal(event.type, 'ai')
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('says it DRAFTED, not that it resolved', () => {
    const { event } = draftResolution(grievance())
    assert.equal(event.action, 'Drafted a citizen update')
    assert.match(event.note, /for officer review\.$/)
  })

  it('names the category in the note', () => {
    assert.match(draftResolution(grievance({ category: 'Water Supply' })).event.note, /water supply playbook/)
  })

  it('every field is a bindable string', () => {
    for (const [key, value] of Object.entries(draftResolution(grievance()).event)) {
      assert.equal(typeof value, 'string', key)
    }
  })
})

describe('resolution: SAFETY invariants', () => {
  it('never closes, resolves or rejects a grievance', () => {
    // The return value is the only thing the caller gets. If it carries no
    // status, the agent cannot change one.
    const result = draftResolution(grievance())
    for (const key of ['status', 'resolved', 'closed', 'rejected', 'decision', 'autoResolve']) {
      assert.equal(result[key], undefined, `${key} must not be returned`)
      assert.equal(result.event[key], undefined, `${key} must not appear on the event`)
    }
  })

  it('the event action never claims a completed outcome', () => {
    for (const category of [...Object.keys(DEPARTMENT_BY_CATEGORY), 'Animal Control']) {
      const { event } = draftResolution(grievance({ category }))
      assert.ok(!/\b(resolved|closed|rejected)\b/i.test(event.action), category)
    }
  })

  it('the letter never tells the citizen the case is already finished', () => {
    // The playbooks legitimately describe closing the case as a FUTURE step,
    // so the test targets completion claims, not the word "close".
    for (const category of [...Object.keys(DEPARTMENT_BY_CATEGORY), 'Animal Control']) {
      const { text } = draftResolution(grievance({ category }))
      assert.ok(!/has been (resolved|closed)/i.test(text), category)
      assert.ok(!/we have (resolved|closed)/i.test(text), category)
      assert.ok(!/your (case|complaint) is (now )?(resolved|closed)/i.test(text), category)
    }
  })

  it('the letter promises a further update rather than finality', () => {
    assert.match(draftResolution(grievance()).text, /We will update you as soon as the work is verified\./)
  })

  it('never determines legal liability, fault or compensation', () => {
    const liability = /\b(liabl|liability|negligen|compensat|damages|guilty|at fault|prosecut|lawsuit|legal action)/i
    for (const category of [...Object.keys(DEPARTMENT_BY_CATEGORY), 'Animal Control']) {
      const { text, event } = draftResolution(grievance({ category }))
      assert.ok(!liability.test(text), `${category}: letter must not assign liability`)
      assert.ok(!liability.test(event.note), `${category}: note must not assign liability`)
    }
  })

  it('never merges, links or references another complaint', () => {
    const { text } = draftResolution(grievance())
    const references = text.match(/GRV-\d{4}-\d+/g) ?? []
    assert.deepEqual([...new Set(references)], ['GRV-2026-1042'],
      'a draft must mention only its own reference number')
  })

  it('is independent of status: the same draft is produced whatever the case state', () => {
    // draftResolution ignores status entirely, so an officer cannot be given
    // a different letter because a case happens to be escalated (D3).
    const base = draftResolution(grievance()).text
    for (const status of ['open', 'in-progress', 'resolved', 'escalated']) {
      assert.equal(draftResolution(grievance({ status })).text, base, status)
    }
  })

  it('carries no PII beyond what the officer already has', () => {
    // The letter is drafted FOR an officer, from that officer's own case
    // record. It must not pull in anything the grievance did not carry.
    const { text } = draftResolution(grievance({ email: 'x@example.invalid', phone: '+91 90000 00000' }))
    assert.ok(!text.includes('x@example.invalid'))
    assert.ok(!text.includes('+91 90000 00000'))
  })
})

describe('resolution: incomplete grievance data', () => {
  // Every field below is NOT NULL in the grievances table (db.js:39-63) and
  // the only caller passes a persisted row, so these are documented
  // PRECONDITIONS rather than reachable states. They are pinned so that
  // adding a guard later is a deliberate, visible change.

  for (const field of ['id', 'citizen', 'title', 'department', 'slaHours']) {
    it(`a missing ${field} degrades the text but does not throw`, () => {
      const input = grievance()
      delete input[field]
      let result
      assert.doesNotThrow(() => { result = draftResolution(input) })
      assert.equal(typeof result.text, 'string')
      assert.ok(result.text.length > 0)
      assert.equal(result.event.actor, 'Resolution Agent')
    })
  }

  it('a missing category throws - the one hard precondition', () => {
    // PLAYBOOKS[undefined] is undefined, so the generic playbook is chosen,
    // but the event note then calls grievance.category.toLowerCase().
    // Unreachable in production: category is NOT NULL (db.js:47).
    assert.throws(
      () => draftResolution(grievance({ category: undefined })),
      TypeError,
    )
  })

  it('an empty-string category uses the generic playbook without throwing', () => {
    const { text, event } = draftResolution(grievance({ category: '' }))
    assert.match(text, /Review the complaint with the responsible department\./)
    assert.equal(event.actor, 'Resolution Agent')
  })
})

// ---------------------------------------------------------------------------
// D-1 regression: Object.prototype keys must fall through to the generic
// playbook, never be read as one.
//
// Before the fix every case below threw `TypeError: playbook.map is not a
// function`. The path is reachable: intake now stores such a category
// verbatim, so POST /api/grievances/:id/resolution-draft could 500 on it.
// ---------------------------------------------------------------------------

const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']

const GENERIC_STEPS = [
  'Review the complaint with the responsible department.',
  'Agree on a fix and a timeline with the citizen.',
  'Verify the outcome before closing the case.',
]

describe('resolution: D-1 prototype-key categories', () => {
  it('the playbook table really does expose Object.prototype members', () => {
    // Pins WHY the guard is needed. draftResolution does not export PLAYBOOKS,
    // so this checks the same exposure on an equivalent object literal.
    const literal = { Infrastructure: ['x'] }
    for (const key of PROTO_KEYS) {
      assert.notEqual(literal[key], undefined, `${key} is reachable by bracket read`)
      assert.equal(Object.hasOwn(literal, key), false, `${key} is not an own key`)
    }
  })

  for (const key of PROTO_KEYS) {
    it(`category "${key}" drafts without throwing`, () => {
      assert.doesNotThrow(() => draftResolution(grievance({ category: key })))
    })

    it(`category "${key}" uses the generic playbook`, () => {
      const { text } = draftResolution(grievance({ category: key }))
      for (const step of GENERIC_STEPS) {
        assert.ok(text.includes(step), `${key}: missing generic step "${step}"`)
      }
    })

    it(`category "${key}" produces exactly three numbered steps`, () => {
      const { text } = draftResolution(grievance({ category: key }))
      const numbered = text.split('\n').filter((line) => /^\d+\. /.test(line))
      assert.equal(numbered.length, 3, key)
      assert.deepEqual(numbered, GENERIC_STEPS.map((step, i) => `${i + 1}. ${step}`))
    })

    it(`category "${key}" leaks no function or object into the draft`, () => {
      const { text, event } = draftResolution(grievance({ category: key }))
      for (const value of [text, event.note, event.action, event.actor, event.at, event.type]) {
        assert.equal(typeof value, 'string')
        assert.ok(!/function |\[object |native code/i.test(value), `${key}: ${value.slice(0, 80)}`)
      }
    })

    it(`category "${key}" still returns only a text and an event`, () => {
      const result = draftResolution(grievance({ category: key }))
      assert.deepEqual(Object.keys(result).sort(), ['event', 'text'])
      assert.equal(typeof result.text, 'string')
    })

    it(`category "${key}" keeps the letter structure intact`, () => {
      const { text } = draftResolution(grievance({ category: key }))
      assert.match(text, /^Dear Rekha Sharma,/)
      assert.match(text, /"Streetlight outage on Lane 4" \(GRV-2026-1042\)/)
      assert.match(text, /Your case is with Public Works/)
      assert.match(text, /target response time is 24 hours/)
      assert.match(text, /— Samadhan Grievance Cell$/)
    })

    it(`category "${key}" names the category in the note, lowercased`, () => {
      // The note still echoes the stored category. It is a string, so this is
      // safe - only the PLAYBOOK lookup was vulnerable.
      const { event } = draftResolution(grievance({ category: key }))
      assert.equal(event.note, `Prepared a ${key.toLowerCase()} playbook response for officer review.`)
    })

    it(`SAFETY: category "${key}" still never closes or resolves the case`, () => {
      const result = draftResolution(grievance({ category: key }))
      for (const field of ['status', 'resolved', 'closed', 'rejected', 'decision']) {
        assert.equal(result[field], undefined, field)
        assert.equal(result.event[field], undefined, field)
      }
      assert.equal(result.event.action, 'Drafted a citizen update')
      assert.ok(!/has been (resolved|closed)/i.test(result.text))
    })

    it(`SAFETY: category "${key}" determines no legal liability`, () => {
      const liability = /\b(liabl|liability|negligen|compensat|damages|guilty|at fault|prosecut|lawsuit|legal action)/i
      const { text, event } = draftResolution(grievance({ category: key }))
      assert.ok(!liability.test(text), key)
      assert.ok(!liability.test(event.note), key)
    })

    it(`SAFETY: category "${key}" preserves the reference number`, () => {
      const { text } = draftResolution(grievance({ category: key, id: 'GRV-2025-0007' }))
      assert.ok(text.includes('GRV-2025-0007'))
      assert.deepEqual([...new Set(text.match(/GRV-\d{4}-\d+/g) ?? [])], ['GRV-2025-0007'])
    })
  }

  it('a prototype key produces the SAME draft as an ordinary unknown category', () => {
    // The strongest statement of the fix: a hostile category is now treated
    // exactly like any other unrecognised one, with no special case.
    const ordinary = draftResolution(grievance({ category: 'Zzz Unknown' })).text
    for (const key of PROTO_KEYS) {
      const hostile = draftResolution(grievance({ category: key })).text
      assert.equal(hostile, ordinary, `${key} must be handled like any unknown category`)
    }
  })

  it('official categories are untouched by the guard', () => {
    // Regression guard on the guard: the own-property check must not turn a
    // real category into the generic fallback.
    for (const category of Object.keys(DEPARTMENT_BY_CATEGORY)) {
      const { text } = draftResolution(grievance({ category }))
      for (const step of GENERIC_STEPS) {
        assert.ok(!text.includes(step), `${category} must keep its own playbook`)
      }
    }
  })

  it('the missing-category precondition is unchanged by this fix', () => {
    // D-4, explicitly out of scope here. Object.hasOwn(PLAYBOOKS, undefined)
    // is false, so the generic playbook is chosen exactly as before, and the
    // note still throws on grievance.category.toLowerCase(). Pinned so the
    // fix is proven NOT to have altered this contract.
    assert.throws(() => draftResolution(grievance({ category: undefined })), TypeError)
  })
})
