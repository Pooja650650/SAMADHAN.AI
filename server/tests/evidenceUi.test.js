import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Batch 3: the citizen's evidence screens.
//
// WHAT THESE TESTS CAN AND CANNOT SHOW, SAID PLAINLY.
//
// This repository has no frontend test runner and adding one would mean a new
// dependency. These are static source assertions. They CANNOT prove what React
// paints, that a camera opens, that a permission prompt is readable, or that
// anything looks right at 320px. They CAN prove the source is structurally
// incapable of the specific failures this feature could have:
//
//   asking for someone's location without being asked;
//   uploading a file that still carries the GPS the camera wrote into it;
//   losing a citizen's complaint because a photo failed;
//   putting an image behind a URL that needs no session;
//   telling anyone a photograph proves a complaint is true.
//
// Browser and screen-reader verification is a separate thing, has not been
// done, and the report that accompanies this change says so rather than
// letting a green suite imply it.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (...segments) => fs.readFileSync(path.join(frontend, ...segments), 'utf8')

/** Source with comments removed, so prose cannot satisfy a code assertion. */
const code = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')

/** Rendered copy only: comments stripped and whitespace collapsed. */
const copy = (source) => code(source).replace(/\s+/g, ' ')

/**
 * Code with whitespace collapsed.
 *
 * Prettier breaks a chained call across lines - `api\n  .getMyEvidenceBlob(...)`
 * - so a pattern written as one expression would not match the formatted
 * source. Collapsing first tests the SHAPE of the call rather than how it was
 * wrapped.
 */
const flat = (source) => code(source).replace(/\s+/g, ' ')

const geolocation = read('user', 'useEvidenceLocation.js')
const picker = read('user', 'EvidencePicker.jsx')
const gallery = read('user', 'EvidenceGallery.jsx')
const upload = read('user', 'evidenceUpload.js')
const image = read('utils', 'image.js')
const newComplaint = read('user', 'UserNewComplaint.jsx')
const detail = read('user', 'UserComplaintDetail.jsx')
const client = read('api', 'client.js')

// Citizen-facing wording now lives in the English dictionary and is looked up
// by key (src/i18n). Wording is asserted against it; structure and behaviour
// against the components.
const english = read('i18n', 'messages', 'en.js')
const englishLines = english.split('\n')
/** The English sentences whose keys start with a prefix, one string. */
const sentences = (prefix) =>
  englishLines.filter((line) => line.trim().startsWith(`'${prefix}`)).join(' ')

// ===========================================================================
// Location is asked for, never taken
// ===========================================================================

describe('citizen evidence: location is never read without being asked', () => {
  it('THE HOOK CONTAINS NO EFFECT AT ALL', () => {
    // An effect is how a page ends up prompting on load. There is none here,
    // so the prompt can only follow a call the screen made.
    assert.ok(!/useEffect/.test(code(geolocation)), 'no effect may live in this hook')
    assert.match(code(geolocation), /getCurrentPosition/)
  })

  it('getCurrentPosition is reachable only from the request function', () => {
    const source = code(geolocation)
    const request = source.indexOf('const request')
    const call = source.indexOf('navigator.geolocation.getCurrentPosition')
    assert.ok(request > -1 && call > request, 'the only caller is request()')
    assert.equal((source.match(/getCurrentPosition/g) ?? []).length, 1, 'exactly one call site')
  })

  it('and both screens call it from a click, never on render', () => {
    for (const [label, source] of [
      ['UserNewComplaint', newComplaint],
      ['UserComplaintDetail', detail],
    ]) {
      const body = code(source)
      assert.match(body, /onClick=\{(geo|location)\.request\}/, `${label} must ask from a click`)
      assert.ok(
        !/useEffect\([^)]*\{[^}]*\.request\(\)/s.test(body),
        `${label} must not request a position from an effect`,
      )
    }
  })

  it('A REFUSAL, A TIMEOUT AND AN UNSUPPORTED DEVICE ARE DISTINGUISHED', () => {
    // They need different words: one is the citizen's decision, one is worth
    // retrying, and one cannot be retried into working.
    const source = code(geolocation)
    for (const state of ['DENIED', 'TIMEOUT', 'UNAVAILABLE', 'GRANTED', 'REQUESTING', 'IDLE']) {
      assert.ok(source.includes(state), `missing state: ${state}`)
    }
    assert.match(source, /error\?\.code === 1/, 'a refusal is identified')
    assert.match(source, /error\?\.code === 3/, 'a timeout is identified')
    // The hook returns dictionary KEYS, so it is language-neutral; the words
    // live in the dictionary.
    assert.match(copy(geolocation), /'evidence\.location\.denied'/)
    assert.match(copy(geolocation), /'evidence\.location\.timeout'/)
    assert.match(copy(geolocation), /'evidence\.location\.unavailable'/)
    assert.match(sentences('evidence.location.denied'), /Location permission was declined/)
    assert.match(sentences('evidence.location.unavailable'), /cannot provide a location/)
  })

  it('a missing geolocation API is handled rather than thrown', () => {
    assert.match(code(geolocation), /!navigator\.geolocation/)
  })

  it('THE TYPED ADDRESS REMAINS REQUIRED AND UNCHANGED', () => {
    // The optional pin must never become the way a place is stated.
    const body = code(newComplaint)
    assert.match(body, /id="complaint-location"/)
    assert.match(body, /!form\.location\.trim\(\)/, 'the address is still validated')
    assert.match(copy(newComplaint), /t\('form\.location\.label'\)\} <span className="required"/)
    assert.match(sentences('form.pin.hint'), /the address you typed above is used either way/i)
  })

  it('the section says it is optional, in the copy a person reads', () => {
    assert.match(copy(newComplaint), /t\('form\.pin\.title'\)/)
    assert.match(sentences('form.pin.title'), /Pin your location \(optional\)/)
    assert.match(sentences('form.pin.hint'), /Nothing is read until you press the button/i)
  })
})

