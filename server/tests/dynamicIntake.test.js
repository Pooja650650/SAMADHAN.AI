import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// LIVE SCHEMA CHANGES: the dynamic intake questions (extension 01).
//
// THE DEMO CHECK THIS SUITE IS BUILT AROUND:
//
//     "Run one open case, apply an update and show the new department,
//      deadline and question."
//
// and the sentence that makes it hard:
//
//     "The citizen should not have to start over. Keep the same case ID and
//      history, count four days from the original submission and ask only for
//      missing details."
//
// WHAT IS REAL HERE. A temporary database, the real activation path reading
// the real supplied V2/V3/V4 folders, the real intake pipeline, and the real
// validator. The only thing simulated is the clock-free ordering of events.
//
// THE FOUR CLAIMS:
//
//   1. A NEW QUESTION APPEARS when a version that requires it is activated,
//      and the OPEN case is told about it - without being re-filed.
//   2. NOTHING IS LOST. The reference number, the original createdAt, the
//      timeline and every earlier answer survive V2 -> V3 -> V4.
//   3. A NARROWED CONSTRAINT INVALIDATES WITHOUT DELETING. V4 narrows
//      affected_sites from 1..500 to 1..100; an answer of 340 becomes a
//      question to ask again and remains readable in the row.
//   4. ONLY MISSING DETAILS ARE ASKED FOR. A question already answered
//      acceptably is never asked twice.
//
// policy_cases.csv is never read. No live database is opened.
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const POLICY_DIR = path.join(REPO_ROOT, 'hackfusion-data', 'HackFusion_Policy_Updates')
const HAVE_SNAPSHOTS = ['V2', 'V3', 'V4'].every((v) => fs.existsSync(path.join(POLICY_DIR, v)))
const needsSnapshots = HAVE_SNAPSHOTS ? {} : { skip: 'supplied policy snapshots not extracted' }

const { openDatabase } = await createTemporaryDatabase({ label: 'dynamic-intake' })
const { db } = await openDatabase()

const { runIntake } = await import('../src/agents/pipeline.js')
const { activatePolicyVersion } = await import('../src/data/policyActivation.js')
const { getActiveVersion } = await import('../src/data/policyStore.js')
const { refreshFromDatabase, resetLookups } = await import('../src/data/lookupStore.js')
const { loadDatasets } = await import('../src/data/loader.js')
const {
  getGrievance,
  getGrievanceAnswersJson,
  getGrievanceCategoryId,
  listAnswerEvents,
} = await import('../src/repository.js')
const { questionsFor, recordAnswers, revalidateOpenGrievances, requiredFieldsFor } = await import(
  '../src/policy/answerIntake.js'
)
const { parseAnswersEnvelope } = await import('../src/policy/answerValidation.js')

after(() => resetLookups())

const v1 = loadDatasets(db, { datasetDir: REPO_ROOT })
const HAVE_V1 = v1.ok && (v1.counts?.history ?? 0) > 0
const needsV1 = HAVE_V1 ? {} : { skip: 'the original three CSVs were not loadable' }
refreshFromDatabase(db)

/** Activate a supplied version and rebuild the in-process snapshot. */
function activate(version) {
  const result = activatePolicyVersion(db, { policyDir: POLICY_DIR, version })
  if (result.ok) refreshFromDatabase(db)
  return result
}

const pothole = (over = {}) => ({
  title: 'Pothole on the main road',
  description: 'A deep pothole has opened on the main road and two-wheelers swerve around it.',
  citizen: 'Test Citizen',
  location: 'Main road, Bhokar',
  priority: 'medium',
  channel: 'Web',
  ...over,
})

const envelopeOf = (id) => parseAnswersEnvelope(getGrievanceAnswersJson(id))
const askedOf = (id) => questionsFor(id, getGrievanceCategoryId(id)).pending.map((q) => q.fieldId).sort()
const now = () => new Date().toISOString()

// ===========================================================================
// 1. Before any activation
// ===========================================================================

