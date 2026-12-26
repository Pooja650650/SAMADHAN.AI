import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Bot, Globe2, ShieldCheck, Sparkles, TriangleAlert } from 'lucide-react'
import PageHeader from '../components/PageHeader'
import { api } from '../api/client'
import Chatbot from './Chatbot'

export default function UserAssistant() {
  const [complaints, setComplaints] = useState([])
  const [error, setError] = useState('')

  const loadComplaints = useCallback(async () => {
    try {
      const result = await api.listMyGrievances()
      setComplaints(Array.isArray(result) ? result : [])
      setError('')
    } catch (requestError) {
      setError(requestError.message ?? 'Could not load your complaints.')
    }
  }, [])

  useEffect(() => {
    loadComplaints()
  }, [loadComplaints])

  return (
    <div className="page-stack">
      <PageHeader
        title="AI complaint assistant"
        subtitle="Describe your issue in your own language. You confirm every complaint before it is submitted."
      />

      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={loadComplaints}>
            Try again
          </button>
        </div>
      )}

      <div className="assistant-layout">
        <Chatbot complaints={complaints} onSubmitted={loadComplaints} />

        <aside className="assistant-side">
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">How it works</h2>
                <p className="card-subtitle">Human confirmation is always required</p>
              </div>
            </div>
            <div className="card-body">
              <ol className="assistant-steps">
                <li>
                  <span>1</span>
                  <div>
                    <strong>Describe the problem</strong>
                    <p>Type naturally in English, हिंदी or मराठी — no form needed.</p>
                  </div>
                </li>
                <li>
                  <span>2</span>
                  <div>
                    <strong>Answer follow-ups</strong>
                    <p>The assistant asks for location or other missing details.</p>
                  </div>
                </li>
                <li>
                  <span>3</span>
                  <div>
                    <strong>Review the summary</strong>
                    <p>Check the category, priority, and description it prepares.</p>
                  </div>
                </li>
                <li>
                  <span>4</span>
                  <div>
                    <strong>Confirm and track</strong>
                    <p>Submit to get your ticket ID, then follow it in My Complaints.</p>
                  </div>
                </li>
              </ol>
            </div>
          </section>

          <div className="info-callout info-callout--soft">
            <Globe2 size={17} aria-hidden="true" />
            <p>
              <strong>Multi-language intake.</strong> The assistant supports English, हिंदी and
              मराठी. Switch the language from the chat header at any time.
            </p>
          </div>

          <div className="info-callout info-callout--violet">
            <Sparkles size={17} aria-hidden="true" />
            <p>
              <strong>Powered by Samadhan AI&apos;s own assistant.</strong> Understanding your
              complaint, asking for what is missing, and preparing the draft are done by the portal
              itself. Where a model is connected it helps word the reply — it never decides your
              complaint, and the portal never invents an answer.
            </p>
          </div>

          <div className="info-callout">
            <ShieldCheck size={17} aria-hidden="true" />
            <p>
              <strong>Your data is scoped.</strong> The assistant only receives your own complaints
              and account details, and ticket lookups are limited to your account.
            </p>
          </div>

          <Link to="/user/new" className="btn btn-secondary btn-block">
            <Bot size={14} /> Prefer the complaint form?
          </Link>
        </aside>
      </div>
    </div>
  )
}
