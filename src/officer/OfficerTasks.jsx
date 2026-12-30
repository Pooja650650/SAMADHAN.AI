import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Clock,
  Hand,
  Link2,
  Loader2,
  RefreshCw,
  Repeat,
} from 'lucide-react'
import EmptyState from '../components/EmptyState'
import SkeletonRows from '../components/SkeletonRows'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import { formatDateTime } from '../utils/format'
import OfficerPageHeader from './OfficerPageHeader'
import {
  TASK_FILTERS,
  allowedTransitions,
  applyFilter,
  canChangeStatus,
  canClaim,
  canTransfer,
  isMine,
  refusalText,
  shouldReload,
  statusLabel,
  summarise,
  waitingText,
} from './taskLogic.js'
import './officerTasks.css'

// ---------------------------------------------------------------------------
// THE DEPARTMENT'S TASK BOARD (HackFusion extension 03).
//
// "Show which tasks can start now and which must wait."
//
// EVERY ROW AND EVERY COUNT COMES FROM THE API. There is no demo task, no
// seeded number and no department name in this file. GET /my-department/tasks
// returns the rows already annotated by the server - canStart, waitingOn,
// blockedReason, unassigned, overdue, inCycle - and this screen renders them.
//
// THE SERVER REMAINS THE AUTHORITY ON EVERY ACTION. Buttons are disabled when
// an action is obviously unavailable, which is a courtesy; the handler still
// treats a 403 or 409 as the real answer and reloads, because the task may
// have been claimed or finished by a colleague a second ago. taskLogic.js
// explains that split in full.
//
// DUPLICATE SUBMISSIONS ARE PREVENTED by a per-task busy flag, so a double
// click cannot send two claims. A failed action never clears the form: a
// transfer reason survives a refusal so it can be corrected rather than
// retyped.
// ---------------------------------------------------------------------------

const FILTER_ORDER = ['all', 'unassigned', 'mine', 'blocked', 'overdue', 'completed']

