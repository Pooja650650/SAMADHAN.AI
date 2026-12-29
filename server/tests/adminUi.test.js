import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The admin surfaces: what they are allowed to claim, and the one screen that
// creates an officer.
//
// WHAT THESE TESTS ARE FOR. Three admin screens rendered a mockData module as
// though it were measurement - a seven-day volume curve, a category donut, an
// agent activity feed, and four headline figures on the agents page including
// "3,842 agent actions (24h), +18.2%" and "94.6% autonomous success". The
// grievance store substituted seed cases whenever the API was unreachable, so
// a failed request produced a populated dashboard rather than an error. None
// of it was computed from anything.
//
// A fabricated figure cannot be caught by a server test, because the server
// was never asked. It can be caught here: the fixture is gone, and the source
// is checked for any route back to it.
//
// STATIC SOURCE ASSERTIONS, following officerUi.test.js: this repository has
// no frontend test runner and adding one would mean a new dependency. The
// authorization these screens appear to rely on is enforced server-side and
// covered by duplicateOfficerOnboarding.test.js, which already pins admin-only
// creation, the server-assigned role, the duplicate-email conflict, the
// password rules and the absence of any hash in a response.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')

const read = (...segments) => fs.readFileSync(path.join(frontend, ...segments), 'utf8')
const exists = (...segments) => fs.existsSync(path.join(frontend, ...segments))

