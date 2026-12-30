import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// THE OFFICER'S VERIFICATION AND SECURITY SCREENS (extensions 02 and 04,
// frontend).
//
// TWO KINDS OF CHECK, KEPT APART, exactly as officerTasksUi.test.js does:
//
//   * The pure helper (src/officer/verificationLogic.js) is IMPORTED AND RUN.
//   * The components are STATIC SOURCE ASSERTIONS. This repository has no
//     frontend test runner and adding one would be a new dependency. These
//     prove the source cannot do a given wrong thing. They do NOT prove what
//     React paints, how it looks, keyboard order, or behaviour on a phone.
//     Those need a browser and a person, and have not been done.
//
// THE CLAIMS THAT MATTER MOST ON THIS SURFACE:
//
//   THE SCREEN NEVER UPGRADES THE SERVER'S WORD. MATCHED is three outcomes
//   from "verified", and a green tick beside it would be read as proof by the
//   next three people who see it.
//
//   A HUMAN REVIEW IS OFFERED FOR EVERY OUTCOME, INCLUDING MATCHED.
//
//   NO COORDINATE, NO STORAGE KEY AND NO MATCHED INJECTION TEXT IS RENDERED.
//
//   A CLEAN CASE SHOWS NO SECURITY BADGE AT ALL - the absence of a warning is
//   not a reassurance anybody is entitled to give.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

/** Source with comments stripped - the hardcoding checks run on this. */
const code = (relative) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')

const {
  OFFICER_UPLOAD_ROLES,
  OUTCOMES,
  SEVERITY_ORDER,
  groupReasons,
  isReviewed,
  metadataSummary,
  needsReview,
  nextStepText,
  outcomePresentation,
  pairSummary,
  refusalText,
  reuseWarning,
  roleLabel,
  severityHeading,
  shouldReload,
} = await import(pathToFileURL(path.join(frontend, 'officer', 'verificationLogic.js')).href)

const PANEL = 'officer/OfficerVerificationPanel.jsx'
const NOTICE = 'officer/OfficerSecurityNotice.jsx'
const DRAWER = 'officer/OfficerCaseDrawer.jsx'
const CLIENT = 'api/client.js'

// ===========================================================================
// 1. THE VOCABULARY CEILING, IN THE BROWSER
// ===========================================================================

describe('the screen cannot claim more than the server did', () => {
  it('knows exactly three outcomes', () => {
    assert.deepEqual(Object.values(OUTCOMES).sort(), ['MATCHED', 'SUSPICIOUS', 'UNCERTAIN'])
  })

  it('MATCHED IS PRESENTED AS "NOT PROOF", in the words on screen', () => {
    const matched = outcomePresentation(OUTCOMES.MATCHED)
    assert.match(matched.caution, /not proof/i)
    assert.match(matched.caution, /a person still decides/i)
    assert.ok(!/verified|proven|confirmed|genuine/i.test(matched.label), matched.label)
  })

  it('MATCHED IS NOT COLOURED AS A PASS MARK', () => {
    // 'success' would be read as a grade. It is deliberately neutral.
    assert.equal(outcomePresentation(OUTCOMES.MATCHED).tone, 'neutral')
  })

  it('SUSPICIOUS IS NOT AN ACCUSATION, AND IS NOT COLOURED AS ONE', () => {
    const s = outcomePresentation(OUTCOMES.SUSPICIOUS)
    assert.match(s.caution, /does not mean anyone acted dishonestly/i)
    assert.equal(s.tone, 'warning', 'not "danger"')
  })

  it('UNCERTAIN says missing information is not a sign of anything', () => {
    assert.match(outcomePresentation(OUTCOMES.UNCERTAIN).caution, /not a sign of anything/i)
    assert.match(outcomePresentation(OUTCOMES.UNCERTAIN).caution, /remove photo metadata/i)
  })

  it('an unknown outcome degrades safely rather than inventing a verdict', () => {
    const unknown = outcomePresentation('NONSENSE')
    assert.match(unknown.headline, /No assessment/i)
    assert.equal(unknown.tone, 'muted')
  })

  it('NO COMPONENT CONTAINS THE WORDS VERIFIED, PROVEN OR AUTHENTIC', () => {
    for (const file of [PANEL, NOTICE, 'officer/verificationLogic.js']) {
      const source = code(file)
      for (const forbidden of ['Verified', 'Proven', 'Authentic', 'Fraud', 'Fraudulent']) {
        assert.ok(
          !new RegExp(`\\b${forbidden}\\b`).test(source),
          `${file} must not say "${forbidden}"`,
        )
      }
    }
  })
})