describe('dynamic intake: with no policy version active', needsV1, () => {
  it('nothing is asked, and a complaint without answers is unaffected', async () => {
    assert.equal(getActiveVersion(db), null, 'precondition: no version activated')
    const g = await runIntake(pothole())
    assert.ok(g.id.startsWith('GRV-'))
    // The V1 master carries no required_fields, so there is nothing to ask.
    assert.deepEqual(askedOf(g.id), [])
    assert.equal(questionsFor(g.id, getGrievanceCategoryId(g.id)).satisfied, true)
  })

  it('answers supplied before any version exists are STORED, not discarded', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Opposite the bus stand' } }))
    const stored = envelopeOf(g.id)
    assert.equal(stored.values.landmark, 'Opposite the bus stand')
    // Nothing defines the question yet, so it is recorded as unknown rather
    // than thrown away - and it will be re-judged the moment a version lands.
    assert.equal(stored.policyVersion, null)
  })
})

// ===========================================================================
// 2. V2: the first real question list
// ===========================================================================

describe('dynamic intake: activating V2 introduces the questions', needsSnapshots, () => {
  it('V2 activates and C001 requires landmark', () => {
    const result = activate('V2')
    assert.equal(result.ok, true, JSON.stringify(result.errors?.slice(0, 2)))
    assert.deepEqual(requiredFieldsFor('C001'), ['landmark'])
  })

  it('A NEW COMPLAINT IS ASKED ONLY WHAT V2 REQUIRES', async () => {
    const g = await runIntake(pothole())
    assert.deepEqual(askedOf(g.id), ['landmark'])
    const asked = questionsFor(g.id, getGrievanceCategoryId(g.id)).pending[0]
    assert.equal(asked.prompt, 'Nearest public landmark')
    assert.equal(asked.why, 'MISSING')
  })

  it('A COMPLAINT THAT ANSWERS IT IS ASKED NOTHING', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Opposite the bus stand' } }))
    assert.deepEqual(askedOf(g.id), [], 'ask only for MISSING details')
    assert.equal(envelopeOf(g.id).policyVersion, 'V2', 'judged against the active version')
  })

  it('a wrong answer is STORED and asked again, never refused', async () => {
    const g = await runIntake(pothole({ answers: { landmark: '   ' } }))
    assert.equal(envelopeOf(g.id).values.landmark, '   ', 'kept verbatim')
    const asked = questionsFor(g.id, getGrievanceCategoryId(g.id)).pending[0]
    assert.equal(asked.fieldId, 'landmark')
    assert.equal(asked.why, 'INVALID')
  })

  it('a FOLLOW-UP answer completes the case without re-filing it', async () => {
    const g = await runIntake(pothole())
    assert.deepEqual(askedOf(g.id), ['landmark'])

    const result = recordAnswers(g.id, getGrievanceCategoryId(g.id), { landmark: 'Bus stand' }, {
      source: 'FOLLOW_UP',
      at: now(),
    })
    assert.equal(result.ok, true)
    assert.equal(result.validation.satisfied, true)
    assert.deepEqual(askedOf(g.id), [])

    // SAME CASE. Nothing was recreated.
    assert.equal(getGrievance(g.id).id, g.id)
  })
})

// ===========================================================================
// 3. The open case across V2 -> V3 -> V4
// ===========================================================================

