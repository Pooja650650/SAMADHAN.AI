import { normalise } from './citizenIntent.js'
import { ticketFromText } from '../citizen.js'

// ---------------------------------------------------------------------------
// THE QUESTIONS A CITIZEN ASKS THAT ARE NOT COMPLAINTS.
//
// WHY THIS MODULE EXISTS. Complaint intake is the FALLTHROUGH branch of
// routes/chat.js: agents/complaintDraft.js appends anything no earlier branch
// claimed to a complaint description. Two of the branches that could have
// claimed an ordinary question - small talk and the general-question path -
// are vetoed by hasComplaintSignal(), and 'complaint', 'shikayat' and 'तक्रार'
// are themselves fault tokens. So a citizen asking
//
//     "Streetlight complaint kis department mein jayegi?"
//
// was not answered: it became a COMPLETE complaint draft, because 'mein' is a
// place marker and "kis department" was filed as their address. The next thing
// they saw was "shall I submit this?".
//
// Measured over the real classifier chain before this module existed: six of
// twenty ordinary citizen questions were misrouted, three into intake.
//
// SIX TOPICS, ALL ANSWERED FROM WRITTEN TEXT OR OFFICIAL DATA:
//
//   DEPARTMENT_INFORMATION   which department owns this kind of problem
//   SLA_INFORMATION          how long that kind of case is allowed to take
//   RESOLUTION_DISPUTE       how to reopen a case the citizen is not happy with
//   EVIDENCE_INFORMATION     whether and how photographs may be attached
//   STATUS_MEANING           what 'In progress' and the other statuses mean
//   OUT_OF_SCOPE             a question this portal has no business answering
//
// WHAT THIS MODULE WILL NOT DO:
//
//   * It never names a department or a number of days it cannot read from the
//     official Category Master and Department Directory. When the lookups are
//     missing or the category is unclear it says so, in writing, rather than
//     guessing - the same fail-closed rule policy/categoryResolver.js follows.
//   * It never claims a case has been reopened, resolved or submitted. It
//     explains; the authenticated routes act.
//   * It refuses a message that names a ticket, because routes/chat.js answers
//     those deterministically from the database and must keep doing so.
//   * It refuses a message that describes a civic PROBLEM, so a complaint can
//     never be answered with a leaflet.
//
// Pure: no database handle, no clock, no network, no model. The caller passes
// the lookups it already holds.
// ---------------------------------------------------------------------------

/** The topics this module can answer. */
export const CITIZEN_TOPICS = Object.freeze([
  'DEPARTMENT_INFORMATION',
  'SLA_INFORMATION',
  'RESOLUTION_DISPUTE',
  'EVIDENCE_INFORMATION',
  'STATUS_MEANING',
  'OUT_OF_SCOPE',
])

const pick = (table, language) => table[language] ?? table.en

const includesAny = (text, phrases) => phrases.some((phrase) => text.includes(phrase))

// ---------------------------------------------------------------------------
// A CIVIC PROBLEM IS NEVER A TOPIC QUESTION.
//
// "paani nahi aa raha hai" must reach intake even though it contains 'paani',
// which is also how a citizen names the water department. The guard is the
// same shape guidanceFor() uses: a message that names a category AND says
// something is wrong is a complaint, whatever else it looks like.
//
// Deliberately NOT hasComplaintSignal(): that function treats the word
// 'complaint' itself as a fault signal, which is precisely what made every
// question below unanswerable.
// ---------------------------------------------------------------------------
const TROUBLE_WORDS = [
  'nahi aa raha', 'nahi aa rahi', 'not working', 'no water', 'no power',
  'nahi aata', 'nahi aati', 'band hai', 'kharab hai', 'tuta hua', 'overflowing',
  'leaking', 'blocked', 'broken', 'येत नाही', 'नहीं आ रहा', 'बंद आहे', 'खराब आहे',
  // BARE NEGATION, which is how most of these are actually written.
  // "kitne din se pani nahi hai" is a COMPLAINT phrased as a time question:
  // it contains 'kitne din', so it reached the SLA branch and was answered
  // with a leaflet about response windows instead of starting a complaint.
  // One of the three cases citizenReplies.js already documents for the same
  // collision; caught here by the words that say something is wrong rather
  // than by the words that ask.
  'nahi hai', 'nahi hain', 'nahi mil', 'nahi aaya', 'nahi hua', 'nahi ho raha',
  'nahi ata', 'nahi yet', 'nahiye', 'not available', 'no supply',
  'नहीं है', 'नहीं हैं', 'नहीं मिल', 'नाही आहे', 'नाही मिळत', 'येत नाहीत',
]

