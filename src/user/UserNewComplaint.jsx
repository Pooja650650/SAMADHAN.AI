import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  MapPin,
  Mic,
  Search,
  Send,
  TriangleAlert,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import { api } from '../api/client'
import AnswerQuestions from './AnswerQuestions'
import CategoryPicker from './CategoryPicker'
import { needsMoreDetail, validityKeyForCode } from './submissionErrors'
import { dateText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { MAX_EVIDENCE_BYTES, MAX_EVIDENCE_FILES } from '../utils/constants'
import EvidencePicker from './EvidencePicker'
import { STAGED_STATUS } from './evidenceStatus'
import { uploadStagedEvidence } from './evidenceUpload'
import { deriveTitle, isKnownKind, KIND_VALUES, labelFor } from './portalLogic.js'
import { LOCATION_STATES, useEvidenceLocation } from './useEvidenceLocation'
import PlaceLocationPicker from './PlaceLocationPicker'
import { formatCoords, googleMapsUrl, osmEmbedUrl } from './placeLocationLogic.js'
import VoiceComplaintModal from './VoiceComplaintModal'
import { appendTranscript } from './voiceLogic.js'

// ---------------------------------------------------------------------------
// Registering a complaint, in two plain steps: say it, then check it.
//
// THE FORM LOST ITS CATEGORY PICKER, ITS PRIORITY PICKER, ITS "SUGGESTED
// DEPARTMENT" FIELD, ITS CONTACT BLOCK AND ITS TITLE FIELD. None of those were
// questions a citizen could answer better than the system:
//
//   * The five-option category list was a hint the server did not rely on, and
//     it pre-selected 'Infrastructure' - so an inattentive citizen filed
//     against the wrong department without being asked.
//   * The "suggested department" showed labels that disagree with the official
//     department directory.
//   * Priority was shown beside "12h SLA" while the official windows are 1-15
//     days.
//   * Name, phone and e-mail were already known; the server uses the account's
//     own details when none are sent.
//   * A title is a second answer to the same question; it is made from the
//     description now.
//
// WHAT TAKES THE CATEGORY'S PLACE. When the citizen presses Review, the
// description is put to the server's own classifier - the same one the
// assistant uses (POST /api/chat/message, which writes nothing). If it comes
// back with a kind of problem, that is shown for checking. IF IT COMES BACK
// WITH NOTHING, THE CITIZEN IS ASKED. Nothing is ever selected silently: the
// server would otherwise file an unspecified complaint under 'Infrastructure'
// (routes/my.js falls back to it), which is exactly the failure this avoids.
//
// WHAT IS NOT CLAIMED. The official category and department are decided by the
// server AFTER the complaint exists, and no endpoint previews them. The review
// step therefore shows the kind of problem and says that the department and
// target date appear on the ticket; the success screen then shows what the
// server actually recorded.
// ---------------------------------------------------------------------------

export default function UserNewComplaint() {
  const routerLocation = useLocation()
  const draft = routerLocation.state?.draft ?? null
  const { language, t } = useLang()

  const [form, setForm] = useState({
    description: draft?.description ?? '',
    location: draft?.location ?? '',
  })
  // The kind of problem, and the exact description it was worked out from. A
  // kind is trusted only for the text it came from: edit the description and it
  // is asked for again.
  const [kind, setKind] = useState(isKnownKind(draft?.category) ? draft.category : null)
  const [classifiedFor, setClassifiedFor] = useState(
    isKnownKind(draft?.category) ? (draft?.description ?? '').trim() : null,
  )
  const [needsChoice, setNeedsChoice] = useState(false)
  // The exact official category row the citizen picked, e.g. 'C003'. Null
  // until the choice is unambiguous - a main category whose name covers
  // several rows leaves this null until the second question is answered.
  const [categoryId, setCategoryId] = useState(null)
  const [phase, setPhase] = useState('edit') // 'edit' | 'checking' | 'review'
  const [error, setError] = useState('')
  // True when the server asked for more words rather than refusing. Same text,
  // different voice: a question with an example, not a red cross.
  const [needsDetail, setNeedsDetail] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [created, setCreated] = useState(null)
  // The policy's dynamic questions this complaint still owes, if any. Empty
  // for a category that asks nothing, which is the common case.
  const [questions, setQuestions] = useState([])
  const [copied, setCopied] = useState(false)
  // A lazy initialiser runs once, outside render's purity rules, and is stable.
  const [sessionId] = useState(
    () => `form-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  )

  // EVIDENCE IS ENTIRELY OPTIONAL AND IS NEVER PART OF REGISTERING THE
  // COMPLAINT. Photos are staged in the browser and uploaded AFTERWARDS,
  // against the complaint that now exists, so a slow connection or a failed
  // photo can never cost a citizen the complaint they came to make.
  const [evidence, setEvidence] = useState([])
  const [uploadState, setUploadState] = useState({ phase: 'idle', attached: 0, failed: 0 })
  // Named `geo` rather than `location`: the form field is called location too.
  const geo = useEvidenceLocation()
  // A manually chosen place location (source: 'manual') — for reporting a
  // problem somewhere other than where the citizen is currently standing.
  const [manualPlace, setManualPlace] = useState(null)
  const [placePickerOpen, setPlacePickerOpen] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [coordsCopied, setCoordsCopied] = useState(false)
  const syncedCoordsRef = useRef('')

  const draftFromAi = Boolean(draft)
  const readyPhotos = evidence.filter((item) => item.status === STAGED_STATUS.READY).length
  const activeLocation = manualPlace ?? (geo.state === LOCATION_STATES.GRANTED ? geo.location : null)
  const coordsText = activeLocation
    ? formatCoords(activeLocation.latitude, activeLocation.longitude)
    : ''
  const mapUrl = activeLocation
    ? googleMapsUrl(activeLocation.latitude, activeLocation.longitude)
    : ''
  const embedMapUrl = activeLocation
    ? osmEmbedUrl(activeLocation.latitude, activeLocation.longitude)
    : ''

  // Once the citizen chooses to share a place (either picked on the map or
  // from their device), include those coordinates in the complaint address so
  // the field team gets them even when no photograph is attached.
  useEffect(() => {
    if (!coordsText || syncedCoordsRef.current === coordsText) return
    const previous = syncedCoordsRef.current
    syncedCoordsRef.current = coordsText
    setForm((current) => {
      let existing = current.location.trim()
      if (previous && previous !== coordsText) {
        existing = existing.replace(` (${previous})`, '').replace(previous, '').trim()
      }
      if (existing.includes(coordsText)) return { ...current, location: existing }
      const next = existing ? `${existing} (${coordsText})` : coordsText
      return { ...current, location: next.slice(0, 200) }
    })
  }, [coordsText])

  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), 2500)
    return () => window.clearTimeout(timer)
  }, [copied])

  function handleChange(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  /** Ask the server's classifier what kind of problem this is. Writes nothing. */
  async function classify(description) {
    const response = await api.sendChatMessage({
      message: description,
      language,
      sessionId,
      history: [],
      draft: null,
    })
    const found = response?.draft?.category
    return isKnownKind(found) ? found : null
  }

  async function handleReview(event) {
    event.preventDefault()
    setError('')
    setNeedsDetail(false)

    const description = form.description.trim()
    if (!description || !form.location.trim()) {
      setError(t('form.err.required'))
      return
    }
    if (description.length < 10) {
      setError(t('form.err.short'))
      return
    }

    // The kind already worked out for exactly this text needs no second trip.
    if (kind && classifiedFor === description) {
      setPhase('review')
      return
    }

    setPhase('checking')
    try {
      const found = await classify(description)
      setKind(found)
      setNeedsChoice(found === null)
      setClassifiedFor(description)
      setPhase('review')
    } catch {
      setPhase('edit')
      setError(t('form.err.classify'))
    }
  }

  function chooseKind(value) {
    setKind(value)
    setNeedsChoice(false)
  }

  function handleRemoveLocation() {
    const added = syncedCoordsRef.current
    syncedCoordsRef.current = ''
    setCoordsCopied(false)
    setManualPlace(null)
    if (added) {
      setForm((current) => ({
        ...current,
        location: current.location
          .replace(` (${added})`, '')
          .replace(added, '')
          .trim(),
      }))
    }
    geo.clear()
  }

  function handlePlaceSelected(place) {
    setManualPlace(place)
    setCoordsCopied(false)
    if (place?.label && !form.location.trim()) {
      setForm((current) => ({ ...current, location: place.label.slice(0, 160) }))
    }
  }

  function addCoordsToAddress() {
    if (!coordsText) return
    setForm((current) => {
      const existing = current.location.trim()
      if (existing.includes(coordsText)) return current
      return {
        ...current,
        location: (existing ? `${existing} (${coordsText})` : coordsText).slice(0, 200),
      }
    })
  }

  async function copyCoords() {
    if (!coordsText) return
    try {
      await navigator.clipboard.writeText(coordsText)
      setCoordsCopied(true)
    } catch {
      setCoordsCopied(false)
    }
  }

  async function handleSubmit() {
    // THE KIND IS NEVER SUPPLIED BY DEFAULT. Without one there is nothing to
    // send, and the button that calls this is not shown.
    if (!kind) return

    // AND NEITHER IS THE OFFICIAL CATEGORY. A main category whose name covers
    // several master rows is not a choice yet, and submitting it would put the
    // complaint back in exactly the state this change exists to fix: stored
    // with no category, and no questions asked.
    if (!categoryId) {
      setError(t('form.category.chooseSub'))
      return
    }
    setError('')
    setNeedsDetail(false)
    setSubmitting(true)

    const description = form.description.trim()
    try {
      const result = await api.createMyGrievance({
        // The title is made from the description, except where the assistant
        // already wrote one for exactly this text.
        title:
          draft?.title && (draft.description ?? '').trim() === description
            ? draft.title
            : deriveTitle(description),
        description,
        location: form.location.trim(),
        // The broad label, still sent and still treated as untrusted text by
        // the server. Kept so nothing that read it before changes.
        category: kind,
        // THE EXACT OFFICIAL ROW THE CITIZEN PICKED, and the reason the
        // policy's questions can be asked at all.
        //
        // A broad name like 'Water Supply' covers three master rows wanting
        // three different answers, so the server's resolver refuses it as
        // ambiguous and the complaint ends up with no category - and a
        // complaint with no category has no required fields, so no questions.
        // An exact id is answerable. The server re-checks it against the
        // official master before trusting it.
        categoryId,
        channel: draftFromAi ? 'AI Assistant' : 'Citizen Portal',
      })

      window.dispatchEvent(new Event('samadhan:notifications-changed'))
      setCreated(result)

      // WHAT THE ACTIVE POLICY STILL WANTS TO KNOW.
      //
      // ASKED AFTER THE COMPLAINT IS REGISTERED, NEVER BEFORE IT. Which
      // questions apply depends on the category, and the category is resolved
      // by the server during intake - so there is nothing to ask until now.
      // More importantly, the brief forbids making a citizen answer first:
      // "Request missing information without losing a report or delaying
      // urgent review." The ticket already exists by this line.
      //
      // A FAILURE HERE CHANGES NOTHING. The complaint is registered either
      // way; the worst case is that no extra questions are shown.
      try {
        const state = await api.getMyGrievanceQuestions(result.id)
        setQuestions(state?.pending ?? [])
      } catch {
        setQuestions([])
      }

      // THE COMPLAINT IS REGISTERED. Everything below is optional extra, and
      // nothing here can undo it.
      const ready = evidence.filter((item) => item.status === STAGED_STATUS.READY)
      if (ready.length > 0) {
        setUploadState({ phase: 'uploading', attached: 0, failed: 0 })
        const outcome = await uploadStagedEvidence({
          grievanceId: result.id,
          items: evidence,
          location: activeLocation,
          onItemUpdate: (key, patch) =>
            setEvidence((current) =>
              current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
            ),
        })
        setUploadState({ phase: 'done', ...outcome })
      }
    } catch (requestError) {
      // THE SERVER REFUSED, AND THE CITIZEN IS TOLD WHY IN THEIR OWN LANGUAGE.
      //
      // The API answers in English because every other refusal in this system
      // does; the code travelling with it is what gets translated. A refusal
      // this build does not recognise falls back to the server's own sentence
      // rather than to silence.
      //
      // NOTHING IS CLEARED. The description, the place and the chosen category
      // all stay exactly as they were, because being refused is the moment a
      // citizen most needs what they wrote. `created` is never set on this
      // path either, so no success message can appear for a refused complaint.
      const key = validityKeyForCode(requestError.code, requestError.reason)
      setError(key ? t(key) : (requestError.message ?? t('form.err.submit')))
      // A REQUEST FOR MORE WORDS IS NOT AN ACCUSATION, and it should not look
      // like one. The same text in red beside a cross reads as "you did
      // something wrong"; the citizen did not, they just have not said enough
      // yet, and the next thing they do should be to keep typing.
      setNeedsDetail(needsMoreDetail(requestError.code))
    } finally {
      setSubmitting(false)
    }
  }

  /** Back to an empty form, for a citizen with a second problem to report. */
  function startAnother() {
    setCreated(null)
    setQuestions([])
    setForm({ description: '', location: '' })
    setKind(null)
    setCategoryId(null)
    setClassifiedFor(null)
    setNeedsChoice(false)
    setPhase('edit')
    setError('')
    setNeedsDetail(false)
    setCopied(false)
    setEvidence([])
    setUploadState({ phase: 'idle', attached: 0, failed: 0 })
    syncedCoordsRef.current = ''
    setCoordsCopied(false)
    setManualPlace(null)
    setPlacePickerOpen(false)
    geo.clear()
  }

  async function copyTicket() {
    try {
      await navigator.clipboard.writeText(created.id)
      setCopied(true)
    } catch {
      // Clipboard refused (insecure context, permissions). The number is still
      // on screen and selectable; nothing is claimed as copied.
      setCopied(false)
    }
  }

  // ---- the success screen: stays until the citizen leaves ------------------
  //
  // IT USED TO REDIRECT AFTER 1.6 SECONDS. That is not long enough to read a
  // ticket number, let alone write it down, and a timed redirect is a barrier
  // for anyone who reads slowly or uses a screen reader. The citizen now
  // decides when to move on.
  if (created) {
    return (
      <div className="page-stack">
        <div className="card submit-success">
          <span className="submit-success-icon" aria-hidden="true">
            <CheckCircle2 size={34} />
          </span>
          <h1>{t('form.success.title')}</h1>
          <p>{t('form.success.body')}</p>

          <div className="ticket-box">
            <span>{t('form.success.ticket')}</span>
            <code className="ticket-code">{created.id}</code>
            {typeof navigator !== 'undefined' && navigator.clipboard && (
              <button type="button" className="btn btn-secondary" onClick={copyTicket}>
                <Copy size={16} aria-hidden="true" /> {copied ? t('common.copied') : t('common.copy')}
              </button>
            )}
          </div>
          <p className="muted-text">{t('form.success.keep')}</p>

          {/* THE QUESTIONS THE ACTIVE POLICY ASKS, if it asks any.
              BELOW THE TICKET NUMBER, DELIBERATELY. The complaint is already
              registered and the reference number is already shown; nothing
              here is a condition of either. A citizen who closes the page now
              keeps their case exactly as it stands. */}
          {questions.length > 0 && (
            <AnswerQuestions
              grievanceId={created.id}
              questions={questions}
              onResolved={(state) => setQuestions(state?.pending ?? [])}
            />
          )}

          {/* WHAT THE SERVER ACTUALLY RECORDED, not what was predicted. */}
          <dl className="success-facts">
            <div>
              <dt>{t('form.success.dept')}</dt>
              <dd>{labelFor('dept', created.department, t)}</dd>
            </div>
            <div>
              <dt>{t('form.success.kind')}</dt>
              <dd>{labelFor('kind', created.category, t)}</dd>
            </div>
            {created.dueAt && (
              <div>
                <dt>{t('form.success.due')}</dt>
                <dd>{dateText(created.dueAt, language)}</dd>
              </div>
            )}
          </dl>
          {created.dueAt && <p className="muted-text">{t('form.success.dueNote')}</p>}

          {uploadState.phase === 'uploading' && (
            <p className="muted-text" role="status" aria-live="polite">
              <Loader2 size={14} className="spin" aria-hidden="true" /> {t('form.success.uploading')}
            </p>
          )}
          {uploadState.phase === 'done' && (
            <p className="muted-text" role="status" aria-live="polite">
              {uploadState.attached > 0 &&
                `${t('form.success.attached', { n: uploadState.attached })} `}
              {uploadState.failed > 0 &&
                `${t('form.success.failed', { n: uploadState.failed })} `}
              {t('form.success.either')}
            </p>
          )}
          <p className="muted-text">{t('form.success.updates')}</p>

          <div className="success-actions">
            <Link to={`/user/complaints/${created.id}`} className="btn btn-primary">
              {t('form.success.view')} <ArrowRight size={16} aria-hidden="true" />
            </Link>
            <button type="button" className="btn btn-secondary" onClick={startAnother}>
              {t('form.success.another')}
            </button>
            <Link to="/user" className="btn btn-secondary">
              {t('form.success.home')}
            </Link>
          </div>
        </div>
      </div>
    )
  }

  // ---- step two: check it ---------------------------------------------------
  if (phase === 'review') {
    return (
      <div className="page-stack">
        <PageHeader title={t('form.review.title')} subtitle={t('form.review.routing')} />

        <section className="card complaint-review">
          <dl className="review-facts">
            <div>
              <dt>{t('form.review.problem')}</dt>
              <dd>{form.description.trim()}</dd>
            </div>
            <div>
              <dt>{t('form.review.place')}</dt>
              <dd>
                {form.location.trim()}
                {activeLocation && coordsText && (
                  <div className="evidence-location-actions" style={{ marginTop: '6px' }}>
                    <span className="evidence-location-value">
                      <MapPin size={14} aria-hidden="true" /> {coordsText}
                    </span>
                    <a
                      href={mapUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary"
                    >
                      <ExternalLink size={14} aria-hidden="true" /> {t('form.pin.openMap')}
                    </a>
                  </div>
                )}
              </dd>
            </div>
            <div>
              <dt>{t('form.review.photos')}</dt>
              <dd>
                {readyPhotos > 0
                  ? t('form.review.photosCount', { n: readyPhotos })
                  : t('form.review.noPhotos')}
              </dd>
            </div>
            {kind && (
              <div>
                <dt>{t('form.review.kind')}</dt>
                <dd>{labelFor('kind', kind, t)}</dd>
              </div>
            )}
          </dl>

          {/*
            THE OFFICIAL CATEGORY, IN AT MOST TWO STEPS.

            The broad kind above is what the classifier worked out from the
            words; this is the exact master row the complaint is filed under,
            and it is what lets the active policy ask its questions. The second
            step appears ONLY when the chosen name covers more than one
            official row - seventeen of the sixty do - so an unambiguous choice
            is never turned into a pointless extra question.

            The list comes from the server, never from a list in this app.
          */}
          <section className="form-section" aria-label={t('form.category.mainLabel')}>
            <CategoryPicker
              categoryId={categoryId}
              onChange={setCategoryId}
              disabled={submitting}
            />
          </section>

          {/* THE SERVER COULD NOT TELL, so the citizen is asked - in words, with
              no choice made for them. Only the kinds the server accepts are
              offered, and "go back and add words" is always the other way out. */}
          {needsChoice && (
            <div className="clarify-block" role="group" aria-label={t('form.clarify.title')}>
              <h2>{t('form.clarify.title')}</h2>
              <p>{t('form.clarify.body')}</p>
              <div className="clarify-options">
                {KIND_VALUES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className="btn btn-secondary clarify-option"
                    onClick={() => chooseKind(value)}
                  >
                    {labelFor('kind', value, t)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error &&
            (needsDetail ? (
              /* NOT AN ERROR. The complaint was not refused; it is not
                 finished. Everything the citizen wrote is still in the form
                 above, and the heading says what to do next. */
              <div className="form-clarify" role="status">
                <TriangleAlert size={16} aria-hidden="true" />
                <span>
                  <strong>{t('form.clarify.heading')}</strong>
                  <br />
                  {error}
                </span>
              </div>
            ) : (
              <div className="form-error" role="alert">
                <TriangleAlert size={16} aria-hidden="true" /> {error}
              </div>
            ))}

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setPhase('edit')}
              disabled={submitting}
            >
              <ArrowLeft size={16} aria-hidden="true" /> {t('form.edit')}
            </button>
            {kind && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleSubmit}
                disabled={submitting}
              >
                <Send size={16} aria-hidden="true" />{' '}
                {submitting ? t('form.registering') : t('form.submit')}
              </button>
            )}
          </div>
        </section>
      </div>
    )
  }

  // ---- step one: say it -----------------------------------------------------
  return (
    <div className="page-stack">
      <div>
        <Link to="/user/complaints" className="back-link">
          <ArrowLeft size={16} aria-hidden="true" /> {t('form.back')}
        </Link>
        <PageHeader title={t('form.title')} subtitle={t('form.subtitle')} />
      </div>

      {draftFromAi && (
        <div className="info-callout info-callout--violet">
          <Bot size={18} aria-hidden="true" />
          <p>
            <strong>{t('form.fromAi.title')}</strong> {t('form.fromAi.body')}
          </p>
        </div>
      )}

      <form className="card complaint-form" onSubmit={handleReview}>
        <div className="card-body">
          <div className="form-field">
            <div className="form-label-row">
              <label htmlFor="complaint-description">
                {t('form.describe.label')} <span className="required" aria-hidden="true">*</span>
              </label>
              <button
                type="button"
                className="btn btn-secondary voice-trigger-btn"
                onClick={() => setVoiceOpen(true)}
                disabled={phase === 'checking'}
              >
                <Mic size={15} aria-hidden="true" /> {t('voice.open')}
              </button>
            </div>
            <textarea
              id="complaint-description"
              name="description"
              value={form.description}
              onChange={handleChange}
              rows={6}
              maxLength={4000}
              aria-required="true"
              aria-describedby="complaint-description-hint"
              placeholder={t('form.describe.placeholder')}
            />
            <span className="form-hint" id="complaint-description-hint">
              {t('form.describe.hint')}
            </span>
          </div>

          <div className="form-field">
            <div className="form-label-row">
              <label htmlFor="complaint-location">
                {t('form.location.label')} <span className="required" aria-hidden="true">*</span>
              </label>
              <button
                type="button"
                className="btn btn-secondary voice-trigger-btn"
                onClick={() => setPlacePickerOpen(true)}
                disabled={phase === 'checking'}
              >
                <Search size={15} aria-hidden="true" />{' '}
                {activeLocation ? t('place.changeBtn') : t('place.openBtn')}
              </button>
            </div>
            <input
              id="complaint-location"
              name="location"
              value={form.location}
              onChange={handleChange}
              aria-required="true"
              placeholder={t('form.location.placeholder')}
              autoComplete="street-address"
            />
          </div>

          {/*
            OPTIONAL LOCATION. The address field above stays exactly as it
            was and is still the only required way of saying where the
            problem is. Nothing below is read until a button is pressed, and
            a refusal is a complete answer that the form carries on from.
          */}
          <section className="evidence-location-block" aria-label={t('form.pin.title')}>
            <p className="form-section-title form-section-gap">{t('form.pin.title')}</p>
            <p className="evidence-hint">{t('form.pin.hint')}</p>

            <div className="evidence-location-actions">
              {!activeLocation && (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setPlacePickerOpen(true)}
                    disabled={phase === 'checking'}
                  >
                    <Search size={16} aria-hidden="true" /> {t('place.openBtn')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={geo.request}
                    disabled={
                      phase === 'checking' ||
                      geo.state === LOCATION_STATES.REQUESTING ||
                      geo.state === LOCATION_STATES.UNAVAILABLE
                    }
                  >
                    <MapPin size={16} aria-hidden="true" />{' '}
                    {geo.state === LOCATION_STATES.REQUESTING
                      ? t('form.pin.asking')
                      : geo.canRetry
                        ? t('form.pin.retry')
                        : t('form.pin.use')}
                  </button>
                </>
              )}

              {activeLocation && (
                <>
                  <span className="evidence-location-value">
                    <MapPin size={14} aria-hidden="true" /> {coordsText}
                    {activeLocation.source === 'device' && activeLocation.accuracyM !== null &&
                      ` · ${t('form.pin.accurate', { m: Math.round(activeLocation.accuracyM) })}`}
                    {activeLocation.source === 'manual' && ` · ${t('place.sourceManual')}`}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setPlacePickerOpen(true)}
                  >
                    <Search size={15} aria-hidden="true" /> {t('place.changeBtn')}
                  </button>
                  <a
                    href={mapUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-secondary"
                  >
                    <ExternalLink size={15} aria-hidden="true" /> {t('form.pin.openMap')}
                  </a>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={addCoordsToAddress}
                  >
                    <MapPin size={15} aria-hidden="true" /> {t('form.pin.addToAddress')}
                  </button>
                  {typeof navigator !== 'undefined' && navigator.clipboard && (
                    <button type="button" className="btn btn-secondary" onClick={copyCoords}>
                      <Copy size={15} aria-hidden="true" />{' '}
                      {coordsCopied ? t('common.copied') : t('form.pin.copy')}
                    </button>
                  )}
                  <button type="button" className="btn btn-secondary" onClick={handleRemoveLocation}>
                    {t('form.pin.remove')}
                  </button>
                </>
              )}
            </div>

            {activeLocation && embedMapUrl && (
              <div className="place-preview-map">
                <iframe
                  title={t('place.mapTitle')}
                  src={embedMapUrl}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              </div>
            )}

            {geo.messageKey && !manualPlace && (
              <p className="evidence-hint evidence-hint-muted" role="status" aria-live="polite">
                {t(geo.messageKey)}
              </p>
            )}

            {activeLocation && (
              <p className="evidence-hint evidence-hint-muted">{t('form.pin.attachedNote')}</p>
            )}
          </section>

          <EvidencePicker
            items={evidence}
            onItemsChange={setEvidence}
            maxBytes={MAX_EVIDENCE_BYTES}
            maxFiles={MAX_EVIDENCE_FILES}
            disabled={phase === 'checking'}
            busy={uploadState.phase === 'uploading'}
          />

          {error && (
            <div className="form-error" role="alert">
              <TriangleAlert size={16} aria-hidden="true" /> {error}
            </div>
          )}

          <div className="form-actions">
            <Link to="/user" className="btn btn-secondary">
              {t('common.cancel')}
            </Link>
            <button type="submit" className="btn btn-primary" disabled={phase === 'checking'}>
              {phase === 'checking' ? (
                <>
                  <Loader2 size={16} className="spin" aria-hidden="true" /> {t('form.checking')}
                </>
              ) : (
                <>
                  <ArrowRight size={16} aria-hidden="true" /> {t('form.review')}
                </>
              )}
            </button>
          </div>
        </div>
      </form>

      <VoiceComplaintModal
        open={voiceOpen}
        onClose={() => setVoiceOpen(false)}
        actionLabelKey="voice.useInForm"
        onUseTranscript={(transcript) =>
          setForm((current) => ({
            ...current,
            description: appendTranscript(current.description, transcript),
          }))
        }
      />

      <PlaceLocationPicker
        open={placePickerOpen}
        initialQuery={form.location.trim()}
        initialLocation={activeLocation}
        onSelect={handlePlaceSelected}
        onClose={() => setPlacePickerOpen(false)}
      />
    </div>
  )
}
