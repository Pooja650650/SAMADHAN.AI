import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Hand, Link2, Lock } from 'lucide-react'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import { formatDateTime } from '../utils/format'
import {
  allowedTransitions,
  canChangeStatus,
  canClaim,
  isMine,
  outstandingText,
  refusalText,
  shouldReload,
  statusLabel,
  waitingText,
} from './taskLogic.js'

// ---------------------------------------------------------------------------
// LINKED TASKS INSIDE THE CASE DRAWER (extension 03).
//
// Sits beside the existing duplicate, proposal and evidence panels, built the
// same way they are: its own loading, empty and error states, and its own
// fetch, so a task problem never stops an officer reading the rest of a case.
//
// IT SHOWS THE WHOLE CHAIN, not only this department's slice. A Roads task
// waiting on a Water task is meaningless without the Water task beside it, so
// the panel reads GET /my-department/grievances/:id/tasks, which the server
// scopes to complaints routed to this officer's department.
//
// AND IT SAYS WHY THE CASE CANNOT CLOSE. `canResolve` and `pending` come from
// the same payload, so the sentence on screen is the one the server would
// refuse with - not a guess the browser assembled.
//
// ACTIONS ARE THE SAME TWO the board offers - claim, and report on your own
// work. Transfers are deliberately left to the board, where there is room for
// a reason to be written properly.
// ---------------------------------------------------------------------------

/**
 * @param {object}   props
 * @param {string}   props.grievanceId
 * @param {number}   props.announce   a COUNTER the drawer bumps after any
 *                                    decision elsewhere on the case. Named as
 *                                    a load dependency - the same convention
 *                                    DuplicatePanel and ProposalPanel use - so
 *                                    this panel re-reads when the case moves.
 * @param {Function} props.onChange   called after a successful task action, so
 *                                    the drawer and the queue behind it can
 *                                    refresh.
 */
export default function OfficerTaskPanel({ grievanceId, announce, onChange }) {
  const { user } = useAuth()
  const [state, setState] = useState('loading')
  const [payload, setPayload] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState(null)

  const load = useCallback(async () => {
    setState('loading')
    try {
      // ENVELOPE: `meta` carries the counts beside the rows. Named to match
      // every other officer screen that reads one.
      const envelope = await api.listDepartmentGrievanceTasks(grievanceId)
      setPayload(envelope?.data ?? null)
      setError('')
      setState('ready')
    } catch (requestError) {
      setError(refusalText(requestError))
      setState('error')
    }
  }, [grievanceId])

  // `announce` is a dependency HERE, not a trigger for a second effect: it is
  // bumped by the drawer after a successful decision elsewhere on the case,
  // and naming it re-reads the server. Exactly the pattern DuplicatePanel and
  // ProposalPanel already use.
  useEffect(() => {
    load()
  }, [load, announce])

  async function act(taskId, run, message) {
    if (busyId) return
    setBusyId(taskId)
    setError('')
    try {
      await run()
      setNotice(message)
      await load()
      onChange?.()
    } catch (requestError) {
      const text = refusalText(requestError)
      setError(text)
      setNotice('')
      if (shouldReload(requestError)) await load()
    } finally {
      setBusyId(null)
    }
  }

  if (state === 'loading') {
    return (
      <section className="drawer-panel">
        <h3>Linked tasks</h3>
        <p className="muted-text">Loading linked tasks…</p>
      </section>
    )
  }

  if (state === 'error') {
    return (
      <section className="drawer-panel">
        <h3>Linked tasks</h3>
        <p className="task-error-text" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {error}
        </p>
        <button type="button" className="btn btn-secondary" onClick={load}>
          Try again
        </button>
      </section>
    )
  }

  const tasks = payload?.tasks ?? []
  const outstanding = outstandingText(payload?.pending)

  return (
    <section className="drawer-panel officer-task-panel">
      <h3>Linked tasks</h3>

      {tasks.length === 0 ? (
        <p className="muted-text">
          No linked tasks. This complaint is handled by one team.
        </p>
      ) : (
        <>
          {/* WHY THE CASE CANNOT CLOSE, stated before the list rather than
              discovered when the resolve button is pressed. */}
          {outstanding ? (
            <p className="task-banner task-banner-warn" role="status">
              <Lock size={14} aria-hidden="true" /> {outstanding}
            </p>
          ) : (
            <p className="task-banner task-banner-good" role="status">
              <CheckCircle2 size={14} aria-hidden="true" /> Every required task is complete. This
              complaint can be closed.
            </p>
          )}

          {error && (
            <p className="task-error-text" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /> {error}
            </p>
          )}

          {notice && !error && (
            <p className="task-banner task-banner-good" role="status">
              <CheckCircle2 size={14} aria-hidden="true" /> {notice}
            </p>
          )}

          <ul className="drawer-task-list">
            {tasks.map((task) => {
              const waiting = waitingText(task)
              const busy = busyId === task.id
              return (
                <li key={task.id} className={`drawer-task status-${task.status}`}>
                  <div className="drawer-task-head">
                    <span className="drawer-task-dept">{task.departmentId}</span>
                    <span className={`task-status-chip status-${task.status}`}>
                      {statusLabel(task.status)}
                    </span>
                    {task.overdue && (
                      <span className="task-chip chip-danger">
                        <Clock size={12} aria-hidden="true" /> Overdue
                      </span>
                    )}
                    {!task.required && <span className="task-chip">Optional</span>}
                  </div>

                  <p className="drawer-task-title">{task.title}</p>
                  <p className="drawer-task-meta">
                    <code>{task.id}</code>
                    {/* The OWNER, when there is one. Never editable: an owner
                        appears only by that officer claiming the task. */}
                    {task.ownerUserId ? (
                      <span>{isMine(task, user) ? 'Claimed by you' : 'Claimed'}</span>
                    ) : (
                      <span>Unassigned</span>
                    )}
                    {task.dueAt && <span>Due {formatDateTime(task.dueAt)}</span>}
                  </p>

                  {waiting && (
                    <p className="drawer-task-waiting">
                      <Link2 size={13} aria-hidden="true" /> {waiting}
                    </p>
                  )}

                  <div className="drawer-task-actions">
                    {canClaim(task, user) && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy || Boolean(busyId)}
                        onClick={() =>
                          act(task.id, () => api.claimDepartmentTask(task.id), `You claimed ${task.id}.`)
                        }
                      >
                        <Hand size={14} aria-hidden="true" /> {busy ? 'Claiming…' : 'Claim'}
                      </button>
                    )}
                    {canChangeStatus(task, user) &&
                      allowedTransitions(task.status).map((next) => (
                        <button
                          key={next}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || Boolean(busyId)}
                          onClick={() =>
                            act(
                              task.id,
                              () => api.setDepartmentTaskStatus(task.id, { status: next }),
                              `${task.id} is now ${statusLabel(next).toLowerCase()}.`,
                            )
                          }
                        >
                          {next === 'done'
                            ? 'Mark complete'
                            : next === 'cancelled'
                              ? 'Cancel'
                              : 'Start work'}
                        </button>
                      ))}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </section>
  )
}
