import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Batch 4A: the officer workspace - overview metrics and the case queue.
//
// WHAT THESE TESTS CAN AND CANNOT SHOW, SAID PLAINLY.
//
// Static source assertions. This repository has no frontend test runner and
// adding one would mean a new dependency. They CANNOT prove what React paints,
// that a drawer is readable, or that anything works at 375px. They CAN prove
// the source is structurally incapable of the failures this screen could have:
//
//   calling an endpoint an officer is not allowed to call;
//   showing the complaint text the server deliberately withholds;
//   presenting an undercounted metric as a confident total;
//   counting an escalated case twice;
//   trapping a keyboard user inside a drawer.
//
// Browser verification is a separate thing and has NOT been done.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (...segments) => fs.readFileSync(path.join(frontend, ...segments), 'utf8')

const code = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
const flat = (source) => code(source).replace(/\s+/g, ' ')

/**
 * Code with a chained API call put back on one line.
 *
 * Prettier breaks `api.getProposal(id)` into `api\n  .getProposal(id)`, so a
 * pattern written as one expression would not match the formatted source.
 * Joining first tests the CALL rather than how it was wrapped.
 */
const joined = (source) => code(source).replace(/api\s*\.\s*/g, 'api.')

/** Every distinct `api.x` the file calls, however it was wrapped. */
const apiCalls = (source) => [...new Set(joined(source).match(/api\.\w+/g) ?? [])].sort()

const metrics = read('officer', 'departmentMetrics.js')
const home = read('officer', 'OfficerHome.jsx')
const queue = read('officer', 'OfficerComplaints.jsx')
const drawer = read('officer', 'OfficerCaseDrawer.jsx')
const client = read('api', 'client.js')

// ===========================================================================
// The five numbers
// ===========================================================================

describe('officer overview: the five metric cards', () => {
  it('all five are present, each linking somewhere an officer may go', () => {
    for (const label of ['New (${NEW_WINDOW_HOURS}h)', 'Open', 'In progress', 'Resolved', 'Overdue']) {
      assert.ok(flat(home).includes(label), `missing metric card: ${label}`)
    }
    assert.match(code(home), /label=\{`New \(\$\{NEW_WINDOW_HOURS\}h\)`\}/)
  })

  it('EVERY METRIC COMES FROM THE DEPARTMENT-SCOPED ENDPOINT, never a new one', () => {
    // There is no officer endpoint that counts anything else, and inventing
    // one is the failure this guards against.
    const calls = apiCalls(metrics)
    assert.deepEqual(
      calls,
      ['api.listMyDepartmentGrievances'],
      'the metrics module may call nothing else',
    )
  })

  it('the three status counts are the SERVER’s totals, not a row tally', () => {
    // meta.total for a status the server itself filtered on is exact however
    // many cases exist; counting returned rows would silently cap at a page.
    assert.match(flat(metrics), /listMyDepartmentGrievances\(\{ status, limit: 1 \}\)/)
    assert.match(flat(metrics), /envelope\?\.meta\?\.total \?\? 0/)
    for (const status of ['open', 'in-progress', 'resolved', 'escalated']) {
      assert.ok(flat(home).includes(`status: '${status}'`), `missing status count: ${status}`)
    }
  })

  it('OVERDUE IS COMPUTED FROM dueAt AND status, and never calls it on a resolved case', () => {
    assert.match(code(metrics), /export function isOverdue/)
    assert.match(flat(metrics), /if \(!row \|\| !row\.dueAt \|\| row\.status === 'resolved'\) return false/)
    assert.match(flat(metrics), /Number\.isFinite\(due\) && due < now/)
  })

  it('AN ESCALATED CASE CANNOT BE COUNTED TWICE', () => {
    // `escalated` is a derived filter on the server, so an escalated case is
    // returned by its own status AND by the escalated one.
    assert.match(flat(metrics), /UNRESOLVED_STATUSES = Object\.freeze\(\['open', 'in-progress', 'escalated'\]\)/)
    assert.match(flat(metrics), /const seen = new Map\(\)/)
    assert.match(flat(metrics), /for \(const row of rows\) seen\.set\(row\.id, row\)/)
  })

  it('OVERDUE SCANS UNRESOLVED STATUSES, not the newest page', () => {
    // Overdue cases are the OLDEST; the list is newest first, so a single
    // page of all cases would systematically miss exactly the ones sought.
    const body = flat(metrics).slice(flat(metrics).indexOf('export function countOverdue'))
    assert.match(body, /UNRESOLVED_STATUSES\.map/)
    assert.ok(!/limit: 1 \}/.test(body), 'a count of one row cannot find overdue cases')
  })

  it('A TRUNCATED SCAN REPORTS A FLOOR, NEVER A CONFIDENT TOTAL', () => {
    // An undercount presented as a fact is the failure worth avoiding: an
    // officer who reads "3 overdue" when there are forty has been misled.
    assert.match(flat(metrics), /function reportable\(count, truncated\) \{ return truncated \? `\$\{count\}\+` : count \}/)
    assert.match(flat(metrics), /hasMore === true/)
  })

  it('a full page that is entirely inside the window is the only truncated "new"', () => {
    assert.match(
      flat(metrics),
      /const truncated = envelope\?\.meta\?\.hasMore === true && fresh\.length === rows\.length/,
    )
  })

  it('every new card keeps its own failure state and retry', () => {
    for (const name of ['resolvedMetric', 'newMetric', 'overdueMetric']) {
      assert.ok(code(home).includes(`${name} = useMetric(`), `${name} must be a tracked metric`)
      assert.ok(code(home).includes(`${name}.retry()`), `${name} must be refreshable`)
    }
    // A failed metric reads "Unavailable", never 0.
    assert.match(code(home), /metric\.state === 'failed'[\s\S]{0,40}'Unavailable'/)
  })
})