// A list of interrogatives was tried here as an extra gate and REMOVED. It
// cost more than it bought: Marathi asks with a trailing 'का' and Hindi with
// 'सकता हूँ', neither of which is a question word, so requiring one left
// ordinary questions unanswered. The guard that does the work is the
// trouble-word check above - a message describing something broken is handed
// back to intake, and a topic word in what remains is a question about that
// topic. complaintDraft.js keeps its own interrogative list for a different
// job: refusing to read a question as an address.

// ---------------------------------------------------------------------------
// Topic vocabularies. Latin phrases are matched as substrings of the
// normalised text; Devanagari entries are stems, for the reason
// agents/citizenIntent.js gives - JavaScript has no \b that recognises it.
// ---------------------------------------------------------------------------

const DEPARTMENT_PHRASES = [
  'department', 'vibhag', 'vibhaag', 'mahkama', 'mehkma', 'office', 'kaun sa vibhag',
  'विभाग', 'खाते', 'कार्यालय', 'महकमा',
]

const WHERE_TO_COMPLAIN_PHRASES = [
  'kahan karni', 'kahan karu', 'kahan jayegi', 'kaha jayegi', 'kisko karni',
  'kisse karni', 'kuthe karaychi', 'kuthe karavi', 'where do i complain',
  'where should i complain', 'who handles', 'who looks after', 'which department',
  'कुठे करायची', 'कुठे तक्रार', 'कहाँ करनी', 'कहां शिकायत', 'किसको',
]

const SLA_PHRASES = [
  'kitna time', 'kitne din', 'kitna samay', 'kitne dino', 'kiti divas', 'kiti vel',
  'how long', 'how many days', 'how much time', 'time lagega', 'time lagta',
  'deadline', 'sla', 'kab tak', 'kadhi paryant',
  'कितना समय', 'कितने दिन', 'किती दिवस', 'कब तक', 'किती वेळ', 'मुदत',
]

// Each entry is matched on its own, never as a fixed two-word pair: a citizen
// writes "पुन्हा कशी उघडायची", not "पुन्हा उघड", and a pair would miss it.
const REOPEN_PHRASES = [
  'reopen', 're-open', 'reopning', 'open again', 'not satisfied', 'unsatisfied',
  'dobara', 'dubara', 'phir se', 'punha', 'punhaa',
  'santusht nahi', 'samadhan nahi', 'dispute', 'appeal', 'complain again',
  'khulwa', 'khulva', 'ughad', 'ugad',
  'दोबारा', 'दुबारा', 'फिर से', 'पुन्हा', 'उघड', 'खुलवा', 'खोलव',
  'समाधान नहीं', 'असमाधान', 'समाधान झाले नाही',
]

const EVIDENCE_PHRASES = [
  'photo', 'photos', 'photograph', 'picture', 'image', 'foto', 'phota',
  'evidence', 'proof', 'saboot', 'sabut', 'purava', 'attach', 'upload',
  'फोटो', 'फ़ोटो', 'छायाचित्र', 'सबूत', 'पुरावा', 'चित्र',
]

/** The four real statuses, and how a citizen might name each. */
const STATUS_WORDS = Object.freeze({
  open: ['open', 'khuli', 'khula', 'खुली', 'खुला'],
  'in-progress': ['in progress', 'in-progress', 'inprogress', 'progress', 'pragati', 'pragatit', 'प्रगति', 'प्रगती'],
  resolved: ['resolved', 'solved', 'nipatara', 'nistarit', 'nikali', 'निस्तारित', 'निकाली', 'हल'],
  escalated: ['escalated', 'escalate', 'uchch star', 'varisht', 'उच्च स्तर', 'वरिष्ठ'],
})