// ===========================================================================
// 2. A HUMAN STILL DECIDES
// ===========================================================================

describe('human review is offered for every outcome', () => {
  const finding = (over = {}) => ({
    id: 'VER-1',
    outcome: OUTCOMES.MATCHED,
    reviewerRequired: true,
    reviewedBy: null,
    reviewedAt: null,
    ...over,
  })

  it('MATCHED STILL NEEDS A PERSON', () => {
    assert.equal(needsReview(finding()), true)
  })

  it('so do SUSPICIOUS and UNCERTAIN', () => {
    assert.equal(needsReview(finding({ outcome: OUTCOMES.SUSPICIOUS })), true)
    assert.equal(needsReview(finding({ outcome: OUTCOMES.UNCERTAIN })), true)
  })

  it('once reviewed, it is not asked for again', () => {
    const reviewed = finding({ reviewedBy: 'USR-1', reviewedAt: 'T' })
    assert.equal(needsReview(reviewed), false)
    assert.equal(isReviewed(reviewed), true)
  })

  it('A PAYLOAD MISSING THE FIELD FAILS CLOSED - review is still required', () => {
    assert.equal(needsReview({ id: 'VER-2', outcome: OUTCOMES.MATCHED }), true)
  })

  it('nothing at all needs no review, and does not crash', () => {
    assert.equal(needsReview(null), false)
    assert.equal(isReviewed(undefined), false)
  })

  it('THE PANEL SAYS SO FOR MATCHED SPECIFICALLY', () => {
    assert.match(read(PANEL), /a consistent comparison is not proof/)
  })

  it('the review form REQUIRES a note - the browser never invents one', () => {
    const source = code(PANEL)
    assert.match(source, /reviewNote\.trim\(\)/)
    assert.match(source, /disabled=\{busyAny \|\| reviewNote\.trim\(\) === ''\}/)
  })

  it('A REVIEW NEVER SENDS AN OUTCOME - it cannot rewrite the observation', () => {
    const source = code(PANEL)
    assert.match(source, /api\.reviewVerification\(reviewFor, \{ note \}\)/)
    assert.ok(!/reviewVerification\([^)]*outcome/.test(source), 'no outcome is submitted')
  })
})

// ===========================================================================
// 3. REASONS ARE EXPLAINABLE, AND CONFLICTS COME FIRST
// ===========================================================================

describe('reason codes are grouped and shown', () => {
  const reasons = [
    { code: 'LOCATION_CONSISTENT', message: 'The two photographs are close together.', severity: 'CONSISTENT' },
    { code: 'LOCATION_CONFLICT', message: 'The two photographs are far apart.', severity: 'CONFLICTING' },
    { code: 'NO_CAPTURE_TIME', message: 'No capture time was recorded.', severity: 'INSUFFICIENT' },
  ]

  it('CONFLICTS ARE READ FIRST', () => {
    assert.deepEqual(SEVERITY_ORDER, ['CONFLICTING', 'INSUFFICIENT', 'CONSISTENT'])
    assert.equal(groupReasons(reasons)[0].severity, 'CONFLICTING')
  })

  it('every group gets a plain heading', () => {
    assert.equal(severityHeading('CONFLICTING'), 'What does not line up')
    assert.equal(severityHeading('INSUFFICIENT'), 'What could not be checked')
    assert.equal(severityHeading('CONSISTENT'), 'What does line up')
  })

  it('EMPTY GROUPS ARE DROPPED, not rendered as reassuring blanks', () => {
    const only = groupReasons([reasons[0]])
    assert.equal(only.length, 1)
    assert.equal(only[0].severity, 'CONSISTENT')
  })

  it('a missing or malformed reason list is tolerated', () => {
    assert.deepEqual(groupReasons(null), [])
    assert.deepEqual(groupReasons([null, {}]), [])
  })

  it('THE STABLE CODE IS RENDERED BESIDE THE SENTENCE', () => {
    assert.match(code(PANEL), /verify-reason-code/)
    assert.match(code(PANEL), /\{reason\.code\}/)
  })

  it('an unknown severity falls through to a neutral heading', () => {
    assert.equal(severityHeading('WHATEVER'), 'Other observations')
  })
})

