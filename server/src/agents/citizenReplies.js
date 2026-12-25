// ---------------------------------------------------------------------------
// What the citizen assistant says when the answer is not a language problem.
//
// WHY WRITTEN SENTENCES RATHER THAN GENERATED ONES.
//
// Two separate reasons, and both were measured on the configured model rather
// than assumed.
//
// 1. CORRECTNESS. Asked in English the model is serviceable. Asked to write
//    Hindi it produced "मैं क्या लेखन करने की कोशिश करता हूं?" - not a
//    sentence - and in Marathi "पाण्याची तक्रार अधिकारी व विकासावर वेळात
//    सोडवली जाते", which is also not one. Asked how long a water complaint
//    takes it answered "typically within a few weeks", a service standard
//    nobody gave it. A portal that ships either of those to a citizen is
//    worse than one that ships a sentence a person wrote.
//
// 2. SPEED. A generated turn on this hardware costs between three and nineteen
//    seconds. These cost nothing. Most of a complaint-intake conversation is
//    "what is missing, ask for it" - a decision the backend already made - so
//    paying a model to phrase a question whose content is already decided buys
//    nothing and risks the two failures above.
//
// THE MODEL IS NOT REMOVED. It still answers open questions that no template
// covers; see routes/chat.js for exactly when. This module covers the parts of
// the conversation that are decided, not discussed.
//
// Every string here is written out per language. No template is machine
// translated at runtime and none is assembled from fragments, because a
// sentence stitched from fragments is how a portal ends up saying something
// nobody checked.
// ---------------------------------------------------------------------------

import { detectSmallTalk, hasComplaintSignal } from './citizenIntent.js'

/** The reply languages the portal supports. */
export const REPLY_LANGUAGES = Object.freeze(['en', 'hi', 'mr'])

/**
 * The languages this model may write PROSE in.
 *
 * English only, and that is a measurement rather than a preference - see the
 * samples at the top of this file. The remedy is a better model, not a better
 * prompt; several prompt shapes were tried and the Hindi stayed broken.
 *
 * Everything outside this list is still fully supported by the portal. It is
 * served from the written sentences below, which is why a Hindi-speaking
 * citizen loses no capability here, only the open-ended answer.
 */
export const MODEL_PROSE_LANGUAGES = Object.freeze(['en'])

/** May the model be asked to write to this citizen in this language? */
export function modelMayWrite(language) {
  return MODEL_PROSE_LANGUAGES.includes(language)
}

const pick = (table, language) => table[language] ?? table.en

/** Asked when a required complaint field is still empty. */
const FIELD_QUESTIONS = {
  description: {
    en: 'Please tell me what the problem is, in your own words.',
    hi: 'कृपया अपनी समस्या अपने शब्दों में बताइए।',
    mr: 'कृपया तुमची समस्या तुमच्या शब्दांत सांगा.',
  },
  location: {
    en: 'Where is this happening? An area, ward or nearby landmark is enough.',
    hi: 'यह समस्या कहाँ है? क्षेत्र, वार्ड या पास की कोई पहचान बता दीजिए।',
    mr: 'ही समस्या कुठे आहे? भाग, वॉर्ड किंवा जवळची खूण सांगितली तरी पुरेसे आहे.',
  },
  category: {
    en: 'What kind of problem is it — for example water supply, a streetlight or a road, garbage, electricity, or a safety issue?',
    hi: 'यह किस तरह की समस्या है — जैसे पानी की आपूर्ति, स्ट्रीटलाइट या सड़क, कचरा, बिजली, या सुरक्षा से जुड़ी बात?',
    mr: 'ही कोणत्या प्रकारची समस्या आहे — उदाहरणार्थ पाणीपुरवठा, पथदिवा किंवा रस्ता, कचरा, वीज, किंवा सुरक्षेचा प्रश्न?',
  },
}

/** The deterministic question for a missing field. */
export function questionFor(field, language = 'en') {
  const table = FIELD_QUESTIONS[field]
  return table ? pick(table, language) : null
}

/** Said once, when the citizen's first description has been understood. */
const ACKNOWLEDGEMENT = {
  en: 'Thank you — I have noted that.',
  hi: 'धन्यवाद — मैंने यह दर्ज कर लिया है।',
  mr: 'धन्यवाद — मी ते नोंदवले आहे.',
}

