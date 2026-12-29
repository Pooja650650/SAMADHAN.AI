import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { readCsvFile } from '../src/data/csv.js'
import { buildLookupsFromRows } from '../src/data/lookup.js'
import { looksLikeGeneralQuestion } from '../src/agents/citizenIntent.js'
import { looksLikeHistoryQuery } from '../src/agents/complaintHistoryIntent.js'
import { guidanceFor, smallTalkFor } from '../src/agents/citizenReplies.js'
import { extractCategory, extractLocation, mergeDraft, missingFields } from '../src/agents/complaintDraft.js'
import { ticketFromText } from '../src/citizen.js'
import { detectLanguage, chooseReplyLanguage } from '../src/policy/languageDetector.js'
import { answerCitizenTopic } from '../src/agents/citizenTopics.js'

// ---------------------------------------------------------------------------
// AN INFORMATION QUESTION MUST NEVER BECOME A COMPLAINT.
//
// THE DEFECT THIS SUITE WAS WRITTEN AGAINST. Complaint intake is the
// FALLTHROUGH branch of routes/chat.js: mergeDraft appends anything no earlier
// branch claimed to a complaint description. Two of the branches that could
// have claimed an ordinary question - small talk and the general-question path
// - are vetoed by hasComplaintSignal(), and the word 'complaint' is itself a
// fault token. So a citizen asking
//
//     "Streetlight complaint kis department mein jayegi?"
//
// was not answered. It was turned into a COMPLETE complaint draft - because
// 'mein' is a place marker, so "kis department" was filed as the address - and
// the next thing they saw was "shall I submit this?".
//
// Measured before this suite, over the real classifier chain: 6 of 20 ordinary
// citizen questions were misrouted, 3 of them into complaint intake.
//
// Pure functions and in-memory lookups built from the repository's own CSVs.
// No database, no network, no model, no server.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

const categories = readCsvFile(path.join(repoRoot, 'grievance_category_master.csv')).rows
const departments = readCsvFile(path.join(repoRoot, 'department_directory.csv')).rows
const lookups = buildLookupsFromRows({ categories, departments })
const deps = { lookups }

/**
 * routes/chat.js's own decision order, with no draft held (a first turn).
 *
 * Kept in step with the route deliberately: a test that invented its own order
 * would pass while the product misbehaved.
 */
function route(message) {
  const detected = detectLanguage(message)
  const language = chooseReplyLanguage(detected, 'en').language

  if (ticketFromText(message)) return { intent: 'TICKET_LOOKUP', language }

  const topic = answerCitizenTopic(message, language, deps)
  if (topic) return { intent: topic.intent, language, text: topic.text, topic }

  const history = looksLikeHistoryQuery(message)
  if (history) return { intent: 'COMPLAINT_HISTORY', language, kind: history.kind }

  const categoryHit = Boolean(extractCategory(message))

  const small = smallTalkFor(message, language, { categoryHit })
  if (small) return { intent: 'SMALL_TALK', language, id: small.id }

  const guidance = guidanceFor(message, language, { categoryHit })
  if (guidance) return { intent: 'COMPLAINT_PROCESS', language, id: guidance.id }

  if (looksLikeGeneralQuestion(message, { categoryHit })) {
    return { intent: 'GENERAL_QUESTION', language }
  }

  const draft = mergeDraft(null, message, { expecting: null, knownPlaces: [] })
  if (draft.description) {
    return { intent: 'NEW_COMPLAINT', language, missing: missingFields(draft), draft }
  }
  return { intent: 'UNKNOWN', language }
}

// ===========================================================================
// The defects, each pinned to the scenario that exposed it
// ===========================================================================

