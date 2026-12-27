import { useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock3,
  MapPin,
  Send,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import { api } from '../api/client'
import { useAuth } from '../context/useAuth'
import {
  CATEGORY_OPTIONS,
  MAX_EVIDENCE_BYTES,
  MAX_EVIDENCE_FILES,
  SLA_BY_PRIORITY,
} from '../utils/constants'
import EvidencePicker from './EvidencePicker'
import { STAGED_STATUS } from './evidenceStatus'
import { uploadStagedEvidence } from './evidenceUpload'
import { LOCATION_STATES, useEvidenceLocation } from './useEvidenceLocation'

const PRIORITY_CHOICES = [
  { value: 'critical', label: 'Critical · 12h SLA' },
  { value: 'high', label: 'High · 24h SLA' },
  { value: 'medium', label: 'Medium · 48h SLA' },
  { value: 'low', label: 'Low · 72h SLA' },
]

function initialForm(user, draft) {
  const category =
    draft?.category && CATEGORY_OPTIONS.some((item) => item.value === draft.category)
      ? draft.category
      : 'Infrastructure'
  const department =
    CATEGORY_OPTIONS.find((item) => item.value === category)?.department ?? 'Public Works'

  return {
    title: draft?.title ?? '',
    description: draft?.description ?? '',
    location: draft?.location ?? '',
    category,
    department,
    priority: draft?.priority ?? 'medium',
    email: user?.email ?? '',
    phone: user?.phone ?? '',
  }
}

export default function UserNewComplaint() {
  const { user } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const draft = location.state?.draft ?? null

  const [form, setForm] = useState(() => initialForm(user, draft))
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [created, setCreated] = useState(null)

  // EVIDENCE IS ENTIRELY OPTIONAL AND IS NEVER PART OF REGISTERING THE
  // COMPLAINT. Photos are staged in the browser and uploaded AFTERWARDS,
  // against the complaint that now exists, so a slow connection or a failed
  // photo can never cost a citizen the complaint they came to make.
  const [evidence, setEvidence] = useState([])
  const [uploadState, setUploadState] = useState({ phase: 'idle', attached: 0, failed: 0 })
  // Named `geo` rather than `location`: this component already binds that name
  // to the router's location, and the form field is called location too.
  const geo = useEvidenceLocation()

  const slaHours = SLA_BY_PRIORITY[form.priority] ?? 48
  const draftFromAi = Boolean(draft)

  const actions = useMemo(
    () => [
      { title: 'Triage Agent', text: 'Classifies the report and re-scores urgency from the description.' },
      { title: 'Routing Agent', text: 'Assigns the responsible department, ward, and officer.' },
      { title: 'Escalation Agent', text: 'Starts the SLA clock and watches for breach risk.' },
      { title: 'Resolution Agent', text: 'Prepares a playbook and a citizen-ready response draft.' },
    ],
    [],
  )

  function handleChange(event) {
    const { name, value } = event.target

    if (name === 'category') {
      const option = CATEGORY_OPTIONS.find((item) => item.value === value)
      setForm((current) => ({
        ...current,
        category: value,
        department: option?.department ?? current.department,
      }))
      return
    }

    setForm((current) => ({ ...current, [name]: value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')

    if (!form.title.trim() || !form.location.trim() || !form.description.trim()) {
      setError('Please complete the title, location, and description.')
      return
    }
    if (form.description.trim().length < 20) {
      setError('Please describe the problem in at least 20 characters so it can be routed correctly.')
      return
    }

    setSubmitting(true)
    try {
      const result = await api.createMyGrievance({
        title: form.title.trim(),
        description: form.description.trim(),
        location: form.location.trim(),
        category: form.category,
        priority: form.priority,
        email: form.email.trim(),
        phone: form.phone.trim(),
        channel: draftFromAi ? 'AI Assistant' : 'Citizen Portal',
      })

      window.dispatchEvent(new Event('samadhan:notifications-changed'))
      setCreated(result)

      // THE COMPLAINT IS REGISTERED. Everything below is optional extra, and
      // every outcome of it still ends on the complaint's own page.
      const ready = evidence.filter((item) => item.status === STAGED_STATUS.READY)
      if (ready.length > 0) {
        setUploadState({ phase: 'uploading', attached: 0, failed: 0 })
        const outcome = await uploadStagedEvidence({
          grievanceId: result.id,
          items: evidence,
          location: geo.location,
          onItemUpdate: (key, patch) =>
            setEvidence((current) =>
              current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
            ),
        })
        setUploadState({ phase: 'done', ...outcome })
      }

      window.setTimeout(
        () => {
          navigate(`/user/complaints/${result.id}`, { replace: true })
        },
        ready.length > 0 ? 2600 : 1600,
      )
    } catch (requestError) {
      setError(requestError.message ?? 'Could not submit the complaint. Please try again.')
      setSubmitting(false)
    }
  }

  if (created) {
    return (
      <div className="page-stack">
        <div className="card submit-success">
          <span className="submit-success-icon" aria-hidden="true">
            <CheckCircle2 size={30} />
          </span>
          <h1>Complaint registered</h1>
          <p>Your complaint has been submitted and routed to the responsible department.</p>
          <div className="ticket-box">
            <span>Your ticket ID</span>
            <code>{created.id}</code>
          </div>
          <div className="detail-meta submit-success-meta">
            <span>{created.department}</span>
            <span>SLA target: {SLA_BY_PRIORITY[created.priority] ?? 48} hours</span>
            <span>{created.category}</span>
          </div>
          {uploadState.phase === 'uploading' && (
            <p className="muted-text" role="status" aria-live="polite">
              Attaching your photographs… your complaint is already registered.
            </p>
          )}
          {uploadState.phase === 'done' && (
            <p className="muted-text" role="status" aria-live="polite">
              {uploadState.attached > 0 &&
                `${uploadState.attached} photograph${uploadState.attached === 1 ? '' : 's'} attached. `}
              {uploadState.failed > 0 &&
                `${uploadState.failed} could not be sent — you can try again from the complaint page. `}
              Your complaint was registered either way.
            </p>
          )}
          <p className="muted-text">Opening your complaint details…</p>
          <Link to={`/user/complaints/${created.id}`} className="btn btn-primary">
            View complaint <ArrowRight size={14} />
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="page-stack">
      <div>
        <Link to="/user/complaints" className="back-link">
          <ArrowLeft size={14} /> Back to my complaints
        </Link>
        <PageHeader
          title="Register a new complaint"
          subtitle="Describe the issue once. The agent pipeline handles classification, routing, and SLA setup."
        />
      </div>

      {draftFromAi && (
        <div className="info-callout info-callout--violet">
          <Bot size={17} aria-hidden="true" />
          <p>
            <strong>Draft from the AI assistant.</strong> Review and edit the details below before
            submitting. Nothing is registered until you press submit.
          </p>
        </div>
      )}

      <div className="form-layout">
        <form className="card" onSubmit={handleSubmit}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Complaint details</h2>
              <p className="card-subtitle">Fields marked * are required</p>
            </div>
          </div>

          <div className="card-body">
            <p className="form-section-title">Your contact details</p>
            <div className="form-grid">
              <div className="form-field">
                <label>Full name</label>
                <input value={user?.name ?? ''} readOnly />
                <span className="form-hint">Taken from your verified account.</span>
              </div>

              <div className="form-field">
                <label htmlFor="complaint-phone">Phone number (optional)</label>
                <input
                  id="complaint-phone"
                  name="phone"
                  value={form.phone}
                  onChange={handleChange}
                  placeholder="+91 98765 43210"
                  autoComplete="tel"
                />
              </div>

              <div className="form-field full">
                <label htmlFor="complaint-email">Email address</label>
                <input
                  id="complaint-email"
                  name="email"
                  type="email"
                  value={form.email}
                  onChange={handleChange}
                  autoComplete="email"
                />
                <span className="form-hint">
                  Used for status updates. You must be signed in to track this complaint.
                </span>
              </div>
            </div>

            <p className="form-section-title form-section-gap">Complaint details</p>
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="complaint-category">
                  Category <span className="required">*</span>
                </label>
                <select
                  id="complaint-category"
                  name="category"
                  value={form.category}
                  onChange={handleChange}
                >
                  {CATEGORY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.value}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="complaint-department">Suggested department</label>
                <input
                  id="complaint-department"
                  name="department"
                  value={form.department}
                  readOnly
                />
                <span className="form-hint">Auto-selected from the category.</span>
              </div>

              <div className="form-field">
                <label htmlFor="complaint-priority">Initial priority</label>
                <select
                  id="complaint-priority"
                  name="priority"
                  value={form.priority}
                  onChange={handleChange}
                >
                  {PRIORITY_CHOICES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <span className="form-hint">The Triage Agent re-scores urgency from the description.</span>
              </div>

              <div className="form-field">
                <label htmlFor="complaint-location">
                  Location <span className="required">*</span>
                </label>
                <input
                  id="complaint-location"
                  name="location"
                  value={form.location}
                  onChange={handleChange}
                  placeholder="Ward / sector / street landmark"
                />
              </div>

              <div className="form-field full">
                <label htmlFor="complaint-title">
                  Complaint title <span className="required">*</span>
                </label>
                <input
                  id="complaint-title"
                  name="title"
                  value={form.title}
                  onChange={handleChange}
                  placeholder="One-line summary of the problem"
                  maxLength={120}
                />
                <div className="field-meta">
                  <span>A clear title helps officers find your case.</span>
                  <span>{form.title.length}/120</span>
                </div>
              </div>

              <div className="form-field full">
                <label htmlFor="complaint-description">
                  Description <span className="required">*</span>
                </label>
                <textarea
                  id="complaint-description"
                  name="description"
                  value={form.description}
                  onChange={handleChange}
                  rows={6}
                  maxLength={4000}
                  placeholder="What happened, when, and who is affected? Include any safety risk or previous complaint reference."
                />
                <div className="field-meta">
                  <span>Clear details help the agents route the case faster.</span>
                  <span>{form.description.length}/4000</span>
                </div>
              </div>
            </div>

            {/*
              OPTIONAL LOCATION. The address field above stays exactly as it
              was and is still the only required way of saying where the
              problem is. Nothing below is read until a button is pressed, and
              a refusal is a complete answer that the form carries on from.
            */}
            <section className="evidence-location-block" aria-label="Location (optional)">
              <p className="form-section-title form-section-gap">Pin your location (optional)</p>
              <p className="evidence-hint">
                If you are standing where the problem is, you can attach the device&rsquo;s
                coordinates to help the field team find it. Nothing is read until you press the
                button, and the address you typed above is used either way.
              </p>

              <div className="evidence-location-actions">
                {geo.state !== LOCATION_STATES.GRANTED && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={geo.request}
                    disabled={
                      submitting ||
                      geo.state === LOCATION_STATES.REQUESTING ||
                      geo.state === LOCATION_STATES.UNAVAILABLE
                    }
                  >
                    <MapPin size={14} aria-hidden="true" />{' '}
                    {geo.state === LOCATION_STATES.REQUESTING
                      ? 'Asking your device…'
                      : geo.canRetry
                        ? 'Try again'
                        : 'Use my current location'}
                  </button>
                )}

                {geo.state === LOCATION_STATES.GRANTED && geo.location && (
                  <>
                    <span className="evidence-location-value">
                      <MapPin size={13} aria-hidden="true" />{' '}
                      {geo.location.latitude.toFixed(5)}, {geo.location.longitude.toFixed(5)}
                      {geo.location.accuracyM !== null &&
                        ` · accurate to about ${Math.round(geo.location.accuracyM)} m`}
                    </span>
                    <button type="button" className="btn btn-secondary" onClick={geo.clear}>
                      Remove location
                    </button>
                  </>
                )}
              </div>

              {geo.message && (
                <p className="evidence-hint evidence-hint-muted" role="status" aria-live="polite">
                  {geo.message}
                </p>
              )}

              {geo.state === LOCATION_STATES.GRANTED && (
                <p className="evidence-hint evidence-hint-muted">
                  This is attached to the photographs you send below. If you submit without a
                  photograph, nothing is sent.
                </p>
              )}
            </section>

            <EvidencePicker
              items={evidence}
              onItemsChange={setEvidence}
              maxBytes={MAX_EVIDENCE_BYTES}
              maxFiles={MAX_EVIDENCE_FILES}
              disabled={submitting}
              busy={uploadState.phase === 'uploading'}
            />

            {error && (
              <div className="form-error" role="alert">
                <TriangleAlert size={14} /> {error}
              </div>
            )}

            <div className="form-actions">
              <Link to="/user/complaints" className="btn btn-secondary">
                Cancel
              </Link>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                <Send size={14} /> {submitting ? 'Registering complaint…' : 'Submit complaint'}
              </button>
            </div>
          </div>
        </form>

        <aside className="form-side">
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">What happens next</h2>
                <p className="card-subtitle">Agent intake preview</p>
              </div>
              <span className="live-pill">
                <span className="live-dot" aria-hidden="true" /> Live
              </span>
            </div>
            <div className="card-body">
              <div className="preview-grid">
                <div>
                  <span className="meta-label">Department</span>
                  <div className="meta-value">{form.department}</div>
                </div>
                <div>
                  <span className="meta-label">SLA target</span>
                  <div className="meta-value">{slaHours} hours</div>
                </div>
                <div>
                  <span className="meta-label">Priority</span>
                  <div className="meta-value sentiment-value">{form.priority}</div>
                </div>
                <div>
                  <span className="meta-label">Channel</span>
                  <div className="meta-value">{draftFromAi ? 'AI Assistant' : 'Citizen Portal'}</div>
                </div>
              </div>

              <div className="process-list">
                {actions.map((item, index) => (
                  <div className="process-step" key={item.title}>
                    <span
                      className={`process-icon process-${['blue', 'violet', 'amber', 'green'][index]}`}
                      aria-hidden="true"
                    >
                      {index === 0 ? <Bot size={14} /> : <Sparkles size={14} />}
                    </span>
                    <div>
                      <strong>{item.title}</strong>
                      <p>{item.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <div className="info-callout">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>
              <strong>Saved to your account.</strong> Your complaint is stored against your verified
              citizen account, so only you and the grievance officers can view it.
            </p>
          </div>

          <div className="info-callout info-callout--soft">
            <Clock3 size={17} aria-hidden="true" />
            <p>
              You will receive a notification whenever the status changes or an officer adds a
              response.
            </p>
          </div>

          <div className="info-callout info-callout--soft">
            <MapPin size={17} aria-hidden="true" />
            <p>
              Include a landmark, ward number, or street name so the field team can locate the
              issue quickly.
            </p>
          </div>
        </aside>
      </div>
    </div>
  )
}
