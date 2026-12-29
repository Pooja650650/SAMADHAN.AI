import assert from 'node:assert/strict'
import { after, beforeEach, describe, it } from 'node:test'
import nodemailer from 'nodemailer'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

const { openDatabase } = await createTemporaryDatabase({ label: 'email-notifications' })
await openDatabase()

const { config } = await import('../src/config.js')
const repository = await import('../src/repository.js')
const emailService = await import('../src/email/service.js')
const emailTriggers = await import('../src/email/triggers.js')
const templates = await import('../src/email/templates.js')
const lookupStore = await import('../src/data/lookupStore.js')

after(() => {
  emailService.resetTransporter()
  lookupStore.resetLookups()
})

beforeEach(() => {
  emailService.resetTransporter()
  lookupStore.resetLookups()
})

function createMockTransport() {
  const sent = []
  const transport = {
    async sendMail(mail) {
      sent.push(mail)
      return { messageId: `<mock-${sent.length}@samadhan.test>` }
    },
  }
  return { transport, sent }
}

describe('email config test isolation', () => {
  it('strips real SMTP credentials under node --test', () => {
    assert.equal(config.smtp.host, '')
    assert.equal(config.smtp.user, '')
    assert.equal(config.smtp.pass, '')
    assert.equal(config.smtp.from, '')
    assert.equal(emailService.isSmtpConfigured(), false)
  })
})

describe('email templates and remaining-time calculation', () => {
  it('computes real remaining and overdue durations from dueAt and returns null when missing', () => {
    const nowMs = Date.parse('2026-12-30T10:00:00.000Z')
    assert.equal(templates.formatRemainingTime(null, nowMs), null)
    assert.equal(templates.formatRemainingTime('', nowMs), null)
    assert.equal(templates.formatRemainingTime('not-a-date', nowMs), null)

    const future = templates.formatRemainingTime('2026-12-30T15:30:00.000Z', nowMs)
    assert.equal(future.overdue, false)
    assert.equal(future.label, '5 hours, 30 minutes remaining')

    const overdue = templates.formatRemainingTime('2026-12-29T08:00:00.000Z', nowMs)
    assert.equal(overdue.overdue, true)
    assert.equal(overdue.label, 'Overdue by 1 day, 2 hours')
  })

  it('escapes HTML in all dynamic fields across citizen templates', () => {
    const xss = '<script>alert("xss")</script>'
    const cases = [
      templates.citizenSubmittedEmail({
        grievanceId: 'GRV-2026-9001',
        title: xss,
        category: 'Water Supply',
        department: 'Water Board',
        priority: 'high',
        dueAt: '2026-12-31T10:00:00.000Z',
        submittedAt: '2026-12-30T10:00:00.000Z',
      }),
      templates.citizenAcceptedEmail({
        grievanceId: 'GRV-2026-9001',
        title: 'Broken pipe',
        department: 'Water Board',
        dueAt: '2026-12-31T10:00:00.000Z',
        note: xss,
      }),
      templates.citizenPendingEmail({
        grievanceId: 'GRV-2026-9001',
        title: 'Broken pipe',
        statusLabel: 'Open',
        department: 'Water Board',
        dueAt: null,
        note: 'Waiting for field inspection',
      }),
      templates.citizenResolvedEmail({
        grievanceId: 'GRV-2026-9001',
        title: 'Broken pipe',
        department: 'Water Board',
        resolutionNote: xss,
        resolvedAt: '2026-12-30T12:00:00.000Z',
      }),
      templates.citizenRejectedEmail({
        grievanceId: 'GRV-2026-9001',
        title: 'Broken pipe',
        department: 'Water Board',
        reason: xss,
      }),
    ]

    for (const email of cases) {
      assert.ok(email.subject.includes('GRV-2026-9001'))
      assert.ok(!email.html.includes('<script>'), 'raw script tag must be escaped')
      assert.ok(email.text.includes('GRV-2026-9001'))
    }

    assert.ok(cases[2].html.includes('Not yet assigned'))
  })

  it('builds officer templates without citizen PII fields', () => {
    const mail = templates.officerAssignedEmail({
      grievanceId: 'GRV-2026-9002',
      title: 'Streetlight out',
      category: 'Electricity',
      department: 'State Electricity Board',
      priority: 'high',
      dueAt: '2026-12-31T10:00:00.000Z',
      location: 'MG Road, Nanded',
    })
    assert.ok(mail.subject.includes('GRV-2026-9002'))
    assert.ok(mail.html.includes('MG Road, Nanded'))
    assert.ok(mail.html.includes('Privacy Notice'))
  })
})

