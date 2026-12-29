import { useSyncExternalStore } from 'react'

/**
 * Does the screen match this CSS media query - and stay in step if it changes
 * (a phone turned on its side)? Used where the WORDING, not just the layout,
 * has to differ, which CSS alone cannot do.
 */
export function useMediaQuery(query) {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', notify)
      return () => list.removeEventListener('change', notify)
    },
    () => window.matchMedia(query).matches,
    // Nothing renders on a server here; assume the larger layout.
    () => false,
  )
}