export function acknowledgement(language = 'en') {
  return pick(ACKNOWLEDGEMENT, language)
}

/** Shown with the completed draft, asking for a yes. */
const CONFIRM_PROMPT = {
  en: 'Here is your complaint as I have it. Please read it, then reply "yes" to file it, or tell me what to change.',
  hi: 'आपकी शिकायत इस तरह दर्ज होगी। कृपया इसे पढ़िए, फिर दर्ज करने के लिए "हाँ" लिखिए, या बताइए क्या बदलना है।',
  mr: 'तुमची तक्रार अशी नोंदवली जाईल. कृपया ती वाचा, नंतर नोंदवण्यासाठी "होय" लिहा, किंवा काय बदलायचे ते सांगा.',
}

export function confirmPrompt(language = 'en') {
  return pick(CONFIRM_PROMPT, language)
}

/** The citizen said yes. Said BEFORE the complaint is filed, never after. */
const CONFIRMED = {
  en: 'Thank you. Filing your complaint now.',
  hi: 'धन्यवाद। आपकी शिकायत दर्ज की जा रही है।',
  mr: 'धन्यवाद. तुमची तक्रार नोंदवली जात आहे.',
}

export function confirmedReply(language = 'en') {
  return pick(CONFIRMED, language)
}

/** The citizen said no. The draft is kept; nothing is filed. */
const DECLINED = {
  en: 'No problem — nothing has been filed. Tell me what you would like to change.',
  hi: 'कोई बात नहीं — कुछ भी दर्ज नहीं हुआ है। बताइए आप क्या बदलना चाहेंगे।',
  mr: 'हरकत नाही — काहीही नोंदवलेले नाही. तुम्हाला काय बदलायचे आहे ते सांगा.',
}

export function declinedReply(language = 'en') {
  return pick(DECLINED, language)
}