const MEANING_PHRASES = [
  'mean', 'means', 'meaning', 'matlab', 'kya hota', 'kya hai iska',
  'mhanje', 'arth', 'मतलब', 'अर्थ', 'म्हणजे', 'का अर्थ',
]

/**
 * Subjects this portal has no business answering.
 *
 * DELIBERATELY SHORT AND DELIBERATELY NOT ABOUT CIVIC LIFE. A false positive
 * here refuses a citizen with a real problem, which is far worse than
 * answering one stray trivia question. Every entry is a subject no municipal
 * grievance portal could ever be the right source for.
 */
const OUT_OF_SCOPE_SUBJECTS = [
  'capital of', 'cricket', 'football', 'movie', 'film', 'song', 'recipe', 'weather forecast',
  'stock price', 'share market', 'bitcoin', 'horoscope', 'rashifal', 'joke', 'shayari',
  'who won', 'president of', 'prime minister of', 'population of', 'translate',
  'math', 'calculate', 'write a poem', 'write code',
]

// ---------------------------------------------------------------------------
// Written answers. Every one of them is true of this system as built.
// ---------------------------------------------------------------------------

const DEPARTMENT_KNOWN = {
  en: (dept, subject) =>
    `A ${subject} complaint goes to the ${dept}. File it here and it is routed there automatically — you do not need to contact them yourself.`,
  hi: (dept, subject) =>
    `${subject} से जुड़ी शिकायत ${dept} को जाती है। आप यहीं दर्ज कीजिए, वह अपने-आप वहाँ भेज दी जाएगी — आपको अलग से संपर्क करने की ज़रूरत नहीं।`,
  mr: (dept, subject) =>
    `${subject} संबंधीची तक्रार ${dept} कडे जाते. तुम्ही इथेच नोंदवा, ती आपोआप तिथे पाठवली जाईल — तुम्हाला वेगळा संपर्क करण्याची गरज नाही.`,
}

const DEPARTMENT_UNKNOWN = {
  en: 'Tell me what the problem is — water, a streetlight, a road, garbage, drainage — and I will tell you which department handles it. The complaint is routed automatically once you file it.',
  hi: 'बताइए समस्या क्या है — पानी, स्ट्रीटलाइट, सड़क, कचरा, नाली — मैं बता दूँगा कि वह किस विभाग की है। शिकायत दर्ज होते ही अपने-आप सही विभाग को चली जाती है।',
  mr: 'समस्या काय आहे ते सांगा — पाणी, पथदिवा, रस्ता, कचरा, गटार — मी सांगेन ती कोणत्या विभागाची आहे. तक्रार नोंदवताच ती आपोआप योग्य विभागाकडे जाते.',
}

const SLA_KNOWN = {
  en: (days, subject) =>
    `A ${subject} complaint has a ${days}-day response window in the official category list. Your ticket shows the deadline that applies to it. If that window passes the case is flagged as overdue and escalated for priority review.`,
  hi: (days, subject) =>
    `आधिकारिक सूची में ${subject} शिकायत के लिए ${days} दिन की अवधि तय है। आपके टिकट पर उसी की समय-सीमा दिखती है। अवधि बीत जाए तो मामला विलंबित मानकर उच्च स्तर पर भेजा जाता है।`,
  mr: (days, subject) =>
    `अधिकृत यादीत ${subject} तक्रारीसाठी ${days} दिवसांची मुदत आहे. तुमच्या तिकटावर तीच मुदत दिसते. मुदत संपली तर प्रकरण विलंबित मानून वरिष्ठ स्तरावर पाठवले जाते.`,
}

