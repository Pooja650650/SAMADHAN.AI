import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  HISTORY_KINDS,
  looksLikeHistoryQuery,
} from '../src/agents/complaintHistoryIntent.js'
import { hasComplaintSignal } from '../src/agents/citizenIntent.js'

// ---------------------------------------------------------------------------
// "SHOW ME MY COMPLAINTS" IS NOT A NEW COMPLAINT.
//
// THE DEFECT THIS SUITE WAS WRITTEN AGAINST. The word a citizen uses to ask
// for their own complaint list - 'complaints', 'shikayat', 'तक्रार' - is the
// same word citizenIntent.js reads as a FAULT SIGNAL, and that signal vetoes
// small talk and the general-question path. So every phrasing of
//
//     "show all my complaints"      "meri kitni complaints solve hui hain"
//     "mere sare complaints"        "मेरी सारी शिकायतें दिखाओ"
//
// fell through to the intake fallthrough, where mergeDraft appended the whole
// question to a complaint description and the assistant began asking for a
// location and a category. The citizen asked a question and was handed a form.
//
// WHAT THIS MODULE MUST NOT DO IS THE HARDER HALF. A real complaint very often
// contains the same words - "meri complaint hai ki paani nahi aa raha" - and
// must still reach intake. The veto below is what separates them, and most of
// this file is about that boundary rather than about the easy positives.
//
// Pure: no database, no clock, no network, no model.
// ---------------------------------------------------------------------------

const kindOf = (message) => looksLikeHistoryQuery(message)?.kind ?? null

describe('complaint history: the shape is recognised, not the spelling', () => {
  const LIST = [
    'mere sare complaints refer kro',
    'show all my complaints',
    'my complaint list',
    'मेरी सारी शिकायतें दिखाओ',
    'माझ्या सर्व तक्रारी दाखवा',
    'meri saari shikayat dikhao',
    'list my complaints',
    'sab complaints dikhao mere',
  ]

  for (const message of LIST) {
    it(`"${message}" is a history query`, () => {
      const result = looksLikeHistoryQuery(message)
      assert.notEqual(result, null, 'must not fall through to complaint intake')
      assert.ok(
        HISTORY_KINDS.includes(result.kind),
        `unexpected kind ${result.kind}`,
      )
    })
  }

  it('AND EVERY ONE OF THEM CARRIES THE FAULT SIGNAL THAT CAUSED THE BUG', () => {
    // The point of the module: these are exactly the messages citizenIntent
    // vetoes out of every other branch, which is why intake used to get them.
    for (const message of LIST) {
      assert.equal(
        hasComplaintSignal(message),
        true,
        `${message} should still read as a complaint signal`,
      )
    }
  })
})

describe('complaint history: counting and status questions are distinguished', () => {
  const CASES = [
    ['meri kitni complaints solve hui hain?', 'count'],
    ['how many complaints do I have', 'count'],
    ['मेरी कितनी शिकायतें दर्ज हैं', 'count'],
    ['माझ्या किती तक्रारी आहेत', 'count'],
    ['which of my complaints are resolved?', 'status'],
    ['माझ्या सर्व तक्रारींची स्थिती सांगा', 'status'],
    ['मेरी शिकायतों की स्थिति बताओ', 'status'],
    ['status of my complaints', 'status'],
    ['show all my complaints', 'list'],
  ]

  for (const [message, expected] of CASES) {
    it(`"${message}" -> ${expected}`, () => {
      assert.equal(kindOf(message), expected)
    })
  }

  it('a counting word wins over a status word, because the answer carries both', () => {
    // "how many are resolved" is a count OF a status; the reply gives the full
    // breakdown either way, so the opening sentence is the only difference.
    assert.equal(kindOf('kitni complaints meri resolved hui hain'), 'count')
  })
})

describe('THE VETO: a real complaint is never mistaken for a history query', () => {
  const MUST_REACH_INTAKE = [
    // The dangerous shape: possessive + complaint noun + an actual problem.
    'meri complaint hai ki paani nahi aa raha',
    'my water complaint - pipeline leaking at ward 5',
    'mera complaint hai street light kharab hai',
    'माझी तक्रार आहे की पाणी येत नाही',
    'मेरी शिकायत है कि नाली बंद है',
    // No possessive and no complaint noun at all: ordinary intake.
    'paani nahi aa raha hai',
    'street light not working near the bus stop',
    'garbage not collected in ward 4',
  ]

  for (const message of MUST_REACH_INTAKE) {
    it(`"${message}" is NOT a history query`, () => {
      assert.equal(
        looksLikeHistoryQuery(message),
        null,
        'this must still become a complaint',
      )
    })
  }
})