// ---------------------------------------------------------------------------
// GUIDANCE.
//
// The handful of things citizens ask that are not about their own complaint.
// Matched on keywords, answered from written text, and - this is the point -
// answered WITHOUT A SERVICE STANDARD THE PORTAL DOES NOT PUBLISH. The model,
// asked the first of these, replied "within a few weeks". It had been told no
// such thing. These answers describe the process, which is knowable, and
// decline to promise a date, which is not.
// ---------------------------------------------------------------------------
const GUIDANCE = [
  {
    id: 'timeline',
    keywords: [
      'how long', 'how many days', 'when will', 'time taken', 'kitna time', 'kitne din',
      'kab tak', 'कितना समय', 'कितने दिन', 'कब तक', 'किती वेळ', 'किती दिवस', 'कधी',
    ],
    text: {
      en: 'Each department has its own response window, and your ticket shows the one that applies once the complaint is filed. I cannot promise a date myself. You can see the current status any time by typing your ticket number here.',
      hi: 'हर विभाग की अपनी समय-सीमा होती है, और शिकायत दर्ज होने के बाद वह आपके टिकट पर दिखती है। मैं स्वयं कोई तारीख नहीं बता सकता। अपना टिकट नंबर यहाँ लिखकर आप कभी भी स्थिति देख सकते हैं।',
      mr: 'प्रत्येक विभागाची स्वतःची मुदत असते, आणि तक्रार नोंदवल्यानंतर ती तुमच्या तिकटावर दिसते. मी स्वतः कोणतीही तारीख सांगू शकत नाही. तुमचा तिकट क्रमांक इथे लिहून तुम्ही कधीही स्थिती पाहू शकता.',
    },
  },
  {
    id: 'after-filing',
    keywords: [
      'what happens', 'what next', 'after filing', 'aage kya', 'uske baad',
      'क्या होगा', 'आगे क्या', 'उसके बाद', 'पुढे काय', 'काय होईल',
    ],
    text: {
      en: 'Your complaint is classified, sent to the department that handles it, and assigned to an officer there. You get a ticket number straight away and can follow every update under My Complaints.',
      hi: 'आपकी शिकायत वर्गीकृत होती है, संबंधित विभाग को भेजी जाती है, और वहाँ एक अधिकारी को सौंपी जाती है। आपको तुरंत टिकट नंबर मिल जाता है और हर अपडेट "मेरी शिकायतें" में दिखता है।',
      mr: 'तुमची तक्रार वर्गीकृत होते, संबंधित विभागाकडे पाठवली जाते, आणि तिथे एका अधिकाऱ्याकडे सोपवली जाते. तुम्हाला लगेच तिकट क्रमांक मिळतो आणि प्रत्येक अपडेट "माझ्या तक्रारी" मध्ये दिसतो.',
    },
  },
  {
    id: 'track',
    keywords: [
      'track', 'status of', 'check status', 'ticket number', 'status kaise',
      'स्थिति', 'ट्रैक', 'टिकट नंबर', 'स्थिती', 'तिकट क्रमांक',
    ],
    text: {
      en: 'Type your ticket number here — for example GRV-2026-1048 — and I will show you its current status. Every complaint you have filed is also listed under My Complaints.',
      hi: 'अपना टिकट नंबर यहाँ लिखिए — जैसे GRV-2026-1048 — और मैं उसकी वर्तमान स्थिति दिखा दूँगा। आपकी सभी शिकायतें "मेरी शिकायतें" में भी दिखती हैं।',
      mr: 'तुमचा तिकट क्रमांक इथे लिहा — उदा. GRV-2026-1048 — आणि मी त्याची सध्याची स्थिती दाखवेन. तुमच्या सर्व तक्रारी "माझ्या तक्रारी" मध्येही दिसतात.',
    },
  },
  {
    // "How do I file a complaint?" is a question ABOUT the process, but it
    // contains the word "complaint", which the intent veto reads as a problem
    // signal. Answering it here - before any veto applies - is what keeps it
    // from being filed as the complaint it is asking how to file.
    id: 'how-to-file',
    keywords: [
      'how do i file', 'how to file', 'how do i register', 'how to register',
      'how do i complain', 'how to complain', 'how to raise', 'file a complaint',
      'shikayat kaise', 'complaint kaise', 'takrar kashi', 'kaise karu',
      'शिकायत कैसे', 'कैसे दर्ज', 'तक्रार कशी', 'कशी नोंदवू',
    ],
    text: {
      en: 'Just describe the problem here in your own words. I will ask for anything still needed — where it is and what kind of problem — then show you the complaint to check before anything is filed.',
      hi: 'बस अपनी समस्या यहाँ अपने शब्दों में बताइए। जो जानकारी बाकी होगी — स्थान और समस्या का प्रकार — वह मैं पूछ लूँगा, फिर दर्ज करने से पहले आपको पूरी शिकायत दिखाऊँगा।',
      mr: 'फक्त तुमची समस्या इथे तुमच्या शब्दांत सांगा. जी माहिती उरेल — ठिकाण आणि समस्येचा प्रकार — ती मी विचारेन, आणि नोंदवण्यापूर्वी तुम्हाला पूर्ण तक्रार दाखवेन.',
    },
  },
  {
    id: 'what-can-you-do',
    keywords: [
      'what can you do', 'who are you', 'help me', 'kya kar sakte', 'tum kaun',
      'क्या कर सकते', 'आप कौन', 'मदद', 'काय करू शकता', 'तुम्ही कोण', 'मदत',
    ],
    text: {
      en: 'I can help you describe a civic problem, work out which department handles it, prepare a complaint for you to check, and look up a ticket you already have. I do not file anything until you say yes.',
      hi: 'मैं आपकी नागरिक समस्या समझने, यह तय करने कि वह किस विभाग की है, आपके देखने के लिए शिकायत तैयार करने, और आपके मौजूदा टिकट की स्थिति बताने में मदद कर सकता हूँ। आपकी "हाँ" के बिना कुछ भी दर्ज नहीं होता।',
      mr: 'मी तुमची नागरी समस्या समजून घेण्यात, ती कोणत्या विभागाची आहे हे ठरवण्यात, तुम्ही तपासण्यासाठी तक्रार तयार करण्यात, आणि तुमच्या आधीच्या तिकटाची स्थिती सांगण्यात मदत करू शकतो. तुमच्या "होय" शिवाय काहीही नोंदवले जात नाही.',
    },
  },
]

/**
 * A written answer for a general question, or null if none fits.
 *
 * Null is the common case and it is the honest one: a question this module has
 * no answer for should reach the model (in a language it can write) or the
 * intake flow, not be answered with the nearest template.
 */
