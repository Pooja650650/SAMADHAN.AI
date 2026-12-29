import { useCallback, useEffect, useState } from 'react'
import { api } from '../api/client'
import { useLang } from '../i18n/useLang'
import Chatbot from './Chatbot'
import ComplaintsPanel from './ComplaintsPanel'
import { recentComplaints } from './portalLogic.js'

// ---------------------------------------------------------------------------
// HOME IS THE ASSISTANT.
//
// Two columns on a desktop: the assistant takes about two thirds of the width -
// it is what most citizens come to do, so it is the first and largest thing on
// the page - and a compact "Your complaints" panel sits beside it. On a phone
// the columns stack with the assistant FIRST, so the questions and the message
// box are on screen straight away and the complaints follow beneath.
//
// The panel is fed by the citizen's own complaints from the authenticated API.
// The assistant does not wait for it: a citizen can start typing while the
// numbers are still loading.
// ---------------------------------------------------------------------------

export default function UserDashboard() {
  const { t } = useLang()
  // null = not loaded yet, which is different from loaded-and-empty.
  const [complaints, setComplaints] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.listMyGrievances()
      setComplaints(Array.isArray(result) ? result : [])
      setError('')
    } catch {
      setError(t('home.loadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    load()
  }, [load])

  return (
    <div className="home-layout">
      {/* The page's own heading, for screen readers and the document outline;
          the visible greeting is the assistant's welcome. */}
      <h1 className="sr-only">{t('title.home')}</h1>

      <div className="home-assistant">
        {/* The assistant gets the citizen's complaints, newest first, for its
            "check one of your complaints" list - not a row of chips on the home. */}
        <Chatbot complaints={recentComplaints(complaints, complaints?.length ?? 0)} onSubmitted={load} />
      </div>

      <div className="home-side">
        <ComplaintsPanel complaints={complaints} loading={loading} error={error} onRetry={load} />
      </div>
    </div>
  )
}
