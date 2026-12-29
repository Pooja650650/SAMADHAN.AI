import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Mail,
  MapPin,
  MessageSquare,
  Phone,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  User,
} from 'lucide-react'
import EmptyState from '../components/EmptyState'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { useGrievances } from '../context/useGrievances'
import {
  formatDateTime,
  getInitials,
  slaInfo,
  slaRemainingPercent,
} from '../utils/format'

const TIMELINE_ICONS = {
  citizen: User,
  ai: Bot,
  human: MessageSquare,
  system: Clock3,
}

/**
 * Only an https URL with no embedded credentials is ever turned into an href.
 *
 * The server already enforces this in traceUrl(); repeating the check at the
 * render boundary means a link is never clickable on the strength of a value
 * that merely arrived in a response. Anything else renders as plain text.
 */
function isSafeTraceUrl(value) {
  if (typeof value !== 'string' || value === '') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

export default function GrievanceDetail() {
  const { id } = useParams()
  const { grievances, loading, updateStatus, addNote, runTriage, assignCategory } = useGrievances()
  const [note, setNote] = useState('')
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState('')
  const [draft, setDraft] = useState('')
  const [draftLoading, setDraftLoading] = useState(false)
  const [categories, setCategories] = useState([])
  const [selectedCategoryId, setSelectedCategoryId] = useState('')
  const [assigningCategory, setAssigningCategory] = useState(false)
  const [categoryNotice, setCategoryNotice] = useState('')
  // Keyed by case id so the result is matched to the case it was fetched for.
  const [trace, setTrace] = useState({ id: null, url: null })
  // Possible duplicates. Admin-only by mount on the server. Keyed by case id
  // for the same reason as the trace: so one case can never show another's.
  const [duplicates, setDuplicates] = useState({ id: null, rows: [], failed: false })
  const [decisions, setDecisions] = useState({ id: null, bySuggestion: new Map() })

  const grievance = grievances.find((item) => item.id === id)

  // The newest audit record that carries a usable trace location. Admin-only
  // by mount on the server. Failures are swallowed on purpose: observability
  // is never allowed to break the case view, and the card simply reports the
  // trace as unavailable.
  useEffect(() => {
    let cancelled = false
    if (!id) return undefined

    api
      .getAuditRecords(id)
      .then((response) => {
        if (cancelled) return
        // The client unwraps { data }, so `response` IS the records array.
        const records = Array.isArray(response) ? response : []
        const latest = [...records]
          .reverse()
          .find((record) => isSafeTraceUrl(record?.traceUrl))
        setTrace({ id, url: latest ? latest.traceUrl : null })
      })
      .catch(() => {
        if (!cancelled) setTrace({ id, url: null })
      })

    return () => {
      cancelled = true
    }
  }, [id])

  // Load official Category Master rows so an admin can resolve ambiguous or
  // unassessed cases (unlocking non-sensitive evidence release safely).
  useEffect(() => {
    let cancelled = false
    api
      .listCategories()
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setCategories(rows)
      })
      .catch(() => {
        if (!cancelled) setCategories([])
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Possible duplicates for this case. Read-only and informational: this panel
  // offers no action, because confirming or dismissing a duplicate does not
  // exist yet. Failures are swallowed exactly as the trace lookup swallows
  // them - a suggestion panel must never break the case view.
  useEffect(() => {
    let cancelled = false
    if (!id) return undefined

    api
      .getDuplicateSuggestions(id)
      .then((response) => {
        if (cancelled) return
        const rows = Array.isArray(response) ? response : []
        setDuplicates({ id, rows, failed: false })
      })
      .catch(() => {
        if (!cancelled) setDuplicates({ id, rows: [], failed: true })
      })

    return () => {
      cancelled = true
    }
  }, [id])

  // Load official Category Master rows so an admin can resolve ambiguous or
  // unassessed cases (unlocking non-sensitive evidence release safely).
  useEffect(() => {
    let cancelled = false
    api
      .listCategories()
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setCategories(rows)
      })
      .catch(() => {
        if (!cancelled) setCategories([])
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Stage 2B-3: what a human decided about each suggestion. READ-ONLY here.
  // An admin may see decisions and may not make them - there is no control on
  // this page and no client method an admin could call that would succeed.
  // Fetched separately so the Stage 2B-2 suggestions call is left untouched.
  useEffect(() => {
    let cancelled = false
    if (!id) return undefined

    api
      .listDuplicateDecisionsFor(id)
      .then((response) => {
        if (cancelled) return
        const rows = Array.isArray(response) ? response : []
        setDecisions({
          id,
          bySuggestion: new Map(rows.map((row) => [row.id, row.decision])),
        })
      })
      .catch(() => {
        if (!cancelled) setDecisions({ id, bySuggestion: new Map() })
      })

    return () => {
      cancelled = true
    }
  }, [id])

  // Load official Category Master rows so an admin can resolve ambiguous or
  // unassessed cases (unlocking non-sensitive evidence release safely).
  useEffect(() => {
    let cancelled = false
    api
      .listCategories()
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setCategories(rows)
      })
      .catch(() => {
        if (!cancelled) setCategories([])
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Derived during render rather than reset inside the effect, so navigating
  // between cases can never show the previous case's trace for a frame.
  const traceLink = trace.id === id ? trace.url : null
  const decisionFor = (suggestionId) =>
    decisions.id === id ? (decisions.bySuggestion.get(suggestionId) ?? null) : null
  // Same rule for duplicates: only ever show rows fetched for THIS case.
  const duplicateRows = duplicates.id === id ? duplicates.rows : []
  const duplicatesFailed = duplicates.id === id && duplicates.failed

  if (loading) {
    return (
      <div className="page-stack">
        <Link to="/grievances" className="back-link">
          <ArrowLeft size={14} /> Back to grievances
        </Link>
        <div className="card">
          <div className="card-body">
            <p className="muted-text">Loading case from the API…</p>
          </div>
        </div>
      </div>
    )
  }

  if (!grievance) {
    return (
      <div className="page-stack">
        <Link to="/grievances" className="back-link">
          <ArrowLeft size={14} /> Back to grievances
        </Link>
        <div className="card">
          <EmptyState
            icon={TriangleAlert}
            title="Grievance not found"
            description="This case may have been removed, or the link is incorrect."
            action={
              <Link to="/grievances" className="btn btn-primary">
                Return to the workspace
              </Link>
            }
          />
        </div>
      </div>
    )
  }

  const sla =
    grievance.status === 'resolved' ? { text: 'Closed within review', tone: 'ok' } : slaInfo(grievance.dueAt)
  const remaining = slaRemainingPercent(grievance.createdAt, grievance.dueAt)
  const slaFillTone =
    grievance.status === 'resolved' ? 'ok' : remaining <= 20 ? 'danger' : remaining <= 50 ? 'warning' : 'ok'

  async function runAction(action) {
    setPending(true)
    setActionError('')
    try {
      await action()
    } catch (requestError) {
      setActionError(requestError.message ?? 'The action could not be completed.')
    } finally {
      setPending(false)
    }
  }

  async function handleNote(event) {
    event.preventDefault()
    const trimmed = note.trim()
    if (!trimmed) return
    setActionError('')
    try {
      await addNote(grievance.id, trimmed)
      setNote('')
    } catch (requestError) {
      setActionError(requestError.message ?? 'The note could not be saved.')
    }
  }

  async function handleAssignCategory() {
    if (!grievance || !selectedCategoryId) return
    setAssigningCategory(true)
    setActionError('')
    setCategoryNotice('')
    try {
      const updated = await assignCategory(grievance.id, selectedCategoryId)
      setSelectedCategoryId('')
      setCategoryNotice(
        `Assigned official category ${updated.categoryId}${updated.subcategory ? ` (${updated.subcategory})` : ''}.`,
      )
    } catch (requestError) {
      setActionError(requestError.message ?? 'Could not assign official category.')
    } finally {
      setAssigningCategory(false)
    }
  }

  async function handleDraft() {
    setDraftLoading(true)
    setActionError('')
    try {
      const response = await api.draftResolution(grievance.id)
      setDraft(response.draft)
    } catch (requestError) {
      setActionError(requestError.message ?? 'The Resolution Agent could not draft a response.')
    } finally {
      setDraftLoading(false)
    }
  }

  return (
    <div className="page-stack">
      <div>
        <Link to="/grievances" className="back-link">
          <ArrowLeft size={14} /> Back to grievances
        </Link>

        <div className="detail-title-row">
          <div>
            <div className="detail-id">
              {grievance.id} · received via {grievance.channel}
            </div>
            <h1 className="detail-title">{grievance.title}</h1>
            <div className="detail-meta">
              <span>
                <MapPin size={13} /> {grievance.location}
              </span>
              <span>
                <Clock3 size={13} /> Created {formatDateTime(grievance.createdAt)}
              </span>
              <span>
                <ShieldCheck size={13} /> {grievance.slaHours}-hour SLA
              </span>
            </div>
          </div>
          <div className="detail-badges">
            <PriorityBadge priority={grievance.priority} />
            <StatusBadge status={grievance.status} />
            {/*
              Shown for an automatically escalated case, whose status is
              deliberately left as 'open' or 'in-progress'. Suppressed when the
              status itself already reads 'Escalated', so nothing is doubled.
            */}
            {grievance.escalated === true && grievance.status !== 'escalated' && (
              <span className="badge badge-escalated" title="Escalated for priority review">
                <span className="badge-dot" aria-hidden="true" />
                Escalated
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="detail-grid">
        <div className="detail-main">
          <section className="card ai-card">
            <div className="card-header">
              <div className="ai-heading">
                <span className="ai-spark" aria-hidden="true">
                  <Sparkles size={16} />
                </span>
                <div>
                  <h2 className="card-title">AI assessment</h2>
                  <p className="card-subtitle">Generated by {grievance.assignedAgent}</p>
                </div>
              </div>
              {/*
                Rendered only when a confidence was actually measured. The
                rule engine reports none, and showing "null% confidence" - or
                quietly substituting a number - would tell an officer that
                something was assessed when nothing was.
              */}
              <span className="confidence">
                {typeof grievance.aiConfidence === 'number'
                  ? `${grievance.aiConfidence}% confidence`
                  : 'confidence not assessed'}
              </span>
            </div>
            <div className="card-body">
              <p className="ai-summary">{grievance.aiSummary}</p>

              <div className="meta-grid">
                <div>
                  <span className="meta-label">Category</span>
                  <div className="meta-value">{grievance.category}</div>
                </div>
                <div>
                  <span className="meta-label">Suggested department</span>
                  <div className="meta-value">{grievance.department}</div>
                </div>
                <div>
                  <span className="meta-label">Citizen sentiment</span>
                  <div className="meta-value sentiment-value">{grievance.sentiment}</div>
                </div>
                <div>
                  <span className="meta-label">Assigned agent</span>
                  <div className="meta-value">{grievance.assignedAgent}</div>
                </div>
                <div>
                  <span className="meta-label">Policy gate</span>
                  <div className="meta-value">
                    {grievance.policyDecision
                      ? `${grievance.policyDecision}${grievance.policyReason ? ` (${grievance.policyReason})` : ''}`
                      : 'Not evaluated'}
                  </div>
                </div>
                <div>
                  <span className="meta-label">Official category</span>
                  <div className="meta-value">
                    {grievance.categoryId
                      ? `${grievance.categoryId}${grievance.subcategory ? ` · ${grievance.subcategory}` : ''}${grievance.slaDays ? ` · ${grievance.slaDays}-day SLA` : ''}`
                      : 'Unresolved'}
                  </div>
                  {categories.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
                      <select
                        aria-label="Assign official category"
                        value={selectedCategoryId}
                        onChange={(event) => setSelectedCategoryId(event.target.value)}
                        style={{
                          flex: '1 1 200px',
                          minHeight: '36px',
                          padding: '0 8px',
                          borderRadius: '8px',
                          border: '1px solid var(--border-strong, #cbd5e1)',
                          background: '#fff',
                          fontSize: '13px',
                        }}
                      >
                        <option value="">Select official category…</option>
                        {categories.map((cat) => (
                          <option key={cat.categoryId} value={cat.categoryId}>
                            {cat.categoryId} — {cat.category}: {cat.subcategory}
                            {cat.sensitive ? ' (Protected)' : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={handleAssignCategory}
                        disabled={!selectedCategoryId || assigningCategory}
                      >
                        {assigningCategory ? 'Assigning…' : 'Assign'}
                      </button>
                    </div>
                  )}
                  {categoryNotice && (
                    <p className="inline-success" role="status" style={{ marginTop: '8px' }}>
                      <CheckCircle2 size={14} aria-hidden="true" /> {categoryNotice}
                    </p>
                  )}
                </div>
                <div>
                  <span className="meta-label">Observability</span>
                  <div className="meta-value">
                    {traceLink ? (
                      <a
                        className="trace-link"
                        href={traceLink}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink size={12} aria-hidden="true" /> View Langfuse trace
                      </a>
                    ) : (
                      'Trace unavailable'
                    )}
                  </div>
                </div>
              </div>

              <div className="tag-row">
                {grievance.tags.map((tag) => (
                  <span className="tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Citizen report</h2>
                <p className="card-subtitle">Original description submitted by the citizen</p>
              </div>
            </div>
            <div className="card-body">
              <p className="report-body">{grievance.description}</p>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Case timeline</h2>
                <p className="card-subtitle">Every agent action and human decision</p>
              </div>
              <span className="timeline-count">{grievance.timeline.length} events</span>
            </div>
            <div className="card-body">
              <div className="timeline">
                {grievance.timeline.map((item, index) => {
                  const Icon = TIMELINE_ICONS[item.type] ?? Clock3

                  return (
                    <div className="timeline-item" key={`${item.at}-${index}`}>
                      <span className={`timeline-icon ${item.type}`} aria-hidden="true">
                        <Icon size={13} />
                      </span>
                      <div className="timeline-content">
                        <div className="timeline-head">
                          <strong>{item.action}</strong>
                          <time dateTime={item.at}>{formatDateTime(item.at)}</time>
                        </div>
                        <p>
                          <strong>{item.actor}</strong> · {item.note}
                        </p>
                      </div>
                    </div>
                  )
                })}
              </div>

              <form className="note-form" onSubmit={handleNote}>
                <label htmlFor="case-note">Add an internal note</label>
                <textarea
                  id="case-note"
                  rows={3}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder="Write an update for the case file..."
                />
                <div className="note-actions">
                  <button className="btn btn-secondary btn-sm" type="submit" disabled={!note.trim()}>
                    <Send size={13} /> Add note
                  </button>
                </div>
              </form>
            </div>
          </section>
        </div>

        <aside className="detail-side">
          <section className="card">
            <div className="card-body">
              <div className="profile">
                <span className="avatar avatar-lg" aria-hidden="true">
                  {getInitials(grievance.citizen)}
                </span>
                <div>
                  <strong>{grievance.citizen}</strong>
                  <span>Citizen · {grievance.channel}</span>
                </div>
              </div>

              <div className="contact-list">
                {grievance.email ? (
                  <a className="contact-row" href={`mailto:${grievance.email}`}>
                    <Mail size={14} /> {grievance.email}
                  </a>
                ) : (
                  <div className="contact-row">
                    <Mail size={14} /> No email provided
                  </div>
                )}
                {grievance.phone ? (
                  <a className="contact-row" href={`tel:${grievance.phone.replace(/\s/g, '')}`}>
                    <Phone size={14} /> {grievance.phone}
                  </a>
                ) : (
                  <div className="contact-row">
                    <Phone size={14} /> No phone provided
                  </div>
                )}
                <div className="contact-row">
                  <MapPin size={14} /> {grievance.location}
                </div>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Assignment & SLA</h2>
                <p className="card-subtitle">Ownership and response clock</p>
              </div>
            </div>
            <div className="card-body">
              <div className="side-list">
                <div className="side-item">
                  <span>Officer</span>
                  <strong>{grievance.assignedTo}</strong>
                </div>
                <div className="side-item">
                  <span>Agent</span>
                  <strong>{grievance.assignedAgent}</strong>
                </div>
                <div className="side-item">
                  <span>Due by</span>
                  <strong>{formatDateTime(grievance.dueAt)}</strong>
                </div>
              </div>

              <div className="sla-meter">
                <div className="sla-meter-head">
                  <span>
                    {grievance.status === 'resolved'
                      ? 'Case closed'
                      : `${remaining}% window remaining`}
                  </span>
                  <span className={`sla sla-${sla.tone}`}>{sla.text}</span>
                </div>
                <div className="sla-bar">
                  <span
                    className={`sla-bar-fill ${slaFillTone}`}
                    style={{ width: `${grievance.status === 'resolved' ? 100 : remaining}%` }}
                  />
                </div>
              </div>
            </div>
          </section>

          {/*
            Possible duplicates - INFORMATIONAL ONLY.

            Deliberately offers no control. There is no confirm, dismiss, link
            or merge button here because no such operation exists: the wording
            and the absence of actions are the same statement. Nothing on this
            card has changed either case, and neither reference number moves.
          */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Possible duplicates</h2>
                <p className="card-subtitle">Suggested for review · nothing has been linked</p>
              </div>
            </div>
            <div className="card-body">
              {duplicatesFailed ? (
                <p className="muted-text">Duplicate suggestions are unavailable right now.</p>
              ) : duplicateRows.length === 0 ? (
                <p className="muted-text">No similar cases were suggested for this complaint.</p>
              ) : (
                <>
                  <p className="muted-text">
                    These cases use similar wording in the same category and area. They have
                    <strong> not </strong>
                    been linked or merged, and no case has been changed. Open each one and judge
                    for yourself.
                  </p>
                  <div className="side-list">
                    {duplicateRows.map((row) => {
                      const other =
                        row.candidateId === grievance.id ? row.grievanceId : row.candidateId
                      return (
                        <div key={row.id} className="side-item">
                          <Link to={`/grievances/${encodeURIComponent(other)}`}>{other}</Link>
                          <span>
                            {Math.round(row.similarity * 100)}% similar wording ·{' '}
                            {row.sharedTerms} shared terms
                          </span>
                          {decisionFor(row.id) ? (
                            <span>
                              Officer recorded: {decisionFor(row.id).decision}. Neither case was
                              changed.
                            </span>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Quick actions</h2>
                <p className="card-subtitle">Human-in-the-loop controls</p>
              </div>
            </div>
            <div className="card-body">
              <div className="action-stack">
                {grievance.status !== 'resolved' ? (
                  <>
                    {grievance.status !== 'in-progress' && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={pending}
                        onClick={() => runAction(() => updateStatus(grievance.id, 'in-progress'))}
                      >
                        <Clock3 size={14} /> Mark in progress
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-success"
                      disabled={pending}
                      onClick={() =>
                        runAction(() =>
                          updateStatus(grievance.id, 'resolved', 'Case resolved from the workspace.'),
                        )
                      }
                    >
                      <CheckCircle2 size={14} /> Resolve case
                    </button>
                    {/*
                      Gated on the derived flag, not the status column. An
                      automatically escalated case keeps status 'open', so
                      testing the status alone would offer "Escalate" on a case
                      that is already escalated.
                    */}
                    {grievance.escalated !== true && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={pending}
                        onClick={() =>
                          runAction(() =>
                            updateStatus(
                              grievance.id,
                              'escalated',
                              'Manually escalated by a grievance officer.',
                            ),
                          )
                        }
                      >
                        <TriangleAlert size={14} /> Escalate case
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={pending}
                    onClick={() =>
                      runAction(() =>
                        updateStatus(grievance.id, 'open', 'Case reopened for further review.'),
                      )
                    }
                  >
                    <RefreshCw size={14} /> Reopen case
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={pending}
                  onClick={() => runAction(() => runTriage(grievance.id))}
                >
                  <Sparkles size={14} /> Run AI re-triage
                </button>

                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={draftLoading}
                  onClick={handleDraft}
                >
                  <Bot size={14} /> {draftLoading ? 'Drafting…' : 'Draft citizen update'}
                </button>
              </div>

              {actionError && <p className="form-error">{actionError}</p>}

              {draft && (
                <div className="draft-box">
                  <div className="draft-head">
                    <strong>Resolution Agent draft</strong>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => navigator.clipboard?.writeText(draft)}
                    >
                      Copy
                    </button>
                  </div>
                  <pre>{draft}</pre>
                </div>
              )}
            </div>
          </section>
        </aside>
      </div>
    </div>
  )
}
