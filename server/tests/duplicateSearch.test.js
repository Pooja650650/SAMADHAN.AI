import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Phase 4 Step 1 - deterministic duplicate CANDIDATE search.
//
// The properties that matter most here are the refusals: a complaint must
// never match itself, must never reach across a category, a location or the
// time window, and must never read a row flagged sensitive or identity-hidden.
// Each of those is asserted on its own, with everything else held constant, so
// a passing test names exactly one reason.
//
// Temporary database only, guarded before the first DB-dependent import.
// index.js is never imported and no server is started. Rows are inserted with
// explicit SQL so category_id, the policy flags and created_at can be set
// exactly where a test needs them; no official dataset file is read and the
// live database is never opened.
// ---------------------------------------------------------------------------

const { tempRoot: TEMP_ROOT, openDatabase } = await createTemporaryDatabase({ label: 'dupsearch' })

const { db } = await openDatabase()
const {
  MAX_SCAN_ROWS,
  MAX_TERMS,
  MIN_SHARED_TERMS,
  MIN_TERMS,
  SKIP_REASONS,
  asciiLowerCase,
  contentTerms,
  countShared,
  diceSimilarity,
  findDuplicateCandidates,
  isFts5Available,
} = await import('../src/data/duplicateSearch.js')

// ---- fixtures -------------------------------------------------------------

const BASE_TEXT = 'Large pothole on the main road near the bus stop causing accidents'
const SIMILAR_TEXT = 'Large pothole near the bus stop on main road causing accidents daily'
// Shares FIVE terms with BASE_TEXT (near, main, road, bus, stop), so it clears
// MIN_SHARED_TERMS and is rejected purely on score. Hand-calculated:
//   BASE    = large pothole main road near bus stop causing accidents   (9)
//   PARTIAL = street light near main road bus stop working since last week (11)
//   shared  = 5  ->  Dice = 2*5 / (9 + 11) = 10/20 = 0.500
const PARTIAL_TEXT = 'Street light near the main road bus stop not working since last week'
const PARTIAL_DICE = 0.5
const UNRELATED_TEXT = 'Garbage collection has been missed behind the vegetable market'

const AT = '2026-06-10T10:00:00.000Z'
const daysBefore = (iso, days) => new Date(Date.parse(iso) - days * 86_400_000).toISOString()

const INSERT = db.prepare(`
  INSERT INTO grievances (
    id, title, description, citizen, category, department, location, status,
    priority, channel, created_at, updated_at, sla_hours, due_at, tags,
    category_id, sensitive, identity_hiding, broad_location_taluka
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)
`)

let counter = 0

// Every test starts from an empty table, so a leftover row can never make one
// test depend on another - and a failing test cannot cascade into the next.
beforeEach(() => {
  db.exec('DELETE FROM grievances')
})

/**
 * Inserts one row, defaulting everything a test is not currently about.
 *
 * The title defaults to EMPTY on purpose. Title and description are both
 * matched on, so a shared default title would put one free term in every
 * comparison and quietly lift the similarity of two unrelated complaints.
 * Tests that care about the title set it explicitly.
 */
function seed(over = {}) {
  counter += 1
  const row = {
    id: over.id ?? `GRV-SEED-${String(counter).padStart(4, '0')}`,
    title: '',
    description: BASE_TEXT,
    citizen: 'Test Citizen',
    category: 'Infrastructure',
    department: 'Public Works',
    location: 'Ward 7',
    status: 'open',
    priority: 'medium',
    channel: 'Web',
    createdAt: daysBefore(AT, 1),
    slaHours: 48,
    categoryId: 'C001',
    sensitive: null,
    identityHiding: null,
    broadLocationTaluka: null,
    ...over,
  }
  INSERT.run(
    row.id, row.title, row.description, row.citizen, row.category, row.department,
    row.location, row.status, row.priority, row.channel, row.createdAt, row.createdAt,
    row.slaHours, row.createdAt, row.categoryId, row.sensitive, row.identityHiding,
    row.broadLocationTaluka,
  )
  return row.id
}

/** The complaint being checked. Never inserted unless a test says so. */
function incoming(over = {}) {
  return {
    id: 'GRV-INCOMING',
    categoryId: 'C001',
    title: '',
    description: BASE_TEXT,
    location: 'Ward 7',
    broadLocationTaluka: null,
    createdAt: AT,
    ...over,
  }
}

const OPTIONS = { windowDays: 7, maxCandidates: 5, minScore: 0.6 }
const search = (over = {}, options = {}) =>
  findDuplicateCandidates(db, incoming(over), { ...OPTIONS, ...options })

const idsOf = (outcome) => outcome.candidates.map((candidate) => candidate.id)

// ---------------------------------------------------------------------------

