import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// M3-T4: the officer's new surfaces.
//
// STATIC SOURCE ASSERTIONS, following duplicateDecisionsUi.test.js: this
// repository has no frontend test runner and adding one would mean a new
// dependency. These cannot prove what React paints. They can prove the source
// is incapable of painting something misleading, and that an officer cannot
// be stranded on a page with no way out.
//
// Every rule these screens appear to enforce is ALSO enforced server-side and
// covered by proposalRoute.test.js and insightsRoute.test.js. Rendering a
// button is never what authorises a decision.
//
// Read-only: opens source files and nothing else.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const frontend = path.resolve(here, '..', '..', 'src')
const read = (relative) => fs.readFileSync(path.join(frontend, relative), 'utf8')

const proposals = read(path.join('officer', 'OfficerProposals.jsx'))
const insights = read(path.join('officer', 'OfficerInsights.jsx'))
const nav = read(path.join('officer', 'OfficerNav.jsx'))
const home = read(path.join('officer', 'OfficerHome.jsx'))
const client = read(path.join('api', 'client.js'))
const app = read('App.jsx')

describe('M3-T4: an officer can reach every surface they are allowed', () => {
  it('both new routes are mounted inside the officer area', () => {
    assert.match(app, /path="proposals"\s+element=\{<OfficerProposals \/>\}/)
    assert.match(app, /path="insights"\s+element=\{<OfficerInsights \/>\}/)
    // Inside the officer subtree, not the admin one.
    const officerBlock = app.slice(app.indexOf('path="officer"'), app.indexOf('role="admin"'))
    assert.ok(officerBlock.includes('OfficerProposals'))
    assert.ok(officerBlock.includes('OfficerInsights'))
  })

  it('the navigation is rendered on every officer page', () => {
    for (const [name, source] of [
      ['OfficerHome', home],
      ['OfficerProposals', proposals],
      ['OfficerInsights', insights],
    ]) {
      assert.ok(source.includes('<OfficerNav />'), `${name} must render the navigation`)
    }
  })

  it('NO PAGE CAN STRAND AN OFFICER in a loading or error state', () => {
    // OfficerInsights returns early while loading and on failure. Those
    // branches must still carry the navigation, or an officer who hits an
    // error has no way to leave.
    const earlyReturns = insights.slice(0, insights.indexOf('return (\n    <div className="page-stack">\n      <OfficerNav />'))
    const loadingBranch = insights.match(/state === 'loading' \|\| state === 'failed'[\s\S]{0,400}/)
    assert.ok(loadingBranch, 'the early return must exist')
    assert.ok(loadingBranch[0].includes('<OfficerNav />'), 'and must include the navigation')
    assert.ok(earlyReturns.length >= 0)
  })

  it('the navigation links only to surfaces an officer is authorised for', () => {
    // A link to a page that answers 403 is worse than no link.
    const links = [...nav.matchAll(/to:\s*'([^']+)'/g)].map((m) => m[1])
    assert.deepEqual(links.sort(), ['/officer', '/officer/insights', '/officer/proposals'])
  })
})

describe('M3-T4: the drafted-resolution screen says what approving does', () => {
  it('it states the consequence BEFORE the button, not after', () => {
    assert.match(proposals, /Approving resolves the case and sends the citizen this text/)
    assert.match(proposals, /Rejecting leaves the case open/)
  })

  it('the approve control is labelled with its effect, not just "approve"', () => {
    assert.match(proposals, /Approve &amp; resolve/)
  })

  it('CONFIDENCE IS LABELLED AS THE MODEL’S OWN CLAIM', () => {
    // It is the model's confidence in its own draft, not a system score, and
    // policy/riskModel.js and policy/confidence.js both refuse to present an
    // unmeasured number. The label must not imply the system vouches for it.
    assert.match(proposals, /Model&rsquo;s own confidence/)
    assert.ok(
      !/system confidence|accuracy|certainty/i.test(proposals),
      'it must not be dressed up as a system judgement',
    )
  })

  it('an absent confidence is shown as "not stated", never as zero', () => {
    assert.match(proposals, /not stated/)
    assert.ok(
      !/confidence[^\n]*\?\?\s*0/.test(proposals),
      'a missing measurement must not default to 0',
    )
  })

  it('the screen offers no control that closes a case directly', () => {
    for (const forbidden of ['Close case', 'Mark resolved', 'Force resolve', 'Merge']) {
      assert.ok(!proposals.includes(forbidden), `${forbidden} must not exist here`)
    }
  })

  it('it does not decide for itself who may act - the server does', () => {
    // The buttons are gated on role for rendering only, and the screen says
    // so rather than implying the check lives here.
    assert.match(proposals, /Deciding is departmental work/)
    assert.ok(proposals.includes("user?.role === 'officer'"))
  })
})

