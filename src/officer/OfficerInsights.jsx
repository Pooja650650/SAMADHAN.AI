import { useCallback, useEffect, useState } from 'react'
import { Activity, HelpCircle, RefreshCw, TrendingUp } from 'lucide-react'
import { api } from '../api/client'
import PriorityBadge from '../components/PriorityBadge'
import SkeletonRows from '../components/SkeletonRows'
import StatCard from '../components/StatCard'
import OfficerPageHeader from './OfficerPageHeader'
import OfficerHotspots from './OfficerHotspots'

// ---------------------------------------------------------------------------
// Where the delays are, and which open cases are heading for one.
//
// THE WORD THIS SCREEN AVOIDS. Nothing here is a prediction, and the wording
// is chosen so a supervisor is never invited to read it as one. Every level
// comes with the arithmetic that produced it - "9 days median against a 3-day
// window, over 8 resolved cases" - because a level alone is an opinion and a
// level with its evidence is a measurement someone can disagree with.
//
// THE THIRD COLUMN NOBODY USUALLY BUILDS. Departments with too little history
// are shown in their own list rather than dropped or sorted to the bottom. A
// supervisor who sees four departments ranked and assumes the fifth is fine
// has been misled by an omission; saying "not enough history yet" costs one
// section and prevents that.
// ---------------------------------------------------------------------------

const LEVEL_LABEL = {
  HIGH: 'High',
  ELEVATED: 'Elevated',
  LOW: 'Low',
  INSUFFICIENT_DATA: 'Not enough history',
}

function LevelPill({ level }) {
  const tone =
    level === 'HIGH' ? 'danger' : level === 'ELEVATED' ? 'warn' : level === 'LOW' ? 'ok' : 'muted'
  return <span className={`risk-pill risk-${tone}`}>{LEVEL_LABEL[level] ?? level}</span>
}

export default function OfficerInsights() {
  const [departments, setDepartments] = useState({ ranked: [], unknown: [] })
  const [atRisk, setAtRisk] = useState([])
  const [meta, setMeta] = useState({ historyLoaded: true })
  const [state, setState] = useState('loading')
  const [error, setError] = useState('')

  // Pulled out of the effect so the retry button can call exactly the same
  // load rather than a second copy of it that drifts.
  const load = useCallback(() => {
    setState('loading')
    setError('')
    return Promise.all([api.getDepartmentInsights(), api.getAtRiskCases()])
      .then(([depts, risky]) => {
        setDepartments(depts?.data ?? { ranked: [], unknown: [] })
        setAtRisk(Array.isArray(risky) ? risky : [])
        setMeta(depts?.meta ?? {})
        setState('ready')
      })
      .catch((caught) => {
        setError(caught?.message ?? 'Unable to load insights.')
        setState('failed')
      })
  }, [])

  useEffect(() => {
    let cancelled = false
    Promise.all([api.getDepartmentInsights(), api.getAtRiskCases()])
      .then(([depts, risky]) => {
        if (cancelled) return
        // getDepartmentInsights keeps its envelope, because meta.historyLoaded
        // carries a meaning an empty list cannot: "nothing was ever loaded" is
        // not "every department is fine". getAtRiskCases is unwrapped and IS
        // the array - reading risky.data gave undefined and this list was
        // permanently empty.
        setDepartments(depts?.data ?? { ranked: [], unknown: [] })
        setAtRisk(Array.isArray(risky) ? risky : [])
        setMeta(depts?.meta ?? {})
        setState('ready')
      })
      .catch((caught) => {
        if (cancelled) return
        setError(caught?.message ?? 'Unable to load insights.')
        setState('failed')
      })
    return () => {
      cancelled = true
    }
  }, [])

  // OfficerLayout renders the navigation in EVERY state, including these two.
  // An officer looking at a loading spinner or an error message still has to
  // be able to leave the page.
  if (state === 'loading' || state === 'failed') {
    return (
      <div className="page-stack">
        {/* The page's own name, for anyone navigating by heading. Present on
            BOTH returns, so the loading and error states are identified too. */}
        <h1 className="sr-only">Delays and risk</h1>
        <OfficerPageHeader
          title="Delays & risk"
          subtitle="Measured from resolved cases in the official history, against the response window each case was held to."
          actions={
            <button type="button" className="btn btn-secondary" onClick={() => load()}>
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          }
        />
        <section className="card">
          <div className="card-body">
            {/*
              Announced, not only shown. A screen-reader user waiting on this
              page would otherwise hear nothing when the state changes, and
              this is the branch they are most likely to be stuck in.
            */}
            {state === 'loading' ? (
              <SkeletonRows rows={4} variant="row" label="Loading delay measures…" />
            ) : (
              // A FAILURE WITH A WAY OUT. This branch used to be a sentence
              // and nothing else, so the only way to retry a transient error
              // was to reload the whole application.
              <div className="empty-state empty-state-error" role="alert">
                <p>{error || 'Insights could not be loaded.'}</p>
                <button type="button" className="btn btn-secondary" onClick={() => load()}>
                  <RefreshCw size={14} aria-hidden="true" /> Try again
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className="page-stack">
      <h1 className="sr-only">Delays and risk</h1>
      <OfficerPageHeader
        title="Delays & risk"
        subtitle="Where the delays are measured, and which open cases are heading for one."
        actions={
          <button type="button" className="btn btn-secondary" onClick={() => load()}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        }
      />

      <section className="stat-grid officer-stat-grid" aria-label="Delay and risk summary">
        <StatCard
          label="Ranked departments"
          value={departments.ranked.length}
          hint="Enough resolved history to measure"
          icon={TrendingUp}
          tone="blue"
        />
        <StatCard
          label="Insufficient history"
          value={departments.unknown.length}
          hint="Fewer resolved cases than the sample minimum"
          icon={HelpCircle}
          tone="muted"
        />
        <StatCard
          label="Flagged open cases"
          value={atRisk.length}
          hint="Shown in the list below"
          icon={Activity}
          tone="amber"
        />
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <TrendingUp size={16} /> Where the delays are
            </h2>
            <p className="card-subtitle">
              Measured from resolved cases in the official history, against the response window
              each case was actually held to. This is arithmetic, not a forecast.
            </p>
          </div>
        </div>

        <div className="card-body">
          {meta.historyLoaded === false ? (
            <p className="muted-text">
              The official grievance history is not loaded, so there is nothing to measure. This
              is not the same as every department performing well.
            </p>
          ) : departments.ranked.length === 0 && departments.unknown.length === 0 ? (
            <p className="muted-text">No department has enough resolved history yet.</p>
          ) : (
            <>
              <div className="insight-list">
                {departments.ranked.map((row) => (
                  <div key={row.departmentId} className="insight-row">
                    <div className="insight-main">
                      <strong>{row.departmentId}</strong>
                      <LevelPill level={row.level} />
                    </div>
                    <div className="muted-text">
                      median <strong>{row.medianDays} days</strong> against a{' '}
                      <strong>{row.slaDays}-day</strong> window, over {row.sampleSize} resolved
                      cases
                      {typeof row.breachRate === 'number' && (
                        <> · {Math.round(row.breachRate * 100)}% missed it</>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {departments.unknown.length > 0 && (
                <div className="insight-unknown">
                  <p className="muted-text">
                    <HelpCircle size={13} /> Not enough history to judge yet (fewer than{' '}
                    {meta.minSample ?? 5} resolved cases). These are <strong>not</strong> reported
                    as performing well:
                  </p>
                  <div className="insight-list">
                    {departments.unknown.map((row) => (
                      <div key={row.departmentId} className="insight-row">
                        <div className="insight-main">
                          <strong>{row.departmentId}</strong>
                          <LevelPill level={row.level} />
                        </div>
                        <div className="muted-text">{row.sampleSize} resolved cases on record</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Activity size={16} /> Open cases heading for a breach
            </h2>
            <p className="card-subtitle">
              Flagged on two separate grounds: the department&rsquo;s recorded pace, and how often
              this kind of complaint recurs in the same place.
            </p>
          </div>
        </div>

        <div className="card-body">
          {atRisk.length === 0 ? (
            <p className="muted-text">No open case is currently flagged.</p>
          ) : (
            <div className="insight-list">
              {atRisk.map((row) => (
                <div key={row.id} className="insight-row">
                  <div className="insight-main">
                    <strong>{row.id}</strong> · {row.title}
                    <PriorityBadge priority={row.priority} />
                  </div>
                  <div className="muted-text">
                    <LevelPill level={row.risk?.level} /> deadline:{' '}
                    {row.risk?.reason === 'ALREADY_OVERDUE'
                      ? 'already passed'
                      : typeof row.risk?.hoursRemaining === 'number'
                        ? `${Math.round(row.risk.hoursRemaining)}h left`
                        : 'unknown'}
                    {typeof row.risk?.departmentMedianDays === 'number' && (
                      <>
                        {' '}
                        · department median {row.risk.departmentMedianDays}d vs {row.risk.slaDays}d
                      </>
                    )}
                    {row.recurrence?.level === 'HIGH' || row.recurrence?.level === 'ELEVATED' ? (
                      <> · {row.recurrence.count} similar reports here in {row.recurrence.windowDays} days</>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Extension 06: read-only recurring-hotspot surface. Renders its own
          loading / error / empty states so a hotspot failure never hides the
          delay-and-risk view above. Department scope is enforced server-side. */}
      <OfficerHotspots />
    </div>
  )
}
