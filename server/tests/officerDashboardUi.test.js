import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The officer dashboard: confirmation, retry, announcement, loading, search.
//
// WHAT THESE TESTS CAN AND CANNOT SHOW, SAID PLAINLY.
//
// This repository has no frontend test runner and adding one would mean a new
// dependency. These are static source assertions. They CANNOT prove what React
// paints, that a dialog is readable, or that anything looks right at 320px.
// They CAN prove the source is structurally incapable of the specific failures
// this screen had: a consequential action with nothing between the click and
// the consequence, a failed load with no way to retry, a decision that changes
// the page without announcing it, and a filter over data that does not exist.
//
// Browser and screen-reader verification is a separate thing, has not been
// done, and the report that accompanies this change says so rather than
// letting a green suite imply it.
//
// Every rule these screens appear to enforce is ALSO enforced server-side.
// Rendering a button is never what authorises a decision.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const dialog = read(path.join('components', 'ConfirmDialog.jsx'))
const skeleton = read(path.join('components', 'SkeletonRows.jsx'))
const proposals = read(path.join('officer', 'OfficerProposals.jsx'))
const duplicates = read(path.join('officer', 'OfficerDuplicates.jsx'))
const insights = read(path.join('officer', 'OfficerInsights.jsx'))
const assistant = read(path.join('officer', 'OfficerAssistant.jsx'))
const profile = read(path.join('officer', 'OfficerProfile.jsx'))
const home = read(path.join('officer', 'OfficerHome.jsx'))
const css = read('index.css')

// ===========================================================================
// Confirmation before anything irreversible
// ===========================================================================

describe('confirm dialog: it is a real dialog, not a styled div', () => {
  it('it announces itself as a modal dialog', () => {
    assert.match(dialog, /role="dialog"/)
    assert.match(dialog, /aria-modal="true"/)
  })

  it('and what it announces is the title and the consequence', () => {
    // Without these a screen reader reads whatever it finds first, which is
    // usually a button - so the user hears "Cancel" and not what they are
    // being asked about.
    assert.match(dialog, /aria-labelledby="confirm-dialog-title"/)
    assert.match(dialog, /aria-describedby="confirm-dialog-consequence"/)
    assert.match(dialog, /id="confirm-dialog-title"/)
    assert.match(dialog, /id="confirm-dialog-consequence"/)
  })

  it('FOCUS MOVES IN ON OPEN AND BACK OUT ON CLOSE', () => {
    assert.match(dialog, /returnFocusRef\.current = document\.activeElement/)
    assert.match(dialog, /cancelRef\.current\?\.focus\(\)/)
    assert.match(dialog, /returnTo\?\.focus\?\.\(\)/)
  })

  it('TAB IS CYCLED INSIDE IT', () => {
    // Without a cycle, tabbing walks onto the page behind - where the buttons
    // the dialog is asking about are still sitting, live.
    assert.match(dialog, /event\.key !== 'Tab'/)
    assert.match(dialog, /event\.shiftKey && document\.activeElement === first/)
    assert.match(dialog, /document\.activeElement === last/)
  })

  it('Escape cancels, so it is never a trap', () => {
    assert.match(dialog, /event\.key === 'Escape'/)
    assert.match(dialog, /if \(!busy\) onCancel\?\.\(\)/)
  })

  it('THE CONFIRMING BUTTON IS NOT AUTOFOCUSED', () => {
    // Enter on an unread dialog would otherwise do the very thing the dialog
    // exists to slow down. Focus starts on the safe answer.
    assert.ok(!dialog.includes('autoFocus'), 'nothing is autofocused')
    const focusCall = dialog.indexOf('.focus()')
    assert.ok(focusCall > -1)
    assert.match(dialog.slice(focusCall - 40, focusCall + 10), /cancelRef/)
  })

  it('it cannot be dismissed out from under an in-flight request', () => {
    assert.match(dialog, /onMouseDown=\{\(\) => !busy && onCancel\?\.\(\)\}/)
    assert.match(dialog, /disabled=\{busy\}/)
  })
})