// ===========================================================================
// The queue and its View case action
// ===========================================================================

describe('officer queue: View case', () => {
  it('every row carries a View case control that names its reference', () => {
    assert.match(code(queue), /onClick=\{\(\) => setOpenCase\(row\)\}/)
    assert.match(code(queue), /aria-label=\{`View case \$\{row\.id\}`\}/)
    assert.match(flat(queue), /<Eye size=\{14\} aria-hidden="true" \/> View case/)
  })

  it('THE DRAWER IS OPENED WITH THE ROW, NOT WITH AN ID TO FETCH AGAIN', () => {
    // An officer has no endpoint that returns one case, so a drawer that
    // tried to fetch THE CASE would 403 or 404 every time. Its panels fetch
    // evidence, duplicates and the draft - never the case itself.
    assert.match(code(queue), /const \[openCase, setOpenCase\] = useState\(null\)/)
    assert.match(code(queue), /<OfficerCaseDrawer\s+caseRow=\{openCase\}/)
    const calls = apiCalls(drawer)
    assert.deepEqual(
      calls,
      [
        'api.decideDuplicate',
        'api.decideIntake',
        'api.decideProposal',
        'api.getIntakeDecision',
        'api.getProposal',
        'api.listDuplicateDecisionsFor',
      ],
      'the drawer may call only officer endpoints, and never one that returns the case itself',
    )
  })

  it('the filters, pagination and department scope are untouched', () => {
    assert.match(code(queue), /limit: PAGE_SIZE/)
    assert.match(code(queue), /offset,/)
    assert.match(code(queue), /status: status === 'all' \? undefined : status/)
    assert.match(code(queue), /priority: priority === 'all' \? undefined : priority/)
    assert.match(code(queue), /q: query \|\| undefined/)
    assert.match(code(queue), /meta\.hasMore/)
    // No department control: the server chooses the scope, not this page.
    assert.ok(!/departmentId:/.test(code(queue)), 'the page must never send a department')
  })

  it('the overview and the table agree on what overdue means', () => {
    // Two copies of the rule would eventually disagree, and the first symptom
    // would be a count that contradicts the list it links to.
    assert.match(code(queue), /import \{ isOverdue \} from '\.\/departmentMetrics'/)
    assert.ok(!/function isOverdue/.test(code(queue)), 'the queue must not redefine it')
  })
})

