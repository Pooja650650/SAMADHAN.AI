import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  ArrowLeft,
  Building2,
  CalendarDays,
  CheckCircle2,
  Clock3,
  FileText,
  ImagePlus,
  MapPin,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TriangleAlert,
  User,
} from 'lucide-react'
import EmptyState from '../components/EmptyState'
import PriorityBadge from '../components/PriorityBadge'
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { formatDate, formatDateTime, slaInfo, slaRemainingPercent } from '../utils/format'
import {
  MAX_EVIDENCE_BYTES,
  MAX_EVIDENCE_FILES,
  STATUS_LABELS,
} from '../utils/constants'
import EvidenceGallery from './EvidenceGallery'
import EvidencePicker from './EvidencePicker'
import { STAGED_STATUS } from './evidenceStatus'
import { uploadStagedEvidence } from './evidenceUpload'
import { LOCATION_STATES, useEvidenceLocation } from './useEvidenceLocation'

const PROGRESS_STEPS = [
  { key: 'submitted', label: 'Submitted', hint: 'Complaint received' },
  { key: 'open', label: 'Open', hint: 'Awaiting assignment' },
  { key: 'in-progress', label: 'In progress', hint: 'Department working' },
  { key: 'resolved', label: 'Resolved', hint: 'Response published' },
]

const STEP_ORDER = { open: 1, 'in-progress': 2, resolved: 3, escalated: 2 }

const TIMELINE_ICONS = {
  citizen: User,
  human: MessageSquare,
  system: Clock3,
  ai: ShieldCheck,
}

function DetailSkeleton() {
  return (
    <div className="page-stack">
      <div className="skeleton-line skeleton-title" />
      <div className="card skeleton-card">
        <div className="skeleton-line" />
        <div className="skeleton-line skeleton-value" />
        <div className="skeleton-line skeleton-short" />
      </div>
    </div>
  )
}

