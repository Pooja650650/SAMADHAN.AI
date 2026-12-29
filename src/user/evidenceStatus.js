// ---------------------------------------------------------------------------
// The life of one staged photograph, in its own module.
//
// WHY NOT BESIDE THE COMPONENT. A file that exports both a component and a
// value breaks React Fast Refresh - the whole module reloads instead of the
// component, losing state - and the project's lint rules say so. The constant
// is shared by the picker, the upload loop and both screens, so it lives where
// all four can import it without dragging a component along.
// ---------------------------------------------------------------------------

export const STAGED_STATUS = Object.freeze({
  /** Being decoded and re-encoded in the browser. Nothing has been sent. */
  PREPARING: 'preparing',
  /** Prepared and waiting. Still nothing has been sent. */
  READY: 'ready',
  /** Bytes are on their way. */
  UPLOADING: 'uploading',
  /** The server accepted it and recorded a row. */
  DONE: 'done',
  /** It could not be prepared or could not be sent. Carries its own reason. */
  FAILED: 'failed',
})