export default function OfficerTasks() {
  const { user } = useAuth()
  const [state, setState] = useState('loading')
  const [tasks, setTasks] = useState([])
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('all')
  const [notice, setNotice] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [expandedId, setExpandedId] = useState(null)
  const liveRef = useRef(null)

  const announce = useCallback((message) => {
    setNotice(message)
    if (liveRef.current) liveRef.current.textContent = message
  }, [])

  const load = useCallback(async () => {
    setState('loading')
    try {
      // ENVELOPE, not an unwrapped list: the board's counts travel in `meta`
      // beside the rows. Named `envelope` to match every other officer screen
      // that reads one - apiEnvelopeContract.test.js bans `result?.data`
      // precisely because that name is how a double-unwrap bug reads.
      const envelope = await api.listDepartmentTasks()
      setTasks(Array.isArray(envelope?.data) ? envelope.data : [])
      setError('')
      setState('ready')
    } catch (requestError) {
      // THE ROWS ARE NOT CLEARED on a refresh failure: an officer keeps
      // looking at the last good board rather than an empty screen.
      setError(refusalText(requestError))
      setState('error')
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  /**
   * Run one task action, then re-read the board.
   *
   * ALWAYS RELOADS, success or refusal. A 409 means the task moved underneath
   * this officer, so the only honest next screen is the current truth.
   */
  async function act(taskId, run, successMessage) {
    if (busyId) return // a second click while one is in flight does nothing
    setBusyId(taskId)
    setError('')
    try {
      await run()
      announce(successMessage)
      await load()
      return true
    } catch (requestError) {
      const message = refusalText(requestError)
      setError(message)
      announce(message)
      if (shouldReload(requestError)) await load()
      return false
    } finally {
      setBusyId(null)
    }
  }

  const counts = summarise(tasks, user)
  const visible = applyFilter(tasks, filter, user)

  return (
    <div className="page-stack officer-tasks">
      <OfficerPageHeader
        title="Department tasks"
        subtitle="Linked work under your department's complaints. Claim what is ready, and see what is waiting."
      />

      <p aria-live="polite" className="sr-only" ref={liveRef} />

      <div className="task-counts">
        <Count icon={Hand} label="Unassigned" value={counts.unassigned} tone="accent" />
        <Count icon={ClipboardList} label="Mine" value={counts.mine} />
        <Count icon={Link2} label="Blocked" value={counts.blocked} tone="warn" />
        <Count icon={Clock} label="Overdue" value={counts.overdue} tone="danger" />
        <Count icon={CheckCircle2} label="Completed" value={counts.completed} tone="good" />
      </div>

      {counts.inCycle > 0 && (
        <div className="task-banner task-banner-danger" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            {counts.inCycle} task{counts.inCycle === 1 ? '' : 's'} are in a dependency loop and can
            never start. A supervisor needs to look at this.
          </span>
        </div>
      )}

      <div className="task-toolbar">
        <div className="task-filters" role="tablist" aria-label="Filter tasks">
          {FILTER_ORDER.map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`task-filter${filter === key ? ' is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {TASK_FILTERS[key].label}
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-secondary" onClick={load} disabled={state === 'loading'}>
          <RefreshCw size={16} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && (
        <div className="task-banner task-banner-danger" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="btn btn-secondary" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="task-banner task-banner-good" role="status">
          <CheckCircle2 size={16} aria-hidden="true" /> {notice}
        </div>
      )}

      {state === 'loading' && tasks.length === 0 ? (
        <SkeletonRows rows={4} label="Loading your department's tasks." />
      ) : visible.length === 0 ? (
        <EmptyState
          icon={ClipboardList}
          title={tasks.length === 0 ? 'No tasks yet' : 'Nothing matches this filter'}
          description={
            tasks.length === 0
              ? 'Linked tasks appear here when a complaint needs work from more than one team.'
              : 'Try a different filter to see the rest of your department’s work.'
          }
        />
      ) : (
        <ul className="task-list">
          {visible.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              officer={user}
              busy={busyId === task.id}
              anyBusy={Boolean(busyId)}
              expanded={expandedId === task.id}
              onToggle={() => setExpandedId(expandedId === task.id ? null : task.id)}
              onClaim={() =>
                act(task.id, () => api.claimDepartmentTask(task.id), `You claimed ${task.id}.`)
              }
              onStatus={(status) =>
                act(
                  task.id,
                  () => api.setDepartmentTaskStatus(task.id, { status }),
                  `${task.id} is now ${statusLabel(status).toLowerCase()}.`,
                )
              }
              onTransfer={(departmentId, note) =>
                act(
                  task.id,
                  () => api.transferDepartmentTask(task.id, { departmentId, note }),
                  `${task.id} was transferred to ${departmentId}.`,
                )
              }
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function Count({ icon: Icon, label, value, tone }) {
  return (
    <div className={`task-count${tone ? ` tone-${tone}` : ''}`}>
      <Icon size={18} aria-hidden="true" />
      <div>
        <strong>{value}</strong>
        <span>{label}</span>
      </div>
    </div>
  )
}

function TaskCard({ task, officer, busy, anyBusy, expanded, onToggle, onClaim, onStatus, onTransfer }) {
  const waiting = waitingText(task)
  const claimable = canClaim(task, officer)
  const transferable = canTransfer(task, officer)
  const statusable = canChangeStatus(task, officer)

  return (
    <li className={`task-card status-${task.status}${task.overdue ? ' is-overdue' : ''}`}>
      <div className="task-card-head">
        <div>
          <h3 className="task-title">{task.title}</h3>
          <p className="task-meta">
            <code>{task.id}</code>
            <span className="task-dept">{task.departmentId}</span>
            {task.grievanceId && <span className="task-case">{task.grievanceId}</span>}
          </p>
        </div>
        <div className="task-flags">
          <span className={`task-status-chip status-${task.status}`}>{statusLabel(task.status)}</span>
          {task.overdue && (
            <span className="task-chip chip-danger">
              <Clock size={12} aria-hidden="true" /> Overdue
            </span>
          )}
          {!task.ownerUserId && !['done', 'cancelled'].includes(task.status) && (
            <span className="task-chip">Unassigned</span>
          )}
          {isMine(task, officer) && <span className="task-chip chip-accent">Yours</span>}
          {task.inCycle && (
            <span className="task-chip chip-danger">
              <Repeat size={12} aria-hidden="true" /> In a loop
            </span>
          )}
        </div>
      </div>

      {waiting && (
        <p className="task-waiting">
          <Link2 size={14} aria-hidden="true" /> {waiting}
        </p>
      )}

      {task.dueAt && (
        <p className="task-due">Due {formatDateTime(task.dueAt)}</p>
      )}

      <div className="task-actions">
        {claimable && (
          <button type="button" className="btn btn-primary" onClick={onClaim} disabled={busy || anyBusy}>
            {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Hand size={16} aria-hidden="true" />}
            {busy ? 'Claiming…' : 'Claim'}
          </button>
        )}

        {statusable &&
          allowedTransitions(task.status).map((next) => (
            <button
              key={next}
              type="button"
              className={next === 'done' ? 'btn btn-primary' : 'btn btn-secondary'}
              onClick={() => onStatus(next)}
              disabled={busy || anyBusy}
            >
              {next === 'done' ? 'Mark complete' : next === 'cancelled' ? 'Cancel task' : 'Start work'}
            </button>
          ))}

        <button type="button" className="btn btn-ghost" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? 'Hide details' : 'Details & history'}
        </button>
      </div>

      {expanded && (
        <TaskDetail
          task={task}
          transferable={transferable}
          busy={busy || anyBusy}
          onTransfer={onTransfer}
        />
      )}
    </li>
  )
}

/**
 * The expanded panel: the task's own history, and the transfer form.
 *
 * HISTORY IS FETCHED ON DEMAND, from the task detail endpoint, so opening one
 * card does not pull every task's events.
 */
function TaskDetail({ task, transferable, busy, onTransfer }) {
  const [state, setState] = useState('loading')
  const [events, setEvents] = useState([])
  const [loadError, setLoadError] = useState('')
  const [department, setDepartment] = useState('')
  const [reason, setReason] = useState('')
  const [formError, setFormError] = useState('')

  useEffect(() => {
    let cancelled = false
    setState('loading')
    api
      .getDepartmentTask(task.id)
      .then((result) => {
        if (cancelled) return
        setEvents(Array.isArray(result?.events) ? result.events : [])
        setLoadError('')
        setState('ready')
      })
      .catch((requestError) => {
        if (cancelled) return
        setLoadError(refusalText(requestError))
        setState('error')
      })
    return () => {
      cancelled = true
    }
  }, [task.id])

  function submitTransfer(event) {
    event.preventDefault()
    // THE REASON IS REQUIRED, and the check here exists so an officer is told
    // immediately rather than after a round trip. The server requires it too,
    // independently - this is not the enforcement.
    if (!reason.trim()) {
      setFormError('Please say why this task is moving.')
      return
    }
    if (!department.trim()) {
      setFormError('Please name the receiving department.')
      return
    }
    setFormError('')
    // NOTHING IS CLEARED HERE. If the transfer is refused, the department and
    // the reason are still in the form to be corrected.
    onTransfer(department.trim(), reason.trim())
  }

  return (
    <div className="task-detail">
      <section>
        <h4>History</h4>
        {state === 'loading' ? (
          <p className="muted-text">Loading history…</p>
        ) : state === 'error' ? (
          <p className="task-error-text" role="alert">{loadError}</p>
        ) : events.length === 0 ? (
          <p className="muted-text">No history recorded yet.</p>
        ) : (
          <ol className="task-history">
            {events.map((entry) => (
              <li key={entry.id}>
                <span className={`task-event event-${entry.event}`}>{entry.event}</span>
                <time dateTime={entry.at}>{formatDateTime(entry.at)}</time>
                {entry.fromDepartmentId && entry.toDepartmentId && (
                  <span className="task-event-move">
                    {entry.fromDepartmentId} → {entry.toDepartmentId}
                  </span>
                )}
                {entry.note && <p className="task-event-note">{entry.note}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>

      {transferable && (
        <section>
          <h4>Transfer to another department</h4>
          <form className="task-transfer" onSubmit={submitTransfer}>
            <label htmlFor={`dept-${task.id}`}>Receiving department</label>
            <input
              id={`dept-${task.id}`}
              type="text"
              value={department}
              onChange={(event) => setDepartment(event.target.value)}
              placeholder="Department id"
            />
            <label htmlFor={`reason-${task.id}`}>Reason (required)</label>
            <textarea
              id={`reason-${task.id}`}
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Why is this task moving?"
            />
            {formError && (
              <p className="task-error-text" role="alert">{formError}</p>
            )}
            <button type="submit" className="btn btn-secondary" disabled={busy}>
              <Repeat size={16} aria-hidden="true" /> Transfer
            </button>
          </form>
        </section>
      )}
    </div>
  )
}
