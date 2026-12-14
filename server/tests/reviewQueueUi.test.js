import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// "Needs Attention" admin UI guards.
//
// STATIC SOURCE ASSERTIONS, not React render tests. This repository has no
// frontend test runner (no vitest, jest, testing-library, playwright or
// cypress, and no *.test.jsx under src/), and adding one would mean a new
// dependency. These cannot prove what React paints; they can prove the source
// cannot paint the wrong thing - the page is labelled honestly, offers no
// acknowledge action, and no citizen component knows the queue exists.
//
// The behavioural coverage lives in reviewState.test.js, reviewQueueRoute.
// test.js and reviewQueueEmpty.test.js.
//
// Read-only: opens source files for reading and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const page = read(path.join('pages', 'ReviewQueue.jsx'))
const app = read('App.jsx')
const sidebar = read(path.join('components', 'Sidebar.jsx'))
const client = read(path.join('api', 'client.js'))

/**
 * The page with comments removed.
 *
 * The header comment legitimately discusses the words this UI must NOT show -
 * explaining why the page is not called "Unacknowledged" is exactly the kind
 * of documentation that should exist. Assertions about what the UI SAYS must
 * therefore read the code, not the prose about the code.
 */
const pageCode = page
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*(\/\/|\*)/.test(line))
  .join('\n')

describe('review queue UI: honest labelling', () => {
  it('is titled "Needs Attention"', () => {
    assert.match(page, /title="Needs Attention"/)
    assert.match(sidebar, /label="Needs Attention"/)
  })

  it('never claims acknowledgement or formal review', () => {
    // The discharge signal is an officer action, which is a proxy. Claiming
    // "Unacknowledged" or "Reviewed" would overstate what the data supports.
    assert.ok(!/Unacknowledged/i.test(pageCode), 'must not claim acknowledgement')
    assert.ok(!/\bReviewed\b/.test(pageCode), 'must not claim a formal review happened')
    assert.ok(!/Unacknowledged/i.test(sidebar))
  })

  it('states the proxy in the UI rather than hiding it', () => {
    assert.match(page, /A demand clears when an officer updates the status or adds a note/)
  })
})

describe('review queue UI: read-only by construction', () => {
  it('offers no acknowledge, dismiss or resolve action', () => {
    for (const verb of ['acknowledge', 'dismiss', 'markReviewed', 'clearReview', 'resolveCase']) {
      assert.ok(!new RegExp(verb, 'i').test(pageCode), `${verb} must not exist on a read-only page`)
    }
  })

  it('issues no mutating request', () => {
    assert.ok(!/method:\s*'(POST|PATCH|PUT|DELETE)'/.test(page))
    assert.match(page, /api\s*\n?\s*\.getReviewQueue\(\)/)
  })

  it('the API helper is a plain GET with no body', () => {
    assert.match(client, /getReviewQueue: \(\) => request\('\/grievances\/review-queue'\)/)
  })

  it('shows the original status, not a synthesised one', () => {
    assert.match(page, /<StatusBadge status=\{grievance\.status\} \/>/)
    assert.ok(!/status=\{'[a-z-]+'\}/.test(page), 'no hardcoded status may be displayed')
  })

  it('surfaces anonymiseIdentity as a flag and masks nothing', () => {
    assert.match(page, /grievance\.review\.anonymiseIdentity/)
    assert.match(page, /Identity hiding applies/)
    assert.ok(!/\*{3,}|redact|mask\(/i.test(page), 'the admin projection is not masked here')
  })

  it('a failed request shows an error instead of breaking the page', () => {
    assert.match(page, /\.catch\(\(requestError\) => \{/)
    assert.match(page, /setError\(/)
  })

  it('renders an empty state rather than an error when nothing is pending', () => {
    assert.match(page, /rows\.length === 0 && \(/)
    assert.match(page, /title="Nothing needs attention"/)
  })

  it('rows navigate to the existing admin detail page', () => {
    assert.match(page, /navigate\(`\/grievances\/\$\{id\}`\)/)
  })
})

describe('review queue UI: wiring and isolation', () => {
  it('the route sits inside the admin-only block', () => {
    const adminBlock = app.slice(app.indexOf('RequireAuth role="admin"'))
    assert.ok(adminBlock.includes('path="review-queue"'), 'must be an admin route')
    const citizenBlock = app.slice(
      app.indexOf('RequireAuth role="citizen"'),
      app.indexOf('RequireAuth role="admin"'),
    )
    assert.ok(!citizenBlock.includes('review-queue'), 'must not appear in the citizen portal')
    assert.ok(!citizenBlock.includes('ReviewQueue'))
  })

  it('no citizen component references the queue', () => {
    for (const name of fs.readdirSync(path.join(frontend, 'user')).filter((f) => f.endsWith('.jsx'))) {
      const source = read(path.join('user', name))
      for (const probe of ['review-queue', 'getReviewQueue', 'ReviewQueue', 'Needs Attention', 'requiresHumanReview']) {
        assert.ok(!source.includes(probe), `user/${name} leaked ${probe}`)
      }
    }
  })

  it('no citizen API helper targets the queue', () => {
    const citizenCalls = [...client.matchAll(/request\(`\/my\/[^`]*`/g)].map((m) => m[0])
    assert.ok(citizenCalls.length > 0)
    for (const call of citizenCalls) {
      assert.ok(!call.includes('review'), `citizen helper must not read the queue: ${call}`)
    }
  })

  it('reuses existing components rather than inventing new ones', () => {
    for (const component of ['PageHeader', 'EmptyState', 'PriorityBadge', 'StatusBadge']) {
      assert.ok(page.includes(component), `${component} should be reused`)
    }
    assert.match(page, /className="data-table"/)
    assert.match(page, /className="table-scroll"/)
  })

  it('every CSS class it introduces is defined once in the stylesheet', () => {
    const css = read('index.css')
    for (const rule of ['review-count', 'review-reason', 'review-flag']) {
      assert.equal(
        (css.match(new RegExp(`^\\.${rule} \\{`, 'gm')) ?? []).length,
        1,
        `.${rule} must be defined exactly once`,
      )
    }
  })

  it('uses only CSS variables that exist', () => {
    const css = read('index.css')
    const block = css.slice(css.indexOf('.review-count'), css.indexOf('.sentiment-value'))
    for (const used of [...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1])) {
      assert.ok(
        new RegExp(`^\\s*${used}:`, 'm').test(css),
        `${used} is referenced but never defined`,
      )
    }
  })
})
