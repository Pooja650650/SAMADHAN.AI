import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assessTaskOwnership,
  taskOwnerDeadline,
  taskHistoryAsTimeline,
  TASK_ESCALATION_TRIGGERS,
} from '../src/policy/taskEscalation.js'
import { LADDER_REASONS, ladderNote } from '../src/policy/ownershipLadder.js'

const lookups = {
  getPolicyFlags: () => ({ escalationHours: '12|6' }),
}
const NOW = '2026-12-31T00:00:00.000Z'
const task = (over = {}) => ({
  id: 'TSK-1',
  grievanceId: 'GRV-1',
  departmentId: 'D022',
  categoryId: 'C003',
  status: 'in_progress',
  dueAt: '2026-12-30T00:00:00.000Z',
  ...over,
})

describe('pure task-level escalation decision', () => {
  it('escalates an overdue task using its own deadline', () => {
    const d = assessTaskOwnership(task(), [], TASK_ESCALATION_TRIGGERS.DEADLINE_MISSED, { lookups }, { now: NOW })
    assert.equal(d.shouldEscalate, true)
    assert.equal(d.to, 'SUPERVISOR')
    assert.equal(d.dueAt, '2026-12-31T12:00:00.000Z')
    assert.match(d.note, /Ownership moved from\[DUTY_OFFICER\] to \[SUPERVISOR\]/)
  })

  it('does not escalate within deadline', () => {
    const d = assessTaskOwnership(task({ dueAt: '2027-01-05T00:00:00.000Z' }), [], TASK_ESCALATION_TRIGGERS.DEADLINE_MISSED, { lookups }, { now: NOW })
    assert.equal(d.shouldEscalate, false)
    assert.equal(d.reason, LADDER_REASONS.WITHIN_DEADLINE)
  })

  it('already reached / repeated trigger does not re-escalate', () => {
    const history = [{
      at: '2026-12-30T12:00:00.000Z',
      note: ladderNote({ from: 'DUTY_OFFICER', to: 'SUPERVISOR', trigger: 'DEADLINE_MISSED', dueAt: '2026-12-31T12:00:00.000Z' }),
    }]
    const d1 = assessTaskOwnership(task(), history, TASK_ESCALATION_TRIGGERS.DEADLINE_MISSED, { lookups }, { now: NOW })
    assert.equal(d1.shouldEscalate, false)
    assert.equal(d1.reason, LADDER_REASONS.WITHIN_DEADLINE)
    const d2 = assessTaskOwnership(task(), history, TASK_ESCALATION_TRIGGERS.DISPUTE, { lookups }, { now: NOW })
    // DISPUTE has no clock; from the current SUPERVISOR rung it moves one level up.
    assert.equal(d2.shouldEscalate, true)
    assert.equal(d2.to, 'SENIOR_OFFICER')
  })

  it('stops at human intervention ceiling', () => {
    const history = [
      { at: '2026-12-30T10:00:00.000Z', note: ladderNote({ from: 'DUTY_OFFICER', to: 'SUPERVISOR', trigger: 'DEADLINE_MISSED', dueAt: '2026-12-30T12:00:00.000Z' }) },
      { at: '2026-12-30T12:00:00.000Z', note: ladderNote({ from: 'SUPERVISOR', to: 'SENIOR_OFFICER', trigger: 'DEADLINE_MISSED', dueAt: '2026-12-30T18:00:00.000Z' }) },
      { at: '2026-12-30T18:00:00.000Z', note: ladderNote({ from: 'SENIOR_OFFICER', to: 'HUMAN_INTERVENTION', trigger: 'DEADLINE_MISSED', dueAt: null }) },
    ]
    const d = assessTaskOwnership(task(), history, TASK_ESCALATION_TRIGGERS.DEADLINE_MISSED, { lookups }, { now: NOW })
    assert.equal(d.shouldEscalate, false)
    assert.equal(d.reason, LADDER_REASONS.AT_CEILING)
    assert.equal(d.requiresHumanIntervention, true)
  })

  it('does not escalate a terminal task', () => {
    const d = assessTaskOwnership(task({ status: 'done' }), [], TASK_ESCALATION_TRIGGERS.DEADLINE_MISSED, { lookups }, { now: NOW })
    assert.equal(d.shouldEscalate, false)
    assert.equal(d.reason, LADDER_REASONS.TERMINAL_STATUS)
  })

  it('uses task-specific history/deadline, not grievance state', () => {
    const history = [{
      at: '2026-12-30T12:00:00.000Z',
      note: ladderNote({ from: 'DUTY_OFFICER', to: 'SUPERVISOR', trigger: 'DEADLINE_MISSED', dueAt: '2026-12-30T13:00:00.000Z' }),
    }]
    assert.equal(taskOwnerDeadline(task(), history), '2026-12-30T13:00:00.000Z')
    assert.equal(taskHistoryAsTimeline(history).length, 1)
  })
})


