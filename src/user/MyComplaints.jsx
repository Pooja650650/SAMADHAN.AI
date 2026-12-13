import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  FileText,
  Filter,
  Loader2,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  Search,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import EmptyState from '../components/EmptyState'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { formatDate, timeAgo } from '../utils/format'
import { PRIORITY_OPTIONS, STATUS_OPTIONS } from '../utils/constants'

/**
 * Match one complaint against the selected status chip.
 *
 * An escalated complaint keeps its real status ('open' or 'in-progress'), so
 * the Escalated chip reads the derived `escalated` flag the API already
 * returns. Filtering the status column instead would show nothing while the
 * dashboard banner said the complaint had been escalated.
 */
function matchesStatusFilter(complaint, status) {
  if (status === 'all') return true
  if (status === 'escalated') return complaint.escalated === true
  return complaint.status === status
}

export default function MyComplaints() {
  const [complaints, setComplaints] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [priority, setPriority] = useState('all')
  const [category, setCategory] = useState('all')
  const [sort, setSort] = useState('newest')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.listMyGrievances()
      setComplaints(Array.isArray(result) ? result : [])
      setError('')
    } catch (requestError) {
      setError(requestError.message ?? 'Could not load your complaints.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const statusCounts = useMemo(() => {
    const counts = complaints.reduce((acc, complaint) => {
      acc[complaint.status] = (acc[complaint.status] ?? 0) + 1
      return acc
    }, {})
    // Same predicate as the filter, so the chip count always matches the list.
    counts.escalated = complaints.filter((complaint) =>
      matchesStatusFilter(complaint, 'escalated'),
    ).length
    return counts
  }, [complaints])

  const categories = useMemo(
    () => [...new Set(complaints.map((complaint) => complaint.category))].sort(),
    [complaints],
  )

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()

    const rows = complaints.filter((complaint) => {
      const haystack =
        `${complaint.id} ${complaint.title} ${complaint.category} ${complaint.department} ${complaint.description}`.toLowerCase()
      const matchesSearch = !needle || haystack.includes(needle)
      const matchesStatus = matchesStatusFilter(complaint, status)
      const matchesPriority = priority === 'all' || complaint.priority === priority
      const matchesCategory = category === 'all' || complaint.category === category
      return matchesSearch && matchesStatus && matchesPriority && matchesCategory
    })

    return rows.sort((a, b) => {
      const diff = new Date(b.createdAt) - new Date(a.createdAt)
      return sort === 'oldest' ? -diff : diff
    })
  }, [complaints, search, status, priority, category, sort])

  const hasFilters =
    Boolean(search.trim()) || status !== 'all' || priority !== 'all' || category !== 'all'

  function resetFilters() {
    setSearch('')
    setStatus('all')
    setPriority('all')
    setCategory('all')
    setSort('newest')
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="My complaints"
        subtitle="Search and follow every complaint registered from your account."
      >
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} /> Refresh
        </button>
        <Link to="/user/new" className="btn btn-primary">
          <PlusCircle size={14} /> Register new complaint
        </Link>
      </PageHeader>

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={load}>
            Try again
          </button>
        </div>
      )}

      <section className="card complaint-filter-card">
        <div className="table-toolbar complaint-toolbar">
          <div className="chip-row" role="group" aria-label="Filter by status">
            {STATUS_OPTIONS.map((option) => {
              const count =
                option.value === 'all' ? complaints.length : (statusCounts[option.value] ?? 0)
              return (
                <button
                  key={option.value}
                  type="button"
                  className={`filter-chip ${status === option.value ? 'active' : ''}`}
                  onClick={() => setStatus(option.value)}
                >
                  {option.label}
                  <span className="chip-count">{count}</span>
                </button>
              )
            })}
          </div>

          <div className="table-tools">
            <div className="search-field">
              <Search size={15} aria-hidden="true" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search ticket ID, title, category..."
                aria-label="Search my complaints"
              />
            </div>

            <label className="select-field">
              <span className="sr-only">Filter by priority</span>
              <select value={priority} onChange={(event) => setPriority(event.target.value)}>
                {PRIORITY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="select-field">
              <span className="sr-only">Filter by category</span>
              <select value={category} onChange={(event) => setCategory(event.target.value)}>
                <option value="all">All categories</option>
                {categories.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>

            <label className="select-field">
              <span className="sr-only">Sort complaints</span>
              <select value={sort} onChange={(event) => setSort(event.target.value)}>
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
              </select>
            </label>

            {hasFilters && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                <RotateCcw size={13} /> Reset
              </button>
            )}
          </div>
        </div>

        <div className="results-bar">
          <span>
            Showing <strong>{filtered.length}</strong> of <strong>{complaints.length}</strong>{' '}
            complaints
          </span>
          <span className="results-hint">
            <Filter size={12} /> Updates appear after each department action
          </span>
        </div>

        {loading && complaints.length === 0 ? (
          <div className="loading-block">
            <Loader2 size={18} className="spin" /> Loading your complaints…
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={FileText}
            title={complaints.length === 0 ? 'No complaints yet' : 'No matching complaints'}
            description={
              complaints.length === 0
                ? 'Register your first complaint to get a ticket ID and track its progress.'
                : 'Try a different search term or clear the filters.'
            }
            action={
              complaints.length === 0 ? (
                <Link to="/user/new" className="btn btn-primary">
                  <PlusCircle size={14} /> Register a complaint
                </Link>
              ) : (
                <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                  Clear filters
                </button>
              )
            }
          />
        ) : (
          <div className="complaint-grid">
            {filtered.map((complaint) => (
              <Link
                key={complaint.id}
                to={`/user/complaints/${complaint.id}`}
                className="complaint-card"
              >
                <div className="complaint-card-top">
                  <span className="complaint-ticket">{complaint.id}</span>
                  <StatusBadge status={complaint.status} />
                </div>
                <h3>{complaint.title}</h3>
                <p className="complaint-desc">{complaint.description}</p>
                <div className="complaint-meta">
                  <span>{complaint.category}</span>
                  <span>{complaint.department}</span>
                </div>
                <div className="complaint-footer">
                  <span className="complaint-date">
                    Submitted {formatDate(complaint.createdAt)} · {timeAgo(complaint.createdAt)}
                  </span>
                  <PriorityBadge priority={complaint.priority} />
                </div>
                <span className="complaint-open">
                  View details <ArrowRight size={14} />
                </span>
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