// ===========================================================================
// The file is rebuilt before it is sent
// ===========================================================================

describe('citizen evidence: a photo is re-encoded before it leaves the device', () => {
  it('the preparation step exists and is a privacy measure, not a resize', () => {
    assert.match(code(image), /canvas/)
    assert.match(code(image), /drawImage/)
    assert.match(code(image), /toBlob/)
    // The RAW source, deliberately: this one asserts that the module explains
    // itself as a privacy measure, and an explanation lives in a comment.
    assert.match(image, /EXIF/)
    assert.match(image, /GPS/)
  })

  it('A FILE THAT CANNOT BE RE-ENCODED IS REFUSED, NEVER SENT AS IT IS', () => {
    // Falling back to the original would quietly reinstate the location leak
    // the re-encode exists to prevent.
    const source = code(image)
    assert.match(source, /throw new ImagePreparationError/)
    assert.ok(
      !/catch[\s\S]{0,200}return\s*\{\s*blob:\s*file/.test(source),
      'there must be no fallback that uploads the original file',
    )
  })

  it('only the prepared blob is ever uploaded', () => {
    const source = code(picker)
    assert.match(source, /prepareImage\(file, \{ maxBytes \}\)/)
    assert.match(source, /blob: prepared\.blob/)
    // The upload loop reads item.blob - the prepared one - and never a File.
    assert.match(code(upload), /blob: item\.blob/)
    assert.ok(!/blob: item\.file/.test(code(upload)))
  })

  it('the picker accepts only the three types the server stores', () => {
    assert.match(code(image), /ACCEPTED_INPUT_TYPES = \['image\/jpeg', 'image\/png', 'image\/webp'\]/)
    assert.match(code(picker), /accept=\{ACCEPTED_INPUT_TYPES\.join\(','\)\}/)
  })

  it('a camera input exists and degrades to a file chooser', () => {
    assert.match(code(picker), /capture="environment"/)
    // Two inputs, so a device without a camera still has the gallery button.
    assert.equal((code(picker).match(/type="file"/g) ?? []).length, 2)
  })
})

// ===========================================================================
// A photo can never cost a citizen their complaint
// ===========================================================================

describe('citizen evidence: submission is never blocked by a photograph', () => {
  it('THE COMPLAINT IS REGISTERED BEFORE ANY UPLOAD BEGINS', () => {
    const body = code(newComplaint)
    const created = body.indexOf('setCreated(result)')
    const uploaded = body.indexOf('uploadStagedEvidence(')
    assert.ok(created > -1 && uploaded > created, 'the upload must follow registration')
  })

  it('the upload is not part of the request that creates the complaint', () => {
    const body = code(newComplaint)
    const create = body.indexOf('api.createMyGrievance(')
    const uploaded = body.indexOf('uploadStagedEvidence(')
    assert.ok(create > -1 && uploaded > create)
    // No photo, no blob and no location is sent in the creation payload.
    const payload = body.slice(create, body.indexOf('})', create))
    for (const forbidden of ['blob', 'evidence', 'photo', 'lat', 'lng']) {
      assert.ok(!payload.includes(forbidden), `the complaint payload must not carry ${forbidden}`)
    }
  })

  it('EACH PHOTO FAILS ON ITS OWN, and the rest still go', () => {
    const source = code(upload)
    assert.match(source, /for \(const item of items\)/)
    // The catch binds the error now, so a refusal ABOUT THE PHOTO can be
    // worded as one - "could not send" is useless advice when the problem is
    // the file. Only the CODE is read from it:
    assert.match(source, /\} catch \(error\) \{/)
    assert.match(source, /evidenceErrorKey\(error\?\.code\)/)
    // THE SERVER'S OWN SENTENCE IS STILL NEVER SHOWN. It is English, and the
    // screen words every refusal from the dictionaries instead.
    assert.ok(!/error\.message|error\?\.message/.test(source), 'the English message must not leak')
    assert.match(source, /failed \+= 1/)
    assert.match(source, /attached \+= 1/)
    // The loop has no `break` and no `throw`, so one failure cannot end it.
    const loop = source.slice(source.indexOf('for (const item of items)'))
    assert.ok(!/\bbreak\b/.test(loop), 'a failure must not stop the others')
    assert.ok(!/\bthrow\b/.test(loop), 'a failure must not propagate out of the loop')
  })

  it('the citizen is told the complaint stands even when a photo did not', () => {
    assert.match(copy(newComplaint), /t\('form\.success\.uploading'\)/)
    assert.match(copy(newComplaint), /t\('form\.success\.either'\)/)
    assert.match(sentences('form.success.uploading'), /your complaint is already registered/i)
    assert.match(sentences('form.success.either'), /Your complaint was registered either way/i)
  })

  it('progress is reported while bytes are in flight', () => {
    assert.match(code(upload), /onProgress: \(fraction\) => onItemUpdate\(item\.key, \{ progress: fraction \}\)/)
    assert.match(code(client), /request_\.upload\.onprogress/)
    assert.match(copy(picker), /t\('evidence\.sending', \{ pct: Math\.round\(\(item\.progress \?\? 0\) \* 100\) \}\)/)
    assert.match(sentences('evidence.sending'), /Sending… \{pct\}%/)
  })
})

// ===========================================================================
// Images are fetched with a session, never linked
// ===========================================================================

describe('citizen evidence: no image is reachable without a session', () => {
  it('THE GALLERY FETCHES BYTES AND MAKES AN OBJECT URL', () => {
    // An <img src> cannot carry an Authorization header, so a src pointing at
    // the API would need the route to be open - and an open route is a public
    // URL, which this feature must not have.
    const source = flat(gallery)
    assert.match(source, /api \.getMyEvidenceBlob\(evidence\.id\)/)
    assert.match(source, /URL\.createObjectURL\(blob\)/)
    assert.match(source, /URL\.revokeObjectURL\(objectUrl\)/, 'every URL created is revoked')
  })

  it('no component builds an API image URL by hand', () => {
    for (const [label, source] of [
      ['EvidenceGallery', gallery],
      ['EvidencePicker', picker],
      ['UserComplaintDetail', detail],
      ['UserNewComplaint', newComplaint],
    ]) {
      assert.ok(
        !/src=\{`?\/api\//.test(code(source)),
        `${label} must not point an element at the API`,
      )
    }
  })

  it('the blob reader sends the token and clears the tab on a 401', () => {
    const source = code(client)
    assert.match(source, /async function requestBlob/)
    assert.match(source, /Authorization: `Bearer \$\{token\}`/)
    assert.match(source, /handleUnauthorized\(response\.status, token\)/)
  })

  it('the staged previews are revoked too, so a long form leaks nothing', () => {
    assert.match(code(picker), /URL\.revokeObjectURL\(target\.previewUrl\)/)
  })

  it('nothing in this feature touches localStorage', () => {
    for (const [label, source] of [
      ['gallery', gallery],
      ['picker', picker],
      ['upload', upload],
      ['image', image],
      ['geolocation', geolocation],
    ]) {
      assert.ok(!/localStorage/.test(code(source)), `${label} must not use localStorage`)
    }
  })
})

// ===========================================================================
// Nothing claims a complaint is true
// ===========================================================================

describe('citizen evidence: a photograph is never presented as proof', () => {
  it('THE COPY SAYS SO IN TERMS', () => {
    assert.match(copy(picker), /t\('evidence\.privacy'\)/)
    assert.match(sentences('evidence.privacy'), /not treated as proof that your complaint is true/i)
  })

  it('no evidence component labels a photo verified, authentic or trusted', () => {
    // SCOPED TO THE EVIDENCE COMPONENTS. The complaint form says "your
    // verified account" about the signed-in ACCOUNT, which is a true and
    // unrelated statement that predates this feature; widening this check to
    // whole pages would be testing that sentence instead of this one.
    for (const [label, source] of [
      ['picker', picker],
      ['gallery', gallery],
    ]) {
      const text = copy(source)
      for (const word of ['verified', 'authentic', 'trusted', 'genuine', 'proves']) {
        assert.ok(
          !new RegExp(`\\b${word}\\b`, 'i').test(text),
          `${label} must not describe a photo as ${word}`,
        )
      }
    }
    // The words themselves are in the dictionary now, so it is checked too.
    const wording = sentences('evidence.')
    for (const word of ['verified', 'authentic', 'trusted', 'genuine', 'proves']) {
      assert.ok(
        !new RegExp(`\\b${word}\\b`, 'i').test(wording),
        `the evidence wording must not describe a photo as ${word}`,
      )
    }
  })

  it('and the evidence sections the complaint form adds say nothing of the kind', () => {
    // The form's own location copy, isolated from the rest of the dictionary.
    const section = sentences('form.pin.')
    assert.ok(section.length > 0, 'the optional location section must exist')
    for (const word of ['verified', 'authentic', 'trusted', 'genuine', 'proof']) {
      assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(section), `must not say ${word}`)
    }
  })

  it('what the SERVER recorded and what the DEVICE claimed are kept apart', () => {
    const text = copy(gallery)
    assert.match(text, /t\('evidence\.gallery\.received'/)
    assert.match(text, /t\('evidence\.gallery\.deviceTaken'/)
    assert.match(text, /t\('evidence\.gallery\.location'/)
    assert.match(sentences('evidence.gallery.received'), /Received \{date\}/)
    assert.match(sentences('evidence.gallery.deviceTaken'), /Your device reported it was taken/)
    assert.match(sentences('evidence.gallery.location'), /Location you attached/)
  })

  it('withdrawal is described as what it is, not as deletion', () => {
    assert.match(copy(gallery), /t\('evidence\.gallery\.withdrawNote'\)/)
    const text = sentences('evidence.gallery.')
    assert.match(text, /Withdrawing stops a photo being shown/i)
    assert.ok(!/\bdeleted?\b/i.test(text), 'withdrawal must not be called deletion')
  })
})

// ===========================================================================
// Both screens, and the states a person can land in
// ===========================================================================

describe('citizen evidence: loading, empty, error and retry states exist', () => {
  it('the gallery has all four', () => {
    const source = code(gallery)
    assert.match(source, /state === 'loading'/)
    assert.match(source, /state === 'failed'/)
    assert.match(source, /items\.length === 0/)
    assert.match(source, /onClick=\{retry\}/)
    assert.match(source, /t\('common\.tryAgain'\)/)
  })

  it('an empty gallery says a photo was optional', () => {
    assert.match(copy(gallery), /t\('evidence\.gallery\.empty'\)/)
    assert.match(
      sentences('evidence.gallery.empty'),
      /No photographs are attached to this complaint\. Attaching one is optional/i,
    )
  })

  it('the detail page can attach more later, with its own feedback', () => {
    const source = code(detail)
    assert.match(source, /<EvidenceGallery/)
    assert.match(source, /<EvidencePicker/)
    assert.match(source, /uploadStagedEvidence\(/)
    assert.match(source, /aria-live="polite"/)
  })

  it('a loading or failing photo does not break the list around it', () => {
    const source = code(gallery)
    assert.match(source, /aria-label=\{t\('evidence\.gallery\.photoLoading'\)\}/)
    assert.match(source, /aria-label=\{t\('evidence\.gallery\.photoUnavailable'\)\}/)
  })

  it('the alt text describes the role of the image, never its contents', () => {
    // Nothing in this system has looked at the photograph.
    assert.match(flat(gallery), /alt=\{t\('evidence\.gallery\.alt', \{ date: dateTimeText\(evidence\.uploadedAt, language\) \}\)\}/)
    assert.match(sentences('evidence.gallery.alt'), /Photograph attached on \{date\}/)
    assert.match(code(picker), /<img src=\{item\.previewUrl\} alt="" \/>/)
  })
})
