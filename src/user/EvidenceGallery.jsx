import { useCallback, useEffect, useState } from 'react'
import { ImageOff, Loader2, MapPin, RefreshCw, ShieldCheck, Trash2, TriangleAlert } from 'lucide-react'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

// ---------------------------------------------------------------------------
// The photographs already attached to one complaint.
//
// WHY EVERY IMAGE IS FETCHED RATHER THAN LINKED. An <img src> cannot carry an
// Authorization header, so a src pointing at the API would either be rejected
// or would require the route to be open - and an open route is a public URL,
// which is the thing this feature must not have. Each image is therefore
// requested with the session token and turned into an object URL that exists
// only inside this tab. Every URL created here is revoked when the component
// goes away, so a long session does not leak memory.
//
// NOTHING IS PRESENTED AS PROOF. The caption states what the server recorded -
// when it received the file and how large it was - and, separately, what the
// device claimed about where and when the photo was taken. The two are never
// merged into a single confident sentence, because they are different kinds of
// statement with different trust.
//
// WITHDRAWAL IS OFFERED ONLY WHERE IT IS ALLOWED: on the citizen's own
// complaint. It is described as what it is - the photo stops being shown - and
// not as deletion, because the record that something was attached is kept.
// ---------------------------------------------------------------------------

function Thumbnail({ evidence }) {
  const [url, setUrl] = useState(null)
  const [state, setState] = useState('loading')

  useEffect(() => {
    let revoked = false
    let objectUrl = null

    api
      .getMyEvidenceBlob(evidence.id)
      .then((blob) => {
        if (revoked) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
        setState('ready')
      })
      .catch(() => {
        if (!revoked) setState('failed')
      })

    return () => {
      revoked = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [evidence.id])

  if (state === 'loading') {
    return (
      <span className="evidence-thumb evidence-thumb-lg" role="status" aria-label="Loading photo">
        <Loader2 size={18} className="spin" aria-hidden="true" />
      </span>
    )
  }

  if (state === 'failed') {
    return (
      <span className="evidence-thumb evidence-thumb-lg" role="img" aria-label="Photo unavailable">
        <ImageOff size={18} aria-hidden="true" />
      </span>
    )
  }

  return (
    <span className="evidence-thumb evidence-thumb-lg">
      {/* The alt text describes the ROLE of the image, not its contents:
          nothing here has seen the photograph. */}
      <img src={url} alt={`Photograph attached on ${formatDateTime(evidence.uploadedAt)}`} />
    </span>
  )
}

export default function EvidenceGallery({ grievanceId, refreshToken = 0, onWithdrawn, canWithdraw = true }) {
  const [state, setState] = useState('loading')
  const [items, setItems] = useState([])
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [attempt, setAttempt] = useState(0)

  // THE EFFECT SETS NO STATE SYNCHRONOUSLY. It starts the request and records
  // only the outcome; marking 'loading' here would begin a second render for a
  // value that is already the initial state. A retry marks it from the CLICK
  // instead - the same rule OfficerHome follows for its own retries.
  const load = useCallback(() => {
    api
      .listMyEvidence(grievanceId)
      .then((rows) => {
        setItems(Array.isArray(rows) ? rows : [])
        setState('ready')
      })
      .catch((caught) => {
        setError(caught?.message ?? 'Your photographs could not be loaded.')
        setState('failed')
      })
  }, [grievanceId])

  useEffect(() => {
    load()
  }, [load, refreshToken, attempt])

  const retry = () => {
    setError('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  async function withdraw(evidence) {
    setBusyId(evidence.id)
    setError('')
    try {
      await api.withdrawMyEvidence(evidence.id)
      setItems((current) => current.filter((item) => item.id !== evidence.id))
      onWithdrawn?.()
    } catch (caught) {
      setError(caught?.message ?? 'That photo could not be withdrawn.')
    } finally {
      setBusyId('')
    }
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" /> Loading your photographs&hellip;
      </p>
    )
  }

  if (state === 'failed') {
    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          <RefreshCw size={14} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <p className="evidence-hint" role="status">
        No photographs are attached to this complaint. Attaching one is optional.
      </p>
    )
  }

  return (
    <>
      {error && (
        <div className="form-error" role="alert">
          <TriangleAlert size={14} aria-hidden="true" /> {error}
        </div>
      )}

      <ul className="evidence-gallery" aria-label="Photographs attached to this complaint">
        {items.map((evidence) => (
          <li key={evidence.id} className="evidence-gallery-item">
            <Thumbnail evidence={evidence} />

            <div className="evidence-gallery-text">
              <strong>{evidence.fileName ?? 'Photograph'}</strong>
              {/* What the SERVER recorded. */}
              <span>
                Received {formatDateTime(evidence.uploadedAt)} &middot;{' '}
                {Math.round(evidence.byteSize / 1024)} KB
              </span>
              {/* What the DEVICE claimed, kept separate and labelled. */}
              {evidence.capturedAt && (
                <span>Your device reported it was taken {formatDateTime(evidence.capturedAt)}</span>
              )}
              {evidence.location && (
                <span className="evidence-location">
                  <MapPin size={12} aria-hidden="true" /> Location you attached:{' '}
                  {evidence.location.latitude.toFixed(5)}, {evidence.location.longitude.toFixed(5)}
                  {evidence.location.accuracyM !== null &&
                    ` (accurate to about ${Math.round(evidence.location.accuracyM)} m)`}
                </span>
              )}
            </div>

            {canWithdraw && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => withdraw(evidence)}
                disabled={busyId === evidence.id}
              >
                <Trash2 size={14} aria-hidden="true" />{' '}
                {busyId === evidence.id ? 'Withdrawing…' : 'Withdraw'}
              </button>
            )}
          </li>
        ))}
      </ul>

      <p className="evidence-privacy">
        <ShieldCheck size={13} aria-hidden="true" /> Withdrawing stops a photo being shown to
        anyone. It is not evidence that your complaint is true or false either way.
      </p>
    </>
  )
}
