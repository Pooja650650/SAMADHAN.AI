import { useCallback, useState } from 'react'

// ---------------------------------------------------------------------------
// The citizen's location - ASKED FOR, NEVER TAKEN.
//
// THE RULES THIS HOOK EXISTS TO ENFORCE:
//
//   1. NOTHING HAPPENS ON MOUNT. There is no effect in this file. The browser
//      permission prompt appears only because a person pressed a button, next
//      to an explanation of what it is for. A page that asks the moment it
//      loads teaches people to dismiss the prompt without reading it.
//
//   2. A REFUSAL IS A COMPLETE ANSWER, NOT AN ERROR TO RECOVER FROM. 'denied'
//      is a state the form handles and carries on from; the complaint is
//      submitted with the address the citizen typed, exactly as before.
//
//   3. NOTHING IS SENT FROM HERE. This hook returns a value to the screen. The
//      coordinates reach the server only when the citizen submits a photo they
//      chose to attach, and only because the screen passes them along.
//
// EVERY FAILURE IS DISTINGUISHED, because they need different words: a refusal
// is the citizen's decision, a timeout is worth retrying, and a device with no
// positioning at all cannot be retried into working.
// ---------------------------------------------------------------------------

/** 'idle' | 'requesting' | 'granted' | 'denied' | 'timeout' | 'unavailable' */
export const LOCATION_STATES = Object.freeze({
  IDLE: 'idle',
  REQUESTING: 'requesting',
  GRANTED: 'granted',
  DENIED: 'denied',
  TIMEOUT: 'timeout',
  UNAVAILABLE: 'unavailable',
})

/** How long to wait for a fix before saying so. A phone indoors can be slow. */
const TIMEOUT_MS = 15_000

const MESSAGES = Object.freeze({
  [LOCATION_STATES.DENIED]:
    'Location permission was declined, so no location will be attached. You can still describe where the problem is in the address field.',
  [LOCATION_STATES.TIMEOUT]:
    'Your device did not return a location in time. You can try again, or just use the address field.',
  [LOCATION_STATES.UNAVAILABLE]:
    'This device or browser cannot provide a location. Please describe the place in the address field instead.',
})

export function useEvidenceLocation() {
  const [state, setState] = useState(LOCATION_STATES.IDLE)
  const [location, setLocation] = useState(null)

  /** Ask the browser. Call this ONLY from a user action. */
  const request = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setState(LOCATION_STATES.UNAVAILABLE)
      return
    }

    setState(LOCATION_STATES.REQUESTING)
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude, accuracy } = position.coords
        setLocation({
          latitude,
          longitude,
          // May be absent on some devices; recorded as unknown rather than 0,
          // which would claim a precision nothing measured.
          accuracyM: Number.isFinite(accuracy) ? accuracy : null,
          // The device produced this, so it is reported as such. A typed
          // address is a different kind of claim and is not this.
          source: 'device',
        })
        setState(LOCATION_STATES.GRANTED)
      },
      (error) => {
        setLocation(null)
        if (error?.code === 1) setState(LOCATION_STATES.DENIED)
        else if (error?.code === 3) setState(LOCATION_STATES.TIMEOUT)
        else setState(LOCATION_STATES.UNAVAILABLE)
      },
      { enableHighAccuracy: true, timeout: TIMEOUT_MS, maximumAge: 0 },
    )
  }, [])

  /** Drop a location that was already obtained. The citizen may change their mind. */
  const clear = useCallback(() => {
    setLocation(null)
    setState(LOCATION_STATES.IDLE)
  }, [])

  return {
    state,
    location,
    message: MESSAGES[state] ?? '',
    canRetry: state === LOCATION_STATES.TIMEOUT || state === LOCATION_STATES.DENIED,
    request,
    clear,
  }
}
