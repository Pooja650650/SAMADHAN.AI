import { useId, useRef } from 'react'
import { Camera, ImagePlus, Loader2, ShieldCheck, TriangleAlert, X } from 'lucide-react'
import { ACCEPTED_INPUT_TYPES, ImagePreparationError, prepareImage } from '../utils/image'
import { STAGED_STATUS } from './evidenceStatus'

// ---------------------------------------------------------------------------
// Choosing photographs. NOTHING IS SENT FROM THIS COMPONENT.
//
// It stages files: decodes each one, re-encodes it to strip EXIF - including
// any GPS the camera wrote into the file - and hands the result to its parent,
// which decides when and whether to upload. On the new-complaint form that is
// AFTER the complaint exists, so a failed photo can never cost a citizen the
// complaint they came to make.
//
// EVERY PHOTO IS OPTIONAL AND SO IS THE WHOLE SECTION. A complaint with no
// photograph is a complete complaint, and nothing here is ever required.
//
// TWO BUTTONS, NOT ONE. "Choose photos" opens the gallery; "Take a photo"
// carries the capture attribute, which a phone honours by opening the camera
// and a desktop browser quietly ignores - so the second button simply behaves
// like the first where there is no camera, rather than failing.
//
// A FILE THAT CANNOT BE PREPARED IS REFUSED WITH A REASON, and the others
// still go through. Re-encoding is not optional: sending the original would
// reinstate the location leak this exists to prevent.
// ---------------------------------------------------------------------------

export default function EvidencePicker({
  items,
  onItemsChange,
  maxBytes,
  maxFiles,
  disabled = false,
  busy = false,
}) {
  const galleryRef = useRef(null)
  const cameraRef = useRef(null)
  const describedBy = useId()

  const remaining = Math.max(0, maxFiles - items.length)
  const atLimit = remaining === 0

  async function handleFiles(event) {
    const chosen = Array.from(event.target.files ?? [])
    // The input is cleared immediately so choosing the same file twice in a
    // row still fires a change event.
    event.target.value = ''
    if (chosen.length === 0) return

    const accepted = chosen.slice(0, remaining)
    const staged = accepted.map((file) => ({
      key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(16).slice(2)}`,
      name: file.name,
      status: STAGED_STATUS.PREPARING,
      progress: 0,
      error: '',
      previewUrl: null,
      blob: null,
      mimeType: null,
    }))

    onItemsChange((current) => [...current, ...staged])

    for (const [index, file] of accepted.entries()) {
      const { key } = staged[index]
      try {
        const prepared = await prepareImage(file, { maxBytes })
        const previewUrl = URL.createObjectURL(prepared.blob)
        onItemsChange((current) =>
          current.map((item) =>
            item.key === key
              ? {
                  ...item,
                  status: STAGED_STATUS.READY,
                  blob: prepared.blob,
                  mimeType: prepared.mimeType,
                  previewUrl,
                  bytes: prepared.blob.size,
                }
              : item,
          ),
        )
      } catch (caught) {
        const message =
          caught instanceof ImagePreparationError
            ? caught.message
            : 'That photo could not be prepared on this device.'
        onItemsChange((current) =>
          current.map((item) =>
            item.key === key ? { ...item, status: STAGED_STATUS.FAILED, error: message } : item,
          ),
        )
      }
    }
  }

  function remove(key) {
    onItemsChange((current) => {
      const target = current.find((item) => item.key === key)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return current.filter((item) => item.key !== key)
    })
  }

  return (
    <section className="evidence-picker" aria-label="Photographs (optional)">
      <div className="evidence-picker-head">
        <div>
          <p className="form-section-title">Photographs (optional)</p>
          <p className="evidence-hint" id={describedBy}>
            Up to {maxFiles} photos. They are re-saved on your device before being sent, which
            removes hidden data the camera stores in the file &mdash; including the place it was
            taken. Your complaint can be submitted without any photo.
          </p>
        </div>
      </div>

      <div className="evidence-picker-actions">
        <input
          ref={galleryRef}
          id="evidence-gallery-input"
          type="file"
          className="sr-only"
          accept={ACCEPTED_INPUT_TYPES.join(',')}
          multiple
          disabled={disabled || atLimit}
          onChange={handleFiles}
          aria-describedby={describedBy}
        />
        <input
          ref={cameraRef}
          id="evidence-camera-input"
          type="file"
          className="sr-only"
          accept={ACCEPTED_INPUT_TYPES.join(',')}
          capture="environment"
          disabled={disabled || atLimit}
          onChange={handleFiles}
          aria-describedby={describedBy}
        />

        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => galleryRef.current?.click()}
          disabled={disabled || atLimit}
        >
          <ImagePlus size={14} aria-hidden="true" /> Choose photos
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => cameraRef.current?.click()}
          disabled={disabled || atLimit}
        >
          <Camera size={14} aria-hidden="true" /> Take a photo
        </button>
        <span className="evidence-count">
          {items.length} of {maxFiles} selected
        </span>
      </div>

      {atLimit && (
        <p className="evidence-hint" role="status">
          That is the maximum number of photos for one complaint. Remove one to choose another.
        </p>
      )}

      {items.length > 0 && (
        <ul className="evidence-staged" aria-label="Selected photographs">
          {items.map((item) => (
            <li key={item.key} className={`evidence-staged-item is-${item.status}`}>
              <span className="evidence-thumb" aria-hidden="true">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt="" />
                ) : (
                  <Loader2 size={16} className="spin" />
                )}
              </span>

              <span className="evidence-staged-text">
                <strong>{item.name}</strong>
                {item.status === STAGED_STATUS.PREPARING && <span>Preparing&hellip;</span>}
                {item.status === STAGED_STATUS.READY && (
                  <span>{Math.round((item.bytes ?? 0) / 1024)} KB &middot; ready to send</span>
                )}
                {item.status === STAGED_STATUS.UPLOADING && (
                  <span>Sending&hellip; {Math.round((item.progress ?? 0) * 100)}%</span>
                )}
                {item.status === STAGED_STATUS.DONE && <span>Attached</span>}
                {item.status === STAGED_STATUS.FAILED && (
                  <span className="evidence-staged-error">
                    <TriangleAlert size={12} aria-hidden="true" /> {item.error}
                  </span>
                )}
              </span>

              {item.status === STAGED_STATUS.UPLOADING && (
                <span className="evidence-progress" aria-hidden="true">
                  <span style={{ width: `${Math.round((item.progress ?? 0) * 100)}%` }} />
                </span>
              )}

              {!busy && item.status !== STAGED_STATUS.DONE && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => remove(item.key)}
                  aria-label={`Remove ${item.name}`}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <p className="evidence-privacy">
        <ShieldCheck size={13} aria-hidden="true" /> A photo is a record of what you saw. It is not
        treated as proof that your complaint is true, and officers in the responsible department are
        the only people who can open it.
      </p>
    </section>
  )
}
