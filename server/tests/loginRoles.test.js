import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The role-based sign-in: choose how to enter, then sign in.
//
// TWO KINDS OF CHECK. The pure role logic (src/auth/loginRoles.js) and the
// dictionaries are IMPORTED AND RUN. The screens are STATIC SOURCE ASSERTIONS,
// like every other UI test in this repository (there is no frontend test runner
// and adding one would be a new dependency).
//
// WHAT THEY CANNOT PROVE. How the three screens look on a desktop, a tablet and
// a phone, that the selector sits where it should in a real browser, or a live
// sign-in as a citizen, an officer and an administrator. Those need a browser
// and the three accounts, and are reported as not browser-tested.
//
// THE SERVER IS UNTOUCHED. The last describe() checks that: the login route
// still takes no role and the role still comes from the account.
//
// Read-only. No server, no database, no network.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (...parts) => fs.readFileSync(path.join(frontend, ...parts), 'utf8')
const load = (...parts) => import(pathToFileURL(path.join(frontend, ...parts)).href)
const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')

const roles = await load('auth', 'loginRoles.js')
const homes = await load('auth', 'roles.js')
const translate = await load('i18n', 'translate.js')
const { default: en } = await load('i18n', 'messages', 'en.js')
const { default: hi } = await load('i18n', 'messages', 'hi.js')
const { default: mr } = await load('i18n', 'messages', 'mr.js')

const DEVANAGARI = /[ऀ-ॿ]/
const ENTRIES = ['citizen', 'officer', 'admin']

describe('the three entry points are exactly the roles the server issues', () => {
  it('are citizen, officer and admin, in that order', () => {
    assert.deepEqual([...roles.LOGIN_ROLE_IDS], ENTRIES)
  })

  it('each one is the role of the same name - nothing is mapped and no role is invented', () => {
    for (const id of ENTRIES) assert.equal(roles.LOGIN_ROLES[id].accountRole, id)
    const server = fs.readFileSync(path.join(repoRoot, 'server', 'src', 'auth.js'), 'utf8')
    for (const id of ENTRIES) {
      assert.match(server, new RegExp(`'${id}'`), `the server must issue ${id}`)
    }
    // Every role the front end can land on has a home, via the shared helper.
    for (const id of ENTRIES) assert.ok(homes.ROLE_HOME[id], `${id} needs a home`)
  })

  it('only citizens are offered registration', () => {
    assert.equal(roles.LOGIN_ROLES.citizen.canRegister, true)
    assert.equal(roles.LOGIN_ROLES.officer.canRegister, false)
    assert.equal(roles.LOGIN_ROLES.admin.canRegister, false)
  })

  it('the table cannot be changed at run time', () => {
    assert.ok(Object.isFrozen(roles.LOGIN_ROLES))
    assert.ok(Object.isFrozen(roles.LOGIN_ROLES.admin))
    assert.throws(() => {
      'use strict'
      roles.LOGIN_ROLES.admin.accountRole = 'citizen'
    })
  })
})

describe('an address that is not one of the three is refused', () => {
  it('accepts the three and nothing else', () => {
    for (const id of ENTRIES) assert.equal(roles.isLoginRole(id), true)
    for (const bad of ['', 'Citizen', 'ADMIN', 'superadmin', 'user', ' officer', null, undefined, 3, {}, []]) {
      assert.equal(roles.isLoginRole(bad), false, String(bad))
    }
  })

  it('OWN PROPERTIES ONLY: prototype names are not roles', () => {
    for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      assert.equal(roles.isLoginRole(bad), false, bad)
      assert.equal(roles.entryMatchesRole(bad, 'citizen'), false, bad)
    }
  })

  it('builds the form address', () => {
    assert.equal(roles.loginPath('officer'), '/login/officer')
  })
})