describe('email delivery, deduplication, and safe failure handling', () => {
  it('skips safely when no SMTP transporter is configured', async () => {
    const result = await emailService.sendEmailOnce({
      eventKey: 'test:no-smtp:1',
      grievanceId: null,
      recipientEmail: 'citizen@example.com',
      recipientRole: 'citizen',
      eventType: 'submitted',
      subject: 'Hello',
      html: '<p>Hello</p>',
      text: 'Hello',
    })
    assert.deepEqual(result, { sent: false, skipped: true, reason: 'SMTP_NOT_CONFIGURED' })
  })

  it('delivers via real Nodemailer jsonTransport and deduplicates identical event keys', async () => {
    const jsonTransport = nodemailer.createTransport({ jsonTransport: true })
    emailService.setTransporter(jsonTransport)

    const payload = {
      eventKey: 'test:dedup:GRV-2026-1',
      grievanceId: 'GRV-2026-1',
      recipientEmail: 'citizen@example.com',
      recipientRole: 'citizen',
      eventType: 'submitted',
      subject: 'Complaint Submitted',
      html: '<p>Submitted</p>',
      text: 'Submitted',
    }

    const first = await emailService.sendEmailOnce(payload)
    const second = await emailService.sendEmailOnce(payload)

    assert.equal(first.sent, true)
    assert.ok(first.messageId)
    assert.deepEqual(second, { sent: false, duplicate: true })

    const log = emailService.getEmailNotificationLog('GRV-2026-1')
    assert.equal(log.length, 1)
    assert.equal(log[0].status, 'sent')
    assert.equal(log[0].recipient_email, 'citizen@example.com')
  })

  it('records failed status without throwing when SMTP delivery errors', async () => {
    emailService.setTransporter({
      async sendMail() {
        const err = new Error('Connection refused')
        err.code = 'ECONNREFUSED'
        throw err
      },
    })

    const result = await emailService.sendEmailOnce({
      eventKey: 'test:fail:GRV-2026-2',
      grievanceId: 'GRV-2026-2',
      recipientEmail: 'citizen@example.com',
      recipientRole: 'citizen',
      eventType: 'submitted',
      subject: 'Test Failure',
      html: '<p>Test</p>',
      text: 'Test',
    })

    assert.deepEqual(result, { sent: false, failed: true, errorCode: 'ECONNREFUSED' })
    const log = emailService.getEmailNotificationLog('GRV-2026-2')
    assert.equal(log.length, 1)
    assert.equal(log[0].status, 'failed')
    assert.equal(log[0].error_code, 'ECONNREFUSED')
  })
})

