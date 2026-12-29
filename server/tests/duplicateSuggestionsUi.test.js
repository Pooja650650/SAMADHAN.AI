import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Stage 2B-2 admin UI guards.
//
// WHAT THESE ARE, AND WHAT THEY ARE NOT.
//
// This repository has NO frontend test runner - no vitest, jest,
// testing-library, playwright or cypress, and not one *.test.jsx under src/.
// Adding one would mean installing dependencies, which is out of scope. So
// these are STATIC SOURCE ASSERTIONS, not render tests. They cannot prove what
// React paints; they can prove the source is incapable of painting something
// unsafe, which is the property that matters here:
//
//   * the panel offers NO action - no confirm, dismiss, link or merge control
//   * its wording cannot be read as "these are duplicates"
//   * it is fetched from the admin-only endpoint and nowhere else
//   * no citizen-facing component mentions duplicates at all
//
// The behavioural coverage lives in duplicateSuggestionsApi.test.js. If a
// frontend runner is ever added, these should become proper render tests.
//
// Read-only: this file opens source files for reading and nothing else. No
// database, no network, no server.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')

const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const detail = read(path.join('pages', 'GrievanceDetail.jsx'))
const client = read(path.join('api', 'client.js'))

/** Just the duplicates <section>, so prose elsewhere cannot affect a check. */
function duplicatesSection() {
  // Anchored on the heading ELEMENT, not the words: the explanatory comment
  // above the card also contains "Possible duplicates", and anchoring on the
  // text sliced the previous <section> instead.
  const heading = '<h2 className="card-title">Possible duplicates</h2>'
  const start = detail.indexOf(heading)
  assert.ok(start > 0, 'the duplicates card heading must exist')
  const sectionStart = detail.lastIndexOf('<section', start)
  const sectionEnd = detail.indexOf('</section>', start)
  assert.ok(sectionStart > 0 && sectionEnd > sectionStart)
  return detail.slice(sectionStart, sectionEnd)
}

describe('admin UI: the duplicates panel exists and is admin-only', () => {
  it('the card is rendered on the admin case view', () => {
    assert.match(detail, /Possible duplicates/)
    assert.match(detail, /api\s*\.?\s*\n?\s*\.getDuplicateSuggestions\(/)
  })

  it('the client calls the admin grievances endpoint, not a citizen one', () => {
    assert.match(client, /getDuplicateSuggestions:\s*\(id\)\s*=>/)
    assert.match(client, /\/grievances\/\$\{encodeURIComponent\(id\)\}\/duplicates/)
    // It must NOT be reachable through the citizen namespace.
    assert.ok(!/\/my\/[^`'"]*duplicate/i.test(client), 'no /my/... duplicate path may exist')
  })

  it('the result is keyed to the case it was fetched for', () => {
    // Same guard the trace card uses: a stale response from the previous case
    // must never be painted against this one.
    assert.match(detail, /duplicates\.id === id/)
  })

  it('a failed lookup degrades to a message and never breaks the case view', () => {
    assert.match(detail, /\.catch\(\(\)\s*=>\s*\{[\s\S]{0,160}setDuplicates\(/)
    assert.match(detail, /Duplicate suggestions are unavailable right now/)
  })
})

describe('admin UI: the panel is informational and offers no action', () => {
  it('carries no confirm, dismiss, link or merge control', () => {
    const section = duplicatesSection()
    for (const forbidden of [
      '<button',
      'onClick',
      'onSubmit',
      '<form',
      '<input',
      'confirmDuplicate',
      'dismissDuplicate',
      'linkDuplicate',
      'mergeDuplicate',
    ]) {
      assert.ok(
        !section.includes(forbidden),
        `the duplicates card must not contain ${forbidden} - there is no decision to make yet`,
      )
    }
  })

  it('no decision call exists in the API client at all', () => {
    for (const forbidden of [
      'confirmDuplicate',
      'dismissDuplicate',
      'linkDuplicate',
      'mergeDuplicate',
      'duplicates/confirm',
      'duplicates/dismiss',
    ]) {
      assert.ok(!client.includes(forbidden), `client must not expose ${forbidden}`)
    }
  })

  it('the wording states plainly that nothing has been linked', () => {
    const section = duplicatesSection()
    assert.match(section, /nothing has been linked/i)
    assert.match(section, /been linked or merged/i)
    assert.match(section, /no case has been changed/i)
    // The denial is emphasised rather than buried mid-sentence.
    assert.match(section, /<strong>\s*not\s*<\/strong>/i)
  })

  it('it never asserts that two cases ARE duplicates', () => {
    const section = duplicatesSection()
    // "Possible duplicates" and "similar wording" are claims about similarity.
    // A bare "is a duplicate" / "duplicate of" would be a claim about fact.
    assert.ok(!/is a duplicate/i.test(section))
    assert.ok(!/duplicate of/i.test(section))
    assert.ok(!/confirmed/i.test(section))
    assert.match(section, /similar wording/i)
  })

  it('it shows reference numbers and scores only - no complaint text fields', () => {
    const section = duplicatesSection()
    for (const field of ['description', 'citizen', 'email', 'phone', 'location', 'title']) {
      assert.ok(!new RegExp(`row\\.${field}`).test(section), `row.${field} must not be rendered`)
    }
    assert.match(section, /row\.similarity/)
    assert.match(section, /row\.sharedTerms/)
  })

  it('the panel does not read or display suggestionsRecorded', () => {
    // That field is a server-side persistence outcome with three states
    // (null = not attempted, false = failed, true = stored). It is not a
    // statement about the suggestions an officer is reading, so showing it
    // would be misleading. It is not part of the API response either.
    assert.ok(!detail.includes('suggestionsRecorded'))
    assert.ok(!client.includes('suggestionsRecorded'))
  })
})

describe('citizen-facing components never mention duplicates', () => {
  const citizenFiles = fs
    .readdirSync(path.join(frontend, 'user'))
    .filter((name) => name.endsWith('.jsx'))

  it('there are citizen components to check', () => {
    assert.ok(citizenFiles.length >= 10, `only found ${citizenFiles.length}`)
  })

  it('not one of them mentions a duplicate', () => {
    for (const name of citizenFiles) {
      const source = read(path.join('user', name))
      assert.ok(!/duplicate/i.test(source), `${name} must not mention duplicates`)
    }
  })

  it('no citizen component calls the duplicates endpoint', () => {
    for (const name of citizenFiles) {
      const source = read(path.join('user', name))
      assert.ok(!source.includes('getDuplicateSuggestions'), `${name} must not call it`)
    }
  })
})