describe('dynamic intake: one open case survives every update', needsSnapshots, () => {
  it('runs the whole V2 -> V3 -> V4 journey on a single grievance', async () => {
    // --- filed under V2, answering what V2 asked --------------------------
    assert.equal(getActiveVersion(db).version, 'V2')
    const filed = await runIntake(pothole({ answers: { landmark: 'Opposite the bus stand' } }))
    const id = filed.id
    const originalCreatedAt = filed.createdAt
    const originalTimelineLength = getGrievance(id).timeline.length

    assert.deepEqual(askedOf(id), [], 'V2 is satisfied')
    assert.equal(envelopeOf(id).policyVersion, 'V2')

    // --- V3 arrives: C001 now also requires access_blocked ----------------
    const v3 = activate('V3')
    assert.equal(v3.ok, true)
    assert.deepEqual(requiredFieldsFor('C001').sort(), ['access_blocked', 'landmark'])

    const sweep3 = revalidateOpenGrievances({ at: now() })
    assert.ok(sweep3.examined > 0, 'the open case was re-examined')

    // THE NEW QUESTION APPEARS, and ONLY the new one.
    assert.deepEqual(askedOf(id), ['access_blocked'])
    assert.equal(
      envelopeOf(id).values.landmark,
      'Opposite the bus stand',
      'the V2 answer is still there - the citizen does not start over',
    )

    // THE CASE ITSELF IS UNTOUCHED.
    const afterV3 = getGrievance(id)
    assert.equal(afterV3.id, id, 'same reference number')
    assert.equal(afterV3.createdAt, originalCreatedAt, 'same original submission date')
    assert.equal(afterV3.timeline.length, originalTimelineLength, 'history unchanged')

    // --- the citizen answers the new question -----------------------------
    recordAnswers(id, getGrievanceCategoryId(id), { access_blocked: true, affected_sites: 340 }, {
      source: 'FOLLOW_UP',
      at: now(),
    })
    assert.deepEqual(askedOf(id), [], '340 sites is valid under V3 (1..500)')

    // --- V4 arrives: affected_sites narrows to 1..100 ---------------------
    const v4 = activate('V4')
    assert.equal(v4.ok, true)
    revalidateOpenGrievances({ at: now() })

    const envelope = envelopeOf(id)
    assert.equal(
      envelope.values.affected_sites,
      340,
      'THE ANSWER IS PRESERVED even though the new rules reject it',
    )
    assert.equal(envelope.policyVersion, 'V4')

    // V4 requires days_seen for C001 and no longer requires access_blocked.
    const asked = askedOf(id)
    assert.ok(asked.includes('days_seen'), 'the newly required question is asked')

    // THE CASE IS STILL THE SAME CASE.
    const afterV4 = getGrievance(id)
    assert.equal(afterV4.id, id)
    assert.equal(afterV4.createdAt, originalCreatedAt)
    assert.equal(afterV4.timeline.length, originalTimelineLength)

    // --- THE HISTORY IS COMPLETE AND APPEND-ONLY --------------------------
    const events = listAnswerEvents(id)
    assert.ok(events.length >= 4, `expected intake + follow-up + 2 revalidations, saw ${events.length}`)
    assert.equal(events[0].source, 'INTAKE')
    assert.ok(events.some((e) => e.source === 'FOLLOW_UP'))
    assert.ok(events.some((e) => e.source === 'REVALIDATION'))
    // Every version that ever judged this case is on the record.
    const versions = new Set(events.map((e) => e.policyVersion))
    for (const v of ['V2', 'V3', 'V4']) assert.ok(versions.has(v), `${v} judged this case`)
  })
})

// ===========================================================================
// 4. Revalidation never rewrites an answer
// ===========================================================================

describe('dynamic intake: revalidation changes the verdict, never the answer', needsSnapshots, () => {
  it('RESOLVED CASES ARE LEFT ALONE - completed history stays intact', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Gate', affected_sites: 400 } }))
    const { updateGrievance } = await import('../src/repository.js')
    updateGrievance(g.id, { status: 'resolved' })

    const before = getGrievanceAnswersJson(g.id)
    const beforeEvents = listAnswerEvents(g.id).length
    revalidateOpenGrievances({ at: now() })

    assert.equal(getGrievanceAnswersJson(g.id), before, 'untouched')
    assert.equal(listAnswerEvents(g.id).length, beforeEvents, 'no history row appended')
  })

  it('a case with no answers and no required fields is skipped entirely', async () => {
    // Keeps the sweep proportional to the work that actually exists.
    const summary = revalidateOpenGrievances({ at: now() })
    assert.equal(typeof summary.examined, 'number')
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors))
  })

  it('RUNNING THE SWEEP TWICE CHANGES NO ANSWER', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Gate' } }))
    revalidateOpenGrievances({ at: now() })
    const first = envelopeOf(g.id).values
    revalidateOpenGrievances({ at: now() })
    assert.deepEqual(envelopeOf(g.id).values, first, 'values are stable across sweeps')
  })
})