// ===========================================================================
// 4. WHAT IS NEVER PUT ON SCREEN
// ===========================================================================

describe('privacy: the panel deals in metadata, not in content', () => {
  it('METADATA IS REPORTED AS AVAILABILITY, NEVER AS A COORDINATE', () => {
    assert.match(metadataSummary({ capturedAt: 'T', hasLocation: true }), /recorded/)
    assert.match(metadataSummary({ capturedAt: null, hasLocation: false }), /No capture time/)
    assert.match(metadataSummary({ capturedAt: 'T', hasLocation: false }), /no location/)
    assert.equal(metadataSummary(null), 'Nothing is known about this photograph.')
  })

  it('NO COMPONENT READS A LATITUDE, A LONGITUDE OR A STORAGE KEY', () => {
    for (const file of [PANEL, NOTICE, 'officer/verificationLogic.js']) {
      const source = code(file)
      for (const forbidden of [
        'gpsLatitude',
        'gpsLongitude',
        'latitude',
        'longitude',
        'storageKey',
        'storage_key',
        'uploaderId',
        'sha256',
      ]) {
        assert.ok(!source.includes(forbidden), `${file} must not read ${forbidden}`)
      }
    }
  })

  it('THE REUSE WARNING CARRIES A COUNT AND CANNOT NAME ANOTHER CASE', () => {
    const warning = reuseWarning([{ otherGrievanceCount: 2 }])
    assert.equal(warning.count, 2)
    assert.ok(!/GRV-/.test(warning.text), 'no case identifier')
    assert.match(warning.caution, /reason to look, not a conclusion/i)
  })

  it('no reuse produces NO warning at all', () => {
    assert.equal(reuseWarning([]), null)
    assert.equal(reuseWarning(null), null)
    assert.equal(reuseWarning([{ otherGrievanceCount: 0 }]), null)
  })

  it('one reuse and several read differently', () => {
    assert.match(reuseWarning([{ otherGrievanceCount: 1 }]).text, /another complaint/)
    assert.match(reuseWarning([{ otherGrievanceCount: 3 }]).text, /3 other complaints/)
  })
})

// ===========================================================================
// 5. ROLES, AND WHAT AN OFFICER MAY ATTACH
// ===========================================================================