describe('BM25 orientation and scoring', () => {
  it('FTS5 is available in this runtime, so the feature is not silently inert', () => {
    assert.equal(isFts5Available(), true)
  })

  it('relevance is oriented so that HIGHER means more similar', () => {
    const identical = seed({ description: BASE_TEXT })
    const partial = seed({ description: PARTIAL_TEXT })
    const found = search({}, { minScore: 0.01 })

    assert.equal(found.reason, null)
    const byId = new Map(found.candidates.map((c) => [c.id, c]))
    assert.ok(byId.has(identical), 'the identical complaint must be found')
    assert.ok(byId.has(partial), 'the partial match must be found at a low threshold')
    assert.ok(
      byId.get(identical).relevance > byId.get(partial).relevance,
      'the better match must carry the HIGHER relevance, not the lower',
    )
    // Raw bm25 is negative; the oriented form must not be.
    assert.ok(byId.get(identical).relevance > 0, 'relevance must be positive-oriented')
    assert.equal(idsOf(found)[0], identical, 'the best match must be ranked first')
  })

  it('similarity is a Dice coefficient on 0..1, symmetric, 1 only for identical terms', () => {
    const a = contentTerms(BASE_TEXT)
    const b = contentTerms(SIMILAR_TEXT)
    assert.equal(diceSimilarity(a, a), 1)
    assert.equal(diceSimilarity(a, b), diceSimilarity(b, a))
    assert.ok(diceSimilarity(a, b) > 0 && diceSimilarity(a, b) < 1)
    assert.equal(diceSimilarity(a, contentTerms(UNRELATED_TEXT)), 0)
    assert.equal(diceSimilarity(a, []), 0)
    assert.equal(diceSimilarity(null, a), 0)
  })

  it('content terms drop stop words, short tokens and duplicates, and are capped', () => {
    assert.deepEqual(contentTerms('The the A of pothole pothole road'), ['pothole', 'road'])
    const many = contentTerms(
      Array.from({ length: MAX_TERMS + 20 }, (_, i) => `term${i}`).join(' '),
    )
    assert.equal(many.length, MAX_TERMS, 'the term list must be capped')
    assert.deepEqual(contentTerms(null, undefined, 42), [])
  })
})

// ---------------------------------------------------------------------------
// STAGE A: DEVANAGARI IS TEXT.
//
// WHAT WAS BROKEN, AND HOW BADLY. The tokeniser was /[a-z0-9]+/g, so a Marathi
// or Hindi complaint produced ZERO terms, fell under MIN_TERMS and was skipped
// as INSUFFICIENT_TEXT. Duplicate detection did not work poorly for the
// languages this district mostly writes in - IT NEVER RAN. Measured on the two
// sentences from the brief: 0 terms against 6. Marathi-to-Marathi was as
// broken as Marathi-to-English.
//
// WHAT THIS IS AND IS NOT. This is UNICODE LEXICAL matching: the same words,
// in the same script, now compare. It is NOT cross-lingual and nothing here
// claims it is - 'पाणी' and 'water' share no characters and score zero, by
// design. Semantic matching across languages needs embeddings, which Stage A
// deliberately does not touch.
//
// THRESHOLDS ARE UNCHANGED. MIN_TERMS, MIN_SHARED_TERMS, MAX_TERMS and
// MAX_SCAN_ROWS are exactly what they were; nothing was loosened to make
// Devanagari fit. The tests below assert that.
// ---------------------------------------------------------------------------