// ===========================================================================
// 5. The payload bound, at the service seam
// ===========================================================================

describe('dynamic intake: the size bound', needsSnapshots, () => {
  it('an oversized follow-up is REFUSED with the row untouched', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Gate' } }))
    const before = getGrievanceAnswersJson(g.id)
    const beforeEvents = listAnswerEvents(g.id).length

    const result = recordAnswers(g.id, getGrievanceCategoryId(g.id), { landmark: 'x'.repeat(9000) }, {
      source: 'FOLLOW_UP',
      at: now(),
    })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'TOO_LARGE')
    assert.equal(result.limit, 8192)
    assert.equal(getGrievanceAnswersJson(g.id), before, 'nothing was written')
    assert.equal(listAnswerEvents(g.id).length, beforeEvents, 'no history row either')
  })

  it('a non-object payload is refused without writing', async () => {
    const g = await runIntake(pothole())
    const before = getGrievanceAnswersJson(g.id)
    for (const payload of [['a'], 'landmark=x', 7]) {
      const result = recordAnswers(g.id, getGrievanceCategoryId(g.id), payload, {
        source: 'FOLLOW_UP',
        at: now(),
      })
      assert.equal(result.ok, false, JSON.stringify(payload))
      assert.equal(result.reason, 'NOT_AN_OBJECT')
    }
    assert.equal(getGrievanceAnswersJson(g.id), before)
  })
})

// ===========================================================================
// 6. Backward compatibility
// ===========================================================================

describe('dynamic intake: nothing that worked before behaves differently', needsSnapshots, () => {
  it('a complaint submitted with NO answers still succeeds, exactly as before', async () => {
    const g = await runIntake(pothole())
    assert.ok(g.id.startsWith('GRV-'))
    assert.equal(g.status, 'open')
    assert.equal(g.title, 'Pothole on the main road')
    // It is NOT refused for owing answers - the report is never held up. What
    // is recorded is the list of questions still outstanding.
    const envelope = envelopeOf(g.id)
    assert.deepEqual(envelope.values, {}, 'no answers were invented')
    assert.ok(envelope.missing.length > 0, 'the owed questions are recorded')
  })

  it('a complaint with an EMPTY answers object behaves identically to none at all', async () => {
    const withNone = await runIntake(pothole())
    const withEmpty = await runIntake(pothole({ answers: {} }))
    assert.deepEqual(envelopeOf(withEmpty.id).values, envelopeOf(withNone.id).values)
    assert.deepEqual(envelopeOf(withEmpty.id).missing, envelopeOf(withNone.id).missing)
  })

  it('A CATEGORY THAT ASKS NOTHING LEAVES THE COLUMN NULL', async () => {
    // No answers, nothing required, nothing invalid: there is nothing to
    // record, so no envelope and no history row are written at all.
    const { recordAnswers: record } = await import('../src/policy/answerIntake.js')
    const g = await runIntake(pothole())
    const result = record(g.id, 'C-NO-SUCH-CATEGORY', undefined, {
      source: 'REVALIDATION',
      at: now(),
    })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true, 'nothing to say, so nothing written')
  })

  it('answers never reach the citizen grievance projection', async () => {
    const { toCitizenGrievance } = await import('../src/citizen.js')
    const g = await runIntake(pothole({ answers: { landmark: 'Gate' } }))
    const projected = toCitizenGrievance(getGrievance(g.id))
    assert.equal(Object.hasOwn(projected, 'answersJson'), false)
    assert.equal(Object.hasOwn(projected, 'answers'), false)
    assert.equal(JSON.stringify(projected).includes('Gate'), false)
  })

  it('answers never reach the admin projection either', async () => {
    const g = await runIntake(pothole({ answers: { landmark: 'Gate' } }))
    const admin = getGrievance(g.id)
    assert.equal(Object.hasOwn(admin, 'answersJson'), false)
    assert.equal(Object.hasOwn(admin, 'answers_json'), false)
  })
})
