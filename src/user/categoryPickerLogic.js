// ---------------------------------------------------------------------------
// THE OFFICIAL CATEGORY LIST, SHAPED FOR A TWO-STEP CHOICE.
//
// PURE. No React, no network, so every rule below can be tested under plain
// Node - which is how the shared-name handling is proved rather than
// asserted.
//
// WHY THIS EXISTS AT ALL. The complaint form used to send one of five
// hardcoded labels: 'Infrastructure', 'Water Supply', 'Sanitation',
// 'Electricity', 'Public Safety'. The official master carries SIXTY rows, and
// SEVENTEEN category names appear on more than one of them - 'Water Supply'
// alone covers C003 (Pipeline leakage), C004 (Irregular water supply) and
// C005 (Water quality concern), each demanding DIFFERENT answers from the
// citizen. A bare name cannot pick between them, so categoryResolver.js
// refused it as AMBIGUOUS, the complaint was stored with no category, and the
// policy had nothing to ask about.
//
// So the citizen is asked the second question the data actually requires -
// and ONLY when the data requires it.
//
// NOTHING HERE IS HARDCODED. Every name, every subcategory and every id comes
// from GET /api/categories, which the server projects from the master. A
// second list in this file would drift from the first the day the policy
// changed.
// ---------------------------------------------------------------------------

/**
 * Group the master rows into main categories, each carrying its own rows.
 *
 * SORTED BY NAME, and the rows inside each group by subcategory, so the list a
 * citizen reads is stable between loads. A dropdown whose order changes under
 * the cursor is its own kind of bug.
 *
 * ROWS WITH NO USABLE ID OR NAME ARE DROPPED. A half-written master row must
 * not become a blank option that submits nothing.
 */
export function groupCategories(rows) {
  const source = Array.isArray(rows) ? rows : []
  const byName = new Map()

  for (const row of source) {
    if (!row || typeof row !== 'object') continue
    const categoryId = typeof row.categoryId === 'string' ? row.categoryId.trim() : ''
    const category = typeof row.category === 'string' ? row.category.trim() : ''
    if (categoryId === '' || category === '') continue

    const subcategory = typeof row.subcategory === 'string' ? row.subcategory.trim() : ''
    if (!byName.has(category)) byName.set(category, [])
    byName.get(category).push({
      categoryId,
      category,
      subcategory,
      department: typeof row.department === 'string' ? row.department : null,
      sensitive: row.sensitive === true,
    })
  }

  return [...byName.entries()]
    .map(([category, options]) => ({
      category,
      options: options.sort((a, b) => a.subcategory.localeCompare(b.subcategory)),
    }))
    .sort((a, b) => a.category.localeCompare(b.category))
}

/**
 * Does this main category force a second question?
 *
 * EXACTLY WHEN THE DATA IS AMBIGUOUS, and not otherwise. One row means the
 * choice is already made; asking anyway would be a question with one answer,
 * which wastes a citizen's time and teaches them to click without reading.
 */
export function needsSubcategory(group) {
  return Array.isArray(group?.options) && group.options.length > 1
}

/**
 * The category id a main-category choice settles on, or null.
 *
 * NULL IS THE ANSWER FOR AN AMBIGUOUS NAME, deliberately. The caller must then
 * ask the second question. Returning the first row would be exactly the
 * "silently choose the first of several rows" behaviour this change exists to
 * remove - and it would hand the citizen a different set of questions from the
 * one their problem needs, with no sign anything had been chosen for them.
 */
export function resolvedCategoryId(group) {
  if (!Array.isArray(group?.options) || group.options.length !== 1) return null
  return group.options[0].categoryId
}

/** The group a main-category name belongs to, or null. */
export function findGroup(groups, category) {
  if (!Array.isArray(groups) || typeof category !== 'string' || category === '') return null
  return groups.find((group) => group.category === category) ?? null
}

/** One row by id, across every group. */
export function findOption(groups, categoryId) {
  if (!Array.isArray(groups) || typeof categoryId !== 'string' || categoryId === '') return null
  for (const group of groups) {
    const hit = group.options.find((option) => option.categoryId === categoryId)
    if (hit) return hit
  }
  return null
}

/**
 * Is this selection complete enough to submit?
 *
 * ONE RULE: a category id, and one that really exists in the loaded master.
 * A main category with no subcategory chosen is NOT complete, however
 * reasonable it looks on screen.
 */
export function isSelectionComplete(groups, categoryId) {
  return findOption(groups, categoryId) !== null
}

/**
 * What a citizen should be told about an incomplete selection.
 *
 * Returns a translation KEY, never a sentence, so the wording stays in the
 * dictionaries with everything else and Marathi is not an afterthought.
 */
export function selectionProblemKey(groups, category, categoryId) {
  if (!Array.isArray(groups) || groups.length === 0) return 'form.category.unavailable'
  if (typeof category !== 'string' || category === '') return 'form.category.chooseMain'
  const group = findGroup(groups, category)
  if (group === null) return 'form.category.chooseMain'
  if (!isSelectionComplete(groups, categoryId)) return 'form.category.chooseSub'
  return null
}

/**
 * The human label for a chosen row.
 *
 * NEVER THE IDENTIFIER. 'C003' means nothing to the person reporting a leak,
 * and putting it on screen would be the "confusing technical ID" the brief
 * rules out. The id travels in the request; the words travel to the citizen.
 */
export function optionLabel(option) {
  if (!option) return ''
  if (!option.subcategory) return option.category
  return `${option.category} - ${option.subcategory}`
}
