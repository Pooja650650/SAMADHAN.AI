import { useState } from 'react'
import { AlertCircle, CheckCircle2, HelpCircle } from 'lucide-react'
import { api } from '../api/client'
import { useLang } from '../i18n/useLang'
import './answerQuestions.css'
import {
  buildAnswersPayload,
  coerceAnswer,
  errorsByField,
  isPayloadEmpty,
  renderHints,
  retainDraft,
} from './answerFields.js'

// ---------------------------------------------------------------------------
// THE QUESTIONS THE ACTIVE POLICY ASKS, DRAWN FROM THE API ALONE.
//
// "Adding a required question to the complaint form is a schema change...
//  'Live' means both take effect while the app is running, without a code
//  change or restart." - extension 01.
//
// That sentence is the design constraint for this file: THERE IS NO QUESTION
// IN THIS SOURCE. No field id, no prompt, no range, no choice list. Everything
// drawn here arrives from GET /api/my/grievances/:id/questions, so activating
// V3 or V4 changes what a citizen sees without anyone touching the frontend.
// A test asserts that this file hardcodes nothing.
//
// ONLY WHAT IS STILL OWED IS SHOWN. The server already decides that - it
// returns the required questions that are unanswered or whose answer no longer
// fits, and nothing else. This component renders exactly that list, so "never
// ask again for something already answered" is inherited rather than
// re-derived.
//
// THE SERVER IS THE ONLY JUDGE. Inputs carry min/max/choices because the API
// said so, which is display, not decision. When an answer is refused, the
// sentence shown is the server's own.
//
// THE DRAFT SURVIVES EVERYTHING. Typing is kept across a submit, across a
// refused answer, and across a policy change that reshapes the list - see
// retainDraft in answerFields.js. A citizen never retypes what they already
// told us.
// ---------------------------------------------------------------------------

export default function AnswerQuestions({ grievanceId, questions, onResolved, compact = false }) {
  const { t } = useLang()
  const [pending, setPending] = useState(questions ?? [])
  const [draft, setDraft] = useState({})
  const [serverErrors, setServerErrors] = useState({})
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedOnce, setSavedOnce] = useState(false)

  // Nothing outstanding. After a successful round this is the "all done"
  // acknowledgement; before one it means the complaint never owed anything.
  if (pending.length === 0) {
    if (!savedOnce) return null
    return (
      <div className={`answer-block${compact ? ' answer-block-compact' : ''}`}>
        <p className="answer-done">
          <CheckCircle2 size={18} aria-hidden="true" /> {t('answers.allDone')}
        </p>
      </div>
    )
  }

  function setValue(fieldId, value) {
    setDraft((current) => ({ ...current, [fieldId]: value }))
    // The server's complaint about this field is stale the moment it is edited.
    setServerErrors((current) => {
      if (!(fieldId in current)) return current
      const next = { ...current }
      delete next[fieldId]
      return next
    })
  }

  async function submit() {
    setFormError('')
    const payload = buildAnswersPayload(pending, draft)

    if (isPayloadEmpty(payload)) {
      setFormError(t('answers.err.empty'))
      return
    }

    setSaving(true)
    try {
      const result = await api.answerMyGrievance(grievanceId, payload)
      const next = result?.pending ?? []

      // KEEP WHAT IS STILL BEING ASKED ABOUT. A refused answer stays in its
      // box with the server's explanation beside it, ready to be corrected.
      setDraft((current) => retainDraft(current, next))
      setServerErrors(errorsByField(next))
      setPending(next)
      setSavedOnce(true)
      onResolved?.(result)
    } catch (requestError) {
      // THE DRAFT IS NOT TOUCHED. A dropped connection or a server fault must
      // never cost a citizen what they typed.
      setFormError(requestError?.message ?? t('answers.err.save'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={`answer-block${compact ? ' answer-block-compact' : ''}`}>
      <h2 className="answer-heading">
        <HelpCircle size={18} aria-hidden="true" /> {t('answers.title')}
      </h2>
      <p className="muted-text">{t('answers.intro')}</p>

      <div className="answer-fields">
        {pending.map((question) => (
          <AnswerField
            key={question.fieldId}
            question={question}
            value={draft[question.fieldId]}
            error={serverErrors[question.fieldId]}
            onChange={(value) => setValue(question.fieldId, value)}
            t={t}
          />
        ))}
      </div>

      {formError && (
        <p className="answer-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" /> {formError}
        </p>
      )}

      <button type="button" className="btn btn-primary" onClick={submit} disabled={saving}>
        {saving ? t('answers.saving') : t('answers.save')}
      </button>
    </div>
  )
}

/**
 * One question, drawn according to the type the API reported.
 *
 * The prompt is the API's. The label falls back to the field id only when a
 * version supplied no prompt at all - showing the raw id is ugly but honest,
 * and is far better than hiding a question the policy requires.
 */
function AnswerField({ question, value, error, onChange, t }) {
  const hints = renderHints(question.type, question.constraint)
  const inputId = `answer-${question.fieldId}`
  const errorId = `${inputId}-error`
  const label = question.prompt || question.fieldId

  // WHY THIS IS BEING ASKED, in the citizen's words rather than ours. "You have
  // not answered this" and "what you told us no longer fits the rules" are
  // different situations and a person deserves to know which one they are in.
  const reason =
    question.why === 'INVALID' ? error || t('answers.why.invalid') : t('answers.why.missing')

  return (
    <div className={`answer-field${error ? ' answer-field-error' : ''}`}>
      <label htmlFor={inputId}>{label}</label>

      {question.type === 'boolean' ? (
        <select
          id={inputId}
          value={value === undefined ? '' : String(value)}
          onChange={(event) => onChange(coerceAnswer('boolean', event.target.value))}
          aria-describedby={error ? errorId : undefined}
        >
          <option value="">{t('answers.choose')}</option>
          <option value="true">{t('answers.yes')}</option>
          <option value="false">{t('answers.no')}</option>
        </select>
      ) : question.type === 'enum' ? (
        <select
          id={inputId}
          value={value ?? ''}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby={error ? errorId : undefined}
        >
          <option value="">{t('answers.choose')}</option>
          {hints.choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : question.type === 'integer' ? (
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          step="1"
          // DISPLAYED BECAUSE THE API SAID SO. Null hints simply omit the
          // attribute rather than inventing a bound.
          min={hints.min ?? undefined}
          max={hints.max ?? undefined}
          value={value ?? ''}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby={error ? errorId : undefined}
        />
      ) : (
        <input
          id={inputId}
          type="text"
          value={value ?? ''}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby={error ? errorId : undefined}
        />
      )}

      <p className={error ? 'answer-field-reason answer-field-reason-error' : 'answer-field-reason'}>
        {error ? <AlertCircle size={14} aria-hidden="true" /> : null} {reason}
      </p>
    </div>
  )
}
