import { useCallback, useEffect, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { api } from '../api/client'
import { useLang } from '../i18n/useLang'
import Chatbot from './Chatbot'

// ---------------------------------------------------------------------------
// The assistant on its own page.
//
// Home (/user) is now the assistant, so nothing in the navigation points here.
// The route is kept because old links, bookmarks and the "Edit in form" round
// trip may still use it, and a working page is better than a dead URL.
//
// The four-step explainer, the "multi-language" callout and the "powered by"
// callout were removed: the chat header says what the assistant does, the
// language switch is in the page header, and a short honesty line sits under
// the message box. A citizen does not need an essay about the assistant before
// using it.
// ---------------------------------------------------------------------------

export default function UserAssistant() {
  const { t } = useLang()
  const [complaints, setComplaints] = useState([])
  const [error, setError] = useState('')

  const loadComplaints = useCallback(async () => {
    try {
      const result = await api.listMyGrievances()
      setComplaints(Array.isArray(result) ? result : [])
      setError('')
    } catch {
      setError(t('complaints.loadError'))
    }
  }, [t])

  useEffect(() => {
    loadComplaints()
  }, [loadComplaints])

  return (
    <div className="page-stack">
      <h1 className="sr-only">{t('chat.title')}</h1>
      {error && (
        <div className="api-banner" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" className="link-button" onClick={loadComplaints}>
            {t('common.tryAgain')}
          </button>
        </div>
      )}

      <Chatbot complaints={complaints} onSubmitted={loadComplaints} />
    </div>
  )
}