const SLA_RANGE = {
  en: (low, high, subject) =>
    `${subject} complaints have windows between ${low} and ${high} days in the official category list, depending on the exact problem. Your ticket shows the one that applies to your case. Past that window a case is flagged as overdue and escalated.`,
  hi: (low, high, subject) =>
    `आधिकारिक सूची में ${subject} से जुड़ी शिकायतों की अवधि ${low} से ${high} दिन तक है — समस्या के ठीक प्रकार पर निर्भर। आपके टिकट पर आपके मामले की समय-सीमा दिखती है। अवधि बीतने पर मामला विलंबित मानकर उच्च स्तर पर भेजा जाता है।`,
  mr: (low, high, subject) =>
    `अधिकृत यादीत ${subject} संबंधीच्या तक्रारींची मुदत ${low} ते ${high} दिवस आहे — नेमक्या समस्येवर अवलंबून. तुमच्या तिकटावर तुमच्या प्रकरणाची मुदत दिसते. मुदत संपल्यावर प्रकरण विलंबित मानून वरिष्ठ स्तरावर पाठवले जाते.`,
}

const SLA_UNKNOWN = {
  en: 'Every category has its own response window, set in the official category list — so the answer depends on what the problem is. Tell me the kind of problem, or open the ticket: it shows the deadline that applies to it.',
  hi: 'हर श्रेणी की अपनी समय-सीमा है, जो आधिकारिक सूची में तय है — इसलिए जवाब इस पर निर्भर करता है कि समस्या क्या है। समस्या बता दीजिए, या अपना टिकट खोलिए: उस पर उसी की समय-सीमा दिखती है।',
  mr: 'प्रत्येक प्रकाराची स्वतःची मुदत आहे, ती अधिकृत यादीत ठरलेली आहे — त्यामुळे उत्तर समस्येवर अवलंबून आहे. समस्या सांगा, किंवा तुमचे तिकट उघडा: त्यावर तीच मुदत दिसते.',
}

const REOPEN = {
  en: 'If a complaint was marked resolved and the problem is still there, you can reopen it. Open the complaint under My Complaints and choose to reopen it, giving the reason. It goes back to the same department with your reason attached — nothing you have already sent is lost.',
  hi: 'अगर शिकायत निस्तारित दिखा दी गई है पर समस्या अब भी है, तो आप उसे दोबारा खुलवा सकते हैं। "मेरी शिकायतें" में जाकर वह शिकायत खोलिए और कारण बताते हुए उसे फिर से खोलिए। वह उसी विभाग को आपके कारण के साथ वापस चली जाती है — पहले भेजा हुआ कुछ भी नहीं मिटता।',
  mr: 'तक्रार निकाली दाखवली असेल पण समस्या अजून असेल, तर तुम्ही ती पुन्हा उघडू शकता. "माझ्या तक्रारी" मध्ये जाऊन ती तक्रार उघडा आणि कारण देऊन पुन्हा उघडा. ती त्याच विभागाकडे तुमच्या कारणासह परत जाते — आधी पाठवलेले काहीही हरवत नाही.',
}

const EVIDENCE = {
  en: 'Yes. You can attach photographs to a complaint after you file it — open it under My Complaints and add them there. Photographs are private: only the officer of the department handling your case can open them, and location data is removed from the picture before it is sent.',
  hi: 'हाँ। शिकायत दर्ज करने के बाद आप उसमें फ़ोटो जोड़ सकते हैं — "मेरी शिकायतें" में वह शिकायत खोलकर जोड़िए। फ़ोटो निजी रहती हैं: उन्हें सिर्फ़ उसी विभाग का अधिकारी देख सकता है, और भेजने से पहले तस्वीर से लोकेशन की जानकारी हटा दी जाती है।',
  mr: 'होय. तक्रार नोंदवल्यानंतर तुम्ही त्यात फोटो जोडू शकता — "माझ्या तक्रारी" मध्ये ती तक्रार उघडून जोडा. फोटो खाजगी राहतात: ते फक्त त्याच विभागाचा अधिकारी पाहू शकतो, आणि पाठवण्यापूर्वी फोटोतून ठिकाणाची माहिती काढून टाकली जाते.',
}

