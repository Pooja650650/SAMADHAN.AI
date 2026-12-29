import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// The envelope contract between the API client and every screen that uses it.
//
// THE BUG THIS FILE EXISTS TO PREVENT.
//
// Express handlers answer { data, meta }. The API client's request() unwraps
// that and hands the caller `data`. Six screens then read `response.data` off
// the already-unwrapped value, which is undefined, and every one of them fell
// through to its empty branch:
//
//   OfficerHome, OfficerProposals, OfficerInsights, OfficerDuplicates,
//   ReviewQueue and GrievanceDetail
//
// Nothing failed. No error was logged. Each screen reported "nothing is
// waiting" with complete confidence, however much was actually waiting - the
// officer approval queue included, which is the one screen in this system
// where a case can be closed. The server was correct throughout, so no server
// test could have caught it, and the existing UI tests assert on wording
// rather than on data flow.
//
// TWO RULES ARE PINNED HERE:
//
//   1. A screen must not read `.data` off the result of a request() call.
//      The client already did that.
//   2. A screen that needs `meta` must use the endpoint declared to keep its
//      envelope, and the client must declare which shape each wrapper returns.
//
// STATIC SOURCE ASSERTIONS, following officerUi.test.js and
// citizenChatUi.test.js: this repository has no frontend test runner and
// adding one would mean a new dependency.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')

const read = (...segments) => fs.readFileSync(path.join(frontend, ...segments), 'utf8')

/** Every .jsx/.js under src, so a screen added later is covered too. */
function walk(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (/\.(jsx|js)$/.test(entry.name)) out.push(full)
  }
  return out
}

/** Source with comments stripped, so prose about the bug is not a match. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')
}

const client = read('api', 'client.js')

describe('API envelope: request() unwraps, and no screen unwraps a second time', () => {
  it('request() still returns data, not the envelope, by default', () => {
    // If this changes, every caller below changes with it and this whole file
    // is wrong - which is exactly why it is asserted rather than assumed.
    assert.match(client, /return payload\?\.data \?\? payload/)
  })

  it('an explicit envelope mode exists for the endpoints that need meta', () => {
    assert.match(client, /envelope = false/)
    assert.match(client, /if \(envelope\) return payload/)
    assert.match(client, /function requestEnvelope/)
  })

  it('NO COMPONENT READS .data OFF AN UNWRAPPED RESPONSE', () => {
    // The precise shape of the bug: `response?.data` where `response` is
    // already the array. Comments are stripped first so the explanations in
    // the fixed files do not count as violations.
    const offenders = []
    for (const file of walk(frontend)) {
      if (path.basename(file) === 'client.js') continue
      const source = code(fs.readFileSync(file, 'utf8'))
      const matches = source.match(/\b(response|result|runs|rows|payload)\?\.data\b/g)
      if (matches) offenders.push(`${path.relative(frontend, file)} (${matches.join(', ')})`)
    }
    assert.deepEqual(
      offenders,
      [],
      `these files unwrap an already-unwrapped response:\n  ${offenders.join('\n  ')}`,
    )
  })

  it('the six screens that carried the bug now use the value directly', () => {
    const screens = [
      ['officer', 'OfficerHome.jsx'],
      ['officer', 'OfficerProposals.jsx'],
      ['officer', 'OfficerDuplicates.jsx'],
      ['pages', 'ReviewQueue.jsx'],
    ]
    for (const segments of screens) {
      const source = code(read(...segments))
      assert.match(
        source,
        /Array\.isArray\(response\) \? response : \[\]/,
        `${segments.join('/')} must treat the response as the array it is`,
      )
    }
  })

  it('GrievanceDetail reads its three lists directly', () => {
    const source = code(read('pages', 'GrievanceDetail.jsx'))
    const direct = source.match(/Array\.isArray\(response\) \? response : \[\]/g) ?? []
    assert.equal(direct.length, 3, 'audit records, duplicate suggestions and decisions')
  })
})

describe('API envelope: meta is preserved only where a screen needs it', () => {
  it('department insights keeps its envelope, and says why', () => {
    assert.match(client, /getDepartmentInsights: \(\) => requestEnvelope\('\/insights\/departments'\)/)
    // The reason matters as much as the call: an empty ranking and an unloaded
    // history look identical without meta.historyLoaded.
    assert.match(client, /historyLoaded/)
  })

  it('at-risk cases stay unwrapped, and the screen treats them as an array', () => {
    assert.match(client, /getAtRiskCases: \(\) => request\('\/insights\/at-risk'\)/)
    const insights = code(read('officer', 'OfficerInsights.jsx'))
    assert.match(insights, /Array\.isArray\(risky\) \? risky : \[\]/)
  })

  it('both screens that show department delays read meta.historyLoaded', () => {
    for (const segments of [
      ['officer', 'OfficerInsights.jsx'],
      ['pages', 'Analytics.jsx'],
    ]) {
      const source = read(...segments)
      assert.match(
        source,
        /meta\.historyLoaded === false/,
        `${segments.join('/')} must distinguish "not loaded" from "no problem"`,
      )
    }
  })
})
