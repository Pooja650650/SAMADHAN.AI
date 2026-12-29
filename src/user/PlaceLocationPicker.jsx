import { useEffect, useRef, useState } from 'react'
import { Check, ExternalLink, Loader2, MapPin, Search, TriangleAlert, X } from 'lucide-react'
import { useLang } from '../i18n/useLang'
import {
  formatCoords,
  googleMapsUrl,
  osmEmbedUrl,
  parseLocationInput,
} from './placeLocationLogic.js'
import './placeLocation.css'

// ---------------------------------------------------------------------------
// Dialog for picking the complaint's actual PLACE location — separate from
// where the citizen happens to be standing right now.
//
// Two zero-API-key ways to choose the spot:
//   1. Search any place, street or landmark (OpenStreetMap Nominatim).
//      Nothing is searched until the citizen presses Search.
//   2. Paste a Google Maps / OpenStreetMap link or raw "lat, lng" offline.
// ---------------------------------------------------------------------------

export default function PlaceLocationPicker({
  open,
  initialQuery = '',
  initialLocation = null,
  onSelect,
  onClose,
}) {
  const { t } = useLang()
  const [query, setQuery] = useState('')
  const [linkInput, setLinkInput] = useState('')
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)
  const [errorKey, setErrorKey] = useState('')
  const [selected, setSelected] = useState(null)
  const inputRef = useRef(null)
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setQuery(initialQuery)
      setLinkInput('')
      setResults([])
      setErrorKey('')
      setSelected(initialLocation)
      inputRef.current?.focus()
    }
    wasOpenRef.current = open
  }, [open, initialQuery, initialLocation])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose?.()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  async function handleSearch() {
    const clean = query.trim()
    if (!clean) {
      setErrorKey('place.err.empty')
      return
    }

    // If the citizen pasted a map link or coordinates right into the search box,
    // parse them directly instead of hitting the network.
    const direct = parseLocationInput(clean)
    if (direct) {
      setSelected(direct)
      setResults([])
      setErrorKey('')
      return
    }

    setSearching(true)
    setErrorKey('')
    setResults([])
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(clean)}`
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        setErrorKey('place.err.searchFailed')
        return
      }
      const data = await response.json()
      const mapped = (Array.isArray(data) ? data : [])
        .map((item) => {
          const lat = Number.parseFloat(item?.lat)
          const lng = Number.parseFloat(item?.lon)
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
          return {
            id: String(item.place_id ?? `${lat},${lng}`),
            latitude: lat,
            longitude: lng,
            accuracyM: null,
            source: 'manual',
            label: String(item.display_name ?? '').trim(),
          }
        })
        .filter(Boolean)

      if (mapped.length === 0) {
        setErrorKey('place.err.noResults')
      } else {
        setResults(mapped)
        setSelected(mapped[0])
      }
    } catch {
      setErrorKey('place.err.searchFailed')
    } finally {
      setSearching(false)
    }
  }

  function handleParseLink() {
    const parsed = parseLocationInput(linkInput)
    if (!parsed) {
      setErrorKey('place.err.invalidLink')
      return
    }
    setErrorKey('')
    setSelected(parsed)
  }

  function handleConfirm() {
    if (!selected) return
    onSelect?.(selected)
    onClose?.()
  }

  const embedUrl = selected ? osmEmbedUrl(selected.latitude, selected.longitude) : ''
  const externalMapUrl = selected ? googleMapsUrl(selected.latitude, selected.longitude) : ''
  const coords = selected ? formatCoords(selected.latitude, selected.longitude) : ''

  return (
    <div
      className="place-picker-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      <div
        className="place-picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="place-picker-title"
      >
        <div className="place-picker-head">
          <div>
            <h2 id="place-picker-title" className="place-picker-title">
              {t('place.title')}
            </h2>
            <p className="place-picker-sub">{t('place.subtitle')}</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            aria-label={t('place.close')}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* Search by place name or landmark */}
        <div className="form-field">
          <label htmlFor="place-search-input">{t('place.searchLabel')}</label>
          <div className="place-picker-search-row">
            <input
              id="place-search-input"
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  handleSearch()
                }
              }}
              placeholder={t('place.searchPlaceholder')}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSearch}
              disabled={searching}
            >
              {searching ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : (
                <Search size={16} aria-hidden="true" />
              )}{' '}
              {t('place.searchBtn')}
            </button>
          </div>
        </div>

        {results.length > 0 && (
          <ul className="place-picker-results" aria-label={t('place.resultsAria')}>
            {results.map((item) => {
              const isSelected =
                selected &&
                selected.latitude === item.latitude &&
                selected.longitude === item.longitude
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`place-picker-result-btn ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => setSelected(item)}
                  >
                    <MapPin size={16} aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        <div className="place-picker-divider">{t('place.or')}</div>

        {/* Paste a Google Maps / OpenStreetMap link or coordinates */}
        <div className="form-field">
          <label htmlFor="place-link-input">{t('place.linkLabel')}</label>
          <div className="place-picker-search-row">
            <input
              id="place-link-input"
              type="text"
              value={linkInput}
              onChange={(event) => setLinkInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  handleParseLink()
                }
              }}
              placeholder={t('place.linkPlaceholder')}
            />
            <button type="button" className="btn btn-secondary" onClick={handleParseLink}>
              {t('place.useLink')}
            </button>
          </div>
        </div>

        {errorKey && (
          <div className="form-error" role="alert">
            <TriangleAlert size={16} aria-hidden="true" /> {t(errorKey)}
          </div>
        )}

        {selected && embedUrl && (
          <>
            <div className="place-picker-map-wrap">
              <iframe
                title={t('place.mapTitle')}
                src={embedUrl}
                loading="lazy"
                referrerPolicy="no-referrer"
              />
            </div>

            <div className="place-picker-selected">
              <span>
                <MapPin size={14} aria-hidden="true" />{' '}
                <strong>{coords}</strong>
                {selected.label ? ` — ${selected.label.slice(0, 72)}` : ''}
              </span>
              <a
                href={externalMapUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary"
              >
                <ExternalLink size={14} aria-hidden="true" /> {t('form.pin.openMap')}
              </a>
            </div>
          </>
        )}

        <p className="evidence-hint evidence-hint-muted">{t('place.privacy')}</p>

        <div className="place-picker-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleConfirm}
            disabled={!selected}
          >
            <Check size={16} aria-hidden="true" /> {t('place.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