describe('WRONG-ROLE REJECTION: the chosen entry must match the account the server returned', () => {
  it('matches only the same role', () => {
    for (const entry of ENTRIES) {
      for (const account of ENTRIES) {
        assert.equal(roles.entryMatchesRole(entry, account), entry === account, `${entry} vs ${account}`)
      }
    }
  })

  it('an unknown, missing or malformed account role is a mismatch, never a match', () => {
    for (const account of [undefined, null, '', 'root', 'Admin', 'user', 0, {}, ['admin']]) {
      for (const entry of ENTRIES) {
        assert.equal(roles.entryMatchesRole(entry, account), false, `${entry} vs ${String(account)}`)
      }
    }
  })

  it('an officer cannot use the Admin card, a citizen cannot use the Officer card, and so on', () => {
    assert.equal(roles.entryMatchesRole('admin', 'officer'), false)
    assert.equal(roles.entryMatchesRole('admin', 'citizen'), false)
    assert.equal(roles.entryMatchesRole('officer', 'citizen'), false)
    assert.equal(roles.entryMatchesRole('officer', 'admin'), false)
    assert.equal(roles.entryMatchesRole('citizen', 'officer'), false)
    assert.equal(roles.entryMatchesRole('citizen', 'admin'), false)
  })

  const login = code(read('pages', 'auth', 'Login.jsx'))

  it('THE CHOSEN ROLE IS NEVER SENT TO THE SERVER', () => {
    assert.match(login, /login\(\{ email: form\.email\.trim\(\), password: form\.password \}\)/)
    // The request object has exactly two members.
    const call = login.slice(login.indexOf('await login('), login.indexOf(')', login.indexOf('await login(')) + 1)
    assert.ok(!/role|entry/i.test(call), call)
  })

  it('A MISMATCH LOGS OUT IMMEDIATELY, BEFORE ANYTHING ELSE, THEN RETURNS TO THE CHOOSER', () => {
    const mismatch = login.slice(login.indexOf('if (!entryMatchesRole(entryId, signedIn?.role))'))
    const block = mismatch.slice(0, mismatch.indexOf('navigate(homeFor(signedIn)'))
    assert.match(block, /await logout\(\)/)
    assert.match(block, /navigate\('\/login', \{ replace: true, state: \{ rejected: entryId \} \}\)/)
    assert.ok(block.indexOf('await logout()') < block.indexOf("navigate('/login'"), 'sign out first')
    assert.match(block, /return\n/, 'and stop - it must never reach the portal')
    // The success path (a match) is the only place that heads for the portal.
    assert.equal((login.match(/navigate\(homeFor\(signedIn\)/g) ?? []).length, 1)
  })

  it('uses the EXISTING logout from AuthContext, not a new session path', () => {
    assert.match(login, /const \{ user, login, logout \} = useAuth\(\)/)
    assert.ok(!/api\.logout|localStorage|sessionStorage|storeToken/.test(login))
  })

  it('A MISMATCHED ACCOUNT IS NOT SENT INTO THE PORTAL by the "already signed in" redirect', () => {
    // After login() the user state is set before the mismatch is checked; the
    // redirect must not fire for a mismatched account during that window.
    assert.match(login, /if \(user && \(entryMatchesRole\(entryId, user\.role\) \|\| !attempted\)\)/)
    assert.match(login, /setAttempted\(true\)/)
    assert.match(login, /return <Navigate to=\{homeFor\(user\)\} replace \/>/)
  })

  it('THE MESSAGE NAMES THE CHOSEN CARD AND NEVER THE ACCOUNT’S OWN ROLE', () => {
    const select = code(read('pages', 'auth', 'RoleSelect.jsx'))
    assert.match(select, /t\('auth\.wrongPortal', \{ role: t\(`auth\.role\.\$\{rejected\}\.name`\) \}\)/)
    // Only the chosen entry travels in the navigation state - not user.role.
    assert.ok(!/user\.role|signedIn\.role/.test(select))
    assert.ok(!/state: \{[^}]*(signedIn|user)/.test(login))
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      const message = table['auth.wrongPortal']
      assert.deepEqual([...message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]), ['role'], name)
      assert.ok(!/\b(citizen|officer|admin)\b/i.test(message.replace(/\{role\}/g, '')), `${name} must not name a role`)
    }
  })

  it('the chooser only trusts a rejection that is one of the three entries', () => {
    assert.match(code(read('pages', 'auth', 'RoleSelect.jsx')), /isLoginRole\(location\.state\?\.rejected\)/)
  })

  it('a bad credential and any other failure are told apart, neither leaking detail', () => {
    assert.match(login, /requestError\?\.status === 401 \? 'auth\.invalidCredentials' : 'auth\.signInError'/)
    assert.ok(!/requestError\.message/.test(login), 'the server’s English message is not shown')
  })
})