describe('proposals: approving is confirmed, and the text is shown again', () => {
  it('NEITHER BUTTON DECIDES DIRECTLY ANY MORE', () => {
    // The whole point. Both used to call decide() straight from onClick, so a
    // misplaced click resolved a case and sent a citizen a letter.
    assert.ok(
      !/onClick=\{\(\) => decide\(/.test(proposals),
      'a decision must go through the dialog',
    )
    assert.match(proposals, /onClick=\{\(\) => setPending\(\{ row, decision: 'APPROVED' \}\)\}/)
    assert.match(proposals, /onClick=\{\(\) => setPending\(\{ row, decision: 'REJECTED' \}\)\}/)
  })

  it('REJECTING IS CONFIRMED TOO, not only approving', () => {
    // It is also recorded against this officer and also cannot be taken back.
    // Only the consequence differs.
    assert.match(proposals, /Reject the draft for/)
    assert.match(proposals, /The case stays open and the citizen is not contacted/)
  })

  it('the dialog names the consequence, in terms', () => {
    assert.match(proposals, /resolves the case and sends the citizen the text below/)
    assert.match(proposals, /cannot be undone from this screen/)
  })

  it('AND REPEATS THE TEXT THAT WILL BE SENT', () => {
    // The last thing read before confirming should be the thing that is sent,
    // not a row scrolled past earlier.
    assert.match(proposals, /Text that will be sent/)
    assert.match(proposals, /pending\?\.row\.proposal\?\.proposedText/)
  })

  it('only one decision can be in flight, and the dialog knows it', () => {
    assert.match(proposals, /busy=\{busyId !== null\}/)
    assert.match(proposals, /setPending\(null\)/)
  })
})

describe('duplicates: the judgement is confirmed, and its limits are stated', () => {
  it('neither control decides directly', () => {
    assert.ok(!/onClick=\{\(\) => decide\(/.test(duplicates))
    assert.match(duplicates, /setPending\(\{ row, other, decision: 'CONFIRMED' \}\)/)
    assert.match(duplicates, /setPending\(\{ row, other, decision: 'DISMISSED' \}\)/)
  })

  it('THE DIALOG SAYS WHAT IS NOT HAPPENING, not only what is', () => {
    // An officer who believes they are about to merge two citizens' complaints
    // would hesitate over the wrong thing. Confirming a duplicate records a
    // judgement; it merges nothing and closes nothing.
    assert.match(duplicates, /Nothing is merged or closed/)
    assert.match(duplicates, /both reference numbers are kept/)
    assert.match(duplicates, /no citizen is contacted/)
  })
})

// ===========================================================================
// Announcements
// ===========================================================================

describe('duplicates: an outcome is announced, not only redrawn', () => {
  it('THE SCREEN HAS A LIVE REGION AT ALL', () => {
    // It had none. A decision changed the page somewhere a screen-reader user
    // was not reading, and nothing told them it had happened.
    assert.match(duplicates, /role="status" aria-live="polite"/)
    assert.match(duplicates, /role="alert"/)
  })

  it('the live region is RENDERED EMPTY rather than added when it has text', () => {
    // A region inserted at the same moment it gets its content is frequently
    // not announced: the reader has to be observing it before the change.
    assert.match(duplicates, /aria-live="polite">\s*\{announcement\}/)
  })

  it('and the announcement says what was recorded and what was not', () => {
    assert.match(duplicates, /describe the same problem\. Neither case was changed/)
    assert.match(duplicates, /are not duplicates\. Neither case was changed/)
  })
})

// ===========================================================================
// Failure and recovery
// ===========================================================================

describe('every officer screen can recover from a failed load', () => {
  for (const [label, source] of [
    ['proposals', proposals],
    ['duplicates', duplicates],
    ['insights', insights],
  ]) {
    it(`${label} offers a retry rather than a dead end`, () => {
      // The only recovery used to be reloading the whole application.
      assert.match(source, /Try again/, `${label} must offer a retry`)
      assert.match(source, /empty-state-error/, `${label} must render a failure state`)
    })
  }

  it('INSIGHTS RETRIES THROUGH THE SAME LOADER IT RENDERS WITH', () => {
    // A second copy of the fetch drifts from the first. The retry calls the
    // same function.
    assert.match(insights, /const load = useCallback/)
    assert.match(insights, /onClick=\{\(\) => load\(\)\}/)
  })

  it('a failure is announced as well as shown', () => {
    assert.match(insights, /empty-state empty-state-error" role="alert"/)
  })
})

// ===========================================================================
// Loading
// ===========================================================================

describe('loading states are a shape, and are announced once', () => {
  it('the skeleton announces itself in words, not as a dozen empty boxes', () => {
    assert.match(skeleton, /className="sr-only" role="status" aria-live="polite"/)
    assert.match(skeleton, /aria-hidden="true"/)
  })

  it('it carries no text that could be mistaken for data', () => {
    // A placeholder with sample content in it is a fake record.
    assert.ok(!/GRV-/.test(skeleton), 'a skeleton must never look like a case')
  })

  it('the three screens use it instead of a bare sentence', () => {
    for (const [label, source] of [
      ['proposals', proposals],
      ['duplicates', duplicates],
      ['insights', insights],
    ]) {
      assert.match(source, /<SkeletonRows/, `${label} must show a loading shape`)
    }
  })

  it('THE SHIMMER STOPS UNDER REDUCED MOTION', () => {
    // A moving gradient is exactly what that setting is asking us not to do.
    const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
    assert.match(reduced, /\.skeleton-line\s*\{[^}]*animation: none/)
  })
})

// ===========================================================================
// Search and filtering, over real data only
// ===========================================================================

describe('proposals: search and filter are backed by data the page already has', () => {
  it('both filter the fetched queue rather than calling an endpoint that does not exist', () => {
    assert.match(proposals, /const visible = useMemo/)
    assert.ok(!/api\.searchProposals|api\.filterProposals/.test(proposals))
  })

  it('the filter offers only values the data actually carries', () => {
    // Nothing here implies a capability the server does not have - no date
    // range, no assignee, and no status filter, because this queue has exactly
    // one status.
    for (const value of ['critical', 'high', 'medium', 'low']) {
      assert.match(proposals, new RegExp(`value="${value}"`))
    }
    assert.ok(!/value="resolved"|value="assignee"/.test(proposals))
  })

  it('both controls are labelled for a screen reader', () => {
    assert.match(proposals, /htmlFor="proposal-search"/)
    assert.match(proposals, /htmlFor="proposal-priority"/)
  })

  it('A SEARCH THAT MATCHES NOTHING SAYS SO, AND OFFERS A WAY BACK', () => {
    // Otherwise an empty list after a typo is indistinguishable from an empty
    // queue, and an officer concludes there is no work.
    assert.match(proposals, /No drafted resolution matches this search/)
    assert.match(proposals, /Clear the filters/)
    // And the genuinely empty queue says something different.
    assert.match(proposals, /No drafted resolution is waiting for a decision/)
  })

  it('the count of what is shown is announced as it changes', () => {
    assert.match(proposals, /\{visible\.length\} of \{rows\.length\} shown/)
  })
})

// ===========================================================================
// The copilot's case context
// ===========================================================================

describe('copilot: the case in context is a convenience, never a permission', () => {
  it('the picker is filled from officer-scoped endpoints only', () => {
    assert.match(assistant, /api\.getProposalQueue\(\)/)
    assert.match(assistant, /api\.getAtRiskCases\(\)/)
    // The admin-only route must not appear here.
    assert.ok(!/api\.getGrievance\(/.test(assistant), 'that endpoint is admin-only')
  })

  it('no case selected sends no case id at all', () => {
    assert.match(assistant, /\.\.\.\(caseId \? \{ grievanceId: caseId \} : \{\}\)/)
  })

  it('WHICH CASE AN ANSWER USED IS ECHOED FROM THE SERVER, not from the picker', () => {
    // So it reflects what the reply was actually grounded in.
    assert.match(assistant, /caseId: response\?\.caseId \?\? null/)
    assert.match(assistant, /item\.caseId/)
  })

  it('a truncated answer is marked as cut short', () => {
    assert.match(assistant, /truncated: response\?\.truncated === true/)
    assert.match(assistant, /This answer was cut short/)
  })

  it('AND THERE IS STILL NO APPROVE BUTTON ANYWHERE ON THIS SCREEN', () => {
    // The structural guarantee the copilot rests on. A case is resolved in one
    // place, and routing that decision through a chat window would move a
    // consequential action somewhere it cannot be audited properly.
    for (const forbidden of ['decideProposal', 'decideDuplicate', 'updateStatus', 'resolveCase']) {
      assert.ok(!assistant.includes(forbidden), `the copilot must not call ${forbidden}`)
    }
  })
})

// ===========================================================================
// The officer's own account
// ===========================================================================

describe('officer profile: built on endpoints that already existed', () => {
  it('it uses the shared auth actions, not a new route', () => {
    assert.match(profile, /updateProfile, changePassword, logout/)
    assert.ok(!/api\.request|fetch\(/.test(profile), 'no bespoke call')
  })

  it('EMAIL, ROLE AND DEPARTMENT ARE SHOWN BUT NOT EDITABLE', () => {
    // They identify the account to the authorisation layer. A self-service
    // control that appeared to change a department would either do nothing or
    // be a privilege escalation.
    assert.match(profile, /changed by an administrator rather than here/)
    assert.ok(!/id="officer-department"|id="officer-email"|id="officer-role"/.test(profile))
  })

  it('every input has a label and the password rule is described, not implied', () => {
    for (const id of [
      'officer-name',
      'officer-phone',
      'officer-current-password',
      'officer-new-password',
      'officer-confirm-password',
    ]) {
      assert.match(profile, new RegExp(`htmlFor="${id}"`), `${id} needs a label`)
      assert.match(profile, new RegExp(`id="${id}"`))
    }
    assert.match(profile, /aria-describedby="officer-password-help"/)
    assert.match(profile, /id="officer-password-help"/)
  })

  it('Phase 4: a polished identity header shows the official department name, not only a raw code', () => {
    assert.match(profile, /getInitials\(user\.name\)/)
    assert.match(profile, /className="officer-account-role-badge"/)
    assert.match(profile, /className="officer-account-dept-badge"/)
    assert.match(profile, /className="officer-account-scope-name"/)
    assert.match(profile, /departmentLabel\(departmentName, user\.departmentId\)/)
    assert.match(profile, /Department code \$\{departmentId\}/)
  })

  it('Phase 4: account information is organised into the three named cards', () => {
    for (const title of [
      'Personal Information',
      'Official Department Information',
      'Account &amp; Security',
    ]) {
      assert.ok(profile.includes(title), `missing card: ${title}`)
    }
    assert.match(profile, /className="officer-account-grid"/)
    assert.match(profile, /className="officer-account-security-grid"/)
    // The broken flat-label .form-grid layout is gone from this page.
    assert.ok(!profile.includes('form-grid'), 'must use aligned .form-field wrappers')
  })

  it('Phase 4: loading, error and empty states are real and never invent data', () => {
    assert.match(profile, /if \(loading && !user\) return <LoadingAccount \/>/)
    assert.match(profile, /if \(!user\) return <EmptyAccount \/>/)
    assert.match(profile, /departmentState === 'failed'/)
    assert.match(profile, /setDepartmentRetry\(\(current\) => current \+ 1\)/)
    assert.match(css, /\.officer-account-hero\s*\{/)
    assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.officer-account-hero/)
  })
})

describe('officer overview: a polished, truthful department dashboard', () => {
  it('the identity banner shows real initials, role and the official department name', () => {
    assert.match(home, /getInitials\(user\?\.name\)/)
    assert.match(home, /className="officer-overview-role-badge"/)
    assert.match(home, /className="officer-overview-dept-badge"/)
    assert.match(home, /className="officer-overview-dept-name"/)
    assert.match(home, /departmentLabel\(departmentName, user\?\.departmentId\)/)
    assert.match(home, /Department code \$\{id\}/)
    assert.match(home, /departmentState === 'failed'/)
    assert.match(home, /setDepartmentRetry\(\(current\) => current \+ 1\)/)
  })

  it('the real metrics are grouped into case flow and review queues with every retry kept', () => {
    assert.match(home, /officer-overview-grid/)
    assert.match(home, /officer-overview-grid-three/)
    assert.match(home, /envelope\?\.meta\?\.total/)
    assert.match(home, /metric\.state === 'failed'/)
    assert.match(home, /onClick=\{metric\.retry\}/)
    for (const to of [
      '/officer/complaints',
      '/officer/complaints?status=open',
      '/officer/complaints?status=in-progress',
      '/officer/complaints?status=escalated',
      '/officer/insights',
      '/officer/proposals',
    ]) {
      assert.ok(home.includes(`to="${to}"`), `missing authorised metric link: ${to}`)
    }
  })

  it('the lower workspace keeps recent cases, the duplicate queue and real shortcuts', () => {
    assert.match(home, /className="officer-overview-lower"/)
    assert.match(home, /className="officer-overview-shortcuts"/)
    assert.match(home, /<SkeletonRows rows=\{4\}/)
    assert.match(home, /<EmptyState/)
    assert.match(home, /retryDuplicateRows/)
    assert.match(home, /refreshAll/)
  })

  it('dedicated CSS gives the overview a hero, hierarchy and responsive layouts', () => {
    assert.match(css, /\.officer-overview-hero\s*\{/)
    assert.match(css, /\.officer-overview-grid\s*\{/)
    assert.match(css, /@media \(max-width: 1120px\)[\s\S]*\.officer-overview-lower/)
    assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.officer-overview-hero/)
  })
})

// ===========================================================================
// No fabricated content anywhere on these screens
// ===========================================================================

describe('nothing on the officer dashboard is invented', () => {
  for (const [label, source] of [
    ['home', home],
    ['proposals', proposals],
    ['duplicates', duplicates],
    ['insights', insights],
    ['assistant', assistant],
    ['profile', profile],
  ]) {
    it(`${label} contains no mock records or hardcoded counts`, () => {
      assert.ok(!/mockData|sampleRows|FAKE_|DEMO_DATA/.test(source), `${label} has mock data`)
      // A case id written into a component is a fabricated record. Comments
      // are allowed to mention one; JSX is not.
      const withoutComments = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      assert.ok(
        !/GRV-20\d\d-\d{4}/.test(withoutComments),
        `${label} has a hardcoded case id outside a comment`,
      )
    })
  }
})

// ===========================================================================
// Narrow screens
// ===========================================================================

describe('every officer page names itself for a screen reader', () => {
  // EVERY OFFICER SCREEN OPENED AT <h2>. The card title is the first heading
  // on the page, so a reader jumping between headings - one of the two main
  // ways assistive technology navigates - was never told which page it had
  // landed on. Visually hidden, because the card title already says it on
  // screen; this is the same text for a different reader.
  const pages = [
    ['OfficerHome.jsx', 'Officer overview'],
    ['OfficerAssistant.jsx', 'AI copilot'],
    ['OfficerProposals.jsx', 'Resolution proposals'],
    ['OfficerInsights.jsx', 'Delays and risk'],
    ['OfficerDuplicates.jsx', 'Possible duplicates'],
    ['OfficerProfile.jsx', 'My account'],
  ]

  for (const [file, title] of pages) {
    it(`${file} has an h1`, () => {
      const source = read(path.join('officer', file))
      assert.match(source, /<h1 className="sr-only">/, `${file} needs an h1`)
      assert.ok(source.includes(title), `${file} h1 should name the page`)
    })
  }

  it('THE HEADING IS HIDDEN, NOT REMOVED', () => {
    // sr-only keeps it in the accessibility tree while taking it out of the
    // visual layout. Removing it from the DOM would defeat the purpose.
    assert.match(css, /\.sr-only\s*\{[^}]*position:\s*absolute/)
    assert.match(css, /\.sr-only\s*\{[^}]*clip:/)
  })

  it('and the insights page identifies its loading and error states too', () => {
    // That page returns early for loading and failure; both returns need it.
    const source = read(path.join('officer', 'OfficerInsights.jsx'))
    const headings = source.match(/<h1 className="sr-only">/g) ?? []
    assert.equal(headings.length, 2, 'both return paths')
  })
})

describe('the elements that had no narrow-screen rules now have them', () => {
  it('officer-nav, insight-list, side-list and risk-pill are all addressed', () => {
    // Each of these carried no media query at all: fixed rows, nowrap flex and
    // unbreakable case ids, none of which has anywhere to go at 320px.
    const narrow = css.slice(css.indexOf('MEDIA QUERIES THAT WERE MISSING'))
    for (const selector of ['.officer-nav', '.insight-list', '.side-list', '.risk-pill']) {
      assert.ok(narrow.includes(selector), `${selector} still has no narrow-screen rule`)
    }
  })

  it('THE NAV SCROLLS ITSELF RATHER THAN WIDENING THE PAGE', () => {
    // A nav that overflows the body takes every other element with it.
    const narrow = css.slice(css.indexOf('MEDIA QUERIES THAT WERE MISSING'))
    assert.match(narrow, /\.officer-nav\s*\{[^}]*overflow-x: auto/)
  })

  it('long case ids are allowed to break', () => {
    const narrow = css.slice(css.indexOf('MEDIA QUERIES THAT WERE MISSING'))
    assert.match(narrow, /overflow-wrap: anywhere/)
  })

  it('the dialog does not centre a long panel off a phone screen', () => {
    const narrow = css.slice(css.indexOf('MEDIA QUERIES THAT WERE MISSING'))
    assert.match(narrow, /\.dialog-backdrop\s*\{[^}]*align-items: flex-end/)
  })

  it('THE CITIZEN CHAT CARD NO LONGER ASSERTS A HEIGHT TALLER THAN A PHONE', () => {
    // It carried min-height: 660px, lowered to 560px below 960px and no
    // further, while the thread was capped at a fixed 420px. On a 320x568
    // screen that puts the composer - the one control the screen exists for -
    // below the fold before anyone has typed anything.
    const phone = css.slice(css.indexOf('THE CITIZEN CHAT ON A PHONE'))
    assert.match(phone, /\.chat-card\s*\{[^}]*min-height: 0/)
    assert.match(phone, /\.chat-body\s*\{[^}]*max-height: none/)
  })

  it('AND IT SIZES ITSELF WITH dvh, SO THE KEYBOARD DOES NOT COVER THE COMPOSER', () => {
    // 100vh on a mobile browser is the viewport with the address bar and the
    // keyboard ignored, so a composer measured against it sits underneath the
    // keyboard the moment it opens. 100dvh is what is actually visible.
    const phone = css.slice(css.indexOf('THE CITIZEN CHAT ON A PHONE'))
    assert.match(phone, /height: calc\(100dvh - \d+px\)/)
    // The vh line must come FIRST, as the fallback for engines without dvh.
    const vhAt = phone.indexOf('calc(100vh')
    const dvhAt = phone.indexOf('calc(100dvh')
    assert.ok(vhAt > -1 && dvhAt > vhAt, 'vh must be the fallback, dvh the override')
  })

  it('AND THE CSS CLAIMS ONLY WHAT WAS ACTUALLY CHECKED', () => {
    // No comment in this file may imply a browser or a device was used, since
    // none was. This assertion exists because an earlier draft of that comment
    // said the widths had been "measured in the browser's device emulation",
    // which was not true.
    const narrow = css.slice(css.indexOf('MEDIA QUERIES THAT WERE MISSING'))
    assert.match(narrow, /not by opening a browser/)
    assert.ok(
      !/measured in the browser|verified on a device|tested at 320px/i.test(narrow),
      'the CSS must not claim verification that did not happen',
    )
  })
})
