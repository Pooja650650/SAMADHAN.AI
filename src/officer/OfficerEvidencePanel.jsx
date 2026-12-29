import { useCallback, useEffect, useState } from 'react'
import { ImageOff, Loader2, Lock, MapPin, RefreshCw, ShieldCheck, ZoomIn } from 'lucide-react'
import ImageLightbox from '../components/ImageLightbox'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

// ---------------------------------------------------------------------------
// THE PHOTOGRAPHS A CITIZEN ATTACHED, SHOWN TO THE DEPARTMENT THAT MUST ACT.
//
// EVERY BYTE COMES THROUGH AN AUTHENTICATED REQUEST. An <img src> cannot carry
// an Authorization header, so a src pointing at the API would need the route
// to be open - and an open route is a public URL, which this feature must not
// have. Each image is fetched with the session token and becomes an object URL
// inside this tab, revoked when the element goes away. No storage key and no
// filesystem path ever reaches this component: the server does not send one.
//
// RESTRICTED IS NOT EMPTY, AND THE DIFFERENCE IS THE POINT. For a sensitive or
// identity-hidden category the server answers 200 with an empty array and
// `meta.restricted`. Rendering that as "no photographs" would be a false
// statement about a case that may have several, so the two are shown
// differently and the reason the server gave is repeated verbatim.
//
// THE SCOPE IS THE SERVER'S. GET /api/my-department/grievances/:id/evidence
// reads the department from the session and refuses anything else, so there is
// no department parameter here and nothing to get wrong.
// ---------------------------------------------------------------------------

/** One image, fetched with the session and released when it leaves. */
function EvidenceImage({ evidenceId, fileName, uploadedAt, onOpen }) {
  const [url, setUrl] = useState(null)
  const [state, setState] = useState('loading')

  useEffect(() => {
    let cancelled = false
    let objectUrl = null

    api
      .getDepartmentEvidenceBlob(evidenceId)
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
        setState('ready')
      })
      .catch(() => {
        if (!cancelled) setState('failed')
      })

    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [evidenceId])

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
  const alt = `Photograph attached on ${formatDateTime(uploadedAt)}`
  return (
    <button
      type="button"
      className="evidence-thumb-btn"
      onClick={() => onOpen?.({ src: url, alt, title: fileName ?? 'Photograph' })}
      aria-label={`Zoom ${fileName ?? 'photograph'}`}
      title="Click to zoom"
    >
      <span className="evidence-thumb evidence-thumb-lg">
        {/* The alt text describes the ROLE of the image. Nothing in this system
            has looked at the photograph, so nothing may describe its contents. */}
        <img src={url} alt={alt} />
      </span>
      <span className="evidence-thumb-zoom-hint" aria-hidden="true">
        <ZoomIn size={13} />
      </span>
    </button>
  )
}

export default function OfficerEvidencePanel({ grievanceId }) {
  const [state, setState] = useState('loading')
  const [items, setItems] = useState([])
  const [restricted, setRestricted] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [preview, setPreview] = useState(null)

  // The effect starts the request and records only the outcome. Marking
  // 'loading' here would set state synchronously for a value that is already
  // the initial one; a retry marks it from the click instead.
  const load = useCallback(() => {
    api
      .listDepartmentEvidence(grievanceId)
      .then((envelope) => {
        const rows = Array.isArray(envelope?.data) ? envelope.data : []
        setItems(rows)
        setRestricted(
          envelope?.meta?.restricted === true
            ? (envelope.meta.reason ?? 'Evidence for this case is not released to officers.')
            : null,
        )
        setError('')
        setState('ready')
      })
      .catch((caught) => {
        setItems([])
        setRestricted(null)
        // 403 is a different statement from a failure, and the officer should
        // be told which it was rather than offered a pointless retry.
        setError(
          caught?.status === 403
            ? 'This case is not in your department, so its photographs are not available to you.'
            : (caught?.message ?? 'The photographs could not be loaded.'),
        )
        setState(caught?.status === 403 ? 'forbidden' : 'failed')
      })
  }, [grievanceId])

  useEffect(() => {
    load()
  }, [load, attempt])

  const retry = () => {
    setError('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={13} className="spin" aria-hidden="true" /> Loading photographs&hellip;
      </p>
    )
  }

  if (state === 'forbidden') {
    return (
      <p className="officer-case-note" role="status">
        <Lock size={13} aria-hidden="true" /> {error}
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

  // RESTRICTED FIRST: a restricted case may genuinely have photographs, and
  // saying "none" about it would be untrue.
  if (restricted) {
    return (
      <p className="officer-case-note" role="status">
        <Lock size={13} aria-hidden="true" /> {restricted}
      </p>
    )
  }

  if (items.length === 0) {
    return (
      <p className="evidence-hint" role="status">
        The citizen attached no photographs to this complaint.
      </p>
    )
  }

  return (
    <>
      <ul className="evidence-gallery" aria-label="Photographs attached by the citizen">
        {items.map((evidence) => (
          <li key={evidence.id} className="evidence-gallery-item">
            <EvidenceImage
              evidenceId={evidence.id}
              fileName={evidence.fileName}
              uploadedAt={evidence.uploadedAt}
              onOpen={setPreview}
            />
            <div className="evidence-gallery-text">
              <strong>{evidence.fileName ?? 'Photograph'}</strong>
              {/* What the SERVER recorded. */}
              <span>
                Received {formatDateTime(evidence.uploadedAt)} &middot;{' '}
                {Math.round(evidence.byteSize / 1024)} KB
              </span>
              {/* What the DEVICE claimed, kept separate and labelled as such. */}
              {evidence.capturedAt && (
                <span>The citizen&rsquo;s device reported it was taken {formatDateTime(evidence.capturedAt)}</span>
              )}
              {evidence.location && (
                <span className="evidence-location">
                  <MapPin size={12} aria-hidden="true" /> Location the citizen attached:{' '}
                  {evidence.location.latitude.toFixed(5)}, {evidence.location.longitude.toFixed(5)}
                  {evidence.location.accuracyM !== null &&
                    ` (accurate to about ${Math.round(evidence.location.accuracyM)} m)`}
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>

      <p className="evidence-privacy">
        <ShieldCheck size={13} aria-hidden="true" /> A photograph records what the citizen saw. It
        is not treated as proof that the complaint is true, and the coordinates are what their
        device reported rather than a verified position.
      </p>

      <ImageLightbox
        key={preview?.src ?? 'closed'}
        open={Boolean(preview)}
        src={preview?.src}
        alt={preview?.alt}
        title={preview?.title}
        onClose={() => setPreview(null)}
      />
    </>
  )
}