export function guidanceFor(message, language = 'en', { categoryHit = false } = {}) {
  const text = String(message ?? '').toLowerCase()
  if (text.trim() === '') return null

  // THE COMPLAINT VETO. A REGRESSION THIS EXISTS TO CLOSE.
  //
  // Guidance used to run only when no draft was in progress. Removing that
  // gate - so a question could be asked mid-intake - also let guidance
  // intercept real complaints, because it matches raw substrings and has no
  // idea what a complaint looks like. Measured, all three answered with the
  // timeline template instead of starting a complaint:
  //
  //   "कधीपासून पाणी नाही"
  //   "kitne din se pani nahi hai"
  //   "how long has this water problem been going on"
  //
  // TWO CONDITIONS, BOTH REQUIRED. The message must name a real civic
  // CATEGORY and say something is WRONG. Either alone is not enough, and that
  // is deliberate: "how do I track my complaint" says something is wrong but
  // names no category, "how long does it take" names neither - both are
  // genuine questions and both still get guidance.
  //
  // KNOWN TRADE-OFF: "how long does a water complaint take" satisfies both and
  // is routed to intake. A keyword system cannot separate it from the second
  // example above, and sending a real complaint to a template is the worse of
  // the two mistakes.
  if (categoryHit && hasComplaintSignal(message)) return null

  for (const entry of GUIDANCE) {
    if (entry.keywords.some((keyword) => text.includes(keyword))) {
      return { id: entry.id, text: pick(entry.text, language) }
    }
  }
  return null
}

/**
 * The opening line of an intake turn when nothing else has been said yet.
 *
 * Deliberately does not restate the citizen's problem back at them. The model,
 * asked to acknowledge "streetlight near the bus stop is broken", answered
 * "affecting the safety of the pedestrians" - an embellishment that then sits
 * in a conversation about an official complaint.
 */
const OPENER = {
  en: 'I can help with that. A complaint needs a few details first.',
  hi: 'मैं इसमें मदद कर सकता हूँ। शिकायत के लिए पहले कुछ जानकारी चाहिए।',
  mr: 'मी यात मदत करू शकतो. तक्रारीसाठी आधी थोडी माहिती हवी.',
}

export function opener(language = 'en') {
  return pick(OPENER, language)
}

/** Nothing matched, nothing is in progress, and the model could not help. */
const UNDERSTOOD_NOTHING = {
  en: 'I did not quite follow that. Tell me what civic problem you are facing, or type a ticket number such as GRV-2026-1048 to check its status.',
  hi: 'मैं यह ठीक से समझ नहीं पाया। बताइए आपको कौन-सी नागरिक समस्या है, या स्थिति देखने के लिए टिकट नंबर लिखिए, जैसे GRV-2026-1048।',
  mr: 'मला ते नीट समजले नाही. तुम्हाला कोणती नागरी समस्या आहे ते सांगा, किंवा स्थिती पाहण्यासाठी तिकट क्रमांक लिहा, उदा. GRV-2026-1048.',
}

export function notUnderstood(language = 'en') {
  return pick(UNDERSTOOD_NOTHING, language)
}

// ---------------------------------------------------------------------------
// GREETINGS, IDENTITY AND SMALL TALK.
//
// WHY THIS EXISTS. There was no intent detection at all: complaint intake was
// the fallthrough branch, and agents/complaintDraft.js appends any message
// that is not a yes or a no to the description. So "hi" became the complaint,
// "name batao" was appended to it, and a draft read "hi hi name batao" while
// the assistant kept asking which department it belonged to.
//
// WHOLE-MESSAGE MATCHING, AND ONLY THAT. The same rule isConfirmation follows,
// for the same reason: a substring test would find "hi" inside "highway" and
// "namaste" inside a sentence that is genuinely a complaint. A message that
// merely BEGINS with a greeting - "hi, paani nahi aa raha" - is a complaint
// and must stay one, so it deliberately does not match here.
//
// The lists are therefore long rather than clever. Every spelling a citizen is
// likely to type is written out, in English, Hindi, Marathi and Hinglish.
// ---------------------------------------------------------------------------