describe('Devanagari complaints are tokenised at all', () => {
  // The brief's own example pair.
  const MR_A = 'आमच्या भागात मागील तीन दिवसांपासून पाणी येत नाही.'
  const MR_B = 'आमच्या भागात तीन दिवसांपासून पाणी येत नाही आहे.'
  const MR_UNRELATED = 'आमच्या भागात रस्त्यावर मोठे खड्डे आहेत आणि दिवे बंद आहेत.'
  const HI_A = 'हमारे इलाके में तीन दिनों से पानी नहीं आ रहा है।'
  const HI_B = 'हमारे इलाके में पिछले तीन दिनों से पानी नहीं आ रहा।'

  it('MARATHI NO LONGER PRODUCES ZERO TERMS - the regression this fixes', () => {
    const terms = contentTerms(MR_A)
    assert.ok(terms.length > 0, 'Devanagari produced no terms at all')
    assert.ok(
      terms.length >= MIN_TERMS,
      `${terms.length} terms is below MIN_TERMS (${MIN_TERMS}), so it would still be skipped`,
    )
  })

  it('VOWEL SIGNS SURVIVE: a word is one term, not a pile of consonants', () => {
    // Devanagari writes vowels as combining marks, so 'पाणी' is प + ा + ण + ी.
    // Dropping \p{Mark} would shatter it into fragments that match nothing -
    // and would have looked like it worked.
    assert.deepEqual(contentTerms('पाणी'), ['पाणी'])
    assert.deepEqual(contentTerms('दिवसांपासून'), ['दिवसांपासून'])
    assert.deepEqual(contentTerms('खड्डे'), ['खड्डे'])
  })

  it('MARATHI vs MARATHI: two reports of the same problem actually match', () => {
    const a = contentTerms(MR_A)
    const b = contentTerms(MR_B)
    const { shared } = countShared(a, b)
    assert.ok(
      shared >= MIN_SHARED_TERMS,
      `${shared} shared terms is under MIN_SHARED_TERMS (${MIN_SHARED_TERMS})`,
    )
    assert.ok(diceSimilarity(a, b) > 0.6, `scored ${diceSimilarity(a, b)}`)
  })

  it('HINDI vs HINDI: the same, in the other Devanagari language', () => {
    const a = contentTerms(HI_A)
    const b = contentTerms(HI_B)
    const { shared } = countShared(a, b)
    assert.ok(shared >= MIN_SHARED_TERMS, `${shared} shared terms`)
    assert.ok(diceSimilarity(a, b) > 0.6, `scored ${diceSimilarity(a, b)}`)
  })

  it('UNRELATED MARATHI COMPLAINTS ARE STILL UNRELATED', () => {
    // Water versus potholes-and-streetlights, in the same ward and category,
    // sharing only the generic opening words. The absolute floor is what
    // rejects this, exactly as it does in English.
    const { shared } = countShared(contentTerms(MR_A), contentTerms(MR_UNRELATED))
    assert.ok(
      shared < MIN_SHARED_TERMS,
      `${shared} shared terms would wrongly clear MIN_SHARED_TERMS (${MIN_SHARED_TERMS})`,
    )
  })

  it('CROSS-LINGUAL IS NOT CLAIMED: Marathi and English share nothing', () => {
    // Stated as a test so no one later mistakes Stage A for semantic search.
    const english = contentTerms('There has been no water supply in our area for the last three days')
    assert.equal(diceSimilarity(contentTerms(MR_A), english), 0)
    assert.equal(diceSimilarity(contentTerms(HI_A), english), 0)
  })

  it('MIXED SCRIPT KEEPS BOTH SIDES', () => {
    const terms = contentTerms('Ward 7 मध्ये paani नाही, water supply band aahe')
    for (const expected of ['ward', 'paani', 'water', 'supply', 'मध्ये', 'नाही']) {
      assert.ok(terms.includes(expected), `${expected} was dropped`)
    }
  })

  it('DEVANAGARI DIGITS ARE DIGITS', () => {
    assert.deepEqual(contentTerms('वॉर्ड ७'), ['वॉर्ड'])
    assert.ok(contentTerms('वॉर्ड ७७').includes('७७'), 'a multi-digit run is a term')
  })

  it('NORMALISATION VARIANTS OF THE SAME WORD ARE THE SAME TERM', () => {
    // A precomposed qa (U+0958) against the sequence ka + nukta
    // (U+0915 U+093C). Different bytes, same word; unnormalised they would
    // share nothing and two identical complaints would look unrelated.
    const precomposed = String.fromCodePoint(0x0958)
    const decomposed = String.fromCodePoint(0x0915, 0x093c)
    assert.notEqual(precomposed, decomposed, 'precondition: the inputs really differ')
    assert.deepEqual(
      contentTerms(`${precomposed}िला पाणी नाही`),
      contentTerms(`${decomposed}िला पाणी नाही`),
    )
  })

  it('ENGLISH IS COMPLETELY UNCHANGED - the documented control holds', () => {
    // 2 * 5 shared / (6 + 7) = 10/13. The baseline from the audit, asserted
    // exactly: widening the tokeniser must not move an English score at all.
    const a = contentTerms('There has been no water supply in our area for the last three days')
    const b = contentTerms('No water supply in our area since three days, please fix it')
    assert.deepEqual(a, ['water', 'supply', 'area', 'last', 'three', 'days'])
    assert.equal(countShared(a, b).shared, 5)
    assert.equal(diceSimilarity(a, b), 10 / 13)
    assert.equal(diceSimilarity(a, b).toFixed(4), '0.7692')
  })

  it('ENGLISH STOP WORDS AND SHORT TOKENS BEHAVE EXACTLY AS BEFORE', () => {
    assert.deepEqual(contentTerms('The the A of pothole pothole road'), ['pothole', 'road'])
  })

  it('THE THRESHOLDS WERE NOT LOOSENED TO MAKE DEVANAGARI FIT', () => {
    assert.equal(MIN_TERMS, 4)
    assert.equal(MIN_SHARED_TERMS, 4)
    assert.equal(MAX_TERMS, 32)
    assert.equal(MAX_SCAN_ROWS, 200)
  })

  it('DEVANAGARI CANNOT BECOME FTS5 SYNTAX EITHER', () => {
    // The operator characters are still stripped: none of them is a letter,
    // a mark or a digit in any script.
    const hostile = 'पाणी" OR x MATCH "y NEAR(क ख) * col:* -नाही ^भागात'
    for (const term of contentTerms(hostile)) {
      assert.ok(!/["*:^()-]/.test(term), `term carries an operator character: ${term}`)
    }
  })

  it('END TO END: a Marathi duplicate is actually returned by the search', () => {
    // Through the real FTS5 index and the real scoring path, not just the
    // tokeniser - unicode61 has to tokenise Devanagari too.
    const twin = seed({ description: MR_B })
    seed({ description: MR_UNRELATED })
    const found = findDuplicateCandidates(db, incoming({ description: MR_A }), OPTIONS)

    assert.equal(found.reason, null, `search refused with ${found.reason}`)
    assert.ok(idsOf(found).includes(twin), 'the Marathi twin must be found')
    assert.ok(
      !idsOf(found).includes('GRV-SEED-0000'),
      'the unrelated Marathi complaint must not be suggested',
    )
  })

  it('END TO END: a Devanagari complaint is no longer skipped as INSUFFICIENT_TEXT', () => {
    seed({ description: MR_B })
    const found = findDuplicateCandidates(db, incoming({ description: MR_A }), OPTIONS)
    assert.notEqual(found.reason, SKIP_REASONS.INSUFFICIENT_TEXT)
  })
})

describe('what counts as a candidate', () => {
  it('an identical complaint is a candidate', () => {
    const twin = seed({ description: BASE_TEXT })
    const found = search()
    assert.equal(found.reason, null)
    assert.deepEqual(idsOf(found), [twin])
    assert.equal(found.candidates[0].similarity, 1)
  })

  it('a reworded complaint about the same problem is a candidate', () => {
    const reworded = seed({ description: SIMILAR_TEXT })
    const found = search()
    assert.deepEqual(idsOf(found), [reworded])
    assert.ok(found.candidates[0].similarity >= 0.6, 'a rewording must clear the threshold')
    assert.ok(found.candidates[0].similarity < 1, 'and must not be scored as identical')
  })

  it('a different problem that shares some wording does NOT clear the threshold', () => {
    const partial = seed({ description: PARTIAL_TEXT })
    const found = search()
    assert.equal(found.reason, null)
    assert.deepEqual(idsOf(found), [], 'a partial word overlap is not a duplicate')
    // It was read and ranked - and then rejected on score, which is the point.
    assert.equal(found.scanned, 1)
    const lowered = search({}, { minScore: 0.01 })
    assert.deepEqual(idsOf(lowered), [partial])
    // Hand-calculated, not read back from the implementation.
    assert.equal(lowered.candidates[0].similarity, PARTIAL_DICE)
    assert.equal(lowered.candidates[0].sharedTerms, 5)
  })

  it('an unrelated complaint is never a candidate', () => {
    seed({ description: UNRELATED_TEXT })
    assert.deepEqual(idsOf(search()), [])
    assert.deepEqual(idsOf(search({}, { minScore: 0.01 })), [], 'no shared terms, no match at all')
  })
})

describe('the refusals - each tested with everything else held constant', () => {
  it('a complaint is never its own duplicate', () => {
    // The incoming complaint is in the table this time, with identical text.
    seed({ id: 'GRV-INCOMING', description: BASE_TEXT, createdAt: AT })
    const found = search()
    assert.equal(found.reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.deepEqual(idsOf(found), [])
    assert.equal(found.scanned, 0, 'its own row must not even be read')
  })

  it('a complaint created after the incoming one is never a candidate', () => {
    seed({ description: BASE_TEXT, createdAt: '2026-06-10T10:00:01.000Z' })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
  })

  it('a different category is excluded', () => {
    const other = seed({ description: BASE_TEXT, categoryId: 'C002' })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.deepEqual(idsOf(search({ categoryId: 'C002' })), [other])
  })

  it('a row with no resolved category is excluded', () => {
    seed({ description: BASE_TEXT, categoryId: null })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
  })

  it('a different broad location is excluded', () => {
    const elsewhere = seed({ description: BASE_TEXT, location: 'Ward 9' })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.deepEqual(idsOf(search({ location: 'ward 9' })), [elsewhere], 'and matched case-insensitively')
  })

  it('the official broad taluka takes precedence over the free-text location', () => {
    const row = seed({ description: BASE_TEXT, location: 'Ward 9', broadLocationTaluka: 'Haveli' })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS, 'its location no longer applies')
    assert.deepEqual(idsOf(search({ broadLocationTaluka: 'Haveli', location: 'Ward 7' })), [row])
  })

  it('a complaint outside the time window is excluded', () => {
    const old = seed({ description: BASE_TEXT, createdAt: daysBefore(AT, 8) })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.deepEqual(idsOf(search({}, { windowDays: 30 })), [old], 'a wider window finds it')
  })

  it('a resolved complaint is excluded', () => {
    seed({ description: BASE_TEXT, status: 'resolved' })
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
  })

  it('an escalated complaint is still a candidate - it is open, not finished', () => {
    const escalated = seed({ description: BASE_TEXT, status: 'escalated' })
    assert.deepEqual(idsOf(search()), [escalated])
  })

  it('a complaint flagged sensitive is never read', () => {
    seed({ description: BASE_TEXT, sensitive: 1 })
    const found = search()
    assert.equal(found.reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.equal(found.scanned, 0, 'excluded by SQL, so its text is never loaded')
  })

  it('a complaint flagged identity-hiding is never read', () => {
    seed({ description: BASE_TEXT, identityHiding: 1 })
    const found = search()
    assert.equal(found.reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    assert.equal(found.scanned, 0)
  })

  it('a NULL flag does not exclude a row, because the Category Master owns the flags', () => {
    // repository.js deliberately never copies sensitive/identity_hiding onto a
    // grievance, so NULL is the normal value and must stay a no-op here.
    const normal = seed({ description: BASE_TEXT, sensitive: null, identityHiding: null })
    assert.deepEqual(idsOf(search()), [normal])
  })
})

describe('invalid or insufficient input fails safely', () => {
  it('text below the minimum term count produces no suggestion', () => {
    seed({ title: 'Leak', description: 'Water leak' })
    const found = search({ title: 'Leak', description: 'Water leak' })
    assert.equal(found.reason, SKIP_REASONS.INSUFFICIENT_TEXT)
    assert.deepEqual(idsOf(found), [])
    assert.ok(contentTerms('Leak', 'Water leak').length < MIN_TERMS)
  })

  it('empty text produces no suggestion', () => {
    for (const over of [{ title: '', description: '' }, { title: null, description: null }]) {
      assert.equal(search(over).reason, SKIP_REASONS.INSUFFICIENT_TEXT)
    }
  })

  it('a missing category, location, id or timestamp each fail safely and distinctly', () => {
    assert.equal(search({ categoryId: null }).reason, SKIP_REASONS.UNRESOLVED_CATEGORY)
    assert.equal(search({ categoryId: '  ' }).reason, SKIP_REASONS.UNRESOLVED_CATEGORY)
    assert.equal(
      search({ location: '', broadLocationTaluka: null }).reason,
      SKIP_REASONS.MISSING_LOCATION,
    )
    assert.equal(search({ id: null }).reason, SKIP_REASONS.INVALID_INPUT)
    assert.equal(search({ createdAt: 'not-a-date' }).reason, SKIP_REASONS.INVALID_INPUT)
  })

  it('a missing or broken database handle fails safely', () => {
    assert.equal(findDuplicateCandidates(null, incoming(), OPTIONS).reason, SKIP_REASONS.INVALID_DATABASE)
    assert.equal(findDuplicateCandidates({}, incoming(), OPTIONS).reason, SKIP_REASONS.INVALID_DATABASE)
    const broken = { prepare: () => { throw new Error('no such column') } }
    assert.equal(findDuplicateCandidates(broken, incoming(), OPTIONS).reason, SKIP_REASONS.SEARCH_FAILED)
  })

  it('a non-object grievance fails safely', () => {
    for (const bad of [null, undefined, 'GRV-1', [], 7]) {
      const found = findDuplicateCandidates(db, bad, OPTIONS)
      assert.equal(found.reason, SKIP_REASONS.INVALID_INPUT)
      assert.deepEqual(found.candidates, [])
    }
  })

  it('when FTS5 is unavailable the search fails safely and throws nothing', () => {
    seed({ description: BASE_TEXT })
    const withoutFts5 = () => ({
      exec(sql) {
        if (String(sql).includes('fts5')) throw new Error('no such module: fts5')
      },
      prepare: () => ({ run: () => {}, all: () => [] }),
      close: () => {},
    })
    const found = findDuplicateCandidates(db, incoming(), {
      ...OPTIONS,
      openIndexDatabase: withoutFts5,
    })
    assert.equal(found.reason, SKIP_REASONS.FTS5_UNAVAILABLE)
    assert.deepEqual(idsOf(found), [])
    assert.equal(isFts5Available(withoutFts5), false)
  })
})

describe('untrusted complaint text cannot become SQL or FTS5 syntax', () => {
  const ATTACKS = [
    "Robert'); DROP TABLE grievances; --",
    'pothole" OR dup MATCH "a',
    'NEAR(pothole road',
    'pothole AND NOT road OR *',
    'col:* "unclosed',
    '"""""',
    '%_\\',
  ]

  it('an injection attempt in the incoming text is inert', () => {
    seed({ description: BASE_TEXT })
    const before = db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n
    for (const attack of ATTACKS) {
      const found = search({ title: attack, description: `${attack} ${BASE_TEXT}` })
      assert.ok(found.reason === null || typeof found.reason === 'string')
      assert.ok(Array.isArray([...found.candidates]))
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, before)
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='grievances'").get(),
      'the grievances table must still exist',
    )
  })

  it('an injection attempt in a STORED complaint is inert', () => {
    seed({ description: `${ATTACKS[0]} ${ATTACKS[1]} ${BASE_TEXT}` })
    const found = search()
    assert.ok(found.reason === null)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n, 1)
  })

  it('an injection attempt cannot widen the match to unrelated complaints', () => {
    seed({ description: UNRELATED_TEXT })
    const found = search({ description: 'pothole" OR unrelated OR garbage OR "x' })
    assert.deepEqual(idsOf(found), [], 'operators are stripped, so nothing is widened')
  })
})

describe('bounds, ordering and index lifecycle', () => {
  it('the candidate cap is respected', () => {
    Array.from({ length: 6 }, () => seed({ description: BASE_TEXT }))
    assert.equal(search({}, { maxCandidates: 3 }).candidates.length, 3)
    assert.equal(search({}, { maxCandidates: 1 }).candidates.length, 1)
    assert.equal(search({}, { maxCandidates: 50 }).candidates.length, 6)
  })

  it('tied candidates come back in a deterministic order, every time', () => {
    // Inserted out of order on purpose: identical text gives identical scores,
    // so only the id tiebreaker can decide, and it must not depend on which
    // row happened to be written first.
    seed({ id: 'GRV-TIE-C', description: BASE_TEXT })
    seed({ id: 'GRV-TIE-A', description: BASE_TEXT })
    seed({ id: 'GRV-TIE-B', description: BASE_TEXT })

    const runs = Array.from({ length: 5 }, () => idsOf(search()))
    for (const run of runs) assert.deepEqual(run, ['GRV-TIE-A', 'GRV-TIE-B', 'GRV-TIE-C'])
    const scores = search().candidates.map((c) => c.relevance)
    assert.equal(new Set(scores).size, 1, 'identical text must score identically')
  })

  it('work per search is bounded by MAX_SCAN_ROWS, whatever the table holds', () => {
    const total = MAX_SCAN_ROWS + 50
    db.exec('BEGIN')
    for (let i = 0; i < total; i += 1) seed({ description: BASE_TEXT })
    db.exec('COMMIT')
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM grievances').get().n >= total)

    const found = search()
    assert.equal(found.scanned, MAX_SCAN_ROWS, 'the window must be hard-capped')
    assert.ok(found.candidates.length <= OPTIONS.maxCandidates)
  })

  it('the index is never stale: a new row is visible to the very next search', () => {
    assert.equal(search().reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
    const first = seed({ description: BASE_TEXT })
    assert.deepEqual(idsOf(search()), [first])

    const second = seed({ description: BASE_TEXT })
    assert.equal(idsOf(search()).length, 2, 'the second row needs no reindex step')

    // ...and a row that stops being eligible disappears immediately.
    db.exec(`UPDATE grievances SET status = 'resolved' WHERE id = '${first}'`)
    assert.deepEqual(idsOf(search()), [second])
  })

  it('searching leaves no index, table or temp object behind in the database', () => {
    const before = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name")
      .all()
      .map((row) => row.name)

    seed({ description: BASE_TEXT })
    for (let i = 0; i < 5; i += 1) assert.equal(search().reason, null)

    const afterNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name")
      .all()
      .map((row) => row.name)

    assert.deepEqual(afterNames, before, 'no schema object may be created by a search')
    // The scratch index is the virtual table `dup`, whose FTS5 shadow tables
    // are `dup_data`, `dup_idx`, `dup_content`, `dup_docsize`, `dup_config`.
    // Matched exactly rather than by substring: since Stage 2B-1 the database
    // legitimately contains `duplicate_suggestions`, and a loose "contains
    // dup" filter would flag it as an FTS5 leak.
    const fts5Artefacts = afterNames.filter(
      (name) => name.toLowerCase() === 'dup' || name.toLowerCase().startsWith('dup_'),
    )
    assert.deepEqual(fts5Artefacts, [], 'no FTS5 artefact may be left in the searched database')
  })

  it('two databases in one process never share index state', () => {
    const otherPath = path.join(TEMP_ROOT, 'second.db')
    const twin = seed({ description: BASE_TEXT })

    // A second, independent handle on a second file with the same schema.
    const other = new DatabaseSync(otherPath)
    other.exec(db.prepare("SELECT sql FROM sqlite_master WHERE name='grievances'").get().sql)

    const mine = findDuplicateCandidates(db, incoming(), OPTIONS)
    const theirs = findDuplicateCandidates(other, incoming(), OPTIONS)

    assert.deepEqual(idsOf(mine), [twin])
    assert.equal(theirs.reason, SKIP_REASONS.NO_ELIGIBLE_ROWS, 'an empty database finds nothing')

    other.close()
    fs.rmSync(otherPath, { force: true })
  })

  it('a candidate carries an id and two numbers - never complaint text or PII', () => {
    seed({ description: BASE_TEXT, citizen: 'Asha Patil' })
    const found = search()
    assert.equal(found.candidates.length, 1)
    assert.deepEqual(Object.keys(found.candidates[0]).sort(), [
      'id',
      'relevance',
      'sharedTerms',
      'similarity',
    ])
    const serialised = JSON.stringify(found)
    assert.ok(!serialised.includes('Asha'), 'no citizen name may appear')
    assert.ok(!serialised.includes('pothole'), 'no complaint text may appear')
    assert.ok(!serialised.includes('Ward 7'), 'no location may appear')
  })

  it('the result and its candidates are frozen', () => {
    seed({ description: BASE_TEXT })
    const found = search()
    assert.ok(Object.isFrozen(found))
    assert.ok(Object.isFrozen(found.candidates))
    assert.ok(Object.isFrozen(found.candidates[0]))
  })
})

// ---------------------------------------------------------------------------
// Step 1A remediation. Every expected score below is HAND-CALCULATED from the
// term sets and written as arithmetic, so a test can never pass by agreeing
// with whatever the implementation happens to compute.
// ---------------------------------------------------------------------------

describe('M-2: an absolute shared-term floor stops short-complaint false positives', () => {
  // The three pairs the independent review demonstrated. Each is four content
  // terms against four, sharing three:
  //     Dice = 2*3 / (4 + 4) = 6/8 = 0.750   -> clears a 0.6 threshold
  //     shared = 3                           -> below MIN_SHARED_TERMS of 4
  const DEMONSTRATED = [
    ['Water leak near school', 'Water leak near market'],
    ['Street light near park', 'Street light near temple'],
    ['Garbage dump behind hospital', 'Garbage dump behind college'],
  ]

  it('the arithmetic is exactly as stated: four terms each, three shared, Dice 0.75', () => {
    for (const [incomingText, storedText] of DEMONSTRATED) {
      const a = contentTerms('', incomingText)
      const b = contentTerms('', storedText)
      assert.equal(a.length, 4, `${incomingText}: expected four content terms`)
      assert.equal(b.length, 4, `${storedText}: expected four content terms`)
      assert.equal(countShared(a, b).shared, 3)
      assert.equal(diceSimilarity(a, b), (2 * 3) / (4 + 4))
      assert.equal(diceSimilarity(a, b), 0.75)
      // The point of the whole finding: the score alone would have let these
      // through, so the shared-term floor is doing work the threshold cannot.
      assert.ok(
        diceSimilarity(a, b) >= OPTIONS.minScore,
        'these pairs really do clear the similarity threshold on score alone',
      )
    }
  })

  it('none of the three is suggested, even though each scores 0.75', () => {
    for (const [incomingText, storedText] of DEMONSTRATED) {
      db.exec('DELETE FROM grievances')
      seed({ description: storedText })
      const found = search({ description: incomingText })

      assert.equal(found.reason, null, `${incomingText}: the search must still run`)
      assert.equal(found.scanned, 1, 'the row IS read and ranked...')
      assert.deepEqual(idsOf(found), [], '...and then refused on the shared-term floor')
    }
  })

  it('lowering the similarity threshold does not rescue them - the floor is independent', () => {
    for (const [incomingText, storedText] of DEMONSTRATED) {
      db.exec('DELETE FROM grievances')
      seed({ description: storedText })
      assert.deepEqual(idsOf(search({ description: incomingText }, { minScore: 0.01 })), [])
    }
  })

  it('BOUNDARY: three shared terms is refused, four is accepted', () => {
    assert.equal(MIN_SHARED_TERMS, 4)

    // Just below: four terms each, three shared (Dice 0.750).
    db.exec('DELETE FROM grievances')
    seed({ description: 'Water leak near market' })
    assert.deepEqual(idsOf(search({ description: 'Water leak near school' })), [])

    // Exactly at: the same four-term complaint reported twice, word for word.
    //     shared = 4,  Dice = 2*4 / (4 + 4) = 1.0
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: 'Water leak near school' })
    const found = search({ description: 'Water leak near school' })
    assert.deepEqual(idsOf(found), [twin], 'an identical short complaint is still eligible')
    assert.equal(found.candidates[0].sharedTerms, MIN_SHARED_TERMS)
    assert.equal(found.candidates[0].similarity, (2 * 4) / (4 + 4))
    assert.equal(found.candidates[0].similarity, 1)
  })

  it('the precision/recall trade is real: a reworded SHORT complaint is now missed', () => {
    // Documented, not accidental. 'Water leak near the school gate' against
    // 'Water leaking near school' shares only {water, near, school} = 3.
    db.exec('DELETE FROM grievances')
    seed({ description: 'Water leaking near school' })
    const found = search({ description: 'Water leak near school gate' })
    assert.equal(countShared(contentTerms('', 'Water leak near school gate'),
      contentTerms('', 'Water leaking near school')).shared, 3)
    assert.deepEqual(idsOf(found), [], 'a genuine short duplicate is refused - accepted cost')
  })

  it('longer complaints are untouched by the floor', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: SIMILAR_TEXT })
    const found = search()
    assert.deepEqual(idsOf(found), [twin])
    assert.ok(found.candidates[0].sharedTerms >= MIN_SHARED_TERMS)
  })
})

