import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  Bot,
  Clock3,
  Route as RouteIcon,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import { useGrievances } from '../context/useGrievances'
import { CHANNEL_OPTIONS, SLA_BY_PRIORITY } from '../utils/constants'

const CATEGORY_OPTIONS = [
  { value: 'Infrastructure', department: 'Public Works' },
  { value: 'Water Supply', department: 'Water Board' },
  { value: 'Sanitation', department: 'Municipal Sanitation' },
  { value: 'Electricity', department: 'State Electricity Board' },
  { value: 'Public Safety', department: 'Public Safety Cell' },
]

const PRIORITY_CHOICES = [
  { value: 'critical', label: 'Critical · 12h SLA' },
  { value: 'high', label: 'High · 24h SLA' },
  { value: 'medium', label: 'Medium · 48h SLA' },
  { value: 'low', label: 'Low · 72h SLA' },
]

const INITIAL_FORM = {
  citizen: '',
  email: '',
  phone: '',
  category: 'Infrastructure',
  department: 'Public Works',
  priority: 'medium',
  channel: 'Web',
  location: '',
  title: '',
  description: '',
}

export default function NewGrievance() {
  const { addGrievance } = useGrievances()
  const navigate = useNavigate()
  const [form, setForm] = useState(INITIAL_FORM)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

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

    if (!form.citizen.trim() || !form.title.trim() || !form.location.trim() || !form.description.trim()) {
      setError('Please complete the citizen name, location, title, and description.')
      return
    }

    setSubmitting(true)

    try {
      // The API runs the triage and routing agents before returning the case,
      // so the detail page already has a priority, owner, and timeline.
      const created = await addGrievance({
        ...form,
        citizen: form.citizen.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        title: form.title.trim(),
        location: form.location.trim(),
        description: form.description.trim(),
      })

      navigate(`/grievances/${created.id}`)
    } catch (requestError) {
      setError(requestError.message ?? 'Could not submit the grievance. Please try again.')
      setSubmitting(false)
    }
  }

  const slaHours = SLA_BY_PRIORITY[form.priority] ?? 48

  return (
    <div className="page-stack">
      <div>
        <Link to="/grievances" className="back-link">
          <ArrowLeft size={14} /> Back to grievances
        </Link>
        <PageHeader
          title="Register a new grievance"
          subtitle="Capture the citizen report once. The agent pipeline handles classification, routing, and SLA setup."
        />
      </div>

      <div className="form-layout">
        <form className="card" onSubmit={handleSubmit}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Grievance details</h2>
              <p className="card-subtitle">Fields marked * are required</p>
            </div>
          </div>

          <div className="card-body">
            <p className="form-section-title">Citizen details</p>
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="citizen">
                  Full name <span className="required">*</span>
                </label>
                <input
                  id="citizen"
                  name="citizen"
                  value={form.citizen}
                  onChange={handleChange}
                  placeholder="e.g. Ananya Sharma"
                  autoComplete="name"
                />
              </div>

              <div className="form-field">
                <label htmlFor="phone">Phone number</label>
                <input
                  id="phone"
                  name="phone"
                  value={form.phone}
                  onChange={handleChange}
                  placeholder="+91 98765 43210"
                  autoComplete="tel"
                />
              </div>

              <div className="form-field full">
                <label htmlFor="email">Email address</label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  value={form.email}
                  onChange={handleChange}
                  placeholder="citizen@example.com"
                  autoComplete="email"
                />
                <span className="form-hint">
                  Used for status updates. Leave blank if the citizen prefers phone contact.
                </span>
              </div>
            </div>

            <p className="form-section-title form-section-gap">Grievance details</p>
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="category">
                  Category <span className="required">*</span>
                </label>
                <select id="category" name="category" value={form.category} onChange={handleChange}>
                  {CATEGORY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.value}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="department">Suggested department</label>
                <input id="department" name="department" value={form.department} readOnly />
                <span className="form-hint">Auto-selected from the category. Routing Agent can override it.</span>
              </div>

              <div className="form-field">
                <label htmlFor="priority">Initial priority</label>
                <select id="priority" name="priority" value={form.priority} onChange={handleChange}>
                  {PRIORITY_CHOICES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <span className="form-hint">The Triage Agent re-scores urgency from the description.</span>
              </div>

              <div className="form-field">
                <label htmlFor="channel">Received through</label>
                <select id="channel" name="channel" value={form.channel} onChange={handleChange}>
                  {CHANNEL_OPTIONS.map((channel) => (
                    <option key={channel} value={channel}>
                      {channel}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field full">
                <label htmlFor="location">
                  Location <span className="required">*</span>
                </label>
                <input
                  id="location"
                  name="location"
                  value={form.location}
                  onChange={handleChange}
                  placeholder="Ward / sector / street landmark"
                />
              </div>

              <div className="form-field full">
                <label htmlFor="title">
                  Grievance title <span className="required">*</span>
                </label>
                <input
                  id="title"
                  name="title"
                  value={form.title}
                  onChange={handleChange}
                  placeholder="One-line summary of the problem"
                  maxLength={120}
                />
              </div>

              <div className="form-field full">
                <label htmlFor="description">
                  Description <span className="required">*</span>
                </label>
                <textarea
                  id="description"
                  name="description"
                  value={form.description}
                  onChange={handleChange}
                  rows={6}
                  maxLength={1200}
                  placeholder="What happened, when, and who is affected? Include any safety risk or previous complaint reference."
                />
                <div className="field-meta">
                  <span>Clear details help the agents route the case faster.</span>
                  <span>{form.description.length}/1200</span>
                </div>
              </div>
            </div>

            {error && <div className="form-error">{error}</div>}

            <div className="form-actions">
              <Link to="/grievances" className="btn btn-secondary">
                Cancel
              </Link>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                <Send size={14} /> {submitting ? 'Running agent pipeline…' : 'Submit grievance'}
              </button>
            </div>
          </div>
        </form>

        <aside className="form-side">
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Agent intake preview</h2>
                <p className="card-subtitle">What happens after submit</p>
              </div>
              <span className="live-pill">
                <span className="live-dot" aria-hidden="true" />
                Live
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
                  <div className="meta-value">{form.channel}</div>
                </div>
              </div>

              <div className="process-list">
                <div className="process-step">
                  <span className="process-icon process-blue" aria-hidden="true">
                    <Bot size={14} />
                  </span>
                  <div>
                    <strong>Triage Agent</strong>
                    <p>Classifies the report, checks duplicates, and re-scores urgency.</p>
                  </div>
                </div>
                <div className="process-step">
                  <span className="process-icon process-violet" aria-hidden="true">
                    <RouteIcon size={14} />
                  </span>
                  <div>
                    <strong>Routing Agent</strong>
                    <p>Finds the right department, ward, and officer for the case.</p>
                  </div>
                </div>
                <div className="process-step">
                  <span className="process-icon process-amber" aria-hidden="true">
                    <Clock3 size={14} />
                  </span>
                  <div>
                    <strong>Escalation Agent</strong>
                    <p>Starts the SLA clock and watches for breach risk.</p>
                  </div>
                </div>
                <div className="process-step">
                  <span className="process-icon process-green" aria-hidden="true">
                    <Sparkles size={14} />
                  </span>
                  <div>
                    <strong>Resolution Agent</strong>
                    <p>Prepares a playbook and a citizen-ready response draft.</p>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <div className="info-callout">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>
              <strong>Saved to SQLite:</strong> submissions go through the Express API and are stored
              in the local database, so they survive a refresh. The Triage and Routing agents run
              before the case appears.
            </p>
          </div>
        </aside>
      </div>
    </div>
  )
}
