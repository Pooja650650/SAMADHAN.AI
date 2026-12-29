import { api } from '../api/client'
import { STAGED_STATUS } from './evidenceStatus'

// ---------------------------------------------------------------------------
// Sending staged photographs, one at a time.
//
// SEQUENTIAL, NOT PARALLEL, AND THAT IS DELIBERATE. A phone on a weak
// connection sending four photos at once finishes none of them for a long
// time, reports progress nobody can interpret, and multiplies the chance that
// the whole batch is lost. One at a time means the first photo is attached
// within seconds and a failure costs exactly one photo.
//
// A FAILURE NEVER STOPS THE OTHERS. Each item records its own outcome, the
// loop continues, and the caller is told what succeeded and what did not. On
// the new-complaint form this runs AFTER the complaint has been registered, so
// nothing here can cost a citizen the complaint itself.
//
// THE LOCATION IS PASSED IN, NEVER READ HERE. This module has no access to the
// browser's position API; it forwards what the screen was given, which is only
// ever a value the citizen asked for.
// ---------------------------------------------------------------------------

/**
 * Upload every staged item that is ready.
 *
 * @param {object} options
 * @param {string} options.grievanceId
 * @param {Array}  options.items        staged items from EvidencePicker
 * @param {object|null} [options.location] the citizen's chosen location, or null
 * @param {(key: string, patch: object) => void} options.onItemUpdate
 * @returns {Promise<{attached: number, failed: number}>}
 */
export async function uploadStagedEvidence({ grievanceId, items, location, onItemUpdate }) {
  let attached = 0
  let failed = 0

  for (const item of items) {
    if (item.status !== STAGED_STATUS.READY || !item.blob) continue

    onItemUpdate(item.key, { status: STAGED_STATUS.UPLOADING, progress: 0, errorKey: '' })
    try {
      await api.uploadMyEvidence({
        grievanceId,
        blob: item.blob,
        mimeType: item.mimeType,
        fileName: item.name,
        // Absent unless the citizen asked for it. toQuery drops null and
        // undefined, so "no location" is sent as nothing at all.
        location: location ?? undefined,
        onProgress: (fraction) => onItemUpdate(item.key, { progress: fraction }),
      })
      onItemUpdate(item.key, { status: STAGED_STATUS.DONE, progress: 1 })
      attached += 1
    } catch {
      onItemUpdate(item.key, {
        status: STAGED_STATUS.FAILED,
        // A dictionary KEY, not a sentence: the screen words it in the
        // citizen's language. The server's own message is English and is
        // deliberately not shown.
        errorKey: 'evidence.sendFailed',
      })
      failed += 1
    }
  }

  return { attached, failed }
}