const STATUS_MEANING = {
  open: {
    en: 'Open means the complaint has been registered and sent to the department, and work on it has not started yet.',
    hi: 'खुली का मतलब है शिकायत दर्ज होकर विभाग तक पहुँच गई है, पर उस पर काम शुरू नहीं हुआ।',
    mr: 'खुली म्हणजे तक्रार नोंदवून विभागाकडे पोहोचली आहे, पण तिच्यावर काम सुरू झालेले नाही.',
  },
  'in-progress': {
    en: 'In progress means the department has taken the complaint up and is working on it. The deadline on your ticket still applies.',
    hi: 'प्रगति पर का मतलब है विभाग ने शिकायत हाथ में ली है और उस पर काम कर रहा है। आपके टिकट की समय-सीमा तब भी लागू रहती है।',
    mr: 'प्रगतीत म्हणजे विभागाने तक्रार हाती घेतली आहे आणि तिच्यावर काम सुरू आहे. तुमच्या तिकटाची मुदत तरीही लागू राहते.',
  },
  resolved: {
    en: 'Resolved means an officer has approved a reply and closed the case. If the problem is still there, you can reopen it.',
    hi: 'निस्तारित का मतलब है किसी अधिकारी ने जवाब मंज़ूर करके मामला बंद कर दिया है। समस्या अब भी हो तो आप उसे दोबारा खुलवा सकते हैं।',
    mr: 'निकाली म्हणजे अधिकाऱ्याने उत्तर मंजूर करून प्रकरण बंद केले आहे. समस्या अजून असेल तर तुम्ही ती पुन्हा उघडू शकता.',
  },
  escalated: {
    en: 'Escalated means the case passed its deadline or needed urgent attention, so it was flagged for priority review. It stays with the same department.',
    hi: 'उच्च स्तर पर का मतलब है मामला समय-सीमा पार कर गया या उसे तुरंत ध्यान चाहिए था, इसलिए उसे प्राथमिकता समीक्षा के लिए चिह्नित किया गया। वह उसी विभाग के पास रहता है।',
    mr: 'वरिष्ठ स्तरावर म्हणजे प्रकरण मुदत ओलांडून गेले किंवा त्याला तातडीचे लक्ष हवे होते, म्हणून ते प्राधान्य आढाव्यासाठी चिन्हांकित केले. ते त्याच विभागाकडेच राहते.',
  },
}

const OUT_OF_SCOPE = {
  en: 'I can only help with civic complaints — water, drainage, roads, streetlights, sanitation and the other municipal services this portal covers. I cannot answer that one. If you have a civic problem, describe it and I will take it from there.',
  hi: 'मैं सिर्फ़ नागरिक शिकायतों में मदद कर सकता हूँ — पानी, नाली, सड़क, स्ट्रीटलाइट, सफ़ाई और इस पोर्टल में आने वाली दूसरी नगरपालिका सेवाएँ। इसका जवाब मैं नहीं दे सकता। कोई नागरिक समस्या हो तो बताइए, आगे मैं सँभाल लूँगा।',
  mr: 'मी फक्त नागरी तक्रारींमध्ये मदत करू शकतो — पाणी, गटार, रस्ते, पथदिवे, स्वच्छता आणि या पोर्टलमध्ये येणाऱ्या इतर नगरपालिका सेवा. याचे उत्तर मी देऊ शकत नाही. नागरी समस्या असेल तर सांगा, पुढे मी बघतो.',
}

// ---------------------------------------------------------------------------
// Reading the official data. NOTHING below invents a value.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// FINDING THE MASTER ROWS A QUESTION IS ABOUT.
//
// WHY NOT policy/categoryResolver.js. That resolver decides which category a
// COMPLAINT is filed under, so it is deliberately conservative: it needs two
// matching tokens and a clear margin, and it answers NONE for every question
// shape measured here - "Streetlight complaint kis department mein jayegi?"
// included. Loosening it to answer questions would loosen it for filing too,
// which is exactly the safety property it exists to hold.
//
// WHY NOT complaintDraft's extractCategory EITHER. Its vocabulary is the
// citizen-facing option list, and it DISAGREES with the official master:
// measured, 'streetlight' resolves there to 'Infrastructure' -> Public Works,
// while the master puts 'Streetlight not working' in C009 -> Electricity
// Distribution Department. Answering from that mapping would tell a citizen
// the wrong department in the system's own voice.
//
// SO THIS MATCHES THE MASTER'S OWN WORDS, and only ever to ANSWER. It never
// writes a category to a grievance and never reaches the policy gate, so a
// single distinctive word is enough evidence for a sentence - and when the
// rows it finds disagree about the department, it says nothing rather than
// choosing. Sensitive rows are skipped: those cases go to a human, and
// quoting their window here would read as a promise.
// ---------------------------------------------------------------------------

