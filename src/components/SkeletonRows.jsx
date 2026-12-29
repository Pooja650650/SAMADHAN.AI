// ---------------------------------------------------------------------------
// A placeholder for content that is on its way.
//
// WHY A SHAPE RATHER THAN THE WORD "Loading…". A line of text gives no idea
// whether three rows or thirty are coming, so the page jumps when they land.
// A block the size of the content does not.
//
// WHAT IT IS NOT. It is not an animation for its own sake and it is not a fake
// row: nothing here is ever mistaken for data, because it has no text in it.
//
// ANNOUNCED ONCE, AS TEXT. A screen reader gets "Loading…" from the live
// region and nothing at all from the bars, which are decoration and are hidden
// from it. Without that, a reader announces a dozen empty elements.
//
// REDUCED MOTION. The shimmer is disabled under prefers-reduced-motion in
// index.css. A moving gradient is exactly the kind of thing that setting
// exists to stop.
// ---------------------------------------------------------------------------

export default function SkeletonRows({ rows = 3, label = 'Loading…', variant = 'card' }) {
  return (
    <div className="skeleton-wrap">
      <p className="sr-only" role="status" aria-live="polite">
        {label}
      </p>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className={`skeleton skeleton-${variant}`} aria-hidden="true">
          <span className="skeleton-line skeleton-line-title" />
          <span className="skeleton-line skeleton-line-wide" />
          <span className="skeleton-line skeleton-line-narrow" />
        </div>
      ))}
    </div>
  )
}
