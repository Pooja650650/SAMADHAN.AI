import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  Inbox,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react'
import { api } from '../api/client'
import EmptyState from '../components/EmptyState'
import PriorityBadge from '../components/PriorityBadge'
import SkeletonRows from '../components/SkeletonRows'
import StatusBadge from '../components/StatusBadge'
import { useAuth } from '../context/useAuth'
import { isOverdue } from './departmentMetrics'
import PanelBoundary from '../components/PanelBoundary'
import OfficerCaseDrawer from './OfficerCaseDrawer'
import OfficerPageHeader from './OfficerPageHeader'
import { useDepartmentName } from './useDepartmentName'

// ---------------------------------------------------------------------------
// EVERY CASE IN THE OFFICER'S OWN DEPARTMENT.
//
// WHY THIS SCREEN EXISTS. The officer area had three queues - duplicates,
// drafted resolutions, delay risk - and each answers a narrow question. A case
// that was none of those things appeared on no officer screen at all, which
// read as "the complaint was lost" when it had in fact been routed correctly.
//
// THE SERVER CHOOSES THE SCOPE, NOT THIS PAGE. GET /api/my-department/grievances
// takes the department from the session and ignores any department in the
// request, so there is deliberately no department control here: offering one
// would suggest a choice that does not exist.
//
// WHAT IS NOT HERE. No complaint description, citizen name, e-mail, telephone
// or address - the server does not send them. An officer identifies a case by
// its reference and title and opens the detail view for anything more.
// ---------------------------------------------------------------------------

const STATUS_FILTERS = [
  { value: 'all', label: 'All statuses' },
  { value: 'open', label: 'Open' },
  { value: 'in-progress', label: 'In progress' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'escalated', label: 'Escalated' },
]