const MIN_SUBJECT_WORD = 4

/**
 * Words a citizen uses to ASK, which the master also happens to contain.
 *
 * C028 is 'District Coordination / Complaint routed to wrong department'. Both
 * of its distinctive words are the words in the question itself, so
 * "Streetlight complaint kis department mein jayegi?" scored C028 at two hits
 * and C009 at one - and the citizen was told their streetlight belonged to the
 * District Grievance Coordination Cell. Measured.
 */
const ASKING_WORDS = new Set([
  'complaint', 'complaints', 'grievance', 'grievances', 'department', 'departments',
  'shikayat', 'takrar', 'vibhag', 'ticket', 'status', 'routed', 'wrong',
  'शिकायत', 'तक्रार', 'विभाग',
])

/**
 * The master's own words for one row, long enough to be distinctive.
 *
 * A SET, NOT A LIST. 'Water Supply / Irregular water supply' repeats both of
 * its category words, so counting the list scored C004 at four where its two
 * siblings scored three and two - and a question about water supply in general
 * was answered with C004's five-day window as though it were the only row.
 */
function rowWords(row) {
  return new Set(
    normalise(`${row.category ?? ''} ${row.subcategory ?? ''}`)
      .split(' ')
      .filter((word) => word.length >= MIN_SUBJECT_WORD && !ASKING_WORDS.has(word)),
  )
}

const isSensitiveRow = (row) => row?.sensitive === true || row?.sensitive === 'True'

/**
 * Every non-sensitive master row whose own vocabulary this question uses.
 *
 * @returns {Array<object>} possibly empty, never null
 */
function masterRowsFor(text, lookups) {
  if (!lookups || lookups.ready !== true) return []

  let rows = []
  try {
    rows = typeof lookups.getAllCategories === 'function' ? lookups.getAllCategories() : []
  } catch {
    return []
  }
  if (!Array.isArray(rows) || rows.length === 0) return []

  const asked = new Set(
    normalise(text)
      .split(' ')
      .filter((word) => word.length >= MIN_SUBJECT_WORD && !ASKING_WORDS.has(word)),
  )
  if (asked.size === 0) return []

  const scored = []
  for (const row of rows) {
    if (isSensitiveRow(row)) continue
    let hits = 0
    for (const word of rowWords(row)) if (asked.has(word)) hits += 1
    if (hits > 0) scored.push({ row, hits })
  }
  if (scored.length === 0) return []

  // Only the rows that matched BEST. A question that names 'water' matches all
  // three Water Supply rows equally; one that names 'pipeline leakage' matches
  // C003 more closely, and the weaker siblings are dropped.
  const best = Math.max(...scored.map((entry) => entry.hits))
  return scored.filter((entry) => entry.hits === best).map((entry) => entry.row)
}

/**
 * Answer a citizen's information question, or null if this is not one.
 *
 * @param {unknown} message  whatever the citizen typed
 * @param {'en'|'hi'|'mr'} language  the language already chosen by the route
 * @param {{lookups?: object}} deps  the official lookups the caller holds
 * @returns {{intent: string, text: string, categoryId?: string|null,
 *            departmentId?: string|null}|null} frozen, or null
 */
