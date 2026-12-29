import { useCallback, useEffect, useState } from 'react'
import { ImageOff, Loader2, MapPin, RefreshCw, ShieldCheck, Trash2, TriangleAlert, ZoomIn } from 'lucide-react'
import ImageLightbox from '../components/ImageLightbox'
import { api } from '../api/client'
import { dateTimeText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'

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

function Thumbnail({ evidence, onOpen }) {
  const { language, t } = useLang()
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
      <span
        className="evidence-thumb evidence-thumb-lg"
        role="status"
        aria-label={t('evidence.gallery.photoLoading')}
      >
        <Loader2 size={18} className="spin" aria-hidden="true" />
      </span>
    )
  }

  if (state === 'failed') {
    return (
      <span
        className="evidence-thumb evidence-thumb-lg"
        role="img"
        aria-label={t('evidence.gallery.photoUnavailable')}
      >
        <ImageOff size={18} aria-hidden="true" />
      </span>
    )
  }

  const alt = t('evidence.gallery.alt', { date: dateTimeText(evidence.uploadedAt, language) })
  const title = t('evidence.gallery.photo')

  return (
    <button
      type="button"
      className="evidence-thumb-btn"
      onClick={() => onOpen?.({ src: url, alt, title })}
      aria-label={t('evidence.gallery.zoom', { name: title })}
      title={t('evidence.gallery.zoom', { name: title })}
    >
      <span className="evidence-thumb evidence-thumb-lg">
        {/* The alt text describes the ROLE of the image, not its contents:
            nothing here has seen the photograph. */}
        <img
          src={url}
          alt={t('evidence.gallery.alt', { date: dateTimeText(evidence.uploadedAt, language) })}
        />
      </span>
      <span className="evidence-thumb-zoom-hint" aria-hidden="true">
        <ZoomIn size={13} />
      </span>
    </button>
  )
}

export default function EvidenceGallery({ grievanceId, refreshToken = 0, onWithdrawn, canWithdraw = true }) {
  const { language, t } = useLang()
  const [state, setState] = useState('loading')
  const [items, setItems] = useState([])
  // A dictionary KEY, so the message is worded in the language selected when
  // it is read. The server's own (English) message is deliberately not shown.
  const [errorKey, setErrorKey] = useState('')
  const [busyId, setBusyId] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [preview, setPreview] = useState(null)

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
      .catch(() => {
        setErrorKey('evidence.gallery.loadFailed')
        setState('failed')
      })
  }, [grievanceId])

  useEffect(() => {
    load()
  }, [load, refreshToken, attempt])

  const retry = () => {
    setErrorKey('')
    setState('loading')
    setAttempt((current) => current + 1)
  }

  async function withdraw(evidence) {
    setBusyId(evidence.id)
    setErrorKey('')
    try {
      await api.withdrawMyEvidence(evidence.id)
      setItems((current) => current.filter((item) => item.id !== evidence.id))
      onWithdrawn?.()
    } catch {
      setErrorKey('evidence.gallery.withdrawFailed')
    } finally {
      setBusyId('')
    }
  }

  if (state === 'loading') {
    return (
      <p className="evidence-hint" role="status" aria-live="polite">
        <Loader2 size={14} className="spin" aria-hidden="true" /> {t('evidence.gallery.loading')}
      </p>
    )
  }

  if (state === 'failed') {
    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>{t(errorKey || 'evidence.gallery.loadFailed')}</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          <RefreshCw size={16} aria-hidden="true" /> {t('common.tryAgain')}
        </button>
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <p className="evidence-hint" role="status">
        {t('evidence.gallery.empty')}
      </p>
    )
  }

  return (
    <>
      {errorKey && (
        <div className="form-error" role="alert">
          <TriangleAlert size={16} aria-hidden="true" /> {t(errorKey)}
        </div>
      )}

      <ul className="evidence-gallery evidence-gallery-linear" aria-label={t('evidence.gallery.aria')}>
        {items.map((evidence) => (
          <li key={evidence.id} className="evidence-gallery-item">
            <Thumbnail evidence={evidence} onOpen={setPreview} />

            <div className="evidence-gallery-text">
              {/* What the SERVER recorded. Raw filename intentionally omitted for clean presentation. */}
              <span>
                {t('evidence.gallery.received', {
                  date: dateTimeText(evidence.uploadedAt, language),
                  kb: Math.round(evidence.byteSize / 1024),
                })}
              </span>
              {/* What the DEVICE claimed, kept separate and labelled. */}
              {evidence.capturedAt && (
                <span>
                  {t('evidence.gallery.deviceTaken', {
                    date: dateTimeText(evidence.capturedAt, language),
                  })}
                </span>
              )}
              {evidence.location && (
                <span className="evidence-location">
                  <MapPin size={14} aria-hidden="true" />{' '}
                  {t('evidence.gallery.location', {
                    coords: `${evidence.location.latitude.toFixed(5)}, ${evidence.location.longitude.toFixed(5)}`,
                  })}
                  {evidence.location.accuracyM !== null &&
                    ` ${t('evidence.gallery.accuracy', { m: Math.round(evidence.location.accuracyM) })}`}
                </span>
              )}
            </div>

            {canWithdraw && (
              <button
                type="button"
                className="btn btn-secondary evidence-gallery-withdraw"
                onClick={() => withdraw(evidence)}
                disabled={busyId === evidence.id}
              >
                <Trash2 size={14} aria-hidden="true" />{' '}
                {busyId === evidence.id
                  ? t('evidence.gallery.withdrawing')
                  : t('evidence.gallery.withdraw')}
              </button>
            )}
          </li>
        ))}
      </ul>

      <p className="evidence-privacy">
        <ShieldCheck size={14} aria-hidden="true" /> {t('evidence.gallery.withdrawNote')}
      </p>

      <ImageLightbox
        key={preview?.src ?? 'closed'}
        open={Boolean(preview)}
        src={preview?.src}
        alt={preview?.alt}
        title={preview?.title}
        labels={{
          zoomIn: t('evidence.gallery.zoomIn'),
          zoomOut: t('evidence.gallery.zoomOut'),
          reset: t('evidence.gallery.zoomReset'),
          close: t('evidence.gallery.zoomClose'),
          hint: t('evidence.gallery.zoomHint'),
        }}
        onClose={() => setPreview(null)}
      />
    </>
  )
}