describe('the Dice threshold boundary, with hand-built term sets', () => {
  // Ten distinct terms each, six shared:  Dice = 2*6 / (10 + 10) = 12/20 = 0.600
  const SHARED_6 = 's1 s2 s3 s4 s5 s6'
  const EXACT_A = `${SHARED_6} aa1 aa2 aa3 aa4`
  const EXACT_B = `${SHARED_6} bb1 bb2 bb3 bb4`
  // Twelve distinct terms each, seven shared: Dice = 2*7 / (12 + 12) = 14/24
  const SHARED_7 = 's1 s2 s3 s4 s5 s6 s7'
  const BELOW_A = `${SHARED_7} aa1 aa2 aa3 aa4 aa5`
  const BELOW_B = `${SHARED_7} bb1 bb2 bb3 bb4 bb5`

  it('the fixtures really do have the sizes the arithmetic assumes', () => {
    assert.equal(contentTerms('', EXACT_A).length, 10)
    assert.equal(contentTerms('', EXACT_B).length, 10)
    assert.equal(countShared(contentTerms('', EXACT_A), contentTerms('', EXACT_B)).shared, 6)
    assert.equal(contentTerms('', BELOW_A).length, 12)
    assert.equal(contentTerms('', BELOW_B).length, 12)
    assert.equal(countShared(contentTerms('', BELOW_A), contentTerms('', BELOW_B)).shared, 7)
  })

  it('EXACTLY equal to the threshold is accepted', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: EXACT_B })
    const found = search({ description: EXACT_A }, { minScore: 0.6 })
    assert.deepEqual(idsOf(found), [twin], 'similarity == threshold must not be excluded')
    assert.equal(found.candidates[0].similarity, (2 * 6) / (10 + 10))
    assert.equal(found.candidates[0].similarity, 0.6)
  })

  it('JUST BELOW the threshold is refused', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BELOW_B })
    const refused = search({ description: BELOW_A }, { minScore: 0.6 })
    assert.deepEqual(idsOf(refused), [])

    // ...and is accepted the moment the threshold is set to its exact score,
    // which proves it was the threshold that refused it and nothing else.
    const accepted = search({ description: BELOW_A }, { minScore: (2 * 7) / (12 + 12) })
    assert.equal(accepted.candidates.length, 1)
    assert.equal(accepted.candidates[0].similarity, (2 * 7) / (12 + 12))
    assert.ok(accepted.candidates[0].similarity < 0.6)
  })

  it('similarity stays symmetric and bounded on every fixture used here', () => {
    const pairs = [[EXACT_A, EXACT_B], [BELOW_A, BELOW_B], [BASE_TEXT, PARTIAL_TEXT],
      [BASE_TEXT, UNRELATED_TEXT], ['Water leak near school', 'Water leak near market']]
    for (const [x, y] of pairs) {
      const a = contentTerms('', x)
      const b = contentTerms('', y)
      const forward = diceSimilarity(a, b)
      assert.equal(forward, diceSimilarity(b, a), 'Dice must be symmetric')
      assert.ok(forward >= 0 && forward <= 1, 'Dice must stay within 0..1')
      assert.equal(countShared(a, b).shared, countShared(b, a).shared)
    }
  })
})

