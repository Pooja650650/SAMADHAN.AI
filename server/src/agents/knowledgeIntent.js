// ---------------------------------------------------------------------------
// DOES THIS QUESTION NEED THE OFFICIAL RULE BOOK?
//
// WHY A SECOND GATE, WHEN THE CHAT ROUTE ALREADY DECIDED THIS IS A QUESTION.
//
// routes/chat.js reaches its question branch only after small talk, ticket
// lookups and complaint intake have all been ruled out - so by the time this
// runs, the message really is a question. But "who built this app?" and "what
// documents do I need for a water connection?" are both questions, and only
// one of them has an answer in a government knowledge base.
//
// RETRIEVAL IS NOT FREE. It runs inside the citizen's HTTP request, on a
// synchronous database, and when a semantic provider is configured it also
// costs an outbound embedding call. Running it for every stray question would
// spend that on messages the corpus cannot answer, and would hand the model an
// empty evidence block to be confused by.
//
// SO THIS ASKS A NARROWER QUESTION: is the citizen asking about the PROCESS -
// how to do something, what is required, who is responsible, what the rules
// say? That is what the knowledge base contains.
//
// IT ERRS TOWARDS NOT RETRIEVING, AND THAT IS THE SAFE DIRECTION. A missed
// retrieval costs a less specific answer from a model that is already told not
// to invent rules. A spurious one costs latency and gives the model text that
// has nothing to do with the question. Neither is dangerous; the first is
// cheaper to be wrong about.
//
// MULTILINGUAL BY SHAPE, like agents/citizenIntent.js. A citizen may ask in
// Marathi, Hindi, Hinglish or English, and the question is the same question.
//
// Pure. No database, no model, no clock, no network, no imports.
// ---------------------------------------------------------------------------

/** Lowercased, punctuation stripped, whitespace collapsed, NFC. */
function normalise(value) {
  return String(value ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[.,!?;:'"`()[\]{}।॥]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Words that mark a question about PROCEDURE rather than about anything else.
 *
 * Latin entries are matched as WHOLE TOKENS. citizenIntent.js learned that
 * lesson expensively: `includes()` over short entries found 'nai' inside
 * "nainital" and 'band' inside "bandra".
 */
const PROCESS_TOKENS = new Set([
  // doing something
  'apply', 'applying', 'application', 'register', 'registering', 'registration',
  'submit', 'submitting', 'file', 'filing', 'lodge', 'lodging', 'process',
  'procedure', 'steps', 'step', 'form', 'forms',
  // what is needed
  'document', 'documents', 'documentation', 'proof', 'certificate', 'required',
  'requirement', 'requirements', 'eligible', 'eligibility', 'need', 'needed',
  'fee', 'fees', 'charge', 'charges', 'cost', 'payment',
  // the rules
  'rule', 'rules', 'policy', 'policies', 'law', 'act', 'regulation', 'guideline',
  'guidelines', 'norm', 'norms', 'circular', 'order',
  // time and responsibility
  'deadline', 'timeline', 'sla', 'duration', 'long', 'days', 'working',
  'department', 'departments', 'responsible', 'authority', 'officer', 'office',
  'jurisdiction', 'contact',
  // what happens next
  'escalate', 'escalation', 'appeal', 'followup', 'reopen', 'track', 'status',
  'resolved', 'rejected', 'pending', 'means', 'meaning',
  // Hinglish / Roman Marathi
  'kagad', 'kagadpatra', 'kagazat', 'prakriya', 'arj', 'niyam', 'kayda',
  'vibhag', 'khate', 'shulk', 'kiti', 'kasa', 'kashi', 'kase', 'kaise',
  'kagaz', 'zarur', 'lagel', 'lagte', 'lagtat',
])

/**
 * Devanagari stays a SUBSTRING match, as it does in citizenIntent.js:80-89.
 *
 * These are stems - 'कागदपत्र' covers कागदपत्रे and कागदपत्रांची - and
 * Devanagari has no word boundary JavaScript recognises. The collisions that
 * forced whole-token matching for Latin were all Latin.
 */
const PROCESS_STEMS_DEVANAGARI = [
  // doing something
  'अर्ज', 'नोंदण', 'नोंदव', 'प्रक्रिया', 'प्रकिया', 'पद्धत', 'फॉर्म', 'दाखल',
  // what is needed
  'कागद', 'कागज', 'दस्तऐवज', 'प्रमाणपत्र', 'पुरावा', 'आवश्यक', 'जरुरी', 'जरूरी',
  'लागत', 'लागेल', 'शुल्क', 'फी', 'पात्र',
  // the rules
  'नियम', 'कायद', 'कानून', 'धोरण', 'परिपत्रक', 'आदेश', 'तरतूद',
  // time and responsibility
  'मुदत', 'कालावधी', 'दिवस', 'विभाग', 'खाते', 'जबाबदार', 'अधिकारी', 'कार्यालय',
  // what happens next
  'पाठपुरावा', 'अपील', 'तक्रार कशी', 'स्थिती', 'निकाली', 'प्रलंबित',
]

/** Phrases that are questions about procedure however they are worded. */
const PROCESS_PHRASES = [
  'how do i', 'how can i', 'how to', 'what is the process', 'what do i need',
  'who handles', 'who is responsible', 'where do i', 'how many days',
  'how long does', 'what happens if', 'can i get',
  'kaise kare', 'kaise karu', 'kasa karu', 'kashi karu', 'kay lagel',
  'kya chahiye', 'kaun sa vibhag', 'kiti divas',
]

/**
 * Does answering this need the official knowledge base?
 *
 * @param {string} message the citizen's own words
 * @returns {boolean} true only when the question is about procedure
 */
export function needsOfficialKnowledge(message) {
  const text = normalise(message)
  if (text === '') return false

  for (const phrase of PROCESS_PHRASES) {
    if (text.includes(phrase)) return true
  }
  for (const word of text.split(' ')) {
    if (PROCESS_TOKENS.has(word)) return true
  }
  for (const stem of PROCESS_STEMS_DEVANAGARI) {
    if (text.includes(stem)) return true
  }
  return false
}

/** Exported so a test can assert the lists stay evidence rather than policy. */
export const KNOWLEDGE_INTENT_SIZES = Object.freeze({
  tokens: PROCESS_TOKENS.size,
  stems: PROCESS_STEMS_DEVANAGARI.length,
  phrases: PROCESS_PHRASES.length,
})
