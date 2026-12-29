import { useEffect, useRef, useState } from 'react'
import { RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import './imageLightbox.css'

// ---------------------------------------------------------------------------
// Accessible fullscreen zoomable viewer for already-loaded object URLs.
//
// Accepts only an in-memory object URL (or caller-provided src) — never
// builds or fetches an API URL on its own, preserving authenticated evidence
// access across both officer and citizen portals.
// ---------------------------------------------------------------------------

const MIN_ZOOM = 1
const MAX_ZOOM = 3
const ZOOM_STEP = 0.5

const DEFAULT_LABELS = {
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  reset: 'Reset zoom',
  close: 'Close image preview',
  hint: 'Click the image to zoom in or out. Press Escape to close.',
}

export default function ImageLightbox({
  open,
  src,
  alt = '',
  title = 'Photograph',
  labels = DEFAULT_LABELS,
  onClose,
}) {
  const [zoom, setZoom] = useState(1)
  const closeRef = useRef(null)
  const returnFocusRef = useRef(null)
  const ui = { ...DEFAULT_LABELS, ...labels }

  useEffect(() => {
    if (!open) return undefined

    returnFocusRef.current = document.activeElement
    closeRef.current?.focus()

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose?.()
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        setZoom((current) => Math.min(MAX_ZOOM, +(current + ZOOM_STEP).toFixed(2)))
      } else if (event.key === '-') {
        event.preventDefault()
        setZoom((current) => Math.max(MIN_ZOOM, +(current - ZOOM_STEP).toFixed(2)))
      } else if (event.key === '0') {
        event.preventDefault()
        setZoom(1)
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      returnFocusRef.current?.focus?.()
    }
  }, [open, onClose])

  if (!open || !src) return null

  const zoomIn = () => setZoom((current) => Math.min(MAX_ZOOM, +(current + ZOOM_STEP).toFixed(2)))
  const zoomOut = () => setZoom((current) => Math.max(MIN_ZOOM, +(current - ZOOM_STEP).toFixed(2)))
  const resetZoom = () => setZoom(1)
  const toggleZoom = () => setZoom((current) => (current > 1 ? 1 : 2))

  const isZoomed = zoom > 1

  return (
    <div
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      <div className="lightbox-toolbar">
        <p className="lightbox-title" title={title}>
          {title}
        </p>
        <div className="lightbox-actions">
          <button
            type="button"
            className="lightbox-btn"
            onClick={zoomOut}
            disabled={zoom <= MIN_ZOOM}
            aria-label={ui.zoomOut}
            title={ui.zoomOut}
          >
            <ZoomOut size={18} aria-hidden="true" />
          </button>
          <span className="lightbox-scale" aria-live="polite">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="lightbox-btn"
            onClick={zoomIn}
            disabled={zoom >= MAX_ZOOM}
            aria-label={ui.zoomIn}
            title={ui.zoomIn}
          >
            <ZoomIn size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="lightbox-btn"
            onClick={resetZoom}
            disabled={zoom === 1}
            aria-label={ui.reset}
            title={ui.reset}
          >
            <RotateCcw size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="lightbox-btn"
            ref={closeRef}
            onClick={onClose}
            aria-label={ui.close}
            title={ui.close}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className={`lightbox-stage ${isZoomed ? 'is-zoomed' : ''}`}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose?.()
        }}
      >
        <img
          src={src}
          alt={alt}
          className="lightbox-img"
          onClick={toggleZoom}
          style={isZoomed ? { width: `${Math.round(zoom * 100)}%`, height: 'auto' } : undefined}
        />
      </div>

      <p className="lightbox-hint">{ui.hint}</p>
    </div>
  )
}