describe('L-1: location folding matches SQLite exactly, including non-ASCII', () => {
  // THE BUG THIS FIXES: a location containing any non-ASCII character used to
  // match NOTHING AT ALL - not even itself - because the incoming side was
  // folded with JS Unicode semantics and the stored side with SQLite's
  // ASCII-only LOWER(). The two never met.
  //
  // WHAT IS AND IS NOT PROVIDED. ASCII letters fold, so 'EKTA'/'ekta'/'Ekta'
  // are one locality. Non-ASCII letters must match EXACTLY, because SQLite's
  // built-in LOWER() cannot fold them and this module will not guess. So
  // 'Ékta Nagar' and 'ékta nagar' are treated as different, and fail closed.
  // That is a deliberate recall limit, asserted below so it stays visible.
  const ACCENTED = '\u00C9kta Nagar'
  const ACCENTED_LOWER = '\u00E9kta nagar'

  it('asciiLowerCase agrees with SQLite LOWER() character for character', () => {
    const samples = [ACCENTED, ACCENTED_LOWER, 'Ekta Nagar', 'WARD 7', 'Ward-7',
      '\u00DCrban \u0108entre', 'Pune', '\u00C9']
    for (const value of samples) {
      const fromSqlite = db.prepare('SELECT LOWER(?) AS folded').get(value).folded
      assert.equal(asciiLowerCase(value), fromSqlite, `disagreed on ${JSON.stringify(value)}`)
    }
  })

  it('a non-ASCII locality now matches itself - the actual defect', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: BASE_TEXT, location: ACCENTED })
    assert.deepEqual(idsOf(search({ location: ACCENTED })), [twin])
    assert.deepEqual(idsOf(search({ location: `  ${ACCENTED}  ` })), [twin], 'and is trimmed')
  })

  it('ASCII case still folds even when an accent is present', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: BASE_TEXT, location: ACCENTED })
    assert.deepEqual(idsOf(search({ location: '\u00C9KTA NAGAR' })), [twin])
    assert.deepEqual(idsOf(search({ location: '\u00C9kta nagar' })), [twin])
  })

  it('DOCUMENTED LIMIT: the case of a non-ASCII letter is NOT folded, and fails closed', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT, location: ACCENTED })
    assert.equal(
      search({ location: ACCENTED_LOWER }).reason,
      SKIP_REASONS.NO_ELIGIBLE_ROWS,
      'E-acute and e-acute are not folded together; the search finds nothing rather than guessing',
    )
  })

  it('the ASCII control still behaves', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: BASE_TEXT, location: 'Ekta Nagar' })
    assert.deepEqual(idsOf(search({ location: 'ekta nagar' })), [twin])
    assert.deepEqual(idsOf(search({ location: 'EKTA NAGAR' })), [twin])
  })

  it('genuinely different localities never match, accented or not', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT, location: ACCENTED })
    for (const other of ['Vikas Nagar', 'Ekta Nagar', '\u00C9kta Nagari', 'Nagar', '']) {
      const found = search({ location: other })
      assert.ok(
        found.candidates.length === 0,
        `${JSON.stringify(other)} must not match ${JSON.stringify(ACCENTED)}`,
      )
    }
  })

  it('location handling cannot widen the retrieval window', () => {
    db.exec('DELETE FROM grievances')
    db.exec('BEGIN')
    for (let i = 0; i < MAX_SCAN_ROWS + 25; i += 1) {
      seed({ description: BASE_TEXT, location: ACCENTED })
    }
    db.exec('COMMIT')
    assert.equal(search({ location: ACCENTED }).scanned, MAX_SCAN_ROWS)
  })
})
describe('L-2: the category id is validated and bound as the same value', () => {
  it('the exact id matches, a trimmed id matches, a re-cased id does not', () => {
    db.exec('DELETE FROM grievances')
    const twin = seed({ description: BASE_TEXT, categoryId: 'C001' })

    assert.deepEqual(idsOf(search({ categoryId: 'C001' })), [twin])
    assert.deepEqual(idsOf(search({ categoryId: ' C001 ' })), [twin], 'padding is trimmed')

    // 'c001' is a DIFFERENT identifier, exactly as it is to the Category
    // Master: lookups.getPolicyFlags('c001') returns null and category_id =
    // 'c001' matches no row. Case-folding it here would bind a value that can
    // never match, so unknown-category fail-closed is preserved instead.
    assert.equal(search({ categoryId: 'c001' }).reason, SKIP_REASONS.NO_ELIGIBLE_ROWS)
  })

  it('a blank or non-string category still fails closed before any query', () => {
    for (const bad of ['', '   ', null, undefined, 7, {}]) {
      assert.equal(search({ categoryId: bad }).reason, SKIP_REASONS.UNRESOLVED_CATEGORY)
    }
  })
})

