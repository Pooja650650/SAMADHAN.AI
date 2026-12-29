import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, FileWarning, Loader2, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react'
import EmptyState from '../components/EmptyState'
import PageHeader from '../components/PageHeader'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

// ---------------------------------------------------------------------------
// LIVE POLICY VERSIONS (admin).
//
// Three things an operator needs and cannot get anywhere else: which policy
// snapshot is in force, which ones exist, and what is wrong with one BEFORE
// applying it.
//
// VALIDATE IS SEPARATE FROM ACTIVATE, ON PURPOSE. "Check" is a GET that writes
// nothing and can be run against a live server at any time; "Activate" is the
// only call on this screen that changes anything. They are different buttons
// with different words because they are different acts.
//
// NOTHING HERE DECIDES ANYTHING. The server validates again on activation -
// this screen cannot make an invalid snapshot acceptable by rendering it
// nicely, and a refusal is shown with the file and row the server named.
//
// WHAT A REFUSAL MAY SHOW. File, line and cause, exactly as the API returns
// them. The four configuration files hold no citizen data, so a validation
// report cannot carry personal information.
// ---------------------------------------------------------------------------

/** A short, honest label for a version's state. */
function statusLabel(entry) {
  if (entry.active) return 'In force'
  if (entry.status === 'superseded') return 'Superseded'
  return 'Available, never activated'
}

function CountList({ counts }) {
  if (!counts) return <span className="cell-muted">—</span>
  return (
    <span>
      {counts.categories} categories · {counts.departments} departments ·{' '}
      {counts.localRules} local rules · {counts.fields} fields
    </span>
  )
}