export function answerCitizenTopic(message, language = 'en', deps = {}) {
  if (typeof message === 'symbol') return null
  const text = normalise(message)
  if (text === '') return null

  // A named ticket belongs to the deterministic lookup in routes/chat.js.
  if (ticketFromText(text)) return null

  const lookups = deps?.lookups ?? null

  // --- OUT_OF_SCOPE, checked first and narrowly ----------------------------
  if (includesAny(text, OUT_OF_SCOPE_SUBJECTS)) {
    return Object.freeze({ intent: 'OUT_OF_SCOPE', text: pick(OUT_OF_SCOPE, language) })
  }

  // --- a described problem is a complaint, not a question ------------------
  // Checked before every topic below so a leaflet can never answer a citizen
  // who is reporting something broken.
  if (includesAny(text, TROUBLE_WORDS)) return null

  // --- RESOLUTION_DISPUTE --------------------------------------------------
  if (includesAny(text, REOPEN_PHRASES)) {
    return Object.freeze({ intent: 'RESOLUTION_DISPUTE', text: pick(REOPEN, language) })
  }

  // --- EVIDENCE_INFORMATION ------------------------------------------------
  //
  // NO INTERROGATIVE IS REQUIRED. Marathi asks with a trailing 'का' and Hindi
  // with 'सकता हूँ', neither of which is a question WORD, so requiring one
  // left "मी फोटो जोडू शकतो का" unanswered. The guard that matters is the
  // trouble-word check above: a message that describes something broken has
  // already been handed back to intake, so a photograph word in what remains
  // is a question about photographs.
  if (includesAny(text, EVIDENCE_PHRASES)) {
    return Object.freeze({ intent: 'EVIDENCE_INFORMATION', text: pick(EVIDENCE, language) })
  }

  // --- STATUS_MEANING ------------------------------------------------------
  if (includesAny(text, MEANING_PHRASES)) {
    for (const [status, words] of Object.entries(STATUS_WORDS)) {
      if (includesAny(text, words)) {
        return Object.freeze({
          intent: 'STATUS_MEANING',
          text: pick(STATUS_MEANING[status], language),
          status,
        })
      }
    }
  }

  // --- SLA_INFORMATION -----------------------------------------------------
  if (includesAny(text, SLA_PHRASES)) {
    const rows = masterRowsFor(text, lookups)
    const days = [
      ...new Set(
        rows
          .map((row) => Number(row.sla_days))
          .filter((value) => Number.isFinite(value) && value > 0),
      ),
    ].sort((a, b) => a - b)

    if (rows.length > 0 && days.length === 1) {
      return Object.freeze({
        intent: 'SLA_INFORMATION',
        text: pick(SLA_KNOWN, language)(days[0], rows[0].category),
        categoryId: rows.length === 1 ? rows[0].category_id ?? null : null,
      })
    }

    // SIBLINGS THAT DISAGREE GET A RANGE, NOT A PICK. 'Water Supply' is three
    // rows at 3, 5 and 2 days; naming one of them would be a promise the
    // master does not make. Both ends come from the master.
    if (days.length > 1) {
      return Object.freeze({
        intent: 'SLA_INFORMATION',
        text: pick(SLA_RANGE, language)(days[0], days[days.length - 1], rows[0].category),
        categoryId: null,
      })
    }

    // NO CATEGORY, NO NUMBER. A window the citizen cannot check is a promise
    // this system has not made.
    return Object.freeze({
      intent: 'SLA_INFORMATION',
      text: pick(SLA_UNKNOWN, language),
      categoryId: null,
    })
  }

  // --- DEPARTMENT_INFORMATION ----------------------------------------------
  if (includesAny(text, DEPARTMENT_PHRASES) || includesAny(text, WHERE_TO_COMPLAIN_PHRASES)) {
    const rows = masterRowsFor(text, lookups)
    const departments = [
      ...new Set(rows.map((row) => row.responsible_department).filter(Boolean)),
    ]

    // ONE DEPARTMENT OR NONE. Rows that disagree are not an answer, and
    // choosing between them would be the invention this module exists to
    // avoid.
    if (rows.length > 0 && departments.length === 1) {
      return Object.freeze({
        intent: 'DEPARTMENT_INFORMATION',
        text: pick(DEPARTMENT_KNOWN, language)(departments[0], rows[0].category),
        categoryId: rows.length === 1 ? rows[0].category_id ?? null : null,
        departmentId: rows[0].responsible_department_id ?? null,
      })
    }

    return Object.freeze({
      intent: 'DEPARTMENT_INFORMATION',
      text: pick(DEPARTMENT_UNKNOWN, language),
      categoryId: null,
      departmentId: null,
    })
  }

  return null
}
