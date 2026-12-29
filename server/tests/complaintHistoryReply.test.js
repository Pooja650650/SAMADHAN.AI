import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  complaintHistoryReply,
  countByStatus,
  emptyHistoryReply,
  historyUnavailableReply,
} from '../src/agents/citizenReplies.js'

// ---------------------------------------------------------------------------
// THE PENDING COUNT, AND THE ARITHMETIC IT MUST NOT GET WRONG.
//
// A citizen asking "kitne pending hai" is asking one question with one number
// in the answer. The reply used to give four separate status figures and no
// such number, so the question was routed correctly and then not answered.
//
// PENDING = OPEN + IN PROGRESS + ESCALATED. Resolved is excluded, and every
// complaint is counted exactly once.
//
// THE TRAP. `escalated` is a DERIVED indicator, not a status: repository.js
// sets it when the status is 'escalated' OR when an Escalation Agent event
// exists, and automatic escalation deliberately leaves the real status alone.
// A case can therefore read 'open' and be escalated at the same time. Adding
// the FLAG to the status buckets would count that case twice and make the
// parts sum to more than the whole - so the pending figure is built from the
// STATUS COLUMN alone, and the flag is reported separately as it already was.
//
// Pure: no database, no network, no clock.
// ---------------------------------------------------------------------------

const row = (id, status, over = {}) => ({
  id,
  title: over.title ?? `Case ${id}`,
  category: over.category ?? 'Water Supply',
  department: over.department ?? 'Water Board',
  status,
  priority: 'medium',
  createdAt: over.createdAt ?? `2026-12-0${over.day ?? 1}T10:00:00.000Z`,
  updatedAt: over.createdAt ?? '2026-12-01T10:00:00.000Z',
  escalated: over.escalated === true,
})

describe('countByStatus: the pending figure', () => {
  it('PENDING IS OPEN + IN PROGRESS + ESCALATED, AND EXCLUDES RESOLVED', () => {
    const counts = countByStatus([
      row('A', 'open'),
      row('B', 'open'),
      row('C', 'in-progress'),
      row('D', 'escalated'),
      row('E', 'resolved'),
      row('F', 'resolved'),
    ])
    assert.equal(counts.total, 6)
    assert.equal(counts.pending, 4, '2 open + 1 in-progress + 1 escalated')
    assert.equal(counts.byStatus.get('resolved'), 2)
    assert.equal(counts.pending + counts.byStatus.get('resolved'), counts.total)
  })

  it('AN ESCALATED-BUT-OPEN CASE IS COUNTED ONCE, NOT TWICE', () => {
    // status 'open' AND escalated true - the derived-flag trap.
    const counts = countByStatus([
      row('A', 'open', { escalated: true }),
      row('B', 'resolved'),
    ])
    assert.equal(counts.total, 2)
    assert.equal(counts.pending, 1, 'the one open case, counted once')
    assert.equal(counts.byStatus.get('open'), 1)
    assert.equal(counts.escalatedFlag, 1, 'the flag is still reported')
    assert.equal(counts.escalatedBeyondStatus, 1)
  })

  it('the individual status counts are unchanged', () => {
    const counts = countByStatus([
      row('A', 'open'),
      row('B', 'in-progress'),
      row('C', 'escalated'),
      row('D', 'resolved'),
    ])
    assert.equal(counts.byStatus.get('open'), 1)
    assert.equal(counts.byStatus.get('in-progress'), 1)
    assert.equal(counts.byStatus.get('escalated'), 1)
    assert.equal(counts.byStatus.get('resolved'), 1)
  })

  it('everything resolved means nothing pending', () => {
    const counts = countByStatus([row('A', 'resolved'), row('B', 'resolved')])
    assert.equal(counts.pending, 0)
  })

  it('an empty account has no totals of any kind', () => {
    const counts = countByStatus([])
    assert.equal(counts.total, 0)
    assert.equal(counts.pending, 0)
  })

  it('and a non-array is handled without throwing', () => {
    for (const input of [null, undefined, 'x', 42, {}]) {
      assert.doesNotThrow(() => countByStatus(input))
      assert.equal(countByStatus(input).pending, 0)
    }
  })
})

describe('complaintHistoryReply: the pending sentence', () => {
  const MIXED = [
    row('GRV-2026-9001', 'open', { day: 1 }),
    row('GRV-2026-9002', 'in-progress', { day: 2 }),
    row('GRV-2026-9003', 'escalated', { day: 3 }),
    row('GRV-2026-9004', 'resolved', { day: 4 }),
  ]

  it('STATES THE PENDING NUMBER AND SAYS WHAT IT INCLUDES', () => {
    const reply = complaintHistoryReply(MIXED, 'en', 'count')
    assert.match(reply, /3 (?:are )?still pending/i, `no pending figure in:\n${reply}`)
    // The citizen is told what the word covers, not left to guess.
    assert.match(reply, /open/i)
    assert.match(reply, /in progress/i)
    assert.match(reply, /escalated/i)
  })

  it('keeps the individual status counts alongside it', () => {
    const reply = complaintHistoryReply(MIXED, 'en', 'count')
    assert.match(reply, /1 Open/)
    assert.match(reply, /1 In progress/)
    assert.match(reply, /1 Escalated/)
    assert.match(reply, /1 Resolved/)
  })

  it('says nothing about pending when nothing is pending', () => {
    const reply = complaintHistoryReply([row('A', 'resolved')], 'en', 'count')
    assert.ok(!/pending/i.test(reply), `should not mention pending:\n${reply}`)
  })

  it('and the pending sentence exists in Hindi and Marathi too', () => {
    const hi = complaintHistoryReply(MIXED, 'hi', 'count')
    const mr = complaintHistoryReply(MIXED, 'mr', 'count')
    assert.match(hi, /3/)
    assert.match(mr, /3/)
    assert.ok(hi !== mr, 'the two languages must not be the same string')
    // No English leaked into either.
    assert.ok(!/still pending/i.test(hi))
    assert.ok(!/still pending/i.test(mr))
  })

  it('an empty list and an unreadable list stay different sentences', () => {
    assert.notEqual(emptyHistoryReply('en'), historyUnavailableReply('en'))
    assert.ok(!/GRV-/.test(emptyHistoryReply('en')))
    assert.ok(!/GRV-/.test(historyUnavailableReply('en')))
  })
})
