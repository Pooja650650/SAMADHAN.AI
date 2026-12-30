import { api } from '../api/client'
import { STAGED_STATUS } from './evidenceStatus'
import { imageCheckIsProblem, imageCheckKey } from './submissionErrors'

/**
 * The dictionary key for a refused upload.
 *
 * ONLY TWO SERVER CODES ARE RECOGNISED, and everything else keeps the generic
 * "could not send" wording. A refusal this build does not know about might be
 * a connection problem, a size limit or a cap; guessing at it would tell the
 * citizen something that is probably wrong.
 */
function evidenceErrorKey(code) {
  if (code === 'IMAGE_SYNTHETIC') return 'evidence.auth.synthetic'
  if (code === 'IMAGE_UNREADABLE') return 'evidence.auth.invalid'
  return 'evidence.sendFailed'
}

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
      const attachedEvidence = await api.uploadMyEvidence({
        grievanceId,
        blob: item.blob,
        mimeType: item.mimeType,
        fileName: item.name,
        // Absent unless the citizen asked for it. toQuery drops null and
        // undefined, so "no location" is sent as nothing at all.
        location: location ?? undefined,
        onProgress: (fraction) => onItemUpdate(item.key, { progress: fraction }),
      })
      // STORED IS NOT THE SAME AS USABLE AS EVIDENCE.
      //
      // The server stores a photograph it cannot vouch for rather than
      // throwing away a citizen's only proof, and says so in the verdict. If
      // this screen showed a plain "attached" for that case, the one thing the
      // check exists to communicate would be the one thing nobody sees.
      const outcome = attachedEvidence?.imageCheck?.outcome ?? 'ACCEPTED'
      onItemUpdate(item.key, {
        status: STAGED_STATUS.DONE,
        progress: 1,
        noticeKey: imageCheckIsProblem(outcome) ? imageCheckKey(outcome) : '',
      })
      attached += 1
    } catch (error) {
      onItemUpdate(item.key, {
        status: STAGED_STATUS.FAILED,
        // A dictionary KEY, not a sentence: the screen words it in the
        // citizen's language. The server's own message is English and is
        // deliberately not shown.
        //
        // A REFUSAL ABOUT THE IMAGE ITSELF IS WORDED AS ONE. "Could not send"
        // is useless advice when the problem is the photo rather than the
        // connection, and a citizen told the wrong thing will retry the same
        // file until they give up.
        errorKey: evidenceErrorKey(error?.code),
      })
      failed += 1
    }
  }

  return { attached, failed }
}
