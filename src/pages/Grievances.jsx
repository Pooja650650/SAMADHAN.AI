import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ChevronDown, Plus, RotateCcw, Search } from 'lucide-react'
import PageHeader from '../components/PageHeader'
import GrievanceTable from '../components/GrievanceTable'
import EmptyState from '../components/EmptyState'
import { useGrievances } from '../context/useGrievances'
import {
  PRIORITY_OPTIONS,
  STATUS_OPTIONS,
} from '../utils/constants'

export default function Grievances() {
  const { grievances } = useGrievances()
  const [searchParams, setSearchParams] = useSearchParams()

  // The URL is the source of truth for search, so the top-bar search and this
  // input stay in sync without an effect.
  const search = searchParams.get('q') ?? ''
  const [status, setStatus] = useState('all')
  const [priority, setPriority] = useState('all')
  const [category, setCategory] = useState('all')

  function handleSearchChange(value) {
    const next = new URLSearchParams(searchParams)
    if (value) next.set('q', value)
    else next.delete('q')
    setSearchParams(next, { replace: true })
  }

  const categories = useMemo(
    () => [...new Set(grievances.map((grievance) => grievance.category))].sort(),
    [grievances],
  )

  const statusCounts = useMemo(() => {
    return grievances.reduce((counts, grievance) => {
      counts[grievance.status] = (counts[grievance.status] ?? 0) + 1
      return counts
    }, {})
  }, [grievances])

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()

    return grievances.filter((grievance) => {
      const haystack =
        `${grievance.id} ${grievance.title} ${grievance.citizen} ${grievance.category} ${grievance.location}`.toLowerCase()

      const matchesSearch = !needle || haystack.includes(needle)
      const matchesStatus = status === 'all' || grievance.status === status
      const matchesPriority = priority === 'all' || grievance.priority === priority
      const matchesCategory = category === 'all' || grievance.category === category

      return matchesSearch && matchesStatus && matchesPriority && matchesCategory
    })
  }, [grievances, search, status, priority, category])

  const hasFilters =
    Boolean(search.trim()) || status !== 'all' || priority !== 'all' || category !== 'all'

  function resetFilters() {
    setStatus('all')
    setPriority('all')
    setCategory('all')
    setSearchParams({})
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="Grievance workspace"
        subtitle="Search, filter, and act on every citizen report from one queue."
      >
        <Link to="/grievances/new" className="btn btn-primary">
          <Plus size={14} />
          New grievance
        </Link>
      </PageHeader>

      <section className="card table-card">
        <div className="table-toolbar">
          <div className="chip-row" role="group" aria-label="Filter by status">
            {STATUS_OPTIONS.map((option) => {
              const count =
                option.value === 'all' ? grievances.length : (statusCounts[option.value] ?? 0)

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
                onChange={(event) => handleSearchChange(event.target.value)}
                placeholder="Search title, ID, citizen..."
                aria-label="Search grievances"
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
              <ChevronDown size={14} aria-hidden="true" />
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
              <ChevronDown size={14} aria-hidden="true" />
            </label>
          </div>
        </div>

        <div className="results-bar">
          <span>
            Showing <strong>{filtered.length}</strong> of {grievances.length} grievances
          </span>
          {hasFilters && (
            <button type="button" className="link-button" onClick={resetFilters}>
              <RotateCcw size={12} />
              Reset filters
            </button>
          )}
        </div>

        {filtered.length > 0 ? (
          <GrievanceTable rows={filtered} />
        ) : (
          <EmptyState
            icon={Search}
            title="No grievances match these filters"
            description="Try a different search term or clear the filters to see the full queue."
            action={
              <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                Clear filters
              </button>
            }
          />
        )}
      </section>
    </div>
  )
}
