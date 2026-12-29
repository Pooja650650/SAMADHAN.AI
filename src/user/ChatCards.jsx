import { Link } from 'react-router-dom'
import { ArrowRight, Building2, CalendarClock } from 'lucide-react'
import StatusBadge from '../components/StatusBadge'
import { dateText } from '../i18n/relative.js'
import { useLang } from '../i18n/useLang'
import { nextStepsFor } from './nextSteps.js'
import { displayStatus, labelFor } from './portalLogic.js'

// ---------------------------------------------------------------------------
// Cards shown inside the conversation. Each one is built ONLY from data the
// server returned: a complaint the citizen owns, or the server's own statement
// of what kind of answer it gave. Nothing here is typed in as an example, and
// no department, deadline or status is ever filled in from anywhere else.
// ---------------------------------------------------------------------------

/**
 * One of the citizen's own complaints, as the status lookup returned it.
 *
 * The department and the target date are the ones recorded on the complaint
 * (the same `dueAt` the ticket page shows). A resolved complaint has no target
 * to show, so none is shown.
 */
export function TicketCard({ ticket }) {
  const { language, t } = useLang()
  const status = displayStatus(ticket)

  return (
    <article className="chat-card-ticket" aria-label={ticket.id}>
      <div className="chat-card-ticket-head">
        <code>{ticket.id}</code>
        <StatusBadge status={status} label={t(`status.${status}`)} />
      </div>
      <h3>{ticket.title}</h3>
      {/* The status in a sentence, not only a label. */}
      <p className="chat-card-ticket-plain">{t(`statusPlain.${status}`)}</p>

      <dl className="chat-card-facts">
        {ticket.department && (
          <div>
            <dt>
              <Building2 size={16} aria-hidden="true" /> {t('chat.ticket.department')}
            </dt>
            <dd>{labelFor('dept', ticket.department, t)}</dd>
          </div>
        )}
        {status !== 'resolved' && ticket.dueAt && (
          <div>
            <dt>
              <CalendarClock size={16} aria-hidden="true" /> {t('chat.ticket.target')}
            </dt>
            <dd>{dateText(ticket.dueAt, language)}</dd>
          </div>
        )}
      </dl>

      <Link to={`/user/complaints/${ticket.id}`} className="btn btn-secondary btn-sm">
        {t('chat.ticket.details')} <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </article>
  )
}

/** Links to existing portal screens that follow from the kind of answer given. */
export function NextSteps({ reply }) {
  const { t } = useLang()
  const actions = nextStepsFor(reply)
  if (actions.length === 0) return null

  return (
    <div className="chat-next" role="group" aria-label={t('chat.next.title')}>
      <span className="chat-next-title">{t('chat.next.title')}</span>
      <div className="chat-next-actions">
        {actions.map((action) => (
          <Link key={action.id} to={action.to} className="btn btn-secondary btn-sm">
            {t(action.labelKey)} <ArrowRight size={16} aria-hidden="true" />
          </Link>
        ))}
      </div>
    </div>
  )
}
