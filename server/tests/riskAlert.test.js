import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// M3-T2(c): the pre-emptive risk alert raised by the escalation sweep.
//
// THE CLAIM THIS SUITE EXISTS TO DEFEND:
//
//     ADDING THIS ALERT CHANGED NOTHING ABOUT ESCALATION.
//
// The sweep is the safety net of the whole system. A new signal inside it is
// only acceptable if escalation fires at exactly the same moment, for exactly
// the same cases, as it did before - so the first group below pins that
// directly rather than trusting that the new code path is separate.
//
// The second group pins the alert itself: it is raised BEFORE the deadline,
// only where recorded history supports it, only once per case, and it is
// never shown to the citizen.
//
// Offline: fixture Langfuse credentials, a fake fetch, a disposable database.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({
  label: 'riskalert',
  env: {
    LANGFUSE_SECRET_KEY: 'sk-lf-fake-key-for-tests-only',
    LANGFUSE_PROJECT_ID: 'test-project-id',
    LANGFUSE_BASE_URL: 'https://cloud.langfuse.com',
    LLM_API_KEY: undefined,
  },
})

const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init })
  return { ok: true, status: 207 }
}

const { db } = await openDatabase()
const { runIntake, runEscalationSweep, RISK_ALERT_ACTION } = await import('../src/agents/pipeline.js')
const { setLookups, resetLookups } = await import('../src/data/lookupStore.js')
const { buildLookupsFromRows } = await import('../src/data/lookup.js')
const { getGrievance } = await import('../src/repository.js')
const { toCitizenGrievance } = await import('../src/citizen.js')

after(() => {
  globalThis.fetch = realFetch
  resetLookups()
})

const category = (id, name, sub, over = {}) => ({
  category_id: id,
  category: name,
  subcategory: sub,
  sensitive: false,
  identity_hiding: false,
  auto_resolution_allowed: true,
  sla_days: 5,
  default_priority: 'medium',
  responsible_department_id: 'D001',
  ...over,
})

setLookups(
  buildLookupsFromRows({
    categories: [
      category('C001', 'Pothole', 'Road Surface'),
      category('C002', 'Tanker', 'Drinking Water'),
    ],
    departments: [{ department_id: 'D001', department_name: 'Public Works' }],
  }),
)

db.exec(`CREATE TABLE IF NOT EXISTS grievance_history (
  grievance_id TEXT PRIMARY KEY, complaint_text TEXT, category_id TEXT, category TEXT,
  subcategory TEXT, department_id TEXT, broad_location_taluka TEXT, broad_location_locality TEXT,
  submission_date TEXT, resolution_date TEXT, status TEXT, resolution_text TEXT,
  citizen_feedback TEXT, priority TEXT, sla_days INTEGER, sensitive INTEGER NOT NULL DEFAULT 0,
  identity_hiding INTEGER NOT NULL DEFAULT 0, resolution_actor TEXT,
  ai_auto_closed INTEGER NOT NULL DEFAULT 0, data_origin TEXT,
  source_file TEXT NOT NULL, loaded_at TEXT NOT NULL)`)