export default function UserComplaintDetail() {
  const { id } = useParams()
  const [complaint, setComplaint] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reopenOpen, setReopenOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [reopening, setReopening] = useState(false)
  const [reopenError, setReopenError] = useState('')

  // Attaching more photographs later. Entirely optional, and separate from
  // every other control on this page: nothing here can change the complaint.
  const [evidence, setEvidence] = useState([])
  const [uploading, setUploading] = useState(false)
  const [evidenceNotice, setEvidenceNotice] = useState('')
  const [galleryToken, setGalleryToken] = useState(0)
  const location = useEvidenceLocation()

  async function attachEvidence() {
    const ready = evidence.filter((item) => item.status === STAGED_STATUS.READY)
    if (ready.length === 0) return

    setUploading(true)
    setEvidenceNotice('')
    const outcome = await uploadStagedEvidence({
      grievanceId: id,
      items: evidence,
      location: location.location,
      onItemUpdate: (key, patch) =>
        setEvidence((current) =>
          current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
        ),
    })
    setUploading(false)

    // Only the ones that arrived leave the staging list; a failure stays on
    // screen with its reason so it can be removed or retried deliberately.
    setEvidence((current) => current.filter((item) => item.status !== STAGED_STATUS.DONE))
    setGalleryToken((current) => current + 1)
    setEvidenceNotice(
      outcome.failed === 0
        ? `${outcome.attached} photograph${outcome.attached === 1 ? '' : 's'} attached.`
        : `${outcome.attached} attached, ${outcome.failed} could not be sent.`,
    )
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.getMyGrievance(id)
      setComplaint(result)
      setError('')
    } catch (requestError) {
      setError(requestError.message ?? 'Could not load this complaint.')
      setComplaint(null)
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => {
    load()
  }, [load])

  async function handleReopen(event) {
    event.preventDefault()
    setReopenError('')
    setReopening(true)
    try {
      const updated = await api.reopenMyGrievance(id, reason.trim())
      setComplaint(updated)
      setReopenOpen(false)
      setReason('')
      setNotice('Your complaint has been reopened for review.')
    } catch (requestError) {
      setReopenError(requestError.message ?? 'The complaint could not be reopened.')
    } finally {
      setReopening(false)
    }
  }

  if (loading && !complaint) return <DetailSkeleton />

  if (!complaint) {
    return (
      <div className="page-stack">
        <Link to="/user/complaints" className="back-link">
          <ArrowLeft size={14} /> Back to my complaints
        </Link>
        <div className="card">
          <EmptyState
            icon={TriangleAlert}
            title="Complaint not found"
            description={
              error ||
              'This complaint does not exist in your account. Check the ticket ID and try again.'
            }
            action={
              <Link to="/user/complaints" className="btn btn-primary">
                Return to my complaints
              </Link>
            }
          />
        </div>
      </div>
    )
  }

  const sla =
    complaint.status === 'resolved'
      ? { text: 'Resolved', tone: 'ok' }
      : slaInfo(complaint.dueAt)
  const remaining = slaRemainingPercent(complaint.createdAt, complaint.dueAt)
  const slaTone =
    complaint.status === 'resolved'
      ? 'ok'
      : remaining <= 20
        ? 'danger'
        : remaining <= 50
          ? 'warning'
          : 'ok'
  const currentStep = STEP_ORDER[complaint.status] ?? 0
  const timeline = complaint.timeline ?? []

  return (
    <div className="page-stack">
      <div>
        <Link to="/user/complaints" className="back-link">
          <ArrowLeft size={14} /> Back to my complaints
        </Link>

        <div className="detail-title-row">
          <div>
            <div className="detail-id">
              <FileText size={12} aria-hidden="true" /> {complaint.id} · submitted via{' '}
              {complaint.channel}
            </div>
            <h1 className="detail-title">{complaint.title}</h1>
            <div className="detail-meta">
              <span>
                <Building2 size={13} /> {complaint.department}
              </span>
              <span>
                <CalendarDays size={13} /> {formatDate(complaint.createdAt)}
              </span>
              <PriorityBadge priority={complaint.priority} />
              <StatusBadge status={complaint.status} />
            </div>
          </div>
          <div className="page-actions">
            <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : undefined} /> Refresh
            </button>
            {complaint.status === 'resolved' && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setReopenOpen((value) => !value)}
              >
                <RotateCcw size={14} /> Reopen complaint
              </button>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div className="inline-success" role="status">
          <CheckCircle2 size={15} /> {notice}
        </div>
      )}

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={load}>
            Try again
          </button>
        </div>
      )}

      <section className={`card progress-card tone-${slaTone}`}>
        <div className="progress-head">
          <div>
            <h2 className="card-title">Complaint progress</h2>
            <p className="card-subtitle">
              Current status: <strong>{STATUS_LABELS[complaint.status] ?? complaint.status}</strong>
            </p>
          </div>
          <span className={`sla-pill ${slaTone}`}>
            <Clock3 size={13} /> {sla.text}
          </span>
        </div>

        {complaint.escalated ? (
          <div className="info-callout info-callout--amber">
            <TriangleAlert size={17} aria-hidden="true" />
            <p>
              <strong>This complaint is escalated.</strong> It has been flagged for priority review
              by the grievance cell. You will receive an update when a decision is recorded.
            </p>
          </div>
        ) : (
          <ol className="progress-steps">
            {PROGRESS_STEPS.map((step, index) => {
              const state =
                index < currentStep ? 'done' : index === currentStep ? 'current' : 'upcoming'
              return (
                <li key={step.key} className={`progress-step ${state}`}>
                  <span className="progress-dot" aria-hidden="true">
                    {index < currentStep ? <CheckCircle2 size={14} /> : <span>{index + 1}</span>}
                  </span>
                  <div>
                    <strong>{step.label}</strong>
                    <span>{step.hint}</span>
                  </div>
                </li>
              )
            })}
          </ol>
        )}

        {complaint.status !== 'resolved' && (
          <div className="sla-bar-wrap">
            <div className="sla-bar-label">
              <span>Target response window</span>
              <span>Due {formatDateTime(complaint.dueAt)}</span>
            </div>
            <div className="sla-bar">
              <span className={`sla-bar-fill ${slaTone}`} style={{ width: `${remaining}%` }} />
            </div>
          </div>
        )}
      </section>

      <div className="detail-grid">
        <div className="detail-main">
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Complaint details</h2>
                <p className="card-subtitle">What you reported</p>
              </div>
            </div>
            <div className="card-body">
              <p className="detail-description">{complaint.description}</p>
              <dl className="meta-grid">
                <div>
                  <dt>Ticket ID</dt>
                  <dd className="mono">{complaint.id}</dd>
                </div>
                <div>
                  <dt>Category</dt>
                  <dd>{complaint.category}</dd>
                </div>
                <div>
                  <dt>Department</dt>
                  <dd>{complaint.department}</dd>
                </div>
                <div>
                  <dt>Priority</dt>
                  <dd>
                    <PriorityBadge priority={complaint.priority} />
                  </dd>
                </div>
                <div>
                  <dt>Submitted on</dt>
                  <dd>{formatDateTime(complaint.createdAt)}</dd>
                </div>
                <div>
                  <dt>Last updated</dt>
                  <dd>{formatDateTime(complaint.updatedAt)}</dd>
                </div>
              </dl>
            </div>
          </section>

          {/*
            PHOTOGRAPHS. Optional throughout: a complaint with none is a
            complete complaint, and nothing in this card can change the
            complaint itself.
          */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Photographs</h2>
                <p className="card-subtitle">
                  What you attached to this complaint. Only officers in the responsible department
                  can open them.
                </p>
              </div>
            </div>
            <div className="card-body">
              <EvidenceGallery grievanceId={id} refreshToken={galleryToken} />

              <div className="evidence-add">
                <EvidencePicker
                  items={evidence}
                  onItemsChange={setEvidence}
                  maxBytes={MAX_EVIDENCE_BYTES}
                  maxFiles={MAX_EVIDENCE_FILES}
                  disabled={uploading}
                  busy={uploading}
                />

                <div className="evidence-location-actions">
                  {location.state !== LOCATION_STATES.GRANTED ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={location.request}
                      disabled={
                        uploading ||
                        location.state === LOCATION_STATES.REQUESTING ||
                        location.state === LOCATION_STATES.UNAVAILABLE
                      }
                    >
                      <MapPin size={14} aria-hidden="true" />{' '}
                      {location.state === LOCATION_STATES.REQUESTING
                        ? 'Asking your device…'
                        : location.canRetry
                          ? 'Try again'
                          : 'Attach my current location'}
                    </button>
                  ) : (
                    <>
                      <span className="evidence-location-value">
                        <MapPin size={13} aria-hidden="true" />{' '}
                        {location.location.latitude.toFixed(5)},{' '}
                        {location.location.longitude.toFixed(5)}
                      </span>
                      <button type="button" className="btn btn-secondary" onClick={location.clear}>
                        Remove location
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={attachEvidence}
                    disabled={
                      uploading ||
                      evidence.filter((item) => item.status === STAGED_STATUS.READY).length === 0
                    }
                  >
                    <ImagePlus size={14} aria-hidden="true" />{' '}
                    {uploading ? 'Sending…' : 'Attach selected photos'}
                  </button>
                </div>

                {location.message && (
                  <p className="evidence-hint evidence-hint-muted" role="status" aria-live="polite">
                    {location.message}
                  </p>
                )}
                {evidenceNotice && (
                  <p className="evidence-hint" role="status" aria-live="polite">
                    {evidenceNotice}
                  </p>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Department updates</h2>
                <p className="card-subtitle">Verified responses from the grievance cell</p>
              </div>
            </div>
            <div className="card-body">
              <div className="response-block">
                <span className="response-label">
                  <MessageSquare size={13} /> Latest admin response
                </span>
                {complaint.adminResponse ? (
                  <p>{complaint.adminResponse}</p>
                ) : (
                  <p className="muted-text">
                    No written response yet. This section is updated when an officer records a
                    response.
                  </p>
                )}
              </div>

              {complaint.status === 'resolved' && (
                <div className="response-block response-block--success">
                  <span className="response-label">
                    <CheckCircle2 size={13} /> Resolution details
                  </span>
                  <p>
                    {complaint.resolutionDetails ||
                      'This complaint has been marked resolved. Contact the grievance cell if you need the full resolution note.'}
                  </p>
                </div>
              )}
            </div>
          </section>

          {reopenOpen && complaint.status === 'resolved' && (
            <section className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Reopen this complaint</h2>
                  <p className="card-subtitle">
                    If the issue is not fully resolved, send it back for review.
                  </p>
                </div>
              </div>
              <form className="card-body" onSubmit={handleReopen}>
                <div className="form-field">
                  <label htmlFor="reopen-reason">Why should this be reopened?</label>
                  <textarea
                    id="reopen-reason"
                    rows={4}
                    maxLength={1000}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="Explain what is still unresolved..."
                  />
                  <div className="field-meta">
                    <span>The grievance cell will see this note.</span>
                    <span>{reason.length}/1000</span>
                  </div>
                </div>
                {reopenError && <div className="form-error">{reopenError}</div>}
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setReopenOpen(false)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={reopening}>
                    {reopening ? 'Reopening…' : 'Confirm reopen'}
                  </button>
                </div>
              </form>
            </section>
          )}
        </div>

        <aside className="detail-side">
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Case timeline</h2>
                <p className="card-subtitle">Public events on this complaint</p>
              </div>
            </div>
            <div className="card-body">
              {timeline.length === 0 ? (
                <p className="muted-text">No public timeline events yet.</p>
              ) : (
                <ol className="timeline">
                  {[...timeline].reverse().map((event, index) => {
                    const Icon = TIMELINE_ICONS[event.type] ?? Clock3
                    return (
                      <li key={`${event.at}-${index}`} className="timeline-item">
                        <span className={`timeline-icon ${event.type}`} aria-hidden="true">
                          <Icon size={13} />
                        </span>
                        <div className="timeline-content">
                          <div className="timeline-head">
                            <strong>{event.action}</strong>
                            <time>
                              {event.actor} · {formatDateTime(event.at)}
                            </time>
                          </div>
                          {event.note && <p>{event.note}</p>}
                        </div>
                      </li>
                    )
                  })}
                </ol>
              )}
            </div>
          </section>

          <div className="info-callout">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>
              <strong>Private to your account.</strong> Only you and authorised grievance officers
              can see this complaint. Internal AI notes and officer assignments are never shown
              here.
            </p>
          </div>

          <Link to="/user/complaints" className="btn btn-secondary btn-block">
            <ArrowLeft size={14} /> All my complaints
          </Link>
        </aside>
      </div>
    </div>
  )
}
