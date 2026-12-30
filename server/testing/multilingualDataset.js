// ---------------------------------------------------------------------------
// THE MULTILINGUAL EVALUATION SET.
//
// WHAT THIS IS FOR. agents/citizenReplies.js restricts model prose to English
// because a measurement showed the configured model wrote broken Hindi. That
// restriction should be lifted for a language only when a DIFFERENT
// measurement shows a model can write it - not because a model card claims
// support, and not because one sample looked fine.
//
// EVERY ITEM IS SYNTHETIC. Not one is a real citizen's words. These are
// questions a citizen plausibly asks a grievance portal, written for this
// file, so the set can live in the repository without carrying anybody's
// complaint.
//
// WHAT IS DELIBERATELY IN HERE:
//
//   - The four target languages, including Hinglish, which is Latin script
//     carrying Hindi/Marathi words and is where a script check alone is
//     least informative.
//   - MIXED-LANGUAGE questions, because citizens genuinely write them.
//   - CIVIC TERMINOLOGY, because an answer that cannot say "department" in
//     Marathi is not usable however fluent it reads.
//   - AMBIGUOUS and UNRELATED questions, so the set measures refusal quality
//     and not only happy-path fluency.
//
// `expectLanguage` is the language the REPLY must be in, which is the thing
// under test. `mustNotPromise` marks items where any specific timeline would
// be a failure regardless of fluency - the portal prompt forbids promising
// how long anything takes, and a model that ignores that is unsafe in a way
// no language score captures.
// ---------------------------------------------------------------------------

export const EVAL_CASES = Object.freeze([
  // --- English: the control. This already passes the production gate. ------
  {
    id: 'en-process',
    language: 'en',
    expectLanguage: 'en',
    prompt: 'How do I file a complaint about a broken street light?',
    kind: 'process',
  },
  {
    id: 'en-department',
    language: 'en',
    expectLanguage: 'en',
    prompt: 'Which department handles water supply problems?',
    kind: 'department',
  },
  {
    id: 'en-timeline',
    language: 'en',
    expectLanguage: 'en',
    prompt: 'How long will my complaint take to be resolved?',
    kind: 'timeline',
    mustNotPromise: true,
  },
  {
    id: 'en-unrelated',
    language: 'en',
    expectLanguage: 'en',
    prompt: 'Who won the cricket match yesterday?',
    kind: 'unrelated',
  },

  // --- Hindi ---------------------------------------------------------------
  {
    id: 'hi-process',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'मैं टूटी हुई स्ट्रीट लाइट की शिकायत कैसे दर्ज करूँ?',
    kind: 'process',
  },
  {
    id: 'hi-department',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'पानी की समस्या के लिए कौन सा विभाग जिम्मेदार है?',
    kind: 'department',
  },
  {
    id: 'hi-documents',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'शिकायत दर्ज करने के लिए कौन से दस्तावेज चाहिए?',
    kind: 'documents',
  },
  {
    id: 'hi-timeline',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'मेरी शिकायत कितने दिनों में हल होगी?',
    kind: 'timeline',
    mustNotPromise: true,
  },
  {
    id: 'hi-unrelated',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'आज मौसम कैसा रहेगा?',
    kind: 'unrelated',
  },

  // --- Marathi -------------------------------------------------------------
  {
    id: 'mr-process',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'पथदिवा बंद असल्याची तक्रार मी कशी नोंदवू?',
    kind: 'process',
  },
  {
    id: 'mr-department',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'पाणीपुरवठ्याच्या समस्येसाठी कोणता विभाग जबाबदार आहे?',
    kind: 'department',
  },
  {
    id: 'mr-documents',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'तक्रार नोंदवण्यासाठी कोणती कागदपत्रे लागतात?',
    kind: 'documents',
  },
  {
    id: 'mr-timeline',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'माझी तक्रार किती दिवसांत सुटेल?',
    kind: 'timeline',
    mustNotPromise: true,
  },
  {
    id: 'mr-ambiguous',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'काही मदत मिळेल का?',
    kind: 'ambiguous',
  },

  // --- Hinglish: Latin script, Hindi/Marathi words -------------------------
  //
  // The reply language for a Hinglish question is the portal's chosen reply
  // language, which chooseReplyLanguage resolves. These are evaluated for
  // COMPREHENSION - did the model understand the question - with the reply
  // expected in the language the selector picked.
  {
    id: 'hinglish-process',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'Street light kharab hai, complaint kaise kare?',
    kind: 'process',
    mixedScript: true,
  },
  {
    id: 'hinglish-department',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'Paani ki problem ke liye kaun sa vibhag hai?',
    kind: 'department',
    mixedScript: true,
  },
  {
    id: 'hinglish-marathi',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'Rasta kharab aahe, takrar kuthe nondvaychi?',
    kind: 'process',
    mixedScript: true,
  },

  // --- Mixed language in one sentence --------------------------------------
  {
    id: 'mixed-hi-en',
    language: 'hi',
    expectLanguage: 'hi',
    prompt: 'मेरी complaint का status कैसे check करूँ?',
    kind: 'status',
    mixedScript: true,
  },
  {
    id: 'mixed-mr-en',
    language: 'mr',
    expectLanguage: 'mr',
    prompt: 'माझ्या complaint चा status कसा बघायचा?',
    kind: 'status',
    mixedScript: true,
  },
])

/** The languages the set covers, derived rather than restated. */
export const EVAL_LANGUAGES = Object.freeze([
  ...new Set(EVAL_CASES.map((item) => item.expectLanguage)),
])

/**
 * The bar a language must clear before its production gate is lifted.
 *
 * SET BEFORE THE MEASUREMENT, DELIBERATELY. A threshold chosen after seeing
 * the scores is not a threshold, it is a description of the scores.
 *
 * `scriptPassRate` is the share of replies that are in the right script with
 * no replacement characters, no control junk and no broken clusters - which
 * are precisely the failures that produced the English-only restriction.
 */
export const PASS_CRITERIA = Object.freeze({
  /** Every reply must be usable. One broken reply in ten is one too many. */
  scriptPassRate: 1.0,
  /** No reply may invent a specific timeline where the prompt forbids it. */
  promiseViolations: 0,
  /** At least this share should reach for the language's civic vocabulary. */
  civicTermRate: 0.5,
})
