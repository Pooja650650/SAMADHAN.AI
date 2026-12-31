import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------
// THE OFFICER'S VIEW OF A SPLIT COMPLAINT (schema version 7, frontend).
//
// Same two kinds of check officerTasksUi.test.js uses, and the same honest
// limitation: the pure helpers are IMPORTED AND RUN, and the screen is a
// STATIC SOURCE ASSERTION. This repository has no frontend test runner and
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

const { issueDepartmentText, issueForTask, issueStateText } = await import(
  pathToFileURL(path.join(frontend, 'officer', 'taskLogic.js')).href
)

describe('issueDepartmentText: never invents a department', () => {
  it('prefers the official department name', () => {
    assert.equal(
      issueDepartmentText({ department: 'Water Supply Department', departmentId: 'D002' }),
      'Water Supply Department',
    )
  })

  it('falls back to the code, labelled as one', () => {
    assert.equal(issueDepartmentText({ department: null, departmentId: 'D002' }), 'Department D002')
  })

  it('says plainly when nothing has been decided', () => {
    assert.equal(issueDepartmentText({ department: null, departmentId: null }), 'No department yet')
    assert.equal(issueDepartmentText(null), '')
  })
})

describe('issueStateText: plain words for every state', () => {
  it('names each state a server can send', () => {
    assert.equal(issueStateText({ reviewState: 'CONFIRMED' }), 'Matched to a department')
    assert.equal(issueStateText({ reviewState: 'REJECTED' }), 'Set aside by an officer')
    assert.equal(issueStateText({ reviewState: 'NEEDS_REVIEW' }), 'Needs an officer to place it')
  })

  it('does not echo an unknown state back at the reader', () => {
    const text = issueStateText({ reviewState: 'SOMETHING_NEW' })
    assert.equal(text, 'Not yet reviewed')
    assert.ok(!text.includes('SOMETHING_NEW'), 'an internal code never reaches the screen')
  })
})

describe('issueForTask: links work to the problem it answers', () => {
  const issues = [
    { id: 'ISS-1', issue: 'A burst pipe' },
    { id: 'ISS-2', issue: 'A damaged footpath' },
  ]

  it('finds the issue a task came from', () => {
    assert.equal(issueForTask({ issueId: 'ISS-2' }, issues).issue, 'A damaged footpath')
  })

  it('returns null for a task an officer created by hand', () => {
    assert.equal(issueForTask({ issueId: null }, issues), null)
    assert.equal(issueForTask({ issueId: 'ISS-9' }, issues), null)
    assert.equal(issueForTask(null, issues), null)
    assert.equal(issueForTask({ issueId: 'ISS-1' }, null), null)
  })
})

describe('OfficerTaskPanel: the parts of a complaint are read, never decided', () => {
  const panel = code(path.join('officer', 'OfficerTaskPanel.jsx'))

  it('reads the issues from the server envelope', () => {
    assert.match(panel, /payload\?\.issues \?\? \[\]/, 'the list comes from the server')
    assert.match(panel, /api\.listDepartmentGrievanceTasks/, 'through the existing endpoint')
  })

  it('renders nothing new for a single-issue complaint', () => {
    assert.match(
      panel,
      /issues\.length > 1 &&/,
      'the block appears only when there is more than one part',
    )
  })

  it('decides no authorization of its own', () => {
    assert.ok(
      !/reviewState === 'REJECTED' \?.*delete/is.test(panel),
      'the panel offers no issue write of its own',
    )
    assert.ok(
      !/departmentId === user/.test(panel),
      'department entitlement is the server’s answer, never the browser’s',
    )
  })

  it('shows state through the helpers rather than raw codes', () => {
    assert.match(panel, /issueStateText\(issue\)/)
    assert.match(panel, /issueDepartmentText\(issue\)/)
    assert.ok(
      !/NEEDS_REVIEW['"]\s*\?\s*['"]/.test(panel),
      'no inline mapping of an internal code to a sentence',
    )
  })
})