const PRIORITY_FILTERS = [
  { value: 'all', label: 'All priorities' },
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

const VALID_STATUS = new Set(STATUS_FILTERS.map((option) => option.value))
const PAGE_SIZE = 25

/** A date, or an em dash when there is none. Never a fabricated value. */
function showDate(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime())
    ? '—'
    : parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

// `isOverdue` now lives in departmentMetrics.js, because the overview tile and
// this table must agree on what "overdue" means. Two copies would eventually
// disagree, and the first symptom would be a count that contradicts the list
// it links to.

export default function OfficerComplaints() {
  const { user } = useAuth()
  const { name: departmentName } = useDepartmentName(user?.departmentId)
  const [searchParams, setSearchParams] = useSearchParams()

  // Status lives in the URL so the metric tiles on the overview can link
  // straight to a filtered view. An unrecognised value falls back to 'all'
  // rather than sending arbitrary text to the server.
  const statusParam = searchParams.get('status')
  const status = VALID_STATUS.has(statusParam) ? statusParam : 'all'
  const setStatus = (next) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'all') params.delete('status')
    else params.set('status', next)
    setSearchParams(params, { replace: true })
  }

  const [rows, setRows] = useState([])
  const [meta, setMeta] = useState({ total: 0, offset: 0, hasMore: false })
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')

  // Committed filter values. `search` is what the user is typing; `query` is
  // what has actually been submitted, so every keystroke does not hit the API.
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [priority, setPriority] = useState('all')
  const [offset, setOffset] = useState(0)

  // The case the officer asked to look at. Held as the ROW ITSELF, not as an
  // id to fetch again: an officer has no endpoint that returns a single case,
  // and the row already carries everything the server is willing to send.
  const [openCase, setOpenCase] = useState(null)

  // THE LOADING STATE IS SET BY WHOEVER ASKED, NOT BY THE EFFECT.
  //
  // `state` already starts as 'loading' for the first render, and every later
  // reload comes from an event handler - a filter change, the pager, Refresh,
  // Try again - which marks it there. Marking it inside the effect instead
  // would set state synchronously during render and start a second render for
  // a value that was already known.
  const load = useCallback(() => {
    return api
      .listMyDepartmentGrievances({
        status: status === 'all' ? undefined : status,
        priority: priority === 'all' ? undefined : priority,
        q: query || undefined,
        limit: PAGE_SIZE,
        offset,
      })
      .then((envelope) => {
        const data = Array.isArray(envelope?.data) ? envelope.data : []
        setRows(data)
        setMeta(envelope?.meta ?? { total: data.length, offset, hasMore: false })
        // Cleared on success rather than before the request, so nothing is set
        // synchronously while the effect is running.
        setError('')
        setState('ready')
      })
      .catch((caught) => {
        setRows([])
        setError(caught?.message ?? 'Your department complaints could not be loaded.')
        setState('failed')
      })
  }, [status, priority, query, offset])

  useEffect(() => {
    load()
  }, [load])

  /** Re-ask from the first page, showing the skeleton while it is in flight. */
  const resetTo = (apply) => {
    setState('loading')
    // Any filter change invalidates the current page number.
    setOffset(0)
    apply()
  }

  /** Re-ask for the same view. Used by Refresh and by Try again. */
  const reload = () => {
    setState('loading')
    load()
  }

  const goTo = (next) => {
    setState('loading')
    setOffset(next)
  }

  const from = meta.total === 0 ? 0 : meta.offset + 1
  const to = meta.offset + rows.length
  const filtered = query !== '' || status !== 'all' || priority !== 'all'

  return (
    <div className="page-stack">
      <h1 className="sr-only">My department complaints</h1>
      <OfficerPageHeader
        title="My department complaints"
        subtitle="Every case routed to your department, whatever state it is in. The server applies the department limit — this page does not choose it."
        actions={
          <>
            <span className="pill">
              <ShieldCheck size={14} aria-hidden="true" />{' '}
              {departmentName
                ? `${departmentName} · ${user?.departmentId}`
                : (user?.departmentId ?? 'No department assigned')}
            </span>
            <button type="button" className="btn btn-secondary" onClick={reload}>
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          </>
        }
      />

      <section className="card">
        <div className="card-body">
          <form
            className="toolbar officer-filter-bar"
            onSubmit={(event) => {
              event.preventDefault()
              resetTo(() => setQuery(search.trim()))
            }}
            role="search"
          >
            <div className="toolbar-search officer-filter-search">
              <Search size={14} aria-hidden="true" />
              <label className="sr-only" htmlFor="officer-case-search">
                Search by reference number or title
              </label>
              <input
                id="officer-case-search"
                type="search"
                value={search}
                placeholder="Search reference or title"
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>

            <label className="sr-only" htmlFor="officer-case-status">
              Filter by status
            </label>
            <select
              id="officer-case-status"
              value={status}
              onChange={(event) => resetTo(() => setStatus(event.target.value))}
            >
              {STATUS_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            <label className="sr-only" htmlFor="officer-case-priority">
              Filter by priority
            </label>
            <select
              id="officer-case-priority"
              value={priority}
              onChange={(event) => resetTo(() => setPriority(event.target.value))}
            >
              {PRIORITY_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            <button type="submit" className="btn btn-secondary">
              Search
            </button>
            <span className="toolbar-count" role="status" aria-live="polite">
              {state === 'ready' ? `${meta.total} case${meta.total === 1 ? '' : 's'}` : '—'}
            </span>
          </form>

          {state === 'loading' ? (
            <SkeletonRows rows={5} label="Loading your department's complaints…" />
          ) : state === 'failed' ? (
            <div className="empty-state empty-state-error" role="alert">
              <p>{error}</p>
              <button type="button" className="btn btn-secondary" onClick={reload}>
                <RefreshCw size={14} aria-hidden="true" /> Try again
              </button>
            </div>
          ) : rows.length === 0 ? (
            filtered ? (
              <EmptyState
                icon={Search}
                title="No complaint in your department matches these filters"
                action={
                  <button
                    type="button"
                    className="link-button"
                    onClick={() =>
                      resetTo(() => {
                        setSearch('')
                        setQuery('')
                        setStatus('all')
                        setPriority('all')
                      })
                    }
                  >
                    Clear the filters
                  </button>
                }
              />
            ) : (
              <EmptyState
                icon={Inbox}
                title="No complaint has been routed to your department yet"
                description="A case appears here once intake resolves it to this department."
              />
            )
          ) : (
            <>
              <div className="table-scroll">
                <table className="data-table officer-case-table">
                  <caption className="sr-only">
                    Complaints routed to your department, newest first
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Reference</th>
                      <th scope="col">Title</th>
                      <th scope="col">Category</th>
                      <th scope="col">Priority</th>
                      <th scope="col">Status</th>
                      <th scope="col">Raised</th>
                      <th scope="col">Due</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td data-label="Reference">
                          <strong>{row.id}</strong>
                        </td>
                        <td data-label="Title">{row.title}</td>
                        <td data-label="Category">{row.category}</td>
                        <td data-label="Priority">
                          <PriorityBadge priority={row.priority} />
                        </td>
                        <td data-label="Status">
                          <StatusBadge status={row.status} />
                          {row.escalated && <span className="pill pill-danger">Escalated</span>}
                        </td>
                        <td data-label="Raised">{showDate(row.createdAt)}</td>
                        <td data-label="Due">
                          <span className={isOverdue(row) ? 'officer-due-late' : undefined}>
                            {showDate(row.dueAt)}
                          </span>
                        </td>
                        <td data-label="Actions" className="officer-case-action">
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => setOpenCase(row)}
                            // The reference is named for a screen reader, so a
                            // list of identical "View case" buttons is still
                            // navigable.
                            aria-label={`View case ${row.id}`}
                          >
                            <Eye size={14} aria-hidden="true" /> View case
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="officer-pager">
                <p className="muted-text" aria-live="polite">
                  Showing {from}–{to} of {meta.total}
                </p>
                <div className="officer-pager-buttons">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={offset === 0}
                    onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))}
                  >
                    <ChevronLeft size={14} aria-hidden="true" /> Previous
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={!meta.hasMore}
                    onClick={() => goTo(offset + PAGE_SIZE)}
                  >
                    Next <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      {/*
        A decision taken in the drawer can change the case's status, so the
        list behind it is re-read. The drawer stays open on the row it was
        opened with; the refreshed status appears in the table underneath.
      */}
      {/*
        AND THE DRAWER ITSELF CANNOT TAKE THE PAGE DOWN WITH IT. Each panel
        inside it already has its own boundary; this one covers the drawer's
        own frame, so the worst case is a readable message over a queue that
        still works rather than a blank browser window.
      */}
      <PanelBoundary label="The case view">
        <OfficerCaseDrawer
          caseRow={openCase}
          onClose={() => setOpenCase(null)}
          onCaseChanged={load}
        />
      </PanelBoundary>
    </div>
  )
}