describe('DEFECT 1: a question is never filed as a location', () => {
  it('"kis department mein" IS NOT AN ADDRESS', () => {
    // 'mein' is a place marker, so the two words before it were taken as the
    // citizen's address and the draft became COMPLETE.
    assert.equal(
      extractLocation('Streetlight complaint kis department mein jayegi?', { knownPlaces: [] }),
      null,
    )
  })

  it('"In Progress mean?" IS NOT AN ADDRESS', () => {
    assert.equal(extractLocation('What does In Progress mean?', { knownPlaces: [] }), null)
  })

  it('and no interrogative word survives into a location', () => {
    for (const message of [
      'complaint kis department me jayegi',
      'meri complaint kaun se vibhag me hai',
      'which ward in my city',
      'तक्रार कोणत्या विभागात जाईल',
    ]) {
      const place = extractLocation(message, { knownPlaces: [] })
      assert.ok(
        place === null || !/\b(kis|kaun|kaunse|konta|which|what)\b/i.test(place),
        `${message} -> ${place}`,
      )
    }
  })

  it('A REAL ADDRESS IS STILL EXTRACTED - this must not become over-strict', () => {
    assert.equal(extractLocation('paani nahi aa raha Nanded madhe', { knownPlaces: ['Nanded'] }), 'Nanded')
    assert.equal(extractLocation('pothole in Ward 7', { knownPlaces: [] }), 'Ward 7')
    assert.match(String(extractLocation('garbage near Shivaji Chowk', { knownPlaces: [] })), /Shivaji/)
  })
})

