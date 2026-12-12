import { STATUS_LABELS } from '../utils/constants'

const TONE_BY_STATUS = {
  open: 'badge-open',
  'in-progress': 'badge-in-progress',
  resolved: 'badge-resolved',
  escalated: 'badge-escalated',
}

export default function StatusBadge({ status }) {
  const label = STATUS_LABELS[status] ?? status
  const tone = TONE_BY_STATUS[status] ?? 'badge-open'

  return (
    <span className={`badge ${tone}`}>
      <span className="badge-dot" aria-hidden="true" />
      {label}
    </span>
  )
}