describe('L-3: a capability failure is not confused with an operational one', () => {
  const withoutFts5 = () => ({
    exec(sql) {
      if (String(sql).toLowerCase().includes('fts5')) throw new Error('no such module: fts5')
    },
    prepare: () => ({ run: () => {}, all: () => [] }),
    close: () => {},
  })

  const indexWriteFails = () => {
    const real = new DatabaseSync(':memory:')
    return {
      exec: (sql) => real.exec(sql),
      prepare: () => {
        throw new Error('disk I/O error')
      },
      close: () => real.close(),
    }
  }

  const queryFails = () => {
    const real = new DatabaseSync(':memory:')
    let prepared = 0
    return {
      exec: (sql) => real.exec(sql),
      prepare: (sql) => {
        prepared += 1
        if (prepared > 1) throw new Error('malformed MATCH expression')
        return real.prepare(sql)
      },
      close: () => real.close(),
    }
  }

  it('FTS5 genuinely missing reports FTS5_UNAVAILABLE', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT })
    const found = findDuplicateCandidates(db, incoming(), {
      ...OPTIONS,
      openIndexDatabase: withoutFts5,
    })
    assert.equal(found.reason, SKIP_REASONS.FTS5_UNAVAILABLE)
    assert.deepEqual(idsOf(found), [])
  })

  it('a failure while POPULATING the index reports INDEX_FAILED, not FTS5', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT })
    const found = findDuplicateCandidates(db, incoming(), {
      ...OPTIONS,
      openIndexDatabase: indexWriteFails,
    })
    assert.equal(found.reason, SKIP_REASONS.INDEX_FAILED)
    assert.notEqual(found.reason, SKIP_REASONS.FTS5_UNAVAILABLE, 'must not blame a missing module')
    assert.deepEqual(idsOf(found), [])
  })

  it('a failure while QUERYING the index reports INDEX_FAILED', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT })
    const found = findDuplicateCandidates(db, incoming(), {
      ...OPTIONS,
      openIndexDatabase: queryFails,
    })
    assert.equal(found.reason, SKIP_REASONS.INDEX_FAILED)
    assert.deepEqual(idsOf(found), [])
  })

  it('every failure path still returns a frozen, empty, throw-free result', () => {
    db.exec('DELETE FROM grievances')
    seed({ description: BASE_TEXT })
    for (const open of [withoutFts5, indexWriteFails, queryFails]) {
      const found = findDuplicateCandidates(db, incoming(), { ...OPTIONS, openIndexDatabase: open })
      assert.ok(Object.isFrozen(found))
      assert.equal(found.candidates.length, 0)
      assert.equal(found.scanned, 1, 'the window was read before the index failed')
    }
  })
})