import { useEffect, useRef } from 'react'
import { AlertTriangle, X } from 'lucide-react'

// ---------------------------------------------------------------------------
// A confirmation step for actions that cannot be taken back.
//
// WHICH ACTIONS GET ONE, AND WHICH DO NOT. Approving a drafted resolution
// resolves a case and sends a citizen the text on screen. Recording a
// duplicate judgement puts an officer's name against a decision about two
// people's complaints. Neither has an undo anywhere in this system, and both
// were a single click with nothing between the click and the consequence.
//
// Loading a page, running a search and opening a case are not consequential
// and must not get one: a dialog that appears for everything is dismissed
// without reading, which is worse than no dialog at all.
//
// WHAT IT SAYS. The consequence in plain words, before the button, naming what
// will happen to whom. "Are you sure?" tells an officer nothing they did not
// already know.
//
// ACCESSIBILITY, AND WHY EACH PART IS HERE RATHER THAN DECORATION:
//
//   * role="dialog" + aria-modal so a screen reader announces a dialog opened
//     and stops reading the page behind it.
//   * aria-labelledby / aria-describedby so what it announces is the title and
//     the consequence, not the first button it happens to find.
//   * Focus moves INTO the dialog on open and BACK to the control that opened
//     it on close, so a keyboard user is never dropped at the top of the page.
//   * Tab is cycled within the dialog. Without that, tabbing walks onto the
//     page behind, where the buttons the dialog is asking about are still
//     sitting.
//   * Escape cancels. A dialog that can only be answered is a trap.
//
// The confirming button is NOT autofocused. Enter on an unread dialog would
// then do the very thing the dialog exists to slow down; focus starts on
// Cancel, which is the safe answer.
// ---------------------------------------------------------------------------

export default function ConfirmDialog({
  open,
  title,
  consequence,
  detail = null,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  busy = false,
  onConfirm,
  onCancel,
}) {
  const panelRef = useRef(null)
  const cancelRef = useRef(null)
  const returnFocusRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined

    // Remember where focus was so it can go back there on close.
    returnFocusRef.current = document.activeElement
    cancelRef.current?.focus()

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!busy) onCancel?.()
        return
      }
      if (event.key !== 'Tab') return

      const focusable = panelRef.current?.querySelectorAll(
        'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      )
      if (!focusable || focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    // Captured now rather than read in the cleanup. By the time cleanup runs
    // the refs may point somewhere else, and the element focus should return
    // to is the one that was there when the dialog opened.
    const panel = panelRef.current
    const returnTo = returnFocusRef.current

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      // Only move focus back if it is still inside the dialog; a confirm that
      // re-renders the page may have put it somewhere better already.
      const active = document.activeElement
      if (!active || active === document.body || panel?.contains(active)) {
        returnTo?.focus?.()
      }
    }
  }, [open, busy, onCancel])

  if (!open) return null

  return (
    <div className="dialog-backdrop" onMouseDown={() => !busy && onCancel?.()}>
      <div
        className="dialog-panel"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-consequence"
        // The backdrop closes on click; a click inside it must not.
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="dialog-head">
          <span className={`dialog-icon dialog-icon-${tone}`} aria-hidden="true">
            <AlertTriangle size={18} />
          </span>
          <h2 id="confirm-dialog-title">{title}</h2>
          <button
            type="button"
            className="dialog-close"
            onClick={() => onCancel?.()}
            disabled={busy}
            aria-label="Close without doing anything"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body">
          <p id="confirm-dialog-consequence" className="dialog-consequence">
            {consequence}
          </p>
          {detail && <div className="dialog-detail">{detail}</div>}
        </div>

        <div className="dialog-actions">
          <button
            type="button"
            className="btn btn-secondary"
            ref={cancelRef}
            onClick={() => onCancel?.()}
            disabled={busy}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`}
            onClick={() => onConfirm?.()}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
