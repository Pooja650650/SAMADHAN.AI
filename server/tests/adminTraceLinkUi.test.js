import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// L-2 admin UI guards.
//
// WHAT THESE ARE, AND WHAT THEY ARE NOT.
//
// This repository has NO frontend test runner: package.json carries no vitest,
// jest, testing-library, playwright or cypress, and there is not a single
// *.test.jsx under src/. Adding one would mean installing dependencies, which
// is out of scope. So these are STATIC SOURCE ASSERTIONS, not render tests.
// They cannot prove what React paints; they can prove that the source cannot
// paint an unsafe link, which is the property that actually matters here:
//
//   * the anchor is rendered only behind a truthiness check
//   * it always carries rel="noopener noreferrer" and target="_blank"
//   * the href is a state value, never a string assembled in the component
//   * an https-only guard exists at the render boundary
//   * no citizen-facing component mentions a trace at all
//
// The real behavioural coverage for the value itself lives in
// auditEndpoint.test.js and auditTraceUrlEnabled.test.js. If a frontend runner
// is ever added, these should be replaced by proper render tests.
//
// Read-only: this file opens source files for reading and nothing else. No
// database, no network, no server.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')

const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const detail = read(path.join('pages', 'GrievanceDetail.jsx'))
const client = read(path.join('api', 'client.js'))

describe('admin UI: the trace link is rendered safely', () => {
  it('the anchor exists and is a real external link', () => {
    assert.match(detail, /className="trace-link"/)
    assert.match(detail, /View Langfuse trace/)
  })

  it('always opens in a new tab with noopener noreferrer', () => {
    // Both attributes must sit on the same anchor. target="_blank" without
    // rel="noopener" hands the opened page a window.opener handle.
    const anchor = detail.match(/<a\s+[^>]*className="trace-link"[\s\S]*?>/)
    assert.ok(anchor, 'the trace-link anchor must be findable in the source')
    assert.match(anchor[0], /target="_blank"/)
    assert.match(anchor[0], /rel="noopener noreferrer"/)
  })

  it('the href is bound to state, never assembled in the component', () => {
    const anchor = detail.match(/<a\s+[^>]*className="trace-link"[\s\S]*?>/)[0]
    assert.match(anchor, /href=\{traceLink\}/, 'href must be the validated state value')
    // No hand-built URL anywhere in the page.
    assert.ok(!/https?:\/\/[^\s'"`]*langfuse/i.test(detail), 'no hardcoded Langfuse URL')
    assert.ok(!/\/project\/.*\/traces\//.test(detail), 'the component must not build a trace path')
  })

  it('renders only behind a conditional, with a neutral fallback', () => {
    assert.match(detail, /\{traceLink \? \(/, 'the anchor must be guarded by a truthiness check')
    assert.match(detail, /'Trace unavailable'/, 'a neutral state must exist for the null case')
  })

  it('applies an https-only guard at the render boundary', () => {
    assert.match(detail, /function isSafeTraceUrl/)
    assert.match(detail, /url\.protocol === 'https:'/)
    assert.match(detail, /url\.username === '' && url\.password === ''/)
    // The guard decides what reaches state.
    assert.match(detail, /isSafeTraceUrl\(record\?\.traceUrl\)/)
  })

  it('a failed audit lookup degrades to no link instead of breaking the page', () => {
    assert.match(detail, /\.catch\(\(\) => \{/)
    assert.match(detail, /setTrace\(\{ id, url: null \}\)/)
  })

  it('the link is keyed to the current case, so a stale URL is never shown', () => {
    assert.match(detail, /const traceLink = trace\.id === id \? trace\.url : null/)
  })

  it('reads the admin audit endpoint through the shared client', () => {
    assert.match(detail, /api\s*\n?\s*\.getAuditRecords\(id\)/)
    assert.match(client, /getAuditRecords: \(id\) =>\s*request\(`\/grievances\/\$\{encodeURIComponent\(id\)\}\/audit`\)/)
  })
})

describe('admin UI: citizen surfaces never mention a trace', () => {
  const citizenFiles = fs
    .readdirSync(path.join(frontend, 'user'))
    .filter((name) => name.endsWith('.jsx'))

  it('there are citizen components to check', () => {
    assert.ok(citizenFiles.length >= 5, `expected the citizen UI, found ${citizenFiles.length} files`)
  })

  for (const name of fs.readdirSync(path.join(frontend, 'user')).filter((f) => f.endsWith('.jsx'))) {
    it(`user/${name} references no trace data`, () => {
      const source = read(path.join('user', name))
      assert.ok(!/traceUrl/.test(source), 'traceUrl must not appear in a citizen view')
      assert.ok(!/traceId/.test(source), 'traceId must not appear in a citizen view')
      assert.ok(!/langfuse/i.test(source), 'no observability host in a citizen view')
      assert.ok(!/getAuditRecords/.test(source), 'citizens must not call the audit endpoint')
      assert.ok(!/trace-link/.test(source), 'the link class must not appear in a citizen view')
    })
  }

  it('no citizen API helper targets the audit endpoint', () => {
    // Every /my/* helper is the citizen surface; none may read audit data.
    const citizenCalls = [...client.matchAll(/request\(`\/my\/[^`]*`/g)].map((m) => m[0])
    assert.ok(citizenCalls.length > 0, 'the citizen API surface must exist')
    for (const call of citizenCalls) {
      assert.ok(!call.includes('audit'), `citizen helper must not read audit data: ${call}`)
    }
  })

  it('the audit helper is documented as admin-only', () => {
    assert.match(client, /Admin-only[\s\S]{0,200}getAuditRecords/)
  })
})

describe('admin UI: styling reuses existing conventions', () => {
  it('the trace-link class is defined once in the existing stylesheet', () => {
    const css = read('index.css')
    assert.equal((css.match(/^\.trace-link \{/gm) ?? []).length, 1)
    assert.match(css, /\.trace-link \{[\s\S]*?color: var\(--primary\);/)
  })

  it('the link sits inside the existing AI assessment meta grid', () => {
    // Placed in the card that already shows category, department and policy
    // gate - no new dashboard surface was invented.
    const metaBlock = detail.slice(detail.indexOf('AI assessment'), detail.indexOf('Citizen report'))
    assert.ok(metaBlock.includes('trace-link'), 'the link belongs to the AI assessment card')
    assert.ok(metaBlock.includes('Observability'), 'it is labelled with the existing meta-label style')
  })
})