describe('end-to-end citizen & officer email triggers with privacy guards', () => {
  it('triggers all citizen events and officer privacy-safe assignment/SLA alerts', async () => {
    const { transport, sent } = createMockTransport()
    emailService.setTransporter(transport)

    const nowMs = Date.parse('2026-12-30T10:00:00.000Z')
    const citizenEmail = 'secret-citizen@example.com'
    const citizenName = 'Confidential Citizen Name'
    const citizenPhone = '9876543210'
    const citizenDescription = 'PRIVATE_NARRATIVE_SHOULD_NEVER_REACH_OFFICERS'

    // Set up official policy lookup mock: C-PUB non-sensitive, C-SENS sensitive
    lookupStore.setLookups({
      ready: true,
      getPolicyFlags(categoryId) {
        if (categoryId === 'C-PUB') return { sensitive: false, identityHiding: false }
        if (categoryId === 'C-SENS') return { sensitive: true, identityHiding: true }
        return null
      },
    })

    const officer = repository.createUser({
      id: 'USR-OFF-MAIL-1',
      name: 'Field Officer',
      email: 'officer-mail-1@dept.gov.in',
      phone: null,
      passwordHash: 'hash',
      role: 'officer',
      departmentId: 'D-MAIL-1',
      createdAt: '2026-12-28T10:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z',
    })
    assert.equal(officer.email, 'officer-mail-1@dept.gov.in')

    const grievanceId = 'GRV-2026-7701'
    repository.createGrievance({
      id: grievanceId,
      userId: null,
      title: 'Water pipeline leakage near school',
      description: citizenDescription,
      citizen: citizenName,
      email: citizenEmail,
      phone: citizenPhone,
      category: 'Water Supply',
      department: 'Water Board',
      location: 'Shivaji Nagar, Nanded',
      status: 'open',
      priority: 'high',
      channel: 'Citizen Portal',
      slaHours: 24,
      dueAt: '2026-12-30T14:00:00.000Z', // 4 hours remaining from nowMs
      aiSummary: 'Summary',
      aiConfidence: null,
      sentiment: 'neutral',
      tags: [],
      assignedAgent: 'Routing Agent',
      assignedTo: 'Field Officer',
      createdAt: '2026-12-29T14:00:00.000Z', // 20h ago (> 30 min acceptance threshold)
      updatedAt: '2026-12-29T14:00:00.000Z',
      categoryId: 'C-PUB',
      departmentId: 'D-MAIL-1',
      slaDays: 1,
      policyDecision: 'ALLOW',
      policyReason: 'Matched',
      timeline: [],
    })
    const grievance = repository.getGrievance(grievanceId)

    // 1. Citizen submitted
    await emailTriggers.emailCitizenSubmitted(grievance)
    // 2. Citizen accepted (in-progress)
    await emailTriggers.emailCitizenStatusChange(grievance, {
      status: 'in-progress',
      note: 'Team dispatched',
      at: '2026-12-30T10:05:00.000Z',
    })
    // 3. Citizen pending (reopened)
    await emailTriggers.emailCitizenStatusChange(grievance, {
      status: 'open',
      note: 'Need further work',
      at: '2026-12-30T10:10:00.000Z',
      reopened: true,
    })
    // 4. Citizen resolved
    await emailTriggers.emailCitizenResolved(grievance, {
      resolutionNote: 'Pipe repaired and tested.',
      resolvedAt: '2026-12-30T10:20:00.000Z',
    })
    // 5. Citizen rejected (proposal rejected with reason)
    await emailTriggers.emailCitizenRejected(grievance, {
      reason: 'Draft answer lacked repair date.',
      decidedAt: '2026-12-30T10:25:00.000Z',
    })

    // 6. Officer assigned (non-sensitive -> includes incident location, NEVER citizen PII)
    await emailTriggers.emailOfficersAssigned(grievance, { departmentId: 'D-MAIL-1' })

    // 7. Officer acceptance pending + deadline reminder (4 hours remaining from nowMs)
    await emailTriggers.emailOfficersDeadlineAlerts(grievance, { nowMs })
    // Duplicate sweep at same timestamp should send NOTHING new
    await emailTriggers.emailOfficersDeadlineAlerts(grievance, { nowMs })

    // 8. Officer SLA overdue alert (2 hours past dueAt)
    const overdueNowMs = Date.parse('2026-12-30T16:00:00.000Z')
    await emailTriggers.emailOfficersDeadlineAlerts(grievance, { nowMs: overdueNowMs })

    const citizenMails = sent.filter((m) => m.to === citizenEmail)
    const officerMails = sent.filter((m) => m.to === 'officer-mail-1@dept.gov.in')

    assert.equal(citizenMails.length, 5, 'expected all 5 citizen email types')
    assert.ok(citizenMails[0].subject.includes('Submitted'))
    assert.ok(citizenMails[1].subject.includes('Accepted'))
    assert.ok(citizenMails[2].subject.includes('Reopened'))
    assert.ok(citizenMails[3].subject.includes('Resolved'))
    assert.ok(citizenMails[4].subject.includes('Rejection'))
    assert.ok(citizenMails[4].text.includes('Draft answer lacked repair date.'))

    // Officer receives: assigned, acceptance_pending, deadline_reminder, sla_overdue (4 total; dedup stopped repeat)
    assert.equal(officerMails.length, 4, 'expected 4 deduplicated officer alerts')
    assert.ok(officerMails[0].subject.includes('Assigned'))
    assert.ok(officerMails[1].subject.includes('Acceptance Pending'))
    assert.ok(officerMails[2].subject.includes('4 hours remaining'))
    assert.ok(officerMails[3].subject.includes('OVERDUE'))
    assert.ok(officerMails[3].text.includes('Overdue by 2 hours'))

    // Strict privacy check across every officer email
    for (const mail of officerMails) {
      const combined = `${mail.subject}\n${mail.html}\n${mail.text}`
      assert.ok(!combined.includes(citizenName), 'citizen name leaked to officer email')
      assert.ok(!combined.includes(citizenEmail), 'citizen email leaked to officer email')
      assert.ok(!combined.includes(citizenPhone), 'citizen phone leaked to officer email')
      assert.ok(!combined.includes(citizenDescription), 'complaint description leaked to officer email')
      assert.ok(combined.includes('Shivaji Nagar, Nanded'), 'non-sensitive location should be shared')
    }

    // Sensitive case must OMIT incident location in officer emails
    const sensitiveId = 'GRV-2026-7702'
    repository.createGrievance({
      ...grievance,
      id: sensitiveId,
      location: 'Sensitive Safe House Street',
      categoryId: 'C-SENS',
      departmentId: 'D-MAIL-1',
      timeline: [],
    })
    const sensitiveGrievance = repository.getGrievance(sensitiveId)
    await emailTriggers.emailOfficersAssigned(sensitiveGrievance, { departmentId: 'D-MAIL-1' })

    const sensitiveMail = sent.at(-1)
    assert.ok(sensitiveMail.subject.includes(sensitiveId))
    assert.ok(!sensitiveMail.html.includes('Sensitive Safe House Street'))
    assert.ok(!sensitiveMail.text.includes('Sensitive Safe House Street'))
  })
})