// MATCHING LIVES IN agents/citizenIntent.js; THIS MODULE HOLDS THE WORDS.
//
// The first version matched greetings against a closed list of whole
// messages. Safe, but it could never cover Roman Marathi - "tumch nav ky ahe"
// and "tuz nav kay" are the same question as "what is your name", and no list
// of exact spellings reaches them. citizenIntent matches on SHAPE instead
// (a possessive plus a name word), with a complaint-signal veto in front of
// it so a real complaint can never be reclassified as chat.
const SMALL_TALK = [
  {
    id: 'greeting',
    text: {
      en: 'Namaste. I can help you report a civic problem, or check a complaint you have already filed.',
      hi: 'नमस्ते। मैं आपकी नागरिक समस्या दर्ज कराने, या आपकी पहले से दर्ज शिकायत की स्थिति देखने में मदद कर सकता हूँ।',
      mr: 'नमस्कार. मी तुमची नागरी समस्या नोंदवण्यात, किंवा तुम्ही आधी नोंदवलेल्या तक्रारीची स्थिती पाहण्यात मदत करू शकतो.',
    },
  },
  {
    id: 'identity',
    // ONE NAME, EVERYWHERE. The assistant introduces itself as Samadhan AI in
    // every language, so a citizen who asks twice in two languages is not told
    // two different things.
    text: {
      en: 'I am Samadhan AI, the assistant on this municipal grievance portal. I can prepare a complaint for you to check, and look up a ticket you already have.',
      hi: 'मैं समाधान AI हूँ, इस नगरपालिका शिकायत पोर्टल का सहायक। मैं आपके देखने के लिए शिकायत तैयार कर सकता हूँ, और आपके मौजूदा टिकट की स्थिति बता सकता हूँ।',
      mr: 'मी समाधान AI आहे, या महानगरपालिका तक्रार पोर्टलचा सहाय्यक. मी तुम्ही तपासण्यासाठी तक्रार तयार करू शकतो, आणि तुमच्या आधीच्या तिकटाची स्थिती सांगू शकतो.',
    },
  },
  {
    id: 'wellbeing',
    text: {
      en: 'I am here and ready to help.',
      hi: 'मैं यहीं हूँ और मदद के लिए तैयार हूँ।',
      mr: 'मी इथेच आहे आणि मदतीसाठी तयार आहे.',
    },
  },
  {
    id: 'thanks',
    text: {
      en: 'You are welcome.',
      hi: 'आपका स्वागत है।',
      mr: 'आपले स्वागत आहे.',
    },
  },
  {
    id: 'banter',
    // ANSWERED, NOT ABSORBED. "yed ahe ka tu" has no complaint signal, so
    // before this existed it had nowhere to go and was appended to the
    // complaint. A short, unoffended reply that returns to the task.
    text: {
      en: 'I am only a portal assistant, so I will let that pass. I can still help you report a problem.',
      hi: 'मैं सिर्फ़ एक पोर्टल सहायक हूँ, इसलिए इसे जाने देता हूँ। मैं अब भी आपकी समस्या दर्ज कराने में मदद कर सकता हूँ।',
      mr: 'मी फक्त एक पोर्टल सहाय्यक आहे, त्यामुळे ते सोडून देतो. मी तरीही तुमची समस्या नोंदवण्यात मदत करू शकतो.',
    },
  },
]

/**
 * Is this message a greeting, an identity question or small talk?
 *
 * Returns `{ id, text }` or null. Null is the common answer and the safe one:
 * anything this does not recognise carries on to the complaint flow exactly as
 * before, so a complaint can never be swallowed by a false match here.
 */
export function smallTalkFor(message, language = 'en', options = {}) {
  const hit = detectSmallTalk(message, options)
  if (!hit) return null
  const entry = SMALL_TALK.find((candidate) => candidate.id === hit.id)
  return entry ? { id: entry.id, text: pick(entry.text, language) } : null
}

/** Field labels for the draft the citizen is asked to confirm. */
const DRAFT_LABELS = {
  en: { title: 'Title', description: 'Problem', location: 'Location', category: 'Department', priority: 'Priority' },
  hi: { title: 'शीर्षक', description: 'समस्या', location: 'स्थान', category: 'विभाग', priority: 'प्राथमिकता' },
  mr: { title: 'शीर्षक', description: 'समस्या', location: 'ठिकाण', category: 'विभाग', priority: 'प्राधान्य' },
}

export function draftLabels(language = 'en') {
  return pick(DRAFT_LABELS, language)
}