describe('the sign-in flow: routes and guards', () => {
  const app = code(read('App.jsx'))

  it('/login is the chooser and /login/:role is the form', () => {
    assert.match(app, /<Route path="login" element=\{<RoleSelect \/>\} \/>/)
    assert.match(app, /<Route path="login\/:role" element=\{<Login \/>\} \/>/)
    assert.match(app, /<Route path="register" element=\{<Register \/>\} \/>/)
  })

  it('every one of the three form addresses is routable and well-formed', () => {
    for (const id of ENTRIES) assert.match(roles.loginPath(id), /^\/login\/(citizen|officer|admin)$/)
  })

  it('an unknown role in the address goes back to the chooser, not to a blank page', () => {
    assert.match(code(read('pages', 'auth', 'Login.jsx')), /if \(!isLoginRole\(entryId\)\) return <Navigate to="\/login" replace \/>/)
  })

  it('the existing guards, session handling and API are untouched', () => {
    // These files were not part of this change; they must still say what they said.
    assert.match(code(read('auth', 'RequireAuth.jsx')), /<Navigate to="\/login" replace state=\{\{ from: location\.pathname \}\} \/>/)
    assert.match(code(read('context', 'AuthContext.jsx')), /const result = await api\.login\(credentials\)/)
    assert.match(code(read('api', 'client.js')), /login: \(payload\) => request\('\/auth\/login', \{ method: 'POST', body: payload \}\)/)
    assert.match(app, /<RequireAuth role="citizen" \/>/)
    assert.match(app, /<RequireAuth role="officer" \/>/)
    assert.match(app, /<RequireAuth role="admin" \/>/)
  })

  it('a signed-in user is sent to their own home from the chooser and the form', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      assert.match(code(read('pages', 'auth', file)), /<Navigate to=\{homeFor\(user\)\} replace \/>/, file)
    }
  })

  it('registration is reachable only from the citizen form', () => {
    const login = code(read('pages', 'auth', 'Login.jsx'))
    assert.match(login, /\{entry\.canRegister && \(/)
    assert.match(login, /to="\/register"/)
  })
})