describe('the two halves are BOTH required', () => {
  it('a complaint noun without a possessive is not a history query', () => {
    // These belong to guidance ("how do I file a complaint"), which answers
    // them with written text. Claiming them here would break that.
    for (const message of [
      'how do i file a complaint',
      'complaint kaise karu',
      'तक्रार कशी नोंदवू',
      'what is a complaint',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('a possessive without a complaint noun is not a history query', () => {
    for (const message of ['show me all', 'meri ', 'my status', 'सब दिखाओ']) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })
})

describe('A "HOW DO I" QUESTION IS ABOUT THE PROCESS, NOT ABOUT THE RECORDS', () => {
  it('"how do I track my complaint" stays with guidance', () => {
    // It has a possessive and a complaint noun and is still not a request for
    // a list: the citizen is asking how tracking works. citizenReplies.js has
    // a written answer for it, and claiming it here would take that away.
    // Pinned because an earlier version of this module did exactly that.
    assert.equal(looksLikeHistoryQuery('how do I track my complaint?'), null)
  })

  it('and so does every other process phrasing', () => {
    for (const message of [
      'how to check my complaint',
      'how can i see all my complaints',
      'meri complaint kaise track karu',
      'मेरी शिकायत कैसे देखूँ',
      'माझी तक्रार कशी तपासू',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('but "how many" is a counting question, not a process question', () => {
    assert.equal(kindOf('how many complaints do I have'), 'count')
  })
})

describe('the ticket-ID path is left alone', () => {
  it('A MESSAGE NAMING A TICKET IS NEVER CLAIMED BY THIS MODULE', () => {
    // chat.js runs the ticket lookup first, so this is belt and braces - but
    // the module must not be the reason a ticket lookup stops working.
    for (const message of [
      'GRV-2026-1048 ka status kya hai',
      'status of my complaint GRV-2026-7001',
      'मेरी शिकायत GRV-2026-1048 की स्थिति',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })
})

describe('it never throws, whatever it is handed', () => {
  it('empty, blank and meaningless text resolve to null', () => {
    for (const message of ['', '   ', 'aaa bbb', '...', '12345']) {
      assert.equal(looksLikeHistoryQuery(message), null, JSON.stringify(message))
    }
  })

  it('non-strings and hostile input are handled without throwing', () => {
    for (const message of [null, undefined, 42, {}, [], () => {}, Symbol.iterator]) {
      assert.doesNotThrow(() => looksLikeHistoryQuery(message))
      assert.equal(looksLikeHistoryQuery(message), null)
    }
  })

  it('does not reach Object.prototype through a crafted message', () => {
    for (const message of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('is deterministic and does not mutate its input', () => {
    const message = 'show all my complaints'
    const first = looksLikeHistoryQuery(message)
    const second = looksLikeHistoryQuery(message)
    assert.deepEqual(first, second)
    assert.equal(message, 'show all my complaints')
  })

  it('the result is frozen, with exactly one key', () => {
    const result = looksLikeHistoryQuery('show all my complaints')
    assert.ok(Object.isFrozen(result))
    assert.deepEqual(Object.keys(result), ['kind'])
  })
})

// ===========================================================================
// REAL CITIZEN SPELLING.
//
// THE MESSAGES THAT MOTIVATED THIS SECTION, both reported from the portal and
// both answered by being asked for a location and a category:
//
//   "muze existing complin mai kitne pending hai batao"
//   "what is problem muze batao mere kitnecomlence pending hai abhi"
//
// Three separate gaps, each pinned below:
//
//   P1  'complin' is a complaint noun with a letter missing, and the noun
//       table was an EXACT allowlist.
//   P2  'kitnecomlence' is two words run together, so neither 'kitne' nor the
//       noun was ever seen as a token.
//   P3  'muze' claims the question for the speaker, and only 'my'-shaped
//       words counted as doing that.
//
// WHAT MUST NOT HAPPEN IS THE MORE IMPORTANT HALF. Spelling tolerance is how
// 'complete', 'complex', 'compliance' and 'compliment' turn into "complaint"
// and a citizen describing a problem is handed a list of old cases instead.
// Every one of those is pinned as a refusal.
// ===========================================================================

describe('P1: a misspelt complaint noun is still a complaint noun', () => {
  const MISSPELT = [
    'mere kitne complin pending hai',
    'meri kitni complints pending hain',
    'mere complnt ka status batao',
    'my complaintss status',
  ]

  for (const message of MISSPELT) {
    it(`"${message}" is recognised`, () => {
      assert.notEqual(looksLikeHistoryQuery(message), null, message)
    })
  }

  it('A WORD THAT MERELY LOOKS LIKE ONE IS REFUSED', () => {
    // Measured distances to the nearest complaint noun: compliment 3,
    // complete 3, complex 3, compliance 4. The tolerance is 2, so none of
    // them can be reached - and each is pinned so that widening the limit
    // cannot pass unnoticed.
    for (const message of [
      'my complete address is ward 5',
      'mera complex mein pani nahi aata',
      'compliance issue in my area',
      'I want to compliment the officer',
      'my complete address',
      'complex problem',
      'compliance issue',
      'compliment',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('and a word too short to judge gets no tolerance at all', () => {
    // Below the minimum length, near-misses collide; 'compla' and 'kompl'
    // are not complaints, they are fragments.
    for (const message of ['mere kitne compl pending', 'meri kitni comp pending']) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })
})

describe('P2: words run together are still two words', () => {
  it('"kitnecomlence" yields both the count word and the noun', () => {
    assert.notEqual(
      looksLikeHistoryQuery('mere kitnecomlence pending hai'),
      null,
      'the joined token must be split',
    )
  })

  it('and a correctly spelt joined form works too', () => {
    assert.equal(looksLikeHistoryQuery('mere kitnecomplaints pending hai')?.kind, 'count')
  })

  it('SPLITTING ONLY ADDS TOKENS, IT NEVER REMOVES ONE', () => {
    // The original token survives, so nothing that worked before can stop
    // working because a prefix happened to match.
    assert.equal(looksLikeHistoryQuery('show all my complaints')?.kind, 'list')
    assert.equal(looksLikeHistoryQuery('meri complaints mein kitni pending hain')?.kind, 'count')
  })

  it('and an ordinary word that merely starts with a prefix is not a complaint', () => {
    for (const message of ['sareeshop ke saamne kachra hai', 'totally blocked drain']) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })
})

describe('P3: "muze"/"mala" claim the question for the speaker', () => {
  it('recognises the dative first person WITH a count or status ask', () => {
    for (const message of [
      'muze existing complin mai kitne pending hai batao',
      'mujhe meri complaints ka status batao',
      'mujhko mere complaints ki ginti batao',
      'mala majhya takrari kiti aahet',
    ]) {
      assert.notEqual(looksLikeHistoryQuery(message), null, message)
    }
  })

  it('BUT NOT ON ITS OWN - A REQUEST IS NOT A HISTORY QUERY', () => {
    // "muze complaint karni hai" is someone about to FILE one. Without a
    // count or a status word the dative claims nothing about records.
    for (const message of [
      'muze complaint karni hai',
      'mujhe ek complaint darj karni hai',
      'mala takrar karaychi aahe',
    ]) {
      assert.equal(looksLikeHistoryQuery(message), null, message)
    }
  })
})

describe('THE TWO REPORTED MESSAGES, end to end through the detector', () => {
  it('"muze existing complin mai kitne pending hai batao" -> count', () => {
    assert.equal(
      looksLikeHistoryQuery('muze existing complin mai kitne pending hai batao')?.kind,
      'count',
    )
  })

  it('"what is problem muze batao mere kitnecomlence pending hai abhi" -> count', () => {
    // Note 'problem' - a FAULT TOKEN. The veto only fires when a civic
    // CATEGORY is named as well, and none is, so this stays a history query.
    assert.equal(
      looksLikeHistoryQuery('what is problem muze batao mere kitnecomlence pending hai abhi')
        ?.kind,
      'count',
    )
  })
})

describe('the rest of the approved phrasings', () => {
  const CASES = [
    ['mere kitne complaints pending hain', 'count'],
    ['show my grievance history', 'list'],
    ['show my pending complaints', 'status'],
    ['माझ्या किती तक्रारी प्रलंबित आहेत', 'count'],
  ]

  for (const [message, kind] of CASES) {
    it(`"${message}" -> ${kind}`, () => {
      assert.equal(looksLikeHistoryQuery(message)?.kind, kind)
    })
  }
})

describe('NOTHING LOOSENED: the four pinned behaviours, again', () => {
  it('a described problem is still a new complaint', () => {
    assert.equal(looksLikeHistoryQuery('paani nahi aa raha'), null)
  })

  it('"I have a complaint" is still a new complaint', () => {
    assert.equal(looksLikeHistoryQuery('I have a complaint'), null)
  })

  it('a named ticket is still a ticket lookup', () => {
    assert.equal(looksLikeHistoryQuery('GRV-2026-1048 ka status kya hai'), null)
  })

  it('"how do I track my complaint" is still guidance', () => {
    assert.equal(looksLikeHistoryQuery('how do I track my complaint'), null)
  })

  it('and the fault-description veto still wins over a misspelt noun', () => {
    assert.equal(
      looksLikeHistoryQuery('meri complin hai ki paani nahi aa raha'),
      null,
      'a real complaint, however it is spelt',
    )
  })
})