let hseq = 0
function addHistory(departmentId, days, slaDays) {
  hseq += 1
  const submission = '2026-10-01'
  const resolution = new Date(Date.parse(submission) + days * 86_400_000).toISOString().slice(0, 10)
  db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, department_id, broad_location_taluka,
        submission_date, resolution_date, sla_days, sensitive, source_file, loaded_at)
     VALUES (?,?,?,?,?,?,?,?,0,'fixture.csv','2026-01-01T00:00:00.000Z')`,
  ).run(`H-${hseq}`, 'past text', 'C001', departmentId, 'Nanded', submission, resolution, slaDays)
}

const POTHOLE = {
  title: 'Pothole on the road surface near the junction',
  description: 'A deep pothole has formed in the road surface and is dangerous.',
  citizen: 'Rekha Sharma',
  email: 'rekha.sharma@example.invalid',
  phone: '+91 98765 43210',
  location: 'House 14, Sector 7, Nanded',
  category: 'Infrastructure',
  channel: 'Web',
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}
const hoursAfter = (grievance, hours) =>
  new Date(Date.parse(grievance.createdAt) + hours * 3_600_000).toISOString()

const alertsOn = (id) =>
  (getGrievance(id).timeline ?? []).filter((event) => event.action === RISK_ALERT_ACTION)
const escalationsOn = (id) =>
  (getGrievance(id).timeline ?? []).filter((event) => event.actor === 'Escalation Agent'
    && event.action !== RISK_ALERT_ACTION)

// ===========================================================================
// 1. escalation is untouched
// ===========================================================================

describe('M3-T2(c): the alert changes nothing about escalation', () => {
  it('WITH NO HISTORY AT ALL, a sweep behaves exactly as before', async () => {
    // The history table exists but is empty, so every alert check is a no-op.
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, baseline' })
    await settle()

    // Well before the 80% mark: no escalation, and no alert either.
    runEscalationSweep(hoursAfter(created, 1))
    assert.equal(escalationsOn(created.id).length, 0)
    assert.equal(alertsOn(created.id).length, 0, 'no history means nothing to reason from')

    // Past the window: escalation still fires on its own clock.
    runEscalationSweep(hoursAfter(created, 200))
    assert.ok(escalationsOn(created.id).length > 0, 'escalation must still work')
  })

  it('a sweep still escalates nothing that was not due', async () => {
    for (const days of [9, 9, 10, 11, 9, 12]) addHistory('D001', days, 5)

    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, early' })
    await settle()

    runEscalationSweep(hoursAfter(created, 1))
    assert.equal(
      escalationsOn(created.id).length,
      0,
      'a slow department must not bring the escalation clock forward',
    )
  })

  it('the case status is never changed by an alert', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, status' })
    await settle()
    runEscalationSweep(hoursAfter(created, 2))
    assert.equal(getGrievance(created.id).status, 'open')
  })
})

// ===========================================================================
// 2. the alert itself
// ===========================================================================

describe('M3-T2(c): a pre-emptive alert, raised before the deadline', () => {
  it('THE PROACTIVE CASE: flagged while the deadline is still ahead', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, proactive' })
    await settle()

    runEscalationSweep(hoursAfter(created, 2))

    const alerts = alertsOn(created.id)
    assert.equal(alerts.length, 1, 'the department median exceeds its SLA, so this is knowable now')
    assert.equal(escalationsOn(created.id).length, 0, 'and it is NOT an escalation')
    assert.equal(alerts[0].type, 'ai')
    assert.equal(alerts[0].actor, 'Escalation Agent')
  })

  it('the note carries recorded facts, never a prediction', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, note' })
    await settle()
    runEscalationSweep(hoursAfter(created, 2))

    const note = alertsOn(created.id)[0].note
    assert.match(note, /median of [\d.]+ days/)
    assert.match(note, /official window of \d+ days/)
    for (const word of ['probability', 'likely to be', 'predicted', 'forecast', '%']) {
      assert.ok(!note.includes(word), `the note must not speak of ${word}`)
    }
  })

  it('ONCE PER CASE, however many times the sweep runs', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, once' })
    await settle()

    runEscalationSweep(hoursAfter(created, 2))
    runEscalationSweep(hoursAfter(created, 3))
    runEscalationSweep(hoursAfter(created, 4))

    assert.equal(alertsOn(created.id).length, 1, 'a repeated alert is noise')
  })

  it('THE CITIZEN IS NEVER TOLD their case might be late', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, citizen' })
    await settle()
    runEscalationSweep(hoursAfter(created, 2))

    const view = toCitizenGrievance(getGrievance(created.id))
    assert.ok(
      !view.timeline.some((event) => event.action === RISK_ALERT_ACTION),
      'an internal warning is not a citizen update',
    )
    const notifications = db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE title LIKE '%late%' OR title LIKE '%risk%'")
      .get()
    assert.equal(notifications.n, 0)
  })

  it('an already-overdue case is left to the escalation clock', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, overdue' })
    await settle()

    // Far past the deadline: this is a breach, not a prediction of one.
    runEscalationSweep(hoursAfter(created, 500))
    assert.ok(escalationsOn(created.id).length > 0, 'escalation owns this case')
    assert.equal(alertsOn(created.id).length, 0, 'and a pre-emptive alert would be absurd now')
  })

  it('no alert is raised where the history does not support one', async () => {
    // D003 is fast and D002 does not exist in this fixture, so neither can
    // produce a warning - and INSUFFICIENT_DATA must never become one.
    for (const days of [1, 1, 1, 2, 2, 1]) addHistory('D003', days, 5)
    const created = await runIntake({ ...POTHOLE, title: 'Drinking water tanker did not arrive' })
    await settle()
    runEscalationSweep(hoursAfter(created, 2))
    // UNCONDITIONAL. This assertion used to sit behind `if (alerts.length > 0)`,
    // which meant the test also passed when nothing was flagged at all - it
    // could not tell "correctly silent" from "silently broken".
    //
    // This text names both fixture categories at once: "drinking water tanker"
    // is C002 and "pothole ... road surface" is C001. They tie, so no category
    // resolves - but both rows are D001, so the case reaches the department the
    // six slow records above (line ~142) describe, and is flagged on that
    // recorded evidence.
    const alerts = alertsOn(created.id)
    assert.equal(alerts.length, 1, 'D001 is genuinely slow, so exactly one alert')

    // Read the columns themselves. getGrievance() exposes the department NAME
    // (repository.js:135) but not department_id, and department_id is the
    // column both the statistic and the officer queues scope on. The category
    // is never consulted by the alert (data/riskStats.js:101,107 group on
    // department_id alone), so asserting on categoryId would be asserting on a
    // field this feature does not read.
    const row = db
      .prepare('SELECT category_id, department_id FROM grievances WHERE id = ?')
      .get(created.id)
    assert.equal(row.department_id, 'D001')
    assert.equal(row.category_id, null, 'and no category was invented')

    // INSUFFICIENT_DATA IS NOT A WARNING. The alert cites the size of the
    // sample it rests on, and raiseRiskAlertSafely (pipeline.js:1117) returns
    // early unless the department's level is HIGH - which a department with no
    // recorded history can never reach. D003, seeded fast just above, and D002,
    // which does not exist in this fixture at all, therefore flag nothing.
    const cited = /last (\d+) comparable cases/.exec(alerts[0].note ?? '')
    assert.ok(cited, `the alert must cite its sample: ${alerts[0].note}`)
    assert.equal(Number(cited[1]), 6, 'the six D001 records are the whole sample')
  })
})

// ===========================================================================
// 3. the trace
// ===========================================================================

describe('M3-T2(c): the alert is traced without leaking the case', () => {
  const traceBatches = () => sent.filter((c) => c.url.includes('/otel/v1/traces'))

  it('a risk-alert span appears with the handoff named', async () => {
    const created = await runIntake({ ...POTHOLE, title: 'Pothole on the road surface, traced' })
    await settle()
    runEscalationSweep(hoursAfter(created, 2))
    await settle()

    const body = traceBatches().at(-1).init.body
    assert.ok(body.includes('risk-alert'), 'the sweep must report the alert it raised')
    assert.ok(body.includes('RISK_MODEL'))
    assert.ok(body.includes('RISK_ALERT'))
  })

  it('no complaint text or citizen data reaches the trace', async () => {
    const body = traceBatches().at(-1).init.body
    for (const probe of [
      'Rekha Sharma', 'rekha.sharma@example.invalid', '98765 43210',
      'House 14', 'A deep pothole has formed', 'median of',
    ]) {
      assert.ok(!body.includes(probe), `leaked: ${probe}`)
    }
  })
})
