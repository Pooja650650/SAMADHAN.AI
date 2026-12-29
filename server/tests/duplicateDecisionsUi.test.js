import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Stage 2B-3 frontend guards.
//
// STATIC SOURCE ASSERTIONS, not render tests - this repository has no frontend
// test runner and adding one would mean a new dependency. They cannot prove
// what React paints; they can prove the source is incapable of painting
// something unsafe, and that the role routing cannot strand an officer.
//
// The behavioural coverage lives in duplicateDecisions.test.js and
// duplicateOfficerOnboarding.test.js, where every rule is enforced server-side
// regardless of what any component renders.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const officerHome = read(path.join('officer', 'OfficerHome.jsx'))
const officerDuplicates = read(path.join('officer', 'OfficerDuplicates.jsx'))
const adminDetail = read(path.join('pages', 'GrievanceDetail.jsx'))
const client = read(path.join('api', 'client.js'))
const requireAuth = read(path.join('auth', 'RequireAuth.jsx'))
const roles = read(path.join('auth', 'roles.js'))
const app = read('App.jsx')

// The officer-facing sentence when a pair cannot be decided here. It used to
// read "Department not assigned", which was wrong for the far more common
// reason - the pair belongs to ANOTHER department, which is plainly assigned.
// The payload carries one boolean for both reasons, so the wording now states
// what is true either way.
const EXACT_NULL_DEPARTMENT_MESSAGE = 'Not your department — decision unavailable.'

describe('role routing cannot strand an officer', () => {
  it('every role has a home, and the officer home is the officer area', () => {
    assert.match(roles, /admin:\s*'\/'/)
    assert.match(roles, /officer:\s*'\/officer'/)
    assert.match(roles, /citizen:\s*'\/user'/)
  })

  it('RequireAuth redirects using the shared map, not a hard-coded pair', () => {
    assert.ok(requireAuth.includes('homeFor'), 'must use the shared helper')
    assert.ok(
      !/user\.role === 'admin' \? '\/' : '\/user'/.test(requireAuth),
      'the two-role assumption that looped an officer must be gone',
    )
  })

  it('RequireAuth accepts a list of roles and guards against a self-redirect', () => {
    assert.match(requireAuth, /Array\.isArray\(role\)/)
    assert.match(requireAuth, /home === location\.pathname/)
  })

  it('login and register no longer carry their own copy of the rule', () => {
    for (const file of [path.join('pages', 'auth', 'Login.jsx'), path.join('pages', 'auth', 'Register.jsx')]) {
      const source = read(file)
      assert.ok(source.includes("from '../../auth/roles'"), `${file} must import the shared helper`)
      assert.ok(
        !/role === 'admin' \? '\/' : '\/user'/.test(source),
        `${file} must not keep a local two-role rule`,
      )
    }
  })

  it('the officer area is guarded by the officer role alone', () => {
    assert.match(app, /path="officer" element=\{<RequireAuth role="officer" \/>\}/)
    // And the admin subtree is still admin-only: officers must not inherit it.
    assert.match(app, /<RequireAuth role="admin" \/>/)
  })
})

describe('officer UI: decisions are gated and never imply a merge', () => {
  it('controls are rendered only when the SERVER says the row is actionable', () => {
    assert.match(officerDuplicates, /row\.actionable \?/)
    assert.match(officerDuplicates, /row\.departmentResolved/)
    assert.match(officerDuplicates, /row\.decision \?/)
  })

  it('the NULL-department message is exactly the approved wording', () => {
    assert.ok(
      officerDuplicates.includes(EXACT_NULL_DEPARTMENT_MESSAGE),
      'the exact D-6 message must appear verbatim',
    )
  })

  it('only CONFIRMED and DISMISSED can be submitted', () => {
    // THE PROPERTY IS UNCHANGED; WHERE IT IS READ FROM MOVED.
    //
    // Neither control calls decide() straight from onClick any more - both now
    // open a confirmation dialog first, because recording a judgement about
    // two citizens' complaints cannot be undone. So the two decisions this
    // screen can offer are read from the values it stages, and the single
    // place that submits one is checked separately below.
    const offered = [...officerDuplicates.matchAll(/decision:\s*'([A-Z_]+)'\s*\}\)/g)].map(
      (match) => match[1],
    )
    assert.deepEqual(offered.sort(), ['CONFIRMED', 'DISMISSED'])
    assert.ok(!officerDuplicates.includes('MERGE'), 'no merge may be offered')
  })

  it('and exactly one place submits one, carrying the staged decision', () => {
    // A second submit path is how a third decision value gets in without the
    // assertion above noticing.
    const submits = [...officerDuplicates.matchAll(/decide\([^)]*\)/g)]
      .map((match) => match[0])
      .filter((call) => !call.startsWith('decide(suggestionId'))
    assert.deepEqual(submits, ['decide(pending.row.id, pending.decision, pending.other)'])
  })

  it('a retry carries an idempotency key', () => {
    assert.match(officerDuplicates, /newRequestKey\(\)/)
    assert.match(officerDuplicates, /decideDuplicate\(suggestionId, decision, newRequestKey\(\)\)/)
  })

  it('the wording never promises a merge, a closure or a lost reference', () => {
    // Checks the RENDERED COPY, not the explanatory comments: comments exist
    // precisely to discuss merging and must be allowed to say the word.
    // JSX wraps long sentences, so whitespace is collapsed before matching -
    // otherwise "merged or\n closed" would read as an unqualified "merged".
    const copyOf = (source) =>
      source
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ')
        .replace(/\s+/g, ' ')

    for (const [label, source] of [
      ['OfficerHome', officerHome],
      ['OfficerDuplicates', officerDuplicates],
    ]) {
      // The ONLY permitted mention of merging or closing is a denial.
      const withoutDenials = copyOf(source).replace(/merged or closed/gi, '')
      assert.ok(!/merge/i.test(withoutDenials), `${label} must only mention merging to deny it`)
      assert.ok(!/\bclosed?\b/i.test(withoutDenials), `${label} must only mention closing to deny it`)
      assert.ok(!/\bdelete/i.test(copyOf(source)), `${label} must never speak of deletion`)
    }
    assert.match(officerDuplicates, /Nothing is merged or closed/i)
    assert.match(officerDuplicates, /reference numbers are kept/i)
    assert.match(officerDuplicates, /Neither case was changed/i)
  })
})

