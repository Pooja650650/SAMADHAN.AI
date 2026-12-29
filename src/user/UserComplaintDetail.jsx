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
import StatusBadge from '../components/StatusBadge'
import { api } from '../api/client'
import { dateText, dateTimeText, slaText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { slaRemainingPercent } from '../utils/format'
import { MAX_EVIDENCE_BYTES, MAX_EVIDENCE_FILES } from '../utils/constants'
import EvidenceGallery from './EvidenceGallery'
import EvidencePicker from './EvidencePicker'
import { STAGED_STATUS } from './evidenceStatus'
import { uploadStagedEvidence } from './evidenceUpload'
import { timelineAction } from './notificationText.js'
import { displayStatus, labelFor } from './portalLogic.js'
import { LOCATION_STATES, useEvidenceLocation } from './useEvidenceLocation'

const PROGRESS_STEPS = ['submitted', 'open', 'in-progress', 'resolved']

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
  const { language, t } = useLang()
  const [complaint, setComplaint] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(false)
  const [reopenOpen, setReopenOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [reopening, setReopening] = useState(false)
  const [reopenError, setReopenError] = useState(false)

  // Attaching more photographs later. Entirely optional, and separate from
  // every other control on this page: nothing here can change the complaint.
  const [evidence, setEvidence] = useState([])
  const [uploading, setUploading] = useState(false)
  // Kept as numbers, not as a sentence, so it is worded in whichever language
  // is selected when it is read.
  const [evidenceOutcome, setEvidenceOutcome] = useState(null)
  const [galleryToken, setGalleryToken] = useState(0)
  const location = useEvidenceLocation()

  async function attachEvidence() {
    const ready = evidence.filter((item) => item.status === STAGED_STATUS.READY)
    if (ready.length === 0) return

    setUploading(true)
    setEvidenceOutcome(null)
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
    setEvidenceOutcome({ attached: outcome.attached, failed: outcome.failed })
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.getMyGrievance(id)
      setComplaint(result)
      setError('')
    } catch {
      setError(t('detail.loadError'))
      setComplaint(null)
    } finally {
      setLoading(false)
    }
  }, [id, t])

  useEffect(() => {
    load()
  }, [load])

  async function handleReopen(event) {
    event.preventDefault()
    setReopenError(false)
    setReopening(true)
    try {
      const updated = await api.reopenMyGrievance(id, reason.trim())
      setComplaint(updated)
      setReopenOpen(false)
      setReason('')
      setNotice(true)
    } catch {
      setReopenError(true)
    } finally {
      setReopening(false)
    }
  }

  if (loading && !complaint) return <DetailSkeleton />

  if (!complaint) {
    return (
      <div className="page-stack">
        <Link to="/user/complaints" className="back-link">
          <ArrowLeft size={16} aria-hidden="true" /> {t('detail.back')}
        </Link>
        <div className="card">
          <EmptyState
            icon={TriangleAlert}
            title={t('detail.notFoundTitle')}
            description={error || t('detail.notFoundBody')}
            action={
              <Link to="/user/complaints" className="btn btn-primary">
                {t('detail.back')}
              </Link>
            }
          />
        </div>
      </div>
    )
  }

  const status = displayStatus(complaint)
  const resolved = complaint.status === 'resolved'
  const sla = resolved ? { text: t('status.resolved'), tone: 'ok' } : slaText(complaint.dueAt, t)
  const remaining = slaRemainingPercent(complaint.createdAt, complaint.dueAt)
  const slaTone = resolved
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
          <ArrowLeft size={16} aria-hidden="true" /> {t('detail.back')}
        </Link>

        <div className="detail-title-row">
          <div>
            <div className="detail-id">
              <FileText size={14} aria-hidden="true" /> {complaint.id}
            </div>
            <h1 className="detail-title">{complaint.title}</h1>
            <div className="detail-meta">
              <span>
                <Building2 size={14} aria-hidden="true" />{' '}
                {labelFor('dept', complaint.department, t)}
              </span>
              <span>
                <CalendarDays size={14} aria-hidden="true" />{' '}
                {t('detail.registered', { date: dateText(complaint.createdAt, language) })}
              </span>
              <StatusBadge status={status} label={t(`status.${status}`)} />
            </div>
          </div>
          <div className="page-actions">
            <button type="button" className="btn btn-secondary" onClick={load} disabled={loading}>
              <RefreshCw size={16} className={loading ? 'spin' : undefined} aria-hidden="true" />{' '}
              {t('common.refresh')}
            </button>
            {resolved && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setReopenOpen((value) => !value)}
                aria-expanded={reopenOpen}
              >
                <RotateCcw size={16} aria-hidden="true" /> {t('detail.reopen')}
              </button>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div className="inline-success" role="status">
          <CheckCircle2 size={16} aria-hidden="true" /> {t('detail.reopenedNotice')}
        </div>
      )}

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={load}>
            {t('common.tryAgain')}
          </button>
        </div>
      )}

      <section className={`card progress-card tone-${slaTone}`}>
        <div className="progress-head">
          <div>
            <h2 className="card-title">{t('detail.progressTitle')}</h2>
            {/* The status in a sentence, not just a label. */}
            <p className="card-subtitle">{t(`statusPlain.${status}`)}</p>
          </div>
          <span className={`sla-pill ${slaTone}`}>
            <Clock3 size={14} aria-hidden="true" /> {sla.text}
          </span>
        </div>

        <ol className="progress-steps">
          {PROGRESS_STEPS.map((step, index) => {
            const state =
              index < currentStep ? 'done' : index === currentStep ? 'current' : 'upcoming'
            return (
              <li
                key={step}
                className={`progress-step ${state}`}
                aria-current={state === 'current' ? 'step' : undefined}
              >
                <span className="progress-dot" aria-hidden="true">
                  {index < currentStep ? <CheckCircle2 size={14} /> : <span>{index + 1}</span>}
                </span>
                <div>
                  <strong>{t(`detail.step.${step}`)}</strong>
                  <span>{t(`detail.step.${step}.hint`)}</span>
                </div>
              </li>
            )
          })}
        </ol>

        {!resolved && (
          <div className="sla-bar-wrap">
            <div className="sla-bar-label">
              <span>{t('detail.target')}</span>
              <span>{t('detail.due', { date: dateText(complaint.dueAt, language) })}</span>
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
                <h2 className="card-title">{t('detail.detailsTitle')}</h2>
              </div>
            </div>
            <div className="card-body">
              <p className="detail-description">{complaint.description}</p>
              <dl className="meta-grid">
                <div>
                  <dt>{t('detail.ticket')}</dt>
                  <dd className="mono">{complaint.id}</dd>
                </div>
                <div>
                  <dt>{t('detail.kind')}</dt>
                  <dd>{labelFor('kind', complaint.category, t)}</dd>
                </div>
                <div>
                  <dt>{t('detail.department')}</dt>
                  <dd>{labelFor('dept', complaint.department, t)}</dd>
                </div>
                <div>
                  <dt>{t('detail.registeredOn')}</dt>
                  <dd>{dateTimeText(complaint.createdAt, language)}</dd>
                </div>
                <div>
                  <dt>{t('detail.updatedOn')}</dt>
                  <dd>{dateTimeText(complaint.updatedAt, language)}</dd>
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
                <h2 className="card-title">{t('detail.photosTitle')}</h2>
                <p className="card-subtitle">{t('detail.photosHint')}</p>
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
                      <MapPin size={16} aria-hidden="true" />{' '}
                      {location.state === LOCATION_STATES.REQUESTING
                        ? t('form.pin.asking')
                        : location.canRetry
                          ? t('form.pin.retry')
                          : t('detail.attachLocation')}
                    </button>
                  ) : (
                    <>
                      <span className="evidence-location-value">
                        <MapPin size={14} aria-hidden="true" />{' '}
                        {location.location.latitude.toFixed(5)},{' '}
                        {location.location.longitude.toFixed(5)}
                      </span>
                      <button type="button" className="btn btn-secondary" onClick={location.clear}>
                        {t('form.pin.remove')}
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
                    <ImagePlus size={16} aria-hidden="true" />{' '}
                    {uploading ? t('detail.sending') : t('detail.attach')}
                  </button>
                </div>

                {location.messageKey && (
                  <p className="evidence-hint evidence-hint-muted" role="status" aria-live="polite">
                    {t(location.messageKey)}
                  </p>
                )}
                {evidenceOutcome && (
                  <p className="evidence-hint" role="status" aria-live="polite">
                    {evidenceOutcome.failed === 0
                      ? t('detail.photosAttached', { n: evidenceOutcome.attached })
                      : t('detail.photosPartial', {
                          ok: evidenceOutcome.attached,
                          bad: evidenceOutcome.failed,
                        })}
                  </p>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">{t('detail.replyTitle')}</h2>
              </div>
            </div>
            <div className="card-body">
              <div className="response-block">
                <span className="response-label">
                  <MessageSquare size={14} aria-hidden="true" /> {t('detail.replyLatest')}
                </span>
                {complaint.adminResponse ? (
                  // Written by an officer, so shown exactly as written.
                  <p>{complaint.adminResponse}</p>
                ) : (
                  <p className="muted-text">{t('detail.replyEmpty')}</p>
                )}
              </div>

              {resolved && (
                <div className="response-block response-block--success">
                  <span className="response-label">
                    <CheckCircle2 size={14} aria-hidden="true" /> {t('detail.resolutionTitle')}
                  </span>
                  <p>{complaint.resolutionDetails || t('detail.resolutionEmpty')}</p>
                </div>
              )}
            </div>
          </section>

          {reopenOpen && resolved && (
            <section className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">{t('detail.reopenTitle')}</h2>
                  <p className="card-subtitle">{t('detail.reopenHint')}</p>
                </div>
              </div>
              <form className="card-body" onSubmit={handleReopen}>
                <div className="form-field">
                  <label htmlFor="reopen-reason">{t('detail.reopenWhy')}</label>
                  <textarea
                    id="reopen-reason"
                    rows={4}
                    maxLength={1000}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder={t('detail.reopenPlaceholder')}
                  />
                  <div className="field-meta">
                    <span>{t('detail.reopenNote')}</span>
                    <span>{reason.length}/1000</span>
                  </div>
                </div>
                {reopenError && (
                  <div className="form-error" role="alert">
                    {t('detail.reopenError')}
                  </div>
                )}
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setReopenOpen(false)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={reopening}>
                    {reopening ? t('detail.reopening') : t('detail.reopenConfirm')}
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
                <h2 className="card-title">{t('detail.timelineTitle')}</h2>
                <p className="card-subtitle">{t('detail.timelineHint')}</p>
              </div>
            </div>
            <div className="card-body">
              {timeline.length === 0 ? (
                <p className="muted-text">{t('detail.timelineEmpty')}</p>
              ) : (
                <ol className="timeline">
                  {[...timeline].reverse().map((event, index) => {
                    const Icon = TIMELINE_ICONS[event.type] ?? Clock3
                    return (
                      <li key={`${event.at}-${index}`} className="timeline-item">
                        <span className={`timeline-icon ${event.type}`} aria-hidden="true">
                          <Icon size={14} />
                        </span>
                        <div className="timeline-content">
                          <div className="timeline-head">
                            <strong>{timelineAction(event.action, t)}</strong>
                            <time dateTime={event.at}>{dateTimeText(event.at, language)}</time>
                          </div>
                          {/* A note written by an officer or the system is
                              shown as written; only the headline is translated. */}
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
            <ShieldCheck size={18} aria-hidden="true" />
            <p>
              <strong>{t('profile.privateTitle')}</strong> {t('profile.private')}
            </p>
          </div>

          <Link to="/user/complaints" className="btn btn-secondary btn-block">
            <ArrowLeft size={16} aria-hidden="true" /> {t('detail.back')}
          </Link>
        </aside>
      </div>
    </div>
  )
}
