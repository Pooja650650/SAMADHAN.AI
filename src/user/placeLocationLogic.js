// ---------------------------------------------------------------------------
// Pure helpers for picking a complaint place location (separate from the
// citizen's current device location).
//
// No DOM or network dependencies at import time so every parser and bound
// check can be unit-tested directly under Node (node --test).
// ---------------------------------------------------------------------------

/** Return true if lat/lng are finite numbers within valid Earth bounds. */
export function isValidCoords(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  )
}

/**
 * Format coordinates consistently to 5 decimal places (~1 m precision).
 */
export function formatCoords(lat, lng) {
  if (!isValidCoords(lat, lng)) return ''
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`
}

/**
 * Build a validated manual location object matching server/src/evidence/validate.js.
 */
function manualLocation(lat, lng, label = null) {
  if (!isValidCoords(lat, lng)) return null
  return {
    latitude: lat,
    longitude: lng,
    accuracyM: null,
    source: 'manual',
    ...(label ? { label: String(label).trim() } : {}),
  }
}

/**
 * Parse a Google Maps URL, OpenStreetMap URL, or raw "lat, lng" string into
 * a validated manual location object, or null if no valid coordinates match.
 */
export function parseLocationInput(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null

  const patterns = [
    // Google Maps place data: !3d19.1663!4d77.3152
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
    // Google Maps viewport: /@19.1663,77.3152,17z
    /@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/,
    // Query params: ?q=19.1663,77.3152 or ll=19.1663,77.3152 or query=...
    /[?&](?:q|ll|query|center)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i,
    // OpenStreetMap query params: mlat=19.1663&mlon=77.3152
    /[?&]mlat=(-?\d+(?:\.\d+)?)&mlon=(-?\d+(?:\.\d+)?)/i,
    // OpenStreetMap hash: #map=17/19.1663/77.3152
    /#map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/i,
    // Raw coordinate pair: "19.1663, 77.3152" or "19.1663 77.3152"
    /^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/,
  ]

  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (!match) continue
    const lat = Number.parseFloat(match[1])
    const lng = Number.parseFloat(match[2])
    const parsed = manualLocation(lat, lng)
    if (parsed) return parsed
  }

  return null
}

/**
 * Build an OpenStreetMap embed URL centred on the chosen pin.
 */
export function osmEmbedUrl(lat, lng, delta = 0.008) {
  if (!isValidCoords(lat, lng)) return ''
  const left = Math.max(-180, lng - delta).toFixed(6)
  const right = Math.min(180, lng + delta).toFixed(6)
  const bottom = Math.max(-90, lat - delta).toFixed(6)
  const top = Math.min(90, lat + delta).toFixed(6)
  return `https://www.openstreetmap.org/export/embed.html?bbox=${left}%2C${bottom}%2C${right}%2C${top}&layer=mapnik&marker=${lat.toFixed(6)}%2C${lng.toFixed(6)}`
}

/**
 * Build a shareable Google Maps URL pointing directly to the pinned spot.
 */
export function googleMapsUrl(lat, lng) {
  if (!isValidCoords(lat, lng)) return ''
  return `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`
}
