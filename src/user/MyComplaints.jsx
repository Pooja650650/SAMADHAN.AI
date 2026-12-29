import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  FileText,
  Loader2,
  PlusCircle,
  RefreshCw,
  Search,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import EmptyState from '../components/EmptyState'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { dateText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { displayStatus, isPending, labelFor } from './portalLogic.js'

// ---------------------------------------------------------------------------
// The citizen's own complaints.
//
// THREE FILTERS, NOT FOUR CONTROLS PLUS A SORT. A citizen with a handful of
// complaints asks one question - "which are still open?" - so the chips are
// All / Pending / Resolved. Priority, category and sort order were controls for
// someone triaging hundreds, and priority is no longer something the citizen
// sets. Search stays: a ticket number is the one thing worth typing.
//
// Pending is everything that is not Resolved (Received + In progress + Priority
// review), the same definition the home screen and the assistant use.
// ---------------------------------------------------------------------------

const FILTERS = ['all', 'pending', 'resolved']

function matchesFilter(complaint, filter) {
  if (filter === 'pending') return isPending(complaint)
  if (filter === 'resolved') return !isPending(complaint)
  return true
}

export default function MyComplaints() {
  const { language, t } = useLang()
  const [complaints, setComplaints] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(
    async ({ manual = false } = {}) => {
      setLoading(true)
      if (manual) setRefreshing(true)
      const startedAt = Date.now()
      try {
        const result = await api.listMyGrievances()
        setComplaints(Array.isArray(result) ? result : [])
        setError('')
      } catch {
        setError(t('complaints.loadError'))
      } finally {
        if (manual) {
          const elapsed = Date.now() - startedAt
          const wait = Math.max(0, 450 - elapsed)
          if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait))
          setRefreshing(false)
        }
        setLoading(false)
      }
    },
    [t],
  )

  useEffect(() => {
    load()
  }, [load])

  // Auto-refresh when a complaint is filed from the Voice Assistant or elsewhere.
  useEffect(() => {
    const onChanged = () => load()
    window.addEventListener('samadhan:notifications-changed', onChanged)
    return () => window.removeEventListener('samadhan:notifications-changed', onChanged)
  }, [load])

  function handleRefresh() {
    load({ manual: true })
  }

  const counts = useMemo(
    () => ({
      all: complaints.length,
      pending: complaints.filter((item) => matchesFilter(item, 'pending')).length,
      resolved: complaints.filter((item) => matchesFilter(item, 'resolved')).length,
    }),
    [complaints],
  )

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return complaints
      .filter((complaint) => {
        const haystack =
          `${complaint.id} ${complaint.title} ${complaint.category} ${complaint.department}`.toLowerCase()
        return (!needle || haystack.includes(needle)) && matchesFilter(complaint, filter)
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  }, [complaints, search, filter])

  function resetFilters() {
    setSearch('')
    setFilter('all')
  }

  return (
    <div className="page-stack">
      <PageHeader title={t('complaints.title')} subtitle={t('complaints.subtitle')}>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleRefresh}
          disabled={loading || refreshing}
        >
          <RefreshCw
            size={16}
            className={loading || refreshing ? 'spin' : undefined}
            aria-hidden="true"
          />{' '}
          {t('common.refresh')}
        </button>
        <Link to="/user/new" className="btn btn-primary">
          <PlusCircle size={16} aria-hidden="true" /> {t('complaints.new')}
        </Link>
      </PageHeader>

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={load}>
            {t('common.tryAgain')}
          </button>
        </div>
      )}

      <section className="card complaint-filter-card">
        <div className="table-toolbar complaint-toolbar">
          <div className="chip-row" role="group" aria-label={t('complaints.filterAria')}>
            {FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                className={`filter-chip ${filter === value ? 'active' : ''}`}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {t(`complaints.${value}`)}
                <span className="chip-count">{counts[value]}</span>
              </button>
            ))}
          </div>

          <div className="table-tools">
            <div className="search-field">
              <Search size={16} aria-hidden="true" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('complaints.searchPlaceholder')}
                aria-label={t('complaints.searchLabel')}
              />
            </div>
          </div>
        </div>

        <div className="results-bar">
          <span role="status" aria-live="polite">
            {t('complaints.showing', { shown: filtered.length, total: complaints.length })}
          </span>
        </div>

        {loading && complaints.length === 0 ? (
          <div className="loading-block" role="status">
            <Loader2 size={18} className="spin" aria-hidden="true" /> {t('complaints.loading')}
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={FileText}
            title={
              complaints.length === 0 ? t('complaints.noneTitle') : t('complaints.noMatchTitle')
            }
            description={
              complaints.length === 0 ? t('complaints.noneBody') : t('complaints.noMatchBody')
            }
            action={
              complaints.length === 0 ? (
                <Link to="/user/new" className="btn btn-primary">
                  <PlusCircle size={16} aria-hidden="true" /> {t('complaints.new')}
                </Link>
              ) : (
                <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                  {t('complaints.showAll')}
                </button>
              )
            }
          />
        ) : (
          <div className="complaint-grid">
            {filtered.map((complaint) => {
              const status = displayStatus(complaint)
              return (
                <Link
                  key={complaint.id}
                  to={`/user/complaints/${complaint.id}`}
                  className="complaint-card"
                >
                  <div className="complaint-card-top">
                    <span className="complaint-ticket">{complaint.id}</span>
                    <StatusBadge status={status} label={t(`status.${status}`)} />
                  </div>
                  <h3>{complaint.title}</h3>
                  <div className="complaint-meta">
                    <span>{labelFor('dept', complaint.department, t)}</span>
                  </div>
                  <div className="complaint-footer">
                    <span className="complaint-date">
                      {t('complaints.registered', { date: dateText(complaint.createdAt, language) })}
                      {complaint.status !== 'resolved' && complaint.dueAt
                        ? ` · ${t('complaints.target', { date: dateText(complaint.dueAt, language) })}`
                        : ''}
                    </span>
                  </div>
                  <span className="complaint-open">
                    {t('complaints.viewDetails')} <ArrowRight size={16} aria-hidden="true" />
                  </span>
                </Link>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