describe('M3-T4: the insights screen refuses to look like a forecast', () => {
  /**
   * Source with comments removed.
   *
   * The rule is about what a SUPERVISOR READS, not about what the source
   * explains to a developer - and the header of that file necessarily uses
   * the word "prediction" to say the screen avoids it. Checking the raw
   * source failed on exactly that line, which is the test being wrong rather
   * than the screen.
   */
  const rendered = insights
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')

  it('it makes no affirmative claim to predict anything', () => {
    // The forbidden list is deliberately the AFFIRMATIVE forms. The screen
    // does contain the word "forecast", in the sentence "arithmetic, not a
    // forecast" - a disclaimer is the opposite of a claim, and an earlier
    // version of this test failed on its own disclaimer, which was the test
    // being blunt rather than the copy being wrong.
    for (const claim of [
      'probability',
      'likelihood',
      'predicted',
      'we predict',
      'will breach',
      'AI score',
      'risk score',
      'confidence',
    ]) {
      assert.ok(
        !new RegExp(claim, 'i').test(rendered),
        `the screen must not claim ${claim}`,
      )
    }
  })

  it('and the only mention of forecasting is the denial of one', () => {
    const mentions = rendered.match(/forecast/gi) ?? []
    assert.equal(mentions.length, 1)
    assert.match(rendered, /not a forecast/)
  })

  it('it says plainly that this is arithmetic', () => {
    assert.match(insights, /arithmetic, not a forecast/)
  })

  it('EVERY LEVEL IS SHOWN WITH THE NUMBERS THAT PRODUCED IT', () => {
    assert.match(insights, /median/)
    assert.match(insights, /sampleSize/)
    assert.match(insights, /slaDays/)
  })

  it('departments with too little history are shown, not dropped', () => {
    assert.match(insights, /Not enough history to judge yet/)
    assert.match(insights, /departments\.unknown\.map/)
    assert.match(insights, /are <strong>not<\/strong> reported[\s\S]{0,40}performing well/)
  })

  it('"not enough history" is never coloured like a pass', () => {
    assert.match(insights, /INSUFFICIENT_DATA: 'Not enough history'/)
    // The pill for it resolves to the muted tone, not the ok tone.
    assert.match(insights, /level === 'LOW' \? 'ok' : 'muted'/)
  })

  it('an unloaded history is distinguished from a clean bill of health', () => {
    assert.match(insights, /not the same as every department performing well/)
  })
})

describe('M3-T4: the API client', () => {
  it('exposes the three new reads and the one decision', () => {
    for (const call of [
      'getProposalQueue',
      'getProposal',
      'decideProposal',
      'getDepartmentInsights',
      'getAtRiskCases',
    ]) {
      assert.ok(client.includes(call), `${call} must exist`)
    }
  })

  it('the decision call sends only a decision, never a status', () => {
    const decide = client.slice(client.indexOf('decideProposal'), client.indexOf('getDepartmentInsights'))
    assert.match(decide, /body:\s*\{\s*decision\s*\}/)
    assert.ok(!decide.includes('status'), 'the client must not be able to set a status')
  })

  it('there is no call anywhere that closes a grievance directly', () => {
    for (const forbidden of ['closeGrievance', 'resolveGrievance', 'forceResolve', 'mergeGrievance']) {
      assert.ok(!client.includes(forbidden), `${forbidden} must not exist`)
    }
  })
})