describe('admin UI stays read-only', () => {
  it('the admin case view has no decision control at all', () => {
    const start = adminDetail.indexOf('<h2 className="card-title">Possible duplicates</h2>')
    assert.ok(start > 0)
    const section = adminDetail.slice(
      adminDetail.lastIndexOf('<section', start),
      adminDetail.indexOf('</section>', start),
    )
    for (const forbidden of ['<button', 'onClick', '<form', '<input', 'decideDuplicate']) {
      assert.ok(!section.includes(forbidden), `the admin card must not contain ${forbidden}`)
    }
  })

  it('the admin view may display a decision but never make one', () => {
    assert.match(adminDetail, /decisionFor\(row\.id\)/)
    assert.match(adminDetail, /Officer recorded:/)
    assert.match(adminDetail, /Neither case was\s*\n?\s*changed/)
    assert.ok(!adminDetail.includes('decideDuplicate'), 'no decision call on the admin page')
  })

  it('the Stage 2B-2 suggestions call is preserved', () => {
    assert.match(adminDetail, /api\s*\.?\s*\n?\s*\.getDuplicateSuggestions\(/)
  })
})

describe('the API client surface', () => {
  it('exposes exactly the intended duplicate calls', () => {
    for (const method of [
      'getDuplicateSuggestions',
      'getPendingDuplicates',
      'listDuplicateDecisionsFor',
      'getDuplicateDecisionHistory',
      'decideDuplicate',
      'createOfficer',
    ]) {
      assert.ok(client.includes(`${method}:`), `${method} must exist`)
    }
  })

  it('offers no merge, close or link call', () => {
    for (const forbidden of ['mergeDuplicate', 'linkDuplicate', 'closeGrievanceAsDuplicate']) {
      assert.ok(!client.includes(forbidden), `client must not expose ${forbidden}`)
    }
  })

  it('every duplicate path is admin/officer, never a citizen one', () => {
    // Paths are written both as plain strings and as template literals, so
    // count the path prefixes themselves rather than trying to match the call.
    const decisionPaths = [...client.matchAll(/['`]\/(duplicates|officers)/g)]
    assert.ok(decisionPaths.length >= 5, `expected the decision paths, found ${decisionPaths.length}`)
    assert.ok(!/\/my\/[^`'"]*duplicate/i.test(client), 'no citizen duplicate path may exist')
  })
})

describe('citizen surface remains isolated', () => {
  const citizenFiles = fs
    .readdirSync(path.join(frontend, 'user'))
    .filter((name) => name.endsWith('.jsx'))

  it('there are citizen components to check', () => {
    assert.ok(citizenFiles.length >= 10, `only found ${citizenFiles.length}`)
  })

  it('none mentions duplicates, decisions or officer departments', () => {
    for (const name of citizenFiles) {
      const source = read(path.join('user', name))
      assert.ok(!/duplicate/i.test(source), `${name} must not mention duplicates`)
      assert.ok(!source.includes('decideDuplicate'), `${name} must not call a decision`)
      assert.ok(!source.includes('getPendingDuplicates'), `${name} must not read the queue`)
    }
  })

  it('the citizen route subtree is still citizen-only', () => {
    assert.match(app, /path="user" element=\{<RequireAuth role="citizen" \/>\}/)
  })
})