describe('the role chooser', () => {
  const select = code(read('pages', 'auth', 'RoleSelect.jsx'))

  it('shows one card per role, generated from the same list, so they cannot differ', () => {
    assert.match(select, /LOGIN_ROLE_IDS\.map\(\(id\) =>/)
    assert.equal((select.match(/role-card/g) ?? []).length, 1, 'one template, three cards')
  })

  it('each card has an icon, a heading, a description and one button into its own form', () => {
    assert.match(select, /<RoleIcon name=\{LOGIN_ROLES\[id\]\.icon\}/)
    assert.match(select, /t\(`auth\.role\.\$\{id\}\.name`\)/)
    assert.match(select, /t\(`auth\.role\.\$\{id\}\.desc`\)/)
    assert.match(select, /<Link to=\{loginPath\(id\)\} className="btn btn-primary role-cta">/)
    assert.equal((select.match(/<Link /g) ?? []).length, 1, 'a single link per card')
  })

  it('uses the required heading and subtitle keys', () => {
    assert.match(select, /t\('auth\.portalTitle'\)/)
    assert.match(select, /t\('auth\.portalSubtitle'\)/)
    assert.equal(en['auth.portalTitle'], 'Welcome to SAMADHAN.AI')
    assert.equal(en['auth.portalSubtitle'], 'Select how you want to access the grievance portal.')
  })

  it('has exactly the specified wording in English', () => {
    assert.equal(en['auth.role.citizen.name'], 'Citizen Login')
    assert.equal(en['auth.role.citizen.desc'], 'Register complaints, track grievance status, and communicate with the grievance system.')
    assert.equal(en['auth.role.citizen.cta'], 'Continue as Citizen')
    assert.equal(en['auth.role.officer.name'], 'Departmental Officer Login')
    assert.equal(en['auth.role.officer.desc'], 'Access assigned grievances, review complaints, and manage resolution proposals.')
    assert.equal(en['auth.role.officer.cta'], 'Continue as Departmental Officer')
    assert.equal(en['auth.role.admin.name'], 'Admin Login')
    assert.equal(en['auth.role.admin.desc'], 'Access administrative monitoring, grievance oversight, and system management.')
    assert.equal(en['auth.role.admin.cta'], 'Continue as Admin')
  })

  it('the three icons are Users, Briefcase and Shield', () => {
    assert.deepEqual(ENTRIES.map((id) => roles.LOGIN_ROLES[id].icon), ['users', 'briefcase', 'shield'])
    const icon = code(read('components', 'RoleIcon.jsx'))
    assert.match(icon, /users: Users, briefcase: Briefcase, shield: ShieldCheck/)
  })

  it('the three cards are styled alike in weight and differ only in accent', () => {
    const css = read('index.css')
    for (const id of ENTRIES) {
      assert.match(css, new RegExp(`\\.role-${id} \\{\\s*--role-accent: #[0-9a-f]{6};\\s*--role-tint: #[0-9a-f]{6};`))
    }
    assert.match(css, /\.role-card \{[^}]*border-top: 5px solid var\(--role-accent\)/)
    // One shared rule for all three: no per-role size or padding overrides.
    assert.ok(!/\.role-(citizen|officer|admin)\.role-card/.test(css))
  })
})

describe('the shared frame: header, top-right language selector, no dark panel', () => {
  const shell = code(read('components', 'AuthShell.jsx'))

  it('the language selector is in the white header, after the logo', () => {
    const header = shell.slice(shell.indexOf('<header'), shell.indexOf('</header>'))
    assert.match(header, /<LanguageSwitch \/>/)
    assert.ok(header.indexOf('auth-logo') < header.indexOf('<LanguageSwitch'), 'logo left, selector right')
    assert.ok(shell.indexOf('<header') < shell.indexOf('<main'), 'header precedes the content')
  })

  it('CSS puts logo and selector at opposite ends of a white header', () => {
    const css = read('index.css')
    assert.match(css, /\.auth-header \{\s*background: #ffffff;/)
    assert.match(css, /\.auth-header-inner \{[^}]*justify-content: space-between/)
  })

  it('every sign-in screen uses the frame, so the selector is in the same place on all of them', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      const source = code(read('pages', 'auth', file))
      assert.match(source, /<AuthShell>/, file)
      assert.ok(!/<LanguageSwitch/.test(source), `${file} must not carry its own selector`)
    }
  })

  it('THE DARK GRADIENT BRAND PANEL IS NO LONGER RENDERED ANYWHERE', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      assert.ok(!/auth-brand-panel|auth-hero|auth-benefits|auth-trust/.test(code(read('pages', 'auth', file))), file)
    }
    assert.ok(!/auth-brand-panel/.test(shell))
  })

  it('the frame sets <html lang> and offers a skip link and a main landmark', () => {
    assert.match(shell, /useDocumentLanguage\(language\)/)
    assert.match(shell, /className="skip-link" href="#auth-main"/)
    assert.match(shell, /<main className="auth-main" id="auth-main" tabIndex=\{-1\}>/)
  })

  it('the pages no longer set <html lang> themselves (the frame does)', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      assert.ok(!/useDocumentLanguage/.test(code(read('pages', 'auth', file))), file)
    }
  })

  it('is responsive: three columns, then one; header and cards tighten on a phone', () => {
    const css = read('index.css')
    assert.match(css, /\.role-grid \{\s*display: grid;\s*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
    assert.match(css, /@media \(max-width: 960px\) \{\s*\.role-grid \{\s*grid-template-columns: minmax\(0, 1fr\)/)
    assert.match(css, /@media \(max-width: 640px\) \{\s*\.auth-header-inner/)
    assert.match(css, /@media \(max-width: 420px\) \{\s*\.auth-logo small \{\s*display: none/)
  })
})

describe('LANGUAGE: every sign-in and registration string is in all three languages', () => {
  const AUTH_KEYS = Object.keys(en).filter((key) => key.startsWith('auth.'))

  it('every auth key exists in hi and mr with the same placeholders', () => {
    assert.ok(AUTH_KEYS.length > 40)
    for (const [name, table] of [['hi', hi], ['mr', mr]]) {
      for (const key of AUTH_KEYS) {
        assert.ok(Object.hasOwn(table, key), `${name} is missing ${key}`)
        const holders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join()
        assert.equal(holders(table[key]), holders(en[key]), `${name}.${key}`)
      }
    }
    assert.equal(Object.keys(hi).length, Object.keys(en).length)
    assert.equal(Object.keys(mr).length, Object.keys(en).length)
  })

  it('every role has name, short name, description, button and hint in each language', () => {
    for (const id of ENTRIES) {
      for (const part of ['name', 'short', 'desc', 'cta', 'hint']) {
        for (const table of [en, hi, mr]) {
          assert.ok(table[`auth.role.${id}.${part}`], `auth.role.${id}.${part}`)
        }
      }
    }
  })

  it('Hindi and Marathi are Devanagari, not English under another key', () => {
    for (const id of ENTRIES) {
      for (const part of ['name', 'short', 'desc', 'cta', 'hint']) {
        for (const [name, table] of [['hi', hi], ['mr', mr]]) {
          assert.ok(DEVANAGARI.test(table[`auth.role.${id}.${part}`]), `${name} auth.role.${id}.${part}`)
        }
      }
    }
    for (const key of ['auth.emailRequired', 'auth.emailInvalid', 'auth.passwordRequired', 'auth.invalidCredentials', 'auth.wrongPortal', 'auth.back', 'auth.signingInAs']) {
      assert.ok(DEVANAGARI.test(hi[key]) && DEVANAGARI.test(mr[key]), key)
    }
  })

  it('NO AUTH STRING NAMES THE OTHER LANGUAGES - one language at a time', () => {
    // The old hero line listed "English, हिंदी or मराठी" in every language.
    for (const [name, table] of [['en', en], ['hi', hi], ['mr', mr]]) {
      for (const key of AUTH_KEYS) {
        assert.ok(!/English|हिंदी|मराठी|हिन्दी|Hindi|Marathi/.test(table[key]), `${name}.${key}: ${table[key]}`)
      }
    }
    // The only place all three names appear is the selector itself.
    const switcher = code(read('components', 'LanguageSwitch.jsx'))
    assert.match(switcher, /LANGUAGES\.map\(\(item\) =>/)
  })

  it('the language names in the selector are fixed and never translated', () => {
    assert.deepEqual(translate.LANGUAGES.map((l) => l.label), ['English', 'हिंदी', 'मराठी'])
  })

  it('the language persists across the whole sign-in and into the portal', () => {
    // One provider above the router; choosing a language stores it.
    const app = code(read('App.jsx'))
    assert.ok(app.indexOf('<LanguageProvider>') < app.indexOf('<BrowserRouter>'))
    const provider = code(read('i18n', 'LanguageContext.jsx'))
    assert.match(provider, /useState\(\(\) => readStoredLanguage\(\)\)/)
    assert.match(provider, /storeLanguage\(next\)/)
    // Behaviourally: store on one screen, read on the next.
    const memory = new Map()
    const storage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) }
    assert.equal(translate.readStoredLanguage(storage), 'en', 'English for a first visit')
    translate.storeLanguage('mr', storage)
    assert.equal(translate.readStoredLanguage(storage), 'mr', 'kept on the next screen')
    assert.equal(translate.translate('mr', 'auth.role.officer.cta'), mr['auth.role.officer.cta'])
  })

  it('NO SIGN-IN SCREEN KEEPS A PRIVATE LANGUAGE', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      assert.ok(!/useState\(['"](en|hi|mr)['"]\)/.test(code(read('pages', 'auth', file))), file)
    }
  })

  it('every visible string on the sign-in screens comes from the dictionary', () => {
    for (const file of ['RoleSelect.jsx', 'Login.jsx', 'Register.jsx']) {
      const source = code(read('pages', 'auth', file))
      // A rendered text node of two or more English words skipped the dictionary.
      const offenders = [...source.matchAll(/>\s*([A-Z][a-z']+(?:\s+[A-Za-z']+)+[.!?…]?)\s*</g)].map((m) => m[1])
      assert.deepEqual(offenders, [], file)
      // And no English placeholder, label or aria text is a bare literal.
      for (const attr of ['placeholder', 'aria-label', 'title', 'alt']) {
        const literals = [...source.matchAll(new RegExp(`${attr}="([^"]+)"`, 'g'))].map((m) => m[1])
        // Allowed: an example address and phone number, which are not wording.
        const wording = literals.filter((value) => !/[@+\d]/.test(value))
        assert.deepEqual(wording, [], `${file} ${attr}`)
      }
    }
  })

  it('validation messages are produced by the app, in the selected language, not by the browser', () => {
    for (const file of ['Login.jsx', 'Register.jsx']) {
      const source = code(read('pages', 'auth', file))
      assert.match(source, /<form[^>]*noValidate/, `${file} must switch off native validation bubbles`)
    }
    const login = code(read('pages', 'auth', 'Login.jsx'))
    assert.match(login, /'auth\.emailRequired'/)
    assert.match(login, /'auth\.emailInvalid'/)
    assert.match(login, /'auth\.passwordRequired'/)
    assert.match(login, /aria-invalid=/)
    assert.match(login, /aria-describedby=/)
  })
})

describe('registration still works as before', () => {
  const register = code(read('pages', 'auth', 'Register.jsx'))

  it('still registers through the same call with the same fields', () => {
    assert.match(register, /await register\(\{\s*name: form\.name\.trim\(\),\s*email: form\.email\.trim\(\),\s*phone: form\.phone\.trim\(\),\s*password: form\.password,\s*\}\)/)
    assert.match(register, /navigate\('\/user', \{ replace: true \}\)/)
  })

  it('still validates name, email, length and matching passwords, all in the chosen language', () => {
    for (const key of ['auth.regNeedName', 'auth.emailInvalid', 'auth.regShort', 'auth.regMismatch', 'auth.regError']) {
      assert.match(register, new RegExp(`'${key.replace('.', '\\.')}'`), key)
    }
    assert.match(register, /form\.password\.length < 8/)
    assert.match(register, /form\.password !== form\.confirm/)
  })

  it('never sends a role: the server makes every self-registered account a citizen', () => {
    const call = register.slice(register.indexOf('await register('), register.indexOf('})', register.indexOf('await register(')))
    assert.ok(!/role/i.test(call), 'the registration request carries no role')
    const server = fs.readFileSync(path.join(repoRoot, 'server', 'src', 'routes', 'auth.js'), 'utf8')
    assert.match(server, /role: 'citizen'/)
  })

  it('has the same fields as before and a way back', () => {
    for (const id of ['register-name', 'register-email', 'register-phone', 'register-password', 'register-confirm']) {
      assert.ok(register.includes(`id="${id}"`), id)
    }
    assert.match(register, /to="\/login"/)
    assert.match(register, /loginPath\('citizen'\)/)
  })
})

describe('the server is untouched: it still takes no role and decides the role itself', () => {
  const server = (...parts) => fs.readFileSync(path.join(repoRoot, 'server', 'src', ...parts), 'utf8')

  it('POST /api/auth/login reads only email and password', () => {
    const route = server('routes', 'auth.js')
    const login = route.slice(route.indexOf("authRouter.post('/login'"), route.indexOf("authRouter.post('/logout'"))
    assert.match(login, /requireFields\(body, \['email', 'password'\]\)/)
    assert.ok(!/body\.role/.test(login), 'the login route must not read a role from the request')
    assert.match(login, /Invalid email or password\./)
  })

  it('role authorisation is still enforced by the server on every protected route', () => {
    const auth = server('auth.js')
    assert.match(auth, /export function requireRole\(\.\.\.roles\)/)
    assert.match(auth, /You do not have permission to access this resource\./)
    assert.match(auth, /export const requireAdmin = requireRole\('admin'\)/)
  })
})
