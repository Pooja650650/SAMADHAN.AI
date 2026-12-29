import { useEffect, useState } from 'react'
import RichText from './RichText'

// ---------------------------------------------------------------------------
// Reveals an assistant reply character-by-character using RichText so markdown
// formatting remains intact. Respects `prefers-reduced-motion` and exposes the
// complete text immediately to screen readers.
// ---------------------------------------------------------------------------

export default function StreamingRichText({ text, active = false, msPerChar = 18 }) {
  const full = String(text ?? '')
  const [shown, setShown] = useState(active ? '' : full)
  const [streaming, setStreaming] = useState(false)

  useEffect(() => {
    if (!active || !full) {
      setShown(full)
      setStreaming(false)
      return undefined
    }

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    if (reducedMotion) {
      setShown(full)
      setStreaming(false)
      return undefined
    }

    const chars = Array.from(full)
    let index = 0
    setShown('')
    setStreaming(true)

    const timer = window.setInterval(() => {
      index += 1
      if (index >= chars.length) {
        setShown(full)
        setStreaming(false)
        window.clearInterval(timer)
        return
      }
      setShown(chars.slice(0, index).join(''))
    }, msPerChar)

    return () => window.clearInterval(timer)
  }, [active, full, msPerChar])

  if (!active || !streaming) {
    return <RichText text={full} />
  }

  return (
    <>
      <span className="sr-only">{full}</span>
      <span aria-hidden="true">
        <RichText text={shown} />
        <span className="va-stream-cursor" />
      </span>
    </>
  )
}