// ===========================================================================
// What the drawer may and may not show
// ===========================================================================

describe('officer case drawer: it shows only what the server sends', () => {
  it('THE COMPLAINT TEXT AND CITIZEN IDENTITY ARE ABSENT', () => {
    // routes/myDepartment.js withholds description, name, e-mail, telephone
    // and address by allowlist. A screen that rendered them would be reading
    // a field that is never populated - or worse, would invite a widening.
    const source = code(drawer)
    for (const field of [
      'caseRow.description',
      'caseRow.citizen',
      'caseRow.email',
      'caseRow.phone',
      'caseRow.location',
      'caseRow.userId',
    ]) {
      assert.ok(!source.includes(field), `the drawer must not read ${field}`)
    }
  })

  it('and it SAYS so, rather than leaving an unexplained gap', () => {
    assert.match(flat(drawer), /not released to department officers/i)
  })

  it('it shows the reference, title, category, priority, status and both dates', () => {
    const source = code(drawer)
    assert.match(source, /caseRow\.id/)
    assert.match(source, /caseRow\.title/)
    assert.match(source, /caseRow\.category/)
    assert.match(source, /<PriorityBadge priority=\{caseRow\.priority\}/)
    assert.match(source, /<StatusBadge status=\{caseRow\.status\}/)
    assert.match(source, /caseRow\.createdAt/)
    // The due date is read through dueState(), which is where the overdue and
    // no-deadline cases are decided; the field itself is read there.
    assert.match(source, /const due = dueState\(caseRow\)/)
    assert.match(source, /function dueState\(row\)/)
    assert.match(source, /row\.dueAt/)
  })

  it('escalation and overdue are shown as indicators, each from a real field', () => {
    assert.match(code(drawer), /caseRow\.escalated &&/)
    assert.match(code(drawer), /const overdue = isOverdue\(caseRow\)/)
    assert.match(flat(drawer), /Escalated/)
    assert.match(flat(drawer), /Overdue/)
  })

  it('a missing deadline is stated, never guessed', () => {
    assert.match(flat(drawer), /No deadline recorded/)
  })

  it('NOTHING IS DECIDED WITHOUT A CONFIRMATION FIRST', () => {
    // Batch 4B added the two existing decision actions to this drawer. The
    // guarantee changed from "no decision here" to "no decision without a
    // dialog": every button sets a PENDING decision, and only the dialog's
    // own confirm handler calls the API.
    const source = code(drawer)
    assert.ok(
      !/onClick=\{\(\) => api\./.test(source),
      'no control may call the API straight from a click',
    )
    assert.match(source, /onClick=\{\(\) => onDecide\(\{ decision: 'APPROVED'/)
    assert.match(source, /onClick=\{\(\) => onDecide\(\{ decision: 'REJECTED'/)
    assert.match(source, /onDecide\(\{ row, other, decision: 'CONFIRMED' \}\)/)
    assert.match(source, /onDecide\(\{ row, other, decision: 'DISMISSED' \}\)/)
    // The API calls live only inside the confirm handlers.
    assert.match(joined(drawer), /async function confirmProposal\(\)[\s\S]{0,400}api\.decideProposal/)
    assert.match(joined(drawer), /async function confirmDuplicate\(\)[\s\S]{0,400}api\.decideDuplicate/)
  })
})

describe('officer case drawer: it is a real dialog', () => {
  it('it announces itself as a modal dialog, with a title and a reference', () => {
    assert.match(code(drawer), /role="dialog"/)
    assert.match(code(drawer), /aria-modal="true"/)
    assert.match(code(drawer), /aria-labelledby="officer-case-drawer-title"/)
    assert.match(code(drawer), /aria-describedby="officer-case-drawer-reference"/)
    assert.match(code(drawer), /id="officer-case-drawer-title"/)
    assert.match(code(drawer), /id="officer-case-drawer-reference"/)
  })

  it('FOCUS MOVES IN ON OPEN AND BACK OUT ON CLOSE', () => {
    assert.match(code(drawer), /returnFocusRef\.current = document\.activeElement/)
    assert.match(code(drawer), /closeRef\.current\?\.focus\(\)/)
    assert.match(code(drawer), /returnTo\?\.focus\?\.\(\)/)
  })

  it('TAB IS CYCLED INSIDE IT, so a keyboard user is never stranded behind it', () => {
    assert.match(code(drawer), /event\.key !== 'Tab'/)
    assert.match(code(drawer), /event\.shiftKey && document\.activeElement === first/)
    assert.match(code(drawer), /document\.activeElement === last/)
  })

  it('Escape closes it, and a click inside does not', () => {
    assert.match(code(drawer), /event\.key === 'Escape'/)
    assert.match(code(drawer), /onMouseDown=\{\(event\) => event\.stopPropagation\(\)\}/)
    assert.match(flat(drawer), /className="drawer-backdrop" onMouseDown=\{\(\) => !busy && onClose\?\.\(\)\}/)
  })

  it('focus starts on the close control, never on anything that acts', () => {
    const source = code(drawer)
    assert.ok(!source.includes('autoFocus'), 'nothing is autofocused')
    const focusCall = source.indexOf('.focus()')
    assert.ok(focusCall > -1)
    assert.match(source.slice(focusCall - 40, focusCall + 10), /closeRef/)
  })

  it('the listener is removed when the drawer goes away', () => {
    assert.match(code(drawer), /document\.removeEventListener\('keydown', onKeyDown\)/)
  })
})

// ===========================================================================
// Batch 4B: evidence, duplicates and the drafted resolution
// ===========================================================================

describe('officer drawer: the evidence gallery', () => {
  const panel = read('officer', 'OfficerEvidencePanel.jsx')

  it('it uses the officer evidence routes, scoped by the server', () => {
    assert.match(joined(panel), /api\.listDepartmentEvidence\(grievanceId\)/)
    assert.match(joined(panel), /api\.getDepartmentEvidenceBlob\(evidenceId\)/)
    // No department is ever sent: the server reads it from the session.
    assert.ok(!/departmentId/.test(code(panel)), 'the panel must never name a department')
  })

  it('RESTRICTED IS NOT THE SAME AS EMPTY, and the reason is repeated', () => {
    // For a sensitive or identity-hidden category the server answers 200 with
    // an empty array and meta.restricted. Rendering that as "no photographs"
    // would be a false statement about a case that may have several.
    const source = code(panel)
    assert.match(source, /envelope\?\.meta\?\.restricted === true/)
    assert.match(source, /envelope\.meta\.reason/)
    const restrictedAt = source.indexOf('if (restricted)')
    const emptyAt = source.indexOf('items.length === 0')
    assert.ok(restrictedAt > -1 && emptyAt > restrictedAt, 'restricted must be checked first')
    assert.match(flat(panel), /attached no photographs/)
  })

  it('a 403 is told apart from a failure, and offers no pointless retry', () => {
    assert.match(code(panel), /caught\?\.status === 403/)
    assert.match(flat(panel), /not in your department/)
    assert.match(code(panel), /state === 'forbidden'/)
  })

  it('loading, empty, error and retry states all exist', () => {
    const source = code(panel)
    assert.match(source, /state === 'loading'/)
    assert.match(source, /state === 'failed'/)
    assert.match(source, /items\.length === 0/)
    assert.match(source, /Try again/)
  })

  it('IMAGES ARE FETCHED WITH THE SESSION AND THE URL IS REVOKED', () => {
    const source = code(panel)
    assert.match(source, /URL\.createObjectURL\(blob\)/)
    assert.match(source, /URL\.revokeObjectURL\(objectUrl\)/)
    assert.ok(!/src=\{`?\/api\//.test(source), 'no element may point at the API')
  })

  it('no storage key or filesystem path is read', () => {
    const source = code(panel)
    for (const field of ['storage_key', 'storageKey', 'absolutePath']) {
      assert.ok(!source.includes(field), `the panel must not read ${field}`)
    }
  })

  it('what the server recorded and what the device claimed stay apart', () => {
    const text = flat(panel)
    assert.match(text, /Received \{formatDateTime\(evidence\.uploadedAt\)\}/)
    assert.match(text, /device reported it was taken/)
    assert.match(text, /Location the citizen attached/)
    assert.match(text, /not treated as proof that the complaint is true/i)
  })
})

describe('officer drawer: possible duplicates', () => {
  it('it reuses the existing lookup and decision endpoints', () => {
    assert.match(joined(drawer), /api\.listDuplicateDecisionsFor\(grievanceId\)/)
    assert.match(joined(drawer), /api\.decideDuplicate\(target\.row\.id, target\.decision, newRequestKey\(\)\)/)
  })

  it('a retry is idempotent rather than a second decision', () => {
    assert.match(code(drawer), /function newRequestKey\(\)/)
    assert.match(code(drawer), /globalThis\.crypto\?\.randomUUID/)
  })

  it('ONLY AN ACTIONABLE, UNDECIDED PAIR OFFERS CONTROLS', () => {
    // The server decides what is actionable; this must not offer a button the
    // server would refuse.
    assert.match(flat(drawer), /\{row\.actionable && !row\.decision && \(/)
  })

  it('an existing decision is shown with the date, and says nothing changed', () => {
    assert.match(flat(drawer), /Recorded as <strong>\{row\.decision\.decision\}<\/strong>/)
    assert.match(flat(drawer), /Neither case was changed/)
  })

  it('THE WORDING NEVER PROMISES A MERGE OR A CLOSURE', () => {
    const copy = flat(drawer).replace(/merged, nothing is closed/gi, '')
    assert.ok(!/\bmerge[sd]?\b/i.test(copy.replace(/is merged or closed/gi, '')), 'no merge promise')
    assert.match(flat(drawer), /Nothing is merged, nothing is closed/)
    assert.match(flat(drawer), /both\s+reference numbers are kept/)
  })

  it('empty, loading and error states exist for the panel', () => {
    const source = code(drawer)
    assert.match(source, /Loading possible duplicates/)
    assert.match(source, /Nothing has been suggested as a possible duplicate/)
    assert.match(source, /Possible duplicates could not be loaded/)
  })
})

describe('officer drawer: the drafted resolution', () => {
  it('it reads the existing proposal endpoint', () => {
    assert.match(joined(drawer), /api\.getProposal\(grievanceId\)/)
    assert.match(joined(drawer), /api\.decideProposal\(caseRow\.id, decision\)/)
  })

  it('A MISSING DRAFT IS NOT AN ERROR', () => {
    // 404 means the policy gate never cleared a draft, which is ordinary.
    assert.match(code(drawer), /caught\?\.status === 404/)
    assert.match(flat(drawer), /No resolution has been drafted for this case/)
    assert.match(flat(drawer), /policy gate clears a draft only for/)
  })

  it('AI OUTPUT IS LABELLED AS AI OUTPUT, AND AS A SUGGESTION', () => {
    assert.match(flat(drawer), /Generated by the resolution agent/)
    assert.match(flat(drawer), /It is a suggestion until an officer approves it/)
    assert.match(code(drawer), /className="officer-ai-draft"/)
  })

  it('AN ALREADY-ANSWERED DRAFT OFFERS NO BUTTONS', () => {
    assert.match(flat(drawer), /\{proposal\.decided \? \(/)
    assert.match(flat(drawer), /An officer already answered this draft/)
  })

  it('THE CONFIRMATION NAMES THE CONSEQUENCE AND SHOWS THE TEXT AGAIN', () => {
    const text = flat(drawer)
    assert.match(text, /This resolves the case and sends the citizen the text below/)
    assert.match(text, /cannot be undone from this screen/)
    assert.match(text, /The case stays open and the citizen is not contacted/)
    assert.match(code(drawer), /detail=\{pendingProposal\?\.text \?\? null\}/)
  })

  it('the outcome is announced, not merely shown', () => {
    assert.match(code(drawer), /role="status" aria-live="polite"/)
    assert.match(flat(drawer), /the citizen has been sent the approved text/)
  })

  it('a successful decision refreshes the panels and the queue behind them', () => {
    assert.match(code(drawer), /setChanged\(\(current\) => current \+ 1\)/)
    assert.match(code(drawer), /onCaseChanged\?\.\(\)/)
    assert.match(code(queue), /onCaseChanged=\{load\}/)
  })

  it('nothing can be decided while a decision is in flight', () => {
    assert.match(code(drawer), /busy=\{busy\}/)
    assert.match(code(drawer), /onMouseDown=\{\(\) => !busy && onClose\?\.\(\)\}/)
    assert.match(code(drawer), /disabled=\{busy\}/)
  })

  it('Escape belongs to the confirmation dialog while one is open', () => {
    // Every pending decision on the drawer must be named here. A dialog that
    // is open on top of the drawer owns Escape; one that was forgotten would
    // be dismissed along with the drawer underneath it.
    assert.match(
      code(drawer),
      /if \(pendingProposal \|\| pendingDuplicate \|\| pendingIntake \|\| busy\) return/,
    )
  })
})

// ===========================================================================
// Accepting a complaint, and handing one back
// ===========================================================================

describe('officer drawer: is this complaint for your department?', () => {
  it('it asks the officer intake endpoint, and the case row supplies the status', () => {
    assert.match(joined(drawer), /api\.getIntakeDecision\(grievanceId\)/)
    assert.match(code(drawer), /caseStatus=\{caseRow\.status\}/)
  })

  it('NEITHER BUTTON DECIDES ANYTHING: both go through the confirmation', () => {
    const source = code(drawer)
    assert.match(source, /onClick=\{\(\) => onDecide\(\{ decision: 'ACCEPTED' \}\)\}/)
    // Returning opens a form first, so the reason is written before the
    // dialog; the submit handler is what sets the pending decision.
    assert.match(source, /onDecide\(\{ decision: 'REJECTED', reason: reason\.trim\(\) \}\)/)
    assert.match(joined(drawer), /async function confirmIntake\(\)[\s\S]{0,500}api\.decideIntake/)
  })

  it('A RETURN CANNOT BE SENT WITHOUT A REASON, and the browser says so first', () => {
    assert.match(code(drawer), /disabled=\{reason\.trim\(\)\.length < MIN_RETURN_REASON\}/)
    // The browser is not what enforces it - the server is - but an officer
    // should not have to be refused to find that out.
    assert.match(flat(drawer), /An administrator and the citizen both read this sentence/)
  })

  it('IT SAYS PLAINLY THAT RETURNING CLOSES NOTHING', () => {
    // The one claim this panel must never get wrong. A department cannot
    // dispose of a citizen's complaint, and an officer pressing a button
    // labelled "not for this department" must know that before they press it.
    const text = flat(drawer)
    assert.match(text, /does <strong>not<\/strong> close or reject the complaint/)
    assert.match(text, /stays open, keeps its reference number and its deadline/)
    assert.match(text, /an administrator decides\s+where it goes next/)
  })

  it('the confirmation names the consequence and shows the reason back', () => {
    const source = code(drawer)
    assert.match(source, /open=\{pendingIntake !== null\}/)
    assert.match(source, /detail=\{pendingIntake\?\.reason \?\? null\}/)
    assert.match(flat(drawer), /Nothing is closed or rejected/)
    assert.match(flat(drawer), /It is not resolved by this/)
  })

  it('an answer that was already given is reported, never asked again', () => {
    assert.match(code(drawer), /if \(intake\?\.decided\)/)
    assert.match(flat(drawer), /Your department returned this complaint to the administrator/)
  })

  it('and it has its own loading, failure and retry, like every other panel', () => {
    const source = code(drawer)
    assert.match(source, /Checking this complaint/)
    assert.match(source, /This complaint could not be checked/)
    assert.match(source, /const retry = \(\) => \{/)
  })
})

describe('officer workspace: styling and responsiveness are declared', () => {
  const css = read('index.css')

  it('the drawer becomes full-screen on a phone', () => {
    const narrow = css.slice(css.indexOf('.officer-case-drawer {'))
    assert.match(css, /\.officer-case-drawer \{/)
    assert.match(css, /\.drawer-backdrop \{/)
    assert.match(narrow, /@media \(max-width: 720px\)[\s\S]{0,400}\.officer-case-drawer \{[\s\S]{0,160}width: 100%/)
  })

  it('an overdue date is marked, and the marker already existed', () => {
    assert.match(css, /\.officer-due-late/)
  })
})

describe('officer workspace: no new API surface was introduced', () => {
  it('the client gained no officer method for a route that does not exist', () => {
    // Everything 4A needs was already in the client. A new wrapper here would
    // be the first sign of an invented endpoint.
    //
    // Batch 4B added the two EVIDENCE wrappers, which map to routes that
    // already existed on the server (routes/myDepartment.js). This list is
    // where any further addition becomes visible rather than incidental.
    //
    // Extension 03 added `/my-department/tasks`, which maps to routes that
    // genuinely exist in server/src/routes/tasks.js - the board, one task,
    // claim, status and transfer - all mounted behind requireRole('officer')
    // and department-checked per task. The per-case graph reuses the existing
    // `/my-department/grievances` prefix and so does not widen this list.
    //
    // Extension 04 added `/my-department/verification`, which maps to
    // server/src/routes/verification.js - mounted in index.js behind
    // requireRole('officer') and department-checked per request. The other
    // three verification calls (the preview, recording a finding and asking
    // for more evidence) hang off the existing `/my-department/grievances`
    // prefix, as does the extension 02 security-review read, so neither
    // widens this list.
    //
    // THE POINT OF THIS ASSERTION IS THAT EVERY ADDITION IS WRITTEN DOWN. A
    // prefix appearing here with no sentence naming the server file that
    // answers it is the thing to go and investigate.
    const officerCalls = (code(client).match(/\/my-department\/[a-z-]+/g) ?? []).sort()
    const prefixes = [...new Set(officerCalls)]
    assert.deepEqual(
      prefixes,
      [
        '/my-department/evidence',
        '/my-department/grievances',
        '/my-department/tasks',
        '/my-department/verification',
      ],
      'the officer client surface must match the routes the server actually has',
    )
  })

  it('no officer screen calls an admin-only grievance route', () => {
    for (const [label, source] of [
      ['OfficerHome', home],
      ['OfficerComplaints', queue],
      ['OfficerCaseDrawer', drawer],
    ]) {
      const body = code(source)
      for (const forbidden of [
        'api.getGrievance(',
        'api.updateGrievanceStatus(',
        'api.addGrievanceNote(',
        'api.getGrievanceAudit(',
        'api.listGrievances(',
      ]) {
        assert.ok(!body.includes(forbidden), `${label} must not call ${forbidden}`)
      }
    }
  })
})
