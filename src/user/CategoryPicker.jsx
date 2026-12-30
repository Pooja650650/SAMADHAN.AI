import { useEffect, useState } from 'react'
import { Loader2, TriangleAlert } from 'lucide-react'
import { api } from '../api/client'
import { useLang } from '../i18n/useLang'
import {
  findGroup,
  groupCategories,
  needsSubcategory,
  optionLabel,
  resolvedCategoryId,
} from './categoryPickerLogic.js'

// ---------------------------------------------------------------------------
// CHOOSING THE OFFICIAL CATEGORY, IN AT MOST TWO STEPS.
//
// STEP 1 is always asked: which kind of problem is this?
// STEP 2 is asked ONLY when the chosen name covers more than one official row.
//
// WHY THE SECOND STEP IS CONDITIONAL. Seventeen of the sixty master names are
// shared - 'Water Supply' covers three rows wanting three different sets
// of answers - and those genuinely need a second question. 'Drainage and
// Flooding / Blocked drainage' does not, and asking anyway would be a
// dropdown with one entry.
//
// THE LIST IS NEVER HARDCODED. It is GET /api/categories, which the server
// projects from the official master, so activating a new policy version
// changes this form without anybody editing it.
//
// NO IDENTIFIER IS SHOWN. The citizen reads 'Water Supply' and 'Pipeline
// leakage'; 'C003' travels in the request and appears nowhere on screen.
//
// FAILURE IS STATED, NOT HIDDEN. If the master cannot be loaded the citizen is
// told so plainly - an empty dropdown with no explanation would read as "there
// are no categories", which is a different and untrue statement.
// ---------------------------------------------------------------------------

export default function CategoryPicker({ categoryId, onChange, disabled = false }) {
  const { t } = useLang()
  const [state, setState] = useState('loading')
  const [groups, setGroups] = useState([])
  const [category, setCategory] = useState('')

  useEffect(() => {
    let cancelled = false
    api
      .listCategories()
      .then((envelope) => {
        if (cancelled) return
        const next = groupCategories(envelope?.data ?? [])
        setGroups(next)
        // `ready: false` means the official dataset has not been loaded on this
        // server. That is not the same as "no categories exist", and the
        // citizen is told which it is.
        setState(next.length === 0 || envelope?.ready === false ? 'unavailable' : 'ready')
      })
      .catch(() => {
        if (!cancelled) setState('unavailable')
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Re-derive the main category when a selection arrives from outside - a
  // restored draft, or the parent clearing the form for a second complaint.
  useEffect(() => {
    if (!categoryId) {
      setCategory('')
      return
    }
    for (const group of groups) {
      if (group.options.some((option) => option.categoryId === categoryId)) {
        setCategory(group.category)
        return
      }
    }
  }, [categoryId, groups])

  function chooseMain(nextCategory) {
    setCategory(nextCategory)
    const group = findGroup(groups, nextCategory)
    // ONE ROW: settled, no second question. SEVERAL: cleared, and the second
    // question appears. It is never guessed from the first row.
    onChange?.(resolvedCategoryId(group))
  }

  if (state === 'loading') {
    return (
      <p className="muted-text" role="status">
        <Loader2 size={14} className="spin" aria-hidden="true" /> {t('form.category.loading')}
      </p>
    )
  }

  if (state === 'unavailable') {
    return (
      <p className="form-error" role="alert">
        <TriangleAlert size={14} aria-hidden="true" /> {t('form.category.unavailable')}
      </p>
    )
  }

  const group = findGroup(groups, category)
  const askSub = needsSubcategory(group)

  return (
    <div className="category-picker">
      <label className="field-label" htmlFor="complaint-category">
        {t('form.category.mainLabel')}
      </label>
      <select
        id="complaint-category"
        className="field-input"
        value={category}
        onChange={(event) => chooseMain(event.target.value)}
        disabled={disabled}
      >
        <option value="">{t('form.category.mainPlaceholder')}</option>
        {groups.map((item) => (
          <option key={item.category} value={item.category}>
            {item.category}
          </option>
        ))}
      </select>

      {askSub && (
        <>
          <label className="field-label" htmlFor="complaint-subcategory">
            {t('form.category.subLabel')}
          </label>
          <select
            id="complaint-subcategory"
            className="field-input"
            value={categoryId ?? ''}
            onChange={(event) => onChange?.(event.target.value || null)}
            disabled={disabled}
          >
            <option value="">{t('form.category.subPlaceholder')}</option>
            {group.options.map((option) => (
              <option key={option.categoryId} value={option.categoryId}>
                {option.subcategory || optionLabel(option)}
              </option>
            ))}
          </select>
          <p className="field-hint">{t('form.category.subHint')}</p>
        </>
      )}
    </div>
  )
}
