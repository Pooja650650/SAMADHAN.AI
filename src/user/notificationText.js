// ---------------------------------------------------------------------------
// Notification and timeline text, in the citizen's language.
//
// THE SERVER WRITES THESE SENTENCES IN ENGLISH, and changing that is a backend
// change this screen does not make. What it CAN do is recognise the handful of
// templates the server actually uses (routes/my.js, routes/proposals.js,
// routes/grievances.js, agents/pipeline.js) and say the same thing in the
// citizen's language.
//
// IT FAILS OPEN, TO THE ORIGINAL TEXT. A sentence that matches no template is
// shown exactly as the server wrote it, so a reworded server message degrades
// to English rather than to a blank or a wrong translation. Free text written
// by an officer - a resolution note, an approved reply - is never translated
// or altered: it is appended unchanged after the translated sentence.
// ---------------------------------------------------------------------------

const TITLE_KEYS = Object.freeze({
  'complaint registered': 'notif.title.registered',
  'complaint resolved': 'notif.title.resolved',
  'complaint escalated': 'notif.title.escalated',
  'complaint reopened': 'notif.title.reopened',
  'complaint open': 'notif.title.open',
  'complaint in progress': 'notif.title.in-progress',
  'complaint being re-checked': 'notif.title.returned',
})

const STATUS_NAMES = Object.freeze({
  Open: 'open',
  'In progress': 'in-progress',
  Resolved: 'resolved',
  Escalated: 'escalated',
})

/** The notification title in the citizen's language, or the server's own. */
export function notificationTitle(title, t) {
  const key = TITLE_KEYS[String(title ?? '').trim().toLowerCase()]
  return key ? t(key) : String(title ?? '')
}

/** The notification message in the citizen's language, or the server's own. */
export function notificationMessage(message, t) {
  const text = String(message ?? '')

  let match = text.match(/^Your complaint (\S+) has been registered and routed to (.+)\.$/)
  if (match) return t('notif.msg.registered', { id: match[1], department: match[2] })

  match = text.match(/^Your complaint (\S+) has been reopened for review\.$/)
  if (match) return t('notif.msg.reopened', { id: match[1] })

  match = text.match(/^Your complaint (\S+) has been escalated for priority review\.$/)
  if (match) return t('notif.msg.escalated', { id: match[1] })

  match = text.match(/^Your complaint (\S+) has been resolved\.(?:\s+([\s\S]*))?$/)
  if (match) {
    const note = (match[2] ?? '').trim()
    return `${t('notif.msg.resolved', { id: match[1] })}${note ? ` ${note}` : ''}`
  }

  // A department handed the complaint back to the administrator. The sentence
  // is translated; the officer's own reason is free text and is appended
  // UNCHANGED, exactly as a resolution note is.
  match = text.match(
    /^Your complaint (\S+) is being re-checked by the administrator and remains open\. Reason given by the department:(?:\s+([\s\S]*))?$/,
  )
  if (match) {
    const reason = (match[2] ?? '').trim()
    return `${t('notif.msg.returned', { id: match[1] })}${reason ? ` ${reason}` : ''}`
  }

  match = text.match(/^Your complaint (\S+) is now (Open|In progress|Resolved|Escalated)\.(?:\s+([\s\S]*))?$/)
  if (match) {
    const status = t(`status.${STATUS_NAMES[match[2]]}`)
    const note = (match[3] ?? '').trim()
    return `${t('notif.msg.status', { id: match[1], status })}${note ? ` ${note}` : ''}`
  }

  return text
}

/** A public timeline event's headline in the citizen's language. */
export function timelineAction(action, t) {
  const text = String(action ?? '')

  if (text === 'Grievance submitted') return t('timeline.submitted')
  if (text === 'Case reopened by citizen') return t('timeline.reopened')

  const match = text.match(/^Status changed to (Open|In progress|Resolved|Escalated)$/)
  if (match) return t('timeline.statusChanged', { status: t(`status.${STATUS_NAMES[match[1]]}`) })

  return text
}