describe('evidence roles on screen', () => {
  it('each role has a plain label', () => {
    assert.equal(roleLabel('before'), 'Before')
    assert.equal(roleLabel('after'), 'After')
    assert.equal(roleLabel('complaint'), 'Complaint photo')
  })

  it('AN UNLABELLED PHOTOGRAPH IS "UNLABELLED", NOT AN ERROR', () => {
    // Everything attached before roles existed has none.
    assert.equal(roleLabel(null), 'Unlabelled')
    assert.equal(roleLabel(undefined), 'Unlabelled')
    assert.equal(roleLabel('nonsense'), 'Unlabelled')
  })

  it('AN OFFICER MAY ONLY OFFER "before" AND "after"', () => {
    const values = OFFICER_UPLOAD_ROLES.map((role) => role.value).sort()
    assert.deepEqual(values, ['after', 'before'])
    assert.ok(!values.includes('complaint'), 'the complaint is the citizen’s statement')
  })

  it('the panel sends the chosen role to the department route', () => {
    const source = code(PANEL)
    assert.match(source, /api\.uploadDepartmentEvidence\(/)
    assert.match(source, /role: uploadRole/)
  })

  it('THE PANEL INVENTS NO LOCATION AND NO CAPTURE TIME', () => {
    const source = code(PANEL)
    assert.ok(!/capturedAt:/.test(source), 'no fabricated capture time')
    assert.ok(!/geolocation/i.test(source), 'the panel does not read a position')
  })

  it('which photographs were compared is resolved from what the server sent', () => {
    const evidence = [{ id: 'E1', role: 'before' }, { id: 'E2', role: 'after' }]
    const pair = pairSummary({ beforeId: 'E1', afterId: 'E2' }, evidence)
    assert.equal(pair.before.id, 'E1')
    assert.equal(pair.after.id, 'E2')
    assert.equal(pairSummary({ beforeId: null, afterId: null }, evidence).before, null)
    assert.equal(pairSummary(null, null).after, null)
  })
})

// ===========================================================================
// 6. WHAT THE PANEL OFFERS, AND WHAT IT REFUSES TO OFFER
// ===========================================================================

describe('the actions on the panel', () => {
  it('ASKING FOR MORE EVIDENCE IS A FIRST-CLASS CONTROL', () => {
    const source = code(PANEL)
    assert.match(source, /api\.requestMoreEvidence\(grievanceId, \{ note \}\)/)
    assert.match(source, /requestNote\.trim\(\)/)
  })

  it('THERE IS NO RESOLVE, CLOSE OR REJECT ANYWHERE ON IT', () => {
    const source = code(PANEL)
    for (const forbidden of ['resolveCase', 'closeCase', 'rejectCase', 'approveResolution']) {
      assert.ok(!source.includes(forbidden), `the panel must not offer ${forbidden}`)
    }
  })

  it('the next-step wording never says reject or close', () => {
    for (const outcome of [OUTCOMES.MATCHED, OUTCOMES.SUSPICIOUS, OUTCOMES.UNCERTAIN, null]) {
      const text = nextStepText(outcome ? { outcome } : null)
      assert.ok(!/reject|close/i.test(text), `"${text}" must not offer a power this screen lacks`)
    }
  })

  it('UNCERTAIN points at asking for more; SUSPICIOUS points at checking first', () => {
    assert.match(nextStepText({ outcome: OUTCOMES.UNCERTAIN }), /asking the citizen|attach the after/i)
    assert.match(nextStepText({ outcome: OUTCOMES.SUSPICIOUS }), /check with whoever did the work/i)
  })

  it('A SERVER REFUSAL IS THE REAL ANSWER, and 403/409 re-read the server', () => {
    assert.equal(refusalText({ message: 'That case is not in your department.' }), 'That case is not in your department.')
    assert.equal(shouldReload({ status: 403 }), true)
    assert.equal(shouldReload({ status: 409 }), true)
    assert.equal(shouldReload({ status: 400 }), false)
    assert.match(refusalText({}), /could not be completed/)
  })

  it('every action is guarded against a double submit', () => {
    const source = code(PANEL)
    assert.match(source, /if \(busy\) return/)
    assert.match(source, /disabled=\{busyAny\}/)
  })

  // -------------------------------------------------------------------------
  // A FAILED ACTION MUST NOT EAT THE OFFICER'S WORDS.
  //
  // `act()` catches its own errors, so it used to resolve whether the server
  // accepted the request or refused it, and the callers cleared their form in
  // a `.then()`. A 409 "another officer already reviewed this", a 403, or a
  // dropped connection closed the form and DELETED THE SENTENCE THE OFFICER
  // HAD JUST TYPED, while showing them an error telling them to deal with it.
  // The early `if (busy) return` did the same on a double submit.
  // -------------------------------------------------------------------------
  describe('typed text survives a refusal', () => {
    it('act() REPORTS WHETHER THE SERVER ACCEPTED IT', () => {
      const source = code(PANEL)
      assert.match(source, /return true/, 'success is reported')
      assert.match(source, /return false/, 'and so is failure')
      assert.match(source, /if \(busy\) return false/, 'a busy double-submit is not a success')
    })

    it('THE REVIEW NOTE IS CLEARED ONLY AFTER A CONFIRMED SUCCESS', () => {
      const source = code(PANEL)
      const body = source.slice(source.indexOf('async function submitReview'), source.indexOf('async function submitRequest'))
      assert.match(body, /const recorded = await act\(/, 'it awaits the outcome')
      assert.match(body, /if \(!recorded\) return/, 'and returns early on a refusal')
      assert.ok(
        body.indexOf('if (!recorded) return') < body.indexOf("setReviewNote('')"),
        'the guard comes BEFORE the field is cleared',
      )
      assert.ok(!/\.then\(/.test(body), 'no .then() that would run on failure too')
    })

    it('AND SO IS THE REQUEST NOTE', () => {
      const source = code(PANEL)
      const body = source.slice(source.indexOf('async function submitRequest'), source.indexOf('async function onFileChosen'))
      assert.match(body, /const recorded = await act\(/)
      assert.match(body, /if \(!recorded\) return/)
      assert.ok(
        body.indexOf('if (!recorded) return') < body.indexOf("setRequestNote('')"),
        'the guard comes BEFORE the field is cleared',
      )
      assert.ok(!/\.then\(/.test(body))
    })

    it('THE FORM STAYS OPEN ON A REFUSAL - reviewFor is not cleared either', () => {
      const source = code(PANEL)
      const body = source.slice(source.indexOf('async function submitReview'), source.indexOf('async function submitRequest'))
      assert.ok(
        body.indexOf('if (!recorded) return') < body.indexOf('setReviewFor(null)'),
        'the open form is what holds the text, so it must not close either',
      )
    })

    it('THE ERROR IS STILL SHOWN', () => {
      const source = code(PANEL)
      assert.match(source, /setError\(refusalText\(requestError\)\)/)
      assert.match(source, /role="alert"/, 'and announced, not merely rendered')
    })

    it('403 AND 409 STILL RE-READ THE SERVER', () => {
      // Preserved from before: a refusal that means the case moved underneath
      // the officer should leave them looking at what is actually true.
      assert.match(code(PANEL), /if \(shouldReload\(requestError\)\) await load\(\)/)
      assert.equal(shouldReload({ status: 403 }), true)
      assert.equal(shouldReload({ status: 409 }), true)
    })

    it('a double submit cannot reach the API twice', () => {
      assert.match(code(PANEL), /if \(busy\) return false/)
      assert.match(code(PANEL), /setBusy\(key\)/)
    })
  })

  it('READING THE PANEL RECORDS NOTHING - the load is a GET', () => {
    const source = code(PANEL)
    assert.match(source, /api\.getVerification\(grievanceId\)/)
    // The POST only ever happens from a click handler, never from the effect.
    const effectBlock = source.slice(source.indexOf('useEffect('), source.indexOf('async function act'))
    assert.ok(!effectBlock.includes('runVerification'), 'opening a case must not record a finding')
  })
})

// ===========================================================================
// 7. THE SECURITY NOTICE
// ===========================================================================

describe('the security notice on a flagged case', () => {
  const source = code(NOTICE)

  it('A CLEAN CASE RENDERS NOTHING AT ALL', () => {
    assert.match(source, /if \(!review\?\.flagged\) return null/)
  })

  it('IT NEVER QUOTES THE MATCHED TEXT', () => {
    // It renders the server's notice and extracted CODES, never a complaint
    // excerpt - the server does not send one, and nothing here asks for one.
    assert.ok(!source.includes('excerpt'), 'no excerpt')
    assert.ok(!source.includes('matchedText'), 'no matched text')
    assert.ok(!source.includes('description'), 'the complaint body is not repeated here')
  })

  it('IT REPEATS THE SERVER’S SENTENCE RATHER THAN PARAPHRASING IT', () => {
    assert.match(source, /\{review\.notice\}/)
  })

  it('IT SAYS THE COMPLAINT IS UNCHANGED', () => {
    assert.match(read(NOTICE), /unchanged and is shown above exactly as it was submitted/)
  })

  it('IT DOES NOT ACCUSE ANYBODY', () => {
    // Against the CODE, not the comments: the comments explain at length why a
    // citizen does not become a suspect because a pattern matched, and saying
    // so is the opposite of the failure this test looks for.
    for (const forbidden of ['attacker', 'hacker', 'malicious', 'fraudster', 'suspect']) {
      assert.ok(
        !new RegExp(`\\b${forbidden}\\b`, 'i').test(source),
        `must not say "${forbidden}"`,
      )
    }
  })

  it('A FAILED READ IS SILENT, never an alarming error about security', () => {
    assert.match(source, /catch \{\s*\n?\s*setReview\(null\)/)
  })
})

// ===========================================================================
// 8. THE DRAWER, AND THE EXISTING WORKFLOW
// ===========================================================================

describe('the case drawer still holds everything it held', () => {
  const source = code(DRAWER)

  it('BOTH NEW PANELS ARE MOUNTED', () => {
    assert.match(source, /<OfficerSecurityNotice/)
    assert.match(source, /<OfficerVerificationPanel/)
  })

  it('AND THE FOUR EXISTING ONES ARE UNTOUCHED', () => {
    for (const existing of [
      '<OfficerEvidencePanel',
      '<DuplicatePanel',
      '<ProposalPanel',
      '<OfficerTaskPanel',
    ]) {
      assert.ok(source.includes(existing), `${existing} must still be mounted`)
    }
  })

  it('the new panels follow the `announce` counter convention', () => {
    assert.match(source, /<OfficerSecurityNotice grievanceId=\{caseRow\.id\} announce=\{changed\} \/>/)
    assert.match(source, /announce=\{changed\}[\s\S]{0,200}onChange=\{\(\) => \{/)
  })

  it('THE SECURITY NOTICE IS ABOVE THE CASE CONTENT, where it changes the reading', () => {
    assert.ok(
      source.indexOf('<OfficerSecurityNotice') < source.indexOf('<OfficerEvidencePanel'),
      'it must come before the photographs it qualifies',
    )
  })
})

// ===========================================================================
// 9. THE API CLIENT
// ===========================================================================

describe('the API client methods', () => {
  const source = code(CLIENT)

  it('every verification route is reachable from the browser', () => {
    for (const method of [
      'getVerification',
      'runVerification',
      'reviewVerification',
      'requestMoreEvidence',
      'getSecurityReview',
      'uploadDepartmentEvidence',
    ]) {
      assert.ok(source.includes(`${method}:`), `api.${method} must exist`)
    }
  })

  it('EVERY IDENTIFIER IS ENCODED INTO THE PATH', () => {
    const lines = source.split('\n').filter((line) => line.includes('/my-department/verification'))
    assert.ok(lines.length > 0)
    for (const line of lines) {
      assert.ok(line.includes('encodeURIComponent'), line.trim())
    }
  })

  it('NO DEPARTMENT ID IS EVER SENT - the scope is the session’s', () => {
    const block = source.slice(source.indexOf('uploadDepartmentEvidence'), source.indexOf('getSecurityReview'))
    assert.ok(!/departmentId/.test(block), 'the browser must not nominate a department')
  })

  it('the citizen upload carries an optional role', () => {
    const block = source.slice(source.indexOf('uploadMyEvidence'), source.indexOf('listMyEvidence'))
    assert.match(block, /role,/)
  })
})