describe('DEFECT 2: a process question is not a history query', () => {
  it('"Meri complaint ka process kya hai?" IS NOT A REQUEST FOR A LIST', () => {
    // It has a possessive and a complaint noun, which is what the history
    // detector looks for - but it asks how the process works.
    assert.equal(looksLikeHistoryQuery('Meri complaint ka process kya hai?'), null)
  })

  it('and neither is any other wording of the same question', () => {
    for (const message of [
      'meri complaint ki prakriya kya hai',
      'मेरी शिकायत की प्रक्रिया क्या है',
      'माझ्या तक्रारीची प्रक्रिया काय आहे',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('BUT A REAL HISTORY QUESTION STILL IS ONE', () => {
    assert.equal(looksLikeHistoryQuery('show all my complaints')?.kind, 'list')
    assert.equal(looksLikeHistoryQuery('meri kitni complaints pending hain')?.kind, 'count')
    assert.equal(looksLikeHistoryQuery('meri complaint ka kya hua')?.kind, 'status')
  })
})

// ===========================================================================
// The new topic intents
// ===========================================================================

describe('DEPARTMENT_INFORMATION, answered from the official directory', () => {
  it('names the department that actually owns streetlights', () => {
    const out = route('Streetlight complaint kis department mein jayegi?')
    assert.equal(out.intent, 'DEPARTMENT_INFORMATION', JSON.stringify(out))
    // D005 in the shipped master. Read from the CSV, never hardcoded here.
    const expected = categories.find((row) => row.subcategory === 'Streetlight not working')
    assert.ok(out.text.includes(expected.responsible_department), out.text)
  })

  it('answers the same question in Marathi and in English', () => {
    const mr = route('पाणी पुरवठ्याची तक्रार कुठे करायची?')
    assert.equal(mr.intent, 'DEPARTMENT_INFORMATION')
    assert.equal(mr.language, 'mr')

    const en = route('Which department handles garbage complaints?')
    assert.equal(en.intent, 'DEPARTMENT_INFORMATION')
  })

  it('NEVER INVENTS A DEPARTMENT when the category is unclear', () => {
    const out = answerCitizenTopic('which department handles this', 'en', deps)
    // Either it declines the topic, or it answers without naming a department.
    if (out && out.intent === 'DEPARTMENT_INFORMATION') {
      assert.equal(out.departmentId ?? null, null, 'no department may be asserted')
    }
  })

  it('and fails closed when the official directory is not loaded', () => {
    const out = answerCitizenTopic(
      'Streetlight complaint kis department mein jayegi?',
      'en',
      { lookups: null },
    )
    if (out) assert.equal(out.departmentId ?? null, null)
  })
})

describe('SLA_INFORMATION, answered from the official sla_days', () => {
  it('THE NUMBER COMES FROM THE MASTER, NOT FROM THIS TEST', () => {
    const out = answerCitizenTopic('pipeline leakage kitne din mein theek hogi', 'en', deps)
    assert.equal(out.intent, 'SLA_INFORMATION')
    const row = categories.find((entry) => entry.category_id === out.categoryId)
    assert.ok(row, `the answer must name a real category id, got ${out.categoryId}`)
    assert.ok(out.text.includes(String(row.sla_days)), `${out.text} should quote ${row.sla_days}`)
  })

  it('SIBLINGS THAT DISAGREE GET A RANGE, NOT A PICK', () => {
    // 'Water Supply' is three rows at 3, 5 and 2 days. Naming one of them
    // would be a promise the master does not make.
    const out = route('Water supply complaint solve hone mein kitna time lagega?')
    assert.equal(out.intent, 'SLA_INFORMATION', JSON.stringify(out))
    const water = categories.filter((row) => row.category === 'Water Supply')
    const days = water.map((row) => Number(row.sla_days)).sort((a, b) => a - b)
    assert.ok(days.length > 1 && days[0] !== days[days.length - 1], 'fixture check')
    assert.ok(out.text.includes(String(days[0])), out.text)
    assert.ok(out.text.includes(String(days[days.length - 1])), out.text)
    assert.equal(out.topic.categoryId, null, 'no single category may be claimed')
  })

  it('and a word the master does not use gets no number at all', () => {
    // The master says 'waste'; a citizen says 'garbage'. Inventing a window
    // here would be worse than saying it depends.
    const out = answerCitizenTopic('garbage complaint kitne din mein solve hogi', 'en', deps)
    assert.equal(out.intent, 'SLA_INFORMATION')
    assert.equal(out.categoryId, null)
    assert.ok(!/\b\d+\s*(day|days)/i.test(out.text), out.text)
  })

  it('never promises a date when no category can be identified', () => {
    const out = answerCitizenTopic('kitna time lagega', 'en', deps)
    if (out) {
      assert.equal(out.categoryId ?? null, null)
      assert.ok(!/\b\d+\s*(day|days|दिन|दिवस)/i.test(out.text), out.text)
    }
  })
})

describe('RESOLUTION_DISPUTE: reopening is explained, not confused with filing', () => {
  it('"Complaint reopen kaise karu?" IS NOT ANSWERED WITH HOW-TO-FILE', () => {
    const out = route('Complaint reopen kaise karu?')
    assert.equal(out.intent, 'RESOLUTION_DISPUTE', JSON.stringify(out))
    assert.match(out.text, /reopen|दोबारा|पुन्हा/i)
  })

  it('in all three languages', () => {
    for (const [message, language] of [
      ['how do I reopen my complaint', 'en'],
      ['मैं अपनी शिकायत दोबारा कैसे खुलवाऊँ', 'hi'],
      ['माझी तक्रार पुन्हा कशी उघडायची', 'mr'],
    ]) {
      const out = answerCitizenTopic(message, language, deps)
      assert.ok(out, message)
      assert.equal(out.intent, 'RESOLUTION_DISPUTE', message)
    }
  })

  it('and it describes the real route, not an invented one', () => {
    const out = answerCitizenTopic('complaint reopen kaise karu', 'en', deps)
    // POST /api/my/grievances/:id/reopen exists and is ownership-checked.
    assert.match(out.text, /resolved/i)
  })
})

describe('EVIDENCE_INFORMATION: photo questions are answered', () => {
  it('"Kya mai photo upload kar sakti hu?" is answered without a model', () => {
    const out = route('Kya mai photo upload kar sakti hu?')
    assert.equal(out.intent, 'EVIDENCE_INFORMATION', JSON.stringify(out))
    assert.match(out.text, /photo|फ़ोटो|फोटो/i)
  })

  it('in Hindi and Marathi too', () => {
    assert.equal(answerCitizenTopic('क्या मैं फोटो जोड़ सकता हूँ', 'hi', deps)?.intent, 'EVIDENCE_INFORMATION')
    assert.equal(answerCitizenTopic('मी फोटो जोडू शकतो का', 'mr', deps)?.intent, 'EVIDENCE_INFORMATION')
  })
})

describe('STATUS_MEANING: a status word is explained, not filed', () => {
  it('"What does In Progress mean?" IS NOT A COMPLAINT', () => {
    const out = route('What does In Progress mean?')
    assert.notEqual(out.intent, 'NEW_COMPLAINT', JSON.stringify(out))
    assert.equal(out.intent, 'STATUS_MEANING')
  })

  it('and the four real statuses are the ones explained', () => {
    for (const word of ['open', 'in progress', 'resolved', 'escalated']) {
      const out = answerCitizenTopic(`what does ${word} mean`, 'en', deps)
      assert.ok(out, word)
      assert.equal(out.intent, 'STATUS_MEANING', word)
    }
  })
})

describe('OUT_OF_SCOPE: a question this portal cannot answer is refused', () => {
  it('"What is the capital of France?" DOES NOT BECOME A GRIEVANCE', () => {
    const out = route('What is the capital of France?')
    assert.notEqual(out.intent, 'NEW_COMPLAINT')
    assert.equal(out.intent, 'OUT_OF_SCOPE', JSON.stringify(out))
  })

  it('and the refusal says what this assistant IS for', () => {
    const out = answerCitizenTopic('who won the cricket match yesterday', 'en', deps)
    assert.equal(out.intent, 'OUT_OF_SCOPE')
    assert.match(out.text, /civic|complaint/i)
  })

  it('A CIVIC PROBLEM IS NEVER REFUSED AS OUT OF SCOPE', () => {
    for (const message of [
      'paani nahi aa raha hai',
      'street light not working near the bus stop',
      'garbage not collected in ward 4',
      'Mujhe pani ki complaint karni hai',
    ]) {
      const out = answerCitizenTopic(message, 'en', deps)
      assert.ok(
        out === null || out.intent !== 'OUT_OF_SCOPE',
        `${message} must not be refused`,
      )
    }
  })
})

// ===========================================================================
// The 20 regression scenarios, end to end through the router
// ===========================================================================

describe('THE TWENTY SCENARIOS: no ordinary question creates a complaint', () => {
  const SCENARIOS = [
    ['Hi', 'SMALL_TALK'],
    ['Namaste', 'SMALL_TALK'],
    ['नमस्कार', 'SMALL_TALK'],
    ['Mujhe pani ki complaint karni hai', 'NEW_COMPLAINT'],
    ['Complaint register kaise karu?', 'COMPLAINT_PROCESS'],
    ['Meri complaint abhi kahan tak pahunchi?', 'COMPLAINT_HISTORY'],
    ['GRV-2026-1048 ka status kya hai', 'TICKET_LOOKUP'],
    ['What does In Progress mean?', 'STATUS_MEANING'],
    ['Meri complaint abhi tak solve kyu nahi hui?', 'COMPLAINT_HISTORY'],
    ['Complaint reopen kaise karu?', 'RESOLUTION_DISPUTE'],
    ['Streetlight complaint kis department mein jayegi?', 'DEPARTMENT_INFORMATION'],
    ['Kya mai photo upload kar sakti hu?', 'EVIDENCE_INFORMATION'],
    ['मेरी शिकायत की प्रक्रिया क्या है', 'COMPLAINT_PROCESS'],
    ['माझ्या तक्रारीची प्रक्रिया काय आहे', 'COMPLAINT_PROCESS'],
    ['meri compalint ka stats kya hai', 'COMPLAINT_HISTORY'],
    ['show all my complaints', 'COMPLAINT_HISTORY'],
    ['What is the capital of France?', 'OUT_OF_SCOPE'],
    ['Water supply complaint solve hone mein kitna time lagega?', 'SLA_INFORMATION'],
    ['street light not working near the bus stop', 'NEW_COMPLAINT'],
    ['garbage not collected in ward 4', 'NEW_COMPLAINT'],
  ]

  for (const [message, expected] of SCENARIOS) {
    it(`"${message}" -> ${expected}`, () => {
      const out = route(message)
      assert.equal(out.intent, expected, `got ${out.intent}`)
    })
  }

  it('AND ONLY THE THREE REAL COMPLAINTS REACH INTAKE', () => {
    const filed = SCENARIOS.filter(([message]) => route(message).intent === 'NEW_COMPLAINT')
    assert.equal(filed.length, 3, filed.map(([m]) => m).join(' | '))
  })
})

describe('nothing in the complaint flow was weakened', () => {
  it('a real complaint still builds a draft and still asks for what is missing', () => {
    const out = route('Mujhe pani ki complaint karni hai')
    assert.equal(out.intent, 'NEW_COMPLAINT')
    assert.ok(out.missing.length > 0, 'it must still ask for the location')
    assert.ok(out.draft.description)
  })

  it('a ticket id still wins over every topic', () => {
    assert.equal(route('GRV-2026-1048 ka status kya hai').intent, 'TICKET_LOOKUP')
    assert.equal(route('mere complaints GRV-2026-1048 reopen kaise karu').intent, 'TICKET_LOOKUP')
  })

  it('and answerCitizenTopic never throws, whatever it is handed', () => {
    for (const message of [null, undefined, 42, {}, [], '', '   ', 'constructor', '__proto__']) {
      assert.doesNotThrow(() => answerCitizenTopic(message, 'en', deps))
    }
    assert.doesNotThrow(() => answerCitizenTopic('hello', 'en', null))
    assert.doesNotThrow(() => answerCitizenTopic('hello', 'xx', deps))
  })
})
