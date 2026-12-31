import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// THE CITIZEN'S VIEW OF A SPLIT COMPLAINT (schema version 7, frontend).
//
// Same two kinds of check the other UI suites use, and the same honest
// limitation: the translation tables are IMPORTED AND READ, and the screen is
// a STATIC SOURCE ASSERTION. This repository has no frontend test runner and
// adding one would be a new dependency, so these prove the source cannot do a
// given wrong thing. They do NOT prove what React paints.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const frontend = path.join(repoRoot, 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')
const code = (relative) =>
  read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')

const load = async (...segments) =>
  import(pathToFileURL(path.join(frontend, ...segments)).href)

const { default: en } = await load('i18n', 'messages', 'en.js')
const { default: hi } = await load('i18n', 'messages', 'hi.js')
const { default: mr } = await load('i18n', 'messages', 'mr.js')

const ISSUE_KEYS = [
  'detail.issuesTitle',
  'detail.issuesHint',
  'detail.issuesPending',
  'detail.issuesReview',
  'detail.issuesSet',
  'detail.issuesProgress',
]
const DEVANAGARI = /[ऀ-ॿ]/

describe('the new strings exist in all three languages', () => {
  it('every key is present with the same placeholders', () => {
    const holders = (text) =>
      [...String(text).matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join()

    for (const [name, table] of [
      ['hi', hi],
      ['mr', mr],
    ]) {
      for (const key of ISSUE_KEYS) {
        assert.ok(Object.hasOwn(table, key), `${name} is missing ${key}`)
        assert.equal(holders(table[key]), holders(en[key]), `${name}.${key} placeholders`)
      }
    }
  })

  it('they are translated, not copies of the English', () => {
    for (const key of ISSUE_KEYS) {
      assert.ok(DEVANAGARI.test(hi[key]), `hi ${key} is not in Devanagari`)
      assert.ok(DEVANAGARI.test(mr[key]), `mr ${key} is not in Devanagari`)
      assert.notEqual(hi[key], en[key])
      assert.notEqual(mr[key], en[key])
      assert.notEqual(hi[key], mr[key], 'Hindi and Marathi are different languages')
    }
  })

  it('no internal code or department id appears in any of them', () => {
    for (const key of ISSUE_KEYS) {
      for (const table of [en, hi, mr]) {
        const text = String(table[key])
        assert.ok(!/\b[CD]\d{3}\b/.test(text), `${key} names an internal id`)
        assert.ok(!/NEEDS_REVIEW|CONFIRMED|REJECTED/.test(text), `${key} names an internal state`)
      }
    }
  })
})

describe('UserComplaintDetail: the breakdown is read, never computed', () => {
  const screen = code(path.join('user', 'UserComplaintDetail.jsx'))

  it('reads the parts from the server', () => {
    assert.match(screen, /api\.getMyGrievanceIssues\(id\)/, 'through its own endpoint')
    assert.match(screen, /routing\?\.issues \?\? \[\]/, 'and uses what the server sent')
  })

  it('draws nothing for an ordinary single-problem complaint', () => {
    assert.match(
      screen,
      /issues\.length > 1 &&/,
      'the section appears only when more than one problem was reported',
    )
  })

  it('survives a failed read without breaking the page', () => {
    assert.match(
      screen,
      /setRouting\(await api\.getMyGrievanceIssues\(id\)\)\s*\n?\s*\} catch \{\s*\n?\s*setRouting\(null\)/s,
      'a routing read that fails leaves the rest of the complaint readable',
    )
  })

  it('never decides a department for itself', () => {
    assert.match(
      screen,
      /issue\.department\s*\n?\s*\?\s*t\('detail\.issuesSet'/s,
      'it prints the department the server sent',
    )
    assert.match(
      screen,
      /: t\('detail\.issuesPending'\)/,
      'and says plainly when the server sent none',
    )
    assert.ok(
      !/departmentId|categoryId/.test(screen.split('complaint-issue-list')[1] ?? ''),
      'no internal id is rendered in the breakdown',
    )
  })

  it('shows progress from the server counts rather than recomputing it', () => {
    assert.match(screen, /routing\?\.progress \?\? \{ total: 0, done: 0 \}/)
    assert.match(screen, /t\('detail\.issuesProgress', \{ done: progress\.done, total: progress\.total \}\)/)
  })
})

describe('the api client gained one read, and nothing else', () => {
  const client = code(path.join('api', 'client.js'))

  it('names the citizen-owned route and encodes the id', () => {
    assert.match(
      client,
      /getMyGrievanceIssues: \(id\) => request\(`\/my\/grievances\/\$\{encodeURIComponent\(id\)\}\/issues`\)/,
    )
  })

  it('is a read: no method, no body', () => {
    const line = client
      .split('\n')
      .find((row) => row.includes('getMyGrievanceIssues'))
    assert.ok(line, 'the method exists')
    assert.ok(!/method:/.test(line), 'a GET, so it cannot change anything')
    assert.ok(!/body:/.test(line))
  })
})
