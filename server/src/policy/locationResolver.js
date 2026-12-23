// ---------------------------------------------------------------------------
// Free-text location -> an official taluka, or nothing.
//
// THE GAP THIS CLOSES. The Mock Grievance History records where a complaint
// came from as `broad_location_taluka` - a single official place name. A live
// complaint carries whatever the citizen typed into a location box: "MG Road,
// Ward 7", "near the clinic, Bhokar", "Sector 7". Recurrence asks "how often
// has this kind of complaint come from this place", and that question cannot
// be answered until those two vocabularies meet.
//
// IT MATCHES, IT DOES NOT GUESS.
//
// The only thing this module will do is find an OFFICIAL NAME, drawn from the
// dataset itself, appearing as a whole word inside the citizen's text. It has
// no fuzzy matching, no edit distance, no nearest neighbour and no abbreviation
// table. "Nanded" in the text resolves to Nanded; "Nandd" resolves to nothing.
//
// That is deliberate and it is the same stance policy/categoryResolver.js
// takes with untrusted text: a near-match is not a match, and the cost of
// being wrong here is a complaint counted against a place it never came from -
// which would then be reported to a supervisor as a local pattern.
//
// AMBIGUITY RESOLVES TO NOTHING. If two different official names both appear,
// the text does not identify one place and the honest answer is null. Null
// flows into data/riskStats.js as "the question was not asked", which
// policy/riskModel.js reports as INSUFFICIENT_DATA rather than as "no
// repeats" - a distinction the whole risk layer is built around.
//
// LONGEST NAME WINS, when one official name contains another. If a dataset
// held both "Nanded" and "Nanded Waghala", text naming the second must not be
// counted as the first.
//
// PURE. No database, no clock, no environment. The official names are passed
// in; data/riskStats.js reads them.
// ---------------------------------------------------------------------------

/**
 * The shortest official name worth matching.
 *
 * A one or two character "name" would appear inside ordinary words constantly
 * and turn every complaint into a false local pattern.
 */
export const MIN_NAME_LENGTH = 3

/** Guard on how much text is scanned, so a long paste cannot dominate a request. */
export const MAX_TEXT_LENGTH = 500

/**
 * ASCII-only case folding, matching the rule SQLite's LOWER() applies.
 *
 * data/riskStats.js lower-cases the stored name in SQL. If this used
 * toLowerCase(), which folds non-ASCII too, a Devanagari or accented name
 * would be folded here and not there, and the key built from the text would
 * never bind to the key built from the column.
 */
function asciiLowerCase(value) {
  let out = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : char
  }
  return out
}

/** Anything that is not a letter or a digit separates words. */
function isBoundary(char) {
  if (char === undefined) return true
  return !/[a-z0-9]/i.test(char)
}

/**
 * Does `name` appear in `text` as a whole word?
 *
 * Checked by index rather than by a built regular expression, because an
 * official name is data and building a pattern from data is how a dataset
 * entry becomes a regular-expression injection. The same reasoning
 * data/kbRetrieval.js applies when it refuses to interpolate a query.
 */
function containsWord(text, name) {
  let from = 0
  for (;;) {
    const at = text.indexOf(name, from)
    if (at === -1) return false
    const before = at === 0 ? undefined : text[at - 1]
    const after = text[at + name.length]
    if (isBoundary(before) && isBoundary(after)) return true
    from = at + 1
  }
}

/**
 * Resolve a citizen's free-text location to one official taluka.
 *
 * @param {string} text            untrusted citizen text
 * @param {Array<string>} officialNames  taluka names from the official dataset
 * @returns {{taluka: string|null, matchedOn: string, candidates: string[]}}
 *          `taluka` is the OFFICIAL spelling, never the citizen's.
 */
export function resolveTaluka(text, officialNames = []) {
  const none = (matchedOn, candidates = []) =>
    Object.freeze({ taluka: null, matchedOn, candidates: Object.freeze(candidates) })

  if (typeof text !== 'string' || text.trim() === '') return none('NO_TEXT')
  if (!Array.isArray(officialNames) || officialNames.length === 0) return none('NO_OFFICIAL_NAMES')

  const haystack = asciiLowerCase(text.slice(0, MAX_TEXT_LENGTH))

  // Longest first, so a containing name is tested before the name it contains.
  const usable = officialNames
    .filter((name) => typeof name === 'string' && name.trim().length >= MIN_NAME_LENGTH)
    .map((name) => ({ official: name.trim(), key: asciiLowerCase(name.trim()) }))
    .sort((a, b) => b.key.length - a.key.length)

  if (usable.length === 0) return none('NO_OFFICIAL_NAMES')

  const found = []
  for (const candidate of usable) {
    if (!containsWord(haystack, candidate.key)) continue
    // A shorter name wholly inside an already-matched longer one is the same
    // place named less precisely, not a second place.
    if (found.some((hit) => hit.key.includes(candidate.key))) continue
    found.push(candidate)
  }

  if (found.length === 0) return none('NO_MATCH')
  if (found.length > 1) {
    // Two distinct places named. The text does not identify one, and picking
    // the first would be a coin toss recorded as a fact.
    return none('AMBIGUOUS', found.map((hit) => hit.official).sort())
  }

  return Object.freeze({
    taluka: found[0].official,
    matchedOn: 'OFFICIAL_NAME',
    candidates: Object.freeze([found[0].official]),
  })
}
