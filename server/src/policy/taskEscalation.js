// ---------------------------------------------------------------------------
// Independent, pure task-level ownership escalation decision (Phase 0).
//
// Reuses the existing ownershipLadder policy (rungs, triggers, reasons, note
// parsing, idempotency) but evaluates ONE TASK against ONE TASK's history and
// deadline. It never reads the parent grievance's status, due date or timeline.
// ---------------------------------------------------------------------------

import {
  ESCALATION_TRIGGERS,
  LADDER_ACTION,
  LADDER_REASONS,
  assessOwnership,
  ladderDeadline,
  ladderMoves,
  ladderNote,
} from './ownershipLadder.js'

const TERMINAL = new Set(['done', 'cancelled', 'resolved', 'closed', 'rejected'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Map stored task escalation rows (same ladderNote format) into ladder timeline events. */
export function taskHistoryAsTimeline(history = []) {
  if (!Array.isArray(history)) return []
  return history
    .filter((row) => isPlainObject(row) && typeof row.note === 'string')
    .map((row) => ({ at: row.at ?? row.createdAt ?? null, action: LADDER_ACTION, note: row.note }))
}

/** The current owner's deadline for a task: latest ladder window, else original task SLA. */
export function taskOwnerDeadline(task, history = []) {
  const timeline = taskHistoryAsTimeline(history)
  return ladderDeadline(timeline) ?? task?.dueAt ?? null
}

export function taskMoves(history = []) {
  return ladderMoves(taskHistoryAsTimeline(history))
}

/**
 * Pure escalation decision for one task.
 *
 * @param {object} task  {id, departmentId, status, categoryId, dueAt}
 * @param {Array}  history  append-only task escalation rows using ladderNote()
 * @param {string} trigger  ESCALATION_TRIGGERS member
 * @param {object} deps  {lookups}
 * @param {object} [options] {now}
 */
export function assessTaskOwnership(task, history, trigger, deps, options = {}) {
  const base = {
    taskId: task?.id ?? null,
    departmentId: task?.departmentId ?? null,
    trigger: trigger ?? null,
    from: null,
    to: null,
    shouldEscalate: false,
    dueAt: null,
    reason: null,
  }
  if (!isPlainObject(task) || typeof task.departmentId !== 'string' || task.departmentId.trim() === '') {
    return Object.freeze({ ...base, reason: 'TASK_DEPARTMENT_UNAVAILABLE' })
  }
  const status = String(task.status ?? '').toLowerCase()
  if (TERMINAL.has(status)) return Object.freeze({ ...base, reason: LADDER_REASONS.TERMINAL_STATUS })

  const timeline = taskHistoryAsTimeline(history)
  const decision = assessOwnership(
    {
      categoryId: task.categoryId ?? null,
      status: task.status,
      timeline,
      dueAt: taskOwnerDeadline(task, history),
      trigger,
    },
    deps,
    options,
  )
  return Object.freeze({
    ...decision,
    taskId: task.id,
    departmentId: task.departmentId,
    note: decision.shouldEscalate
      ? ladderNote({ from: decision.from, to: decision.to, trigger: decision.trigger, dueAt: decision.dueAt })
      : null,
  })
}

export const TASK_ESCALATION_TRIGGERS = ESCALATION_TRIGGERS


