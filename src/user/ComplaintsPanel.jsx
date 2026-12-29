import { Link } from 'react-router-dom'
import { ArrowRight, FileText, Loader2, PlusCircle, RefreshCw, TriangleAlert } from 'lucide-react'
import { useLang } from '../i18n/useLang'
import { complaintCounts } from './portalLogic.js'

// ---------------------------------------------------------------------------
// "Your complaints" - a SUMMARY, not a dashboard.
//
// The home screen is for talking to the assistant. This is two numbers and a
// link to where the real list lives (My complaints, with its filters and each
// complaint's page). It used to carry a status breakdown and the three newest
// complaints; they were a second, smaller copy of that list and made the home
// look like an admin screen.
//
// BOTH NUMBERS COME FROM THE CITIZEN'S OWN COMPLAINTS, as returned by the
// authenticated API (GET /api/my/grievances) and counted by complaintCounts():
//
//   Total   every complaint
//   Active  every complaint not yet resolved - Received + In progress + Priority
//           review. The same definition as the Pending filter on My complaints
//           and the count the assistant gives, so they cannot disagree.
//
// While the list is loading, or if it could not be loaded, the panel says so
// instead of showing zeros that would look like "you have no complaints".
// ---------------------------------------------------------------------------

export default function ComplaintsPanel({ complaints, loading, error, onRetry }) {
  const { t } = useLang()
  // null means "not loaded yet" - different from a loaded empty list.
  const loaded = Array.isArray(complaints)
  const counts = complaintCounts(complaints)

  return (
    <aside className="card cp-panel" aria-labelledby="cp-title">
      <div className="cp-head">
        <h2 id="cp-title">{t('home.yourComplaints')}</h2>
        <button
          type="button"
          className="icon-btn"
          onClick={onRetry}
          disabled={loading}
          aria-label={t('home.refreshAria')}
          title={t('common.refresh')}
        >
          <RefreshCw size={18} className={loading ? 'spin' : undefined} aria-hidden="true" />
        </button>
      </div>

      {error && (
        <div className="cp-error" role="alert">
          <TriangleAlert size={18} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={onRetry}>
            {t('common.tryAgain')}
          </button>
        </div>
      )}

      {!loaded && loading && (
        <p className="cp-loading" role="status">
          <Loader2 size={16} className="spin" aria-hidden="true" /> {t('common.loading')}
        </p>
      )}

      {loaded && counts.total === 0 && (
        <div className="cp-empty">
          <span className="cp-empty-icon" aria-hidden="true">
            <FileText size={24} />
          </span>
          <strong>{t('home.emptyTitle')}</strong>
          <p>{t('home.emptyBody')}</p>
          <Link to="/user/new" className="btn btn-primary">
            <PlusCircle size={18} aria-hidden="true" /> {t('nav.newLong')}
          </Link>
        </div>
      )}

      {loaded && counts.total > 0 && (
        <>
          <dl className="cp-figures">
            <div>
              <dt>{t('home.total')}</dt>
              <dd>{counts.total}</dd>
            </div>
            <div>
              <dt>{t('home.active')}</dt>
              <dd>{counts.pending}</dd>
            </div>
          </dl>
          <p className="cp-hint">{t('home.pendingHint')}</p>

          <Link to="/user/complaints" className="btn btn-secondary cp-viewall">
            {t('home.viewAll')} <ArrowRight size={18} aria-hidden="true" />
          </Link>
        </>
      )}
    </aside>
  )
}