/** Source with comments stripped, so prose about the old behaviour is not a match. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')
}

const dashboard = read('pages', 'Dashboard.jsx')
const analytics = read('pages', 'Analytics.jsx')
const agents = read('pages', 'Agents.jsx')
const officerAdmin = read('pages', 'OfficerManagement.jsx')
const app = read('App.jsx')
const sidebar = read('components', 'Sidebar.jsx')
const topbar = read('components', 'Topbar.jsx')
const login = read('pages', 'auth', 'Login.jsx')
const store = read('context', 'GrievanceContext.jsx')

describe('admin dashboards: no fabricated data remains', () => {
  it('THE MOCK FIXTURE IS GONE FROM THE TREE', () => {
    assert.ok(!exists('data', 'mockData.js'), 'src/data/mockData.js must not exist')
  })

  it('no file imports it', () => {
    const offenders = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(jsx|js)$/.test(entry.name)) {
          const source = code(fs.readFileSync(full, 'utf8'))
          if (/from\s+['"][^'"]*mockData['"]/.test(source)) {
            offenders.push(path.relative(frontend, full))
          }
        }
      }
    }
    walk(frontend)
    assert.deepEqual(offenders, [], `still importing mockData: ${offenders.join(', ')}`)
  })

  it('the three screens fetch from the API instead', () => {
    // `api` and the method sit on separate lines in a promise chain, so the
    // whitespace is part of the match.
    const calls = (source) => source.replace(/\s+/g, ' ')
    assert.match(calls(dashboard), /api \.getSummary\(\)/)
    assert.match(calls(dashboard), /api \.listAgentRuns\(/)
    assert.match(calls(analytics), /api\.getSummary\(\)/)
    assert.match(calls(analytics), /api\.getDepartmentInsights\(\)/)
    assert.match(calls(agents), /api \.listAgents\(\)/)
    assert.match(calls(agents), /api \.listAgentRuns\(/)
  })

  it('THE INVENTED AGENT FIGURES ARE NOT PRESENT ANYWHERE', () => {
    // The exact values that used to be hard-coded. If any returns, in any
    // file, this fails - including as a "placeholder".
    const inventions = ['3842', '3,842', '94.6', '18.2', '12.5', 'last sync', 'Autonomous success']
    const offenders = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(jsx|js)$/.test(entry.name)) {
          const source = code(fs.readFileSync(full, 'utf8'))
          for (const needle of inventions) {
            if (source.includes(needle)) offenders.push(`${path.relative(frontend, full)}: ${needle}`)
          }
        }
      }
    }
    walk(frontend)
    assert.deepEqual(offenders, [], offenders.join('\n  '))
  })

  it('no seven-day trend is drawn, because nothing records one', () => {
    const source = code(dashboard)
    assert.ok(!source.includes('volumeTrend'), 'the volume trend must not come back')
    assert.ok(!source.includes('AreaChart'), 'there is no time series to draw')
    assert.ok(!code(analytics).includes('resolutionTrend'))
  })

  it('a value the server did not measure is NOT shown as zero', () => {
    // avgAiConfidence is null when no case carries one. Rendering that as 0%
    // would read as "the system was not at all sure".
    assert.match(dashboard, /Not measured/)
    assert.match(analytics, /avgAiConfidence === null/)
    assert.match(analytics, /Not measured/)
  })

  it('every screen separates loading, empty and failed', () => {
    for (const [name, source] of [
      ['Dashboard', dashboard],
      ['Analytics', analytics],
      ['Agents', agents],
    ]) {
      assert.match(source, /Unavailable/, `${name} must distinguish unavailable from empty`)
      assert.match(source, /role="alert"/, `${name} must announce a failure`)
      assert.match(source, /Try again|Refresh/, `${name} must offer a retry`)
    }
  })
})

describe('admin dashboards: an unreachable API produces nothing, not fiction', () => {
  it('THE GRIEVANCE STORE NO LONGER SUBSTITUTES SEED CASES', () => {
    const source = code(store)
    assert.ok(!source.includes('seedGrievances'), 'the seed fallback must be gone')
    assert.ok(
      !source.includes('demo data'),
      'and so must the banner that tried to excuse it',
    )
  })

  it('it empties the list and reports the reason', () => {
    const source = code(store)
    const empties = source.match(/setGrievances\(\[\]\)/g) ?? []
    assert.ok(empties.length >= 2, 'both the refresh and the mount path must empty the list')
  })
})

describe('officer management: the screen that was missing', () => {
  it('it is routed INSIDE the admin subtree', () => {
    // The admin subtree is the pathless RequireAuth role="admin" block. An
    // officer or citizen reaching /officers is redirected by the guard, and
    // the API refuses them again regardless.
    const adminBlock = app.slice(app.indexOf('RequireAuth role="admin"'))
    assert.match(adminBlock, /path="officers" element=\{<OfficerManagement \/>\}/)
  })

  it('the sidebar link exists and lives in the admin shell only', () => {
    assert.match(sidebar, /to="\/officers"/)
    // Sidebar is rendered by components/Layout, which is used only by the
    // admin subtree - officers have their own OfficerNav.
    const officerNav = read('officer', 'OfficerNav.jsx')
    assert.ok(!officerNav.includes('/officers'), 'officers must not be linked to it')
  })

  it('IT SENDS NO ROLE, AND NEVER COULD', () => {
    const source = code(officerAdmin)
    assert.match(source, /api\.createOfficer\(\{/)
    const body = source.slice(source.indexOf('api.createOfficer({'), source.indexOf('})', source.indexOf('api.createOfficer({')))
    assert.ok(!/\brole\b/.test(body), 'the request body must not carry a role')
    assert.match(body, /name:/)
    assert.match(body, /email:/)
    assert.match(body, /password:/)
    assert.match(body, /departmentId:/)
  })

  it('the department list comes from the real API, not a constant', () => {
    assert.match(code(officerAdmin).replace(/\s+/g, ' '), /api \.listDepartments\(\)/)
    assert.ok(
      !/CATEGORY_OPTIONS|DEPARTMENTS\s*=\s*\[/.test(code(officerAdmin)),
      'no hard-coded department list',
    )
  })

  it('THE PASSWORD IS NEVER LOGGED, STORED OR SHOWN AGAIN', () => {
    const source = code(officerAdmin)
    assert.ok(!/console\.(log|info|warn|error)/.test(source), 'nothing is logged from this screen')
    assert.ok(!/localStorage|sessionStorage/.test(source), 'nothing is persisted')
    // Cleared on success, so it does not sit in component state afterwards.
    assert.match(source, /setForm\(EMPTY_FORM\)/)
  })

  it('it does not claim to sign the new officer in', () => {
    assert.match(officerAdmin, /can now sign in/)
    assert.ok(
      !/storeToken|setUser|login\(/.test(code(officerAdmin)),
      'creating an account must not authenticate anyone',
    )
  })

  it('it offers no deactivation, because the schema has no such column', () => {
    const source = code(officerAdmin)
    for (const forbidden of ['deactivate', 'suspend', 'isActive', 'active:']) {
      assert.ok(!source.includes(forbidden), `must not offer ${forbidden}`)
    }
  })

  it('server errors are surfaced as the server wrote them', () => {
    const source = code(officerAdmin)
    assert.match(source, /caught\?\.message/)
    assert.match(source, /status === 409/)
    assert.ok(!/\.stack/.test(source), 'no stack trace reaches the page')
  })

  it('every field error is associated with its field', () => {
    // aria-describedby, not colour alone: the message must be reachable by a
    // screen reader from the input itself.
    const described = officerAdmin.match(/aria-describedby=/g) ?? []
    assert.ok(described.length >= 5, `expected one per field, found ${described.length}`)
    const invalid = officerAdmin.match(/aria-invalid=/g) ?? []
    assert.ok(invalid.length >= 5, `expected one per field, found ${invalid.length}`)
  })
})

describe('role clarity: the login page and the shell tell the truth', () => {
  it('the login page no longer sends officers to admin credentials', () => {
    assert.ok(
      !code(login).includes('official admin credentials'),
      'officers have their own accounts',
    )
    // Sign-in is now two steps. Officers have their own entry, whose hint says
    // the account is created by their administrator - the point this test has
    // always made: officers do not use admin credentials.
    const english = read('i18n', 'messages', 'en.js')
    assert.match(login, /t\(`auth\.role\.\$\{entryId\}\.hint`\)/)
    assert.match(english, /'auth\.role\.officer\.hint': 'Sign in with the account your administrator created for you\./)
    assert.ok(!/admin credentials/i.test(english), 'officers do not use admin credentials')
  })

  it('NO ROLE IS CHOSEN OR SENT AT LOGIN', () => {
    const source = code(login)
    assert.match(source, /login\(\{ email: form\.email\.trim\(\), password: form\.password \}\)/)
    assert.ok(!/role:/.test(source), 'the login request must not carry a role')
    assert.ok(!/selectedRole|roleChoice|setRole/.test(source), 'and none may be selected')
  })

  it('the redirect still comes from the server-reported role', () => {
    assert.match(login, /homeFor\(signedIn\)/)
    const roles = read('auth', 'roles.js')
    assert.match(roles, /admin: '\/'/)
    assert.match(roles, /officer: '\/officer'/)
    assert.match(roles, /citizen: '\/user'/)
  })

  it('the shell shows the authenticated role, not a job title', () => {
    assert.match(topbar, /user\?\.role/)
    assert.match(topbar, /ROLE_LABEL/)
    assert.ok(
      !code(sidebar).includes('Grievance Officer'),
      'an admin was being labelled as an officer',
    )
  })

  it('the top bar makes no claim it cannot support', () => {
    const source = code(topbar)
    for (const claim of ['AI online', 'Agent network healthy', 'synced', 'notif-dot']) {
      assert.ok(!source.includes(claim), `"${claim}" was never measured`)
    }
  })

  it('the menu button reports its own state', () => {
    assert.match(topbar, /aria-expanded=\{sidebarOpen\}/)
    assert.match(topbar, /aria-controls="admin-sidebar"/)
    assert.match(sidebar, /id="admin-sidebar"/)
  })
})