export default function PolicyVersions() {
  const [versions, setVersions] = useState([])
  const [active, setActive] = useState(null)
  const [activeMeta, setActiveMeta] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [report, setReport] = useState(null)
  const [outcome, setOutcome] = useState(null)

  const load = useCallback(() => {
    setError('')
    return Promise.all([api.listPolicyVersions(), api.getActivePolicy()])
      .then(([versionEnvelope, activeEnvelope]) => {
        setVersions(Array.isArray(versionEnvelope?.data) ? versionEnvelope.data : [])
        setActive(activeEnvelope?.data ?? null)
        setActiveMeta(activeEnvelope?.meta ?? null)
        setLoading(false)
      })
      .catch((requestError) => {
        setError(requestError.message ?? 'The policy versions could not be loaded.')
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function check(version) {
    setBusy(`check:${version}`)
    setOutcome(null)
    try {
      const result = await api.validatePolicyVersion(version)
      setReport(result)
    } catch (requestError) {
      setReport(null)
      setError(requestError.message ?? 'The version could not be checked.')
    } finally {
      setBusy('')
    }
  }

  async function activate(version) {
    setBusy(`activate:${version}`)
    setReport(null)
    setError('')
    try {
      const envelope = await api.activatePolicyVersion(version)
      setOutcome({ ok: true, ...envelope.data, meta: envelope.meta })
      await load()
    } catch (requestError) {
      // A refusal carries the validation report. Showing it here is the whole
      // point: "explain what went wrong and keep the previous rules active".
      setOutcome({
        ok: false,
        version,
        reason: requestError.message,
        errors: requestError.details?.errors ?? [],
        activeVersion: requestError.details?.activeVersion ?? null,
      })
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="Policy versions"
        subtitle="Activate a complete policy snapshot while the system runs. Each version replaces the category master, the department directory, the local rules and the intake questions together."
      >
        <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </PageHeader>

      {error && (
        <div className="card">
          <div className="card-body">
            <p className="muted-text">{error}</p>
          </div>
        </div>
      )}

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">In force now</h2>
            <p className="card-subtitle">
              The snapshot every policy decision in the system is currently read from.
            </p>
          </div>
        </div>
        <div className="card-body">
          {loading && (
            <p className="muted-text">
              <Loader2 size={13} className="spin" aria-hidden="true" /> Loading…
            </p>
          )}
          {!loading && active && (
            <p>
              <strong>{active.version}</strong> · activated {formatDateTime(active.activatedAt)}
              <br />
              <span className="cell-muted">
                <CountList counts={active.counts} />
              </span>
            </p>
          )}
          {!loading && !active && (
            <p className="muted-text">
              No policy version has been activated on this database. The reference tables hold
              whatever the original three-file dataset load put there, which is a legitimate
              state — it is simply not a recorded version.
            </p>
          )}
          {!loading && activeMeta && activeMeta.lookupsReady === false && (
            <p className="muted-text">
              <TriangleAlert size={13} aria-hidden="true" /> The official lookups are not ready, so
              category policy is observe-only until a snapshot is loaded.
            </p>
          )}
        </div>
      </section>

      {outcome && (
        <section className={`card ${outcome.ok ? '' : 'empty-state-error'}`}>
          <div className="card-header">
            <div>
              <h2 className="card-title">
                {outcome.ok
                  ? outcome.applied
                    ? `${outcome.version} activated`
                    : `${outcome.version} was already active`
                  : `${outcome.version} was refused`}
              </h2>
              <p className="card-subtitle">
                {outcome.ok
                  ? outcome.applied
                    ? 'The snapshot was applied in one transaction and the lookups were rebuilt.'
                    : 'Nothing was written: this version is already in force and its files have not changed.'
                  : `Nothing was applied. ${outcome.activeVersion ?? 'The previous policy'} is still in force.`}
              </p>
            </div>
          </div>
          <div className="card-body">
            {outcome.ok && outcome.counts && (
              <p className="cell-muted">
                <CountList counts={outcome.counts} />
              </p>
            )}
            {!outcome.ok && outcome.errors.length > 0 && <ErrorTable errors={outcome.errors} />}
          </div>
        </section>
      )}

      {report && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                {report.ok ? (
                  <>
                    <CheckCircle2 size={15} aria-hidden="true" /> {report.version} is valid
                  </>
                ) : (
                  <>
                    <FileWarning size={15} aria-hidden="true" /> {report.version} has{' '}
                    {report.errors.length} problem{report.errors.length === 1 ? '' : 's'}
                  </>
                )}
              </h2>
              <p className="card-subtitle">
                A check only. Nothing was written and the version in force has not changed.
              </p>
            </div>
          </div>
          <div className="card-body">
            {report.ok && report.counts && (
              <p className="cell-muted">
                <CountList counts={report.counts} />
              </p>
            )}
            {!report.ok && <ErrorTable errors={report.errors} />}
          </div>
        </section>
      )}

      {!loading && versions.length === 0 && !error && (
        <EmptyState
          icon={ShieldCheck}
          title="No policy versions found"
          description="No version folder was found in the configured policy directory, and none has been activated on this database."
        />
      )}

      {versions.length > 0 && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Available versions</h2>
              <p className="card-subtitle">
                Check a version before activating it. Activating the version already in force
                writes nothing.
              </p>
            </div>
          </div>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>State</th>
                  <th>Contents</th>
                  <th>Activated</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {versions.map((entry) => (
                  <tr key={entry.version}>
                    <td>
                      <div className="cell-title">{entry.version}</div>
                      {entry.fingerprintPrefix && (
                        <div className="cell-sub">{entry.fingerprintPrefix}</div>
                      )}
                    </td>
                    <td>
                      {entry.active ? (
                        <span className="badge badge-escalated">
                          <span className="badge-dot" aria-hidden="true" />
                          {statusLabel(entry)}
                        </span>
                      ) : (
                        <span className="cell-muted">{statusLabel(entry)}</span>
                      )}
                    </td>
                    <td className="cell-muted">
                      <CountList counts={entry.counts} />
                    </td>
                    <td className="cell-muted">
                      {entry.activatedAt ? formatDateTime(entry.activatedAt) : '—'}
                    </td>
                    <td>
                      <div className="review-reason">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={!entry.availableOnDisk || busy !== ''}
                          onClick={() => check(entry.version)}
                          title={
                            entry.availableOnDisk
                              ? 'Validate without applying anything'
                              : 'This version is recorded but its files are not on disk'
                          }
                        >
                          {busy === `check:${entry.version}` ? (
                            <Loader2 size={13} className="spin" aria-hidden="true" />
                          ) : (
                            <FileWarning size={13} aria-hidden="true" />
                          )}{' '}
                          Check
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!entry.availableOnDisk || busy !== ''}
                          onClick={() => activate(entry.version)}
                        >
                          {busy === `activate:${entry.version}` ? (
                            <Loader2 size={13} className="spin" aria-hidden="true" />
                          ) : (
                            <ShieldCheck size={13} aria-hidden="true" />
                          )}{' '}
                          Activate
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  )
}

/** File, line and cause — the three things a refusal is allowed to say. */
function ErrorTable({ errors }) {
  const shown = errors.slice(0, 25)
  return (
    <>
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>Rule</th>
              <th>File</th>
              <th>Line</th>
              <th>Cause</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry, index) => (
              <tr key={`${entry.rule}-${entry.file}-${entry.line ?? 'file'}-${index}`}>
                <td>{entry.rule}</td>
                <td className="cell-muted">{entry.file}</td>
                <td className="cell-muted">{entry.line ?? '—'}</td>
                <td className="cell-muted">{entry.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {errors.length > shown.length && (
        <p className="muted-text">… and {errors.length - shown.length} more.</p>
      )}
    </>
  )
}
