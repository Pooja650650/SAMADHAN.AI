import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ClipboardList, MapPin, RefreshCw } from 'lucide-react'
import { api } from '../api/client'
import EmptyState from '../components/EmptyState'
import SkeletonRows from '../components/SkeletonRows'
import { formatDate } from '../utils/format'

/**
 * Resolve a category id to a human label. The hotspot route returns only the
 * id (it reads from risk rows that don't carry the display name); the category
 * list gives the official name. Falls back to the id so a missing lookup never
 * blanks the row.
 */
function categoryLabel(categoryId, categoriesById) {
  if (!categoryId) return 'Unknown category'
  const hit = categoriesById.get(categoryId)
  if (!hit) return categoryId
  const sub = (hit.subcategory || '').trim()
  const cat = (hit.category || '').trim()
  if (cat && sub && sub.toLowerCase() !== cat.toLowerCase()) return `${cat} — ${sub}`
  return cat || sub || categoryId
}

function formatEpisodeRange(episode) {
  const first = formatDate(episode.firstReportAt)
  const resolved = episode.resolvedAt ? formatDate(episode.resolvedAt) : null
  if (resolved && resolved !== '—' && resolved !== first) {
    return `${first} to ${resolved} (resolved)`
  }
  return `${first} (not yet resolved)`
}

/**
 * Officer-facing recurring-hotspots panel (Extension 06).
 *
 * Read-only: it surfaces a PREVENTIVE_INSPECTION recommendation that requires
 * officer review. It creates nothing, changes no record, and never diagnoses a
 * cause. Department scope is enforced by the server (an officer only ever
 * receives their own department's patterns); this component sends no department.
 */
export default function OfficerHotspots() {
  const [hotspots, setHotspots] = useState([])
  const [meta, setMeta] = useState(null)
  const [categoriesById, setCategoriesById] = useState(() => new Map())
  const [state, setState] = useState('loading') // loading | ready | error
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)

  const load = useCallback(() => {
    setState('loading')
    setError('')
    setForbidden(false)

    return Promise.allSettled([api.getHotspots(), api.listCategories()])
      .then(([hotspotsResult, categoriesResult]) => {
        if (hotspotsResult.status === 'rejected') {
          const err = hotspotsResult.reason
          setForbidden(err?.status === 403)
          setError(
            err?.status === 403
              ? 'You do not have permission to view recurring hotspots for this department.'
              : err?.message || 'Could not load recurring hotspots.',
          )
          setState('error')
          return
        }

        const body = hotspotsResult.value || {}
        setHotspots(Array.isArray(body.data) ? body.data : [])
        setMeta(body.meta && typeof body.meta === 'object' ? body.meta : null)

        // Category names are best-effort. A failed lookup must never block the
        // hotspot list — the ids are still meaningful on their own.
        if (categoriesResult.status === 'fulfilled') {
          const cats = Array.isArray(categoriesResult.value) ? categoriesResult.value : []
          const map = new Map()
          for (const c of cats) {
            if (c && c.categoryId) map.set(c.categoryId, c)
          }
          setCategoriesById(map)
        }

        setState('ready')
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  return (
    <section className="card" aria-labelledby="recurring-hotspots-title">
      <div className="card-header">
        <div>
          <h2 className="card-title" id="recurring-hotspots-title">
            <MapPin size={16} aria-hidden="true" /> Recurring hotspots
          </h2>
          <p className="card-subtitle">
            The same problem returning to the same locality after earlier fixes — grouped as
            separate episodes, not repeat reports of one incident. These are records, not a
            diagnosed cause.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => load()}
          disabled={state === 'loading'}
        >
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      <div className="card-body">
        {state === 'loading' && (
          <SkeletonRows rows={3} variant="card" label="Loading recurring hotspots." />
        )}

        {state === 'error' && (
          <div
            className={`empty-state ${forbidden ? '' : 'empty-state-error'}`.trim()}
            role={forbidden ? 'status' : 'alert'}
          >
            <p className="empty-state-title">
              {forbidden ? 'Not available for this account' : "Couldn't load recurring hotspots"}
            </p>
            <p className="empty-state-description">{error}</p>
            {!forbidden && (
              <button type="button" className="btn btn-secondary" onClick={() => load()}>
                Try again
              </button>
            )}
          </div>
        )}

        {state === 'ready' && hotspots.length === 0 && (
          <EmptyState
            icon={ClipboardList}
            title="No recurring hotspots found"
            description={
              meta?.windowDays
                ? `No locality in your department shows the same problem returning across separate episodes in the last ${meta.windowDays} days. A single incident with many reports is not listed here.`
                : 'No locality in your department shows the same problem returning across separate episodes in this window. A single incident with many reports is not listed here.'
            }
          />
        )}

        {state === 'ready' && hotspots.length > 0 && (
          <div className="page-stack">
            <p className="muted-text">
              Showing {hotspots.length} recurring {hotspots.length === 1 ? 'pattern' : 'patterns'}
              {meta?.windowDays ? ` over the last ${meta.windowDays} days` : ''}. Each one is a
              recommendation for officer review — no inspection is scheduled automatically.
            </p>

            <div className="insight-list">
              {hotspots.map((row) => {
                const key = `${row.categoryId || 'cat'}::${row.location || row.openCaseId || 'loc'}`
                const proposal = row.proposal || {}
                const episodes = Array.isArray(row.episodeDetail) ? row.episodeDetail : []
                const grievanceIds = Array.isArray(row.grievanceIds) ? row.grievanceIds : []
                return (
                  <article key={key} className="insight-row">
                    <div className="insight-main">
                      <strong>{row.location || 'Unknown locality'}</strong>
                      <span className="muted-text">
                        {categoryLabel(row.categoryId, categoriesById)}
                      </span>
                    </div>

                    <div className="muted-text">
                      <strong>{row.episodes}</strong> separate{' '}
                      {row.episodes === 1 ? 'episode' : 'episodes'} &middot;{' '}
                      <strong>{row.reports}</strong> total{' '}
                      {row.reports === 1 ? 'report' : 'reports'}
                      {row.since ? <> &middot; window from {formatDate(row.since)}</> : null}
                    </div>

                    {episodes.length > 0 && (
                      <div className="muted-text">
                        <span>Episodes: </span>
                        <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
                          {episodes.map((ep, i) => (
                            <li key={`${key}-ep-${i}`}>{formatEpisodeRange(ep)}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {grievanceIds.length > 0 && (
                      <div className="muted-text">
                        Related grievances:{' '}
                        {grievanceIds.map((id, i) => (
                          <span key={`${key}-g-${id}`}>
                            <code>{id}</code>
                            {i < grievanceIds.length - 1 ? ', ' : ''}
                          </span>
                        ))}
                      </div>
                    )}

                    <div
                      className="notice info"
                      role="status"
                      style={{ marginTop: '8px' }}
                    >
                      <div className="notice-body">
                        <p className="notice-title">
                          <AlertTriangle size={14} aria-hidden="true" /> Preventive inspection
                          recommended — officer review required
                        </p>
                        <p className="notice-text">
                          {proposal.rationale ||
                            'This pattern suggests the problem may be returning after earlier fixes. Review the records and decide whether a preventive inspection is warranted.'}
                        </p>
                        {row.uncertainty && (
                          <p className="notice-text muted-text">{row.uncertainty}</p>
                        )}
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
