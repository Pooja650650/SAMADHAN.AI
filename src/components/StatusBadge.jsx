import { STATUS_LABELS } from '../utils/constants'

const TONE_BY_STATUS = {
  open: 'badge-open',
  accepted: 'badge-in-progress',
  'in-progress': 'badge-in-progress',
  resolved: 'badge-resolved',
  rejected: 'badge-danger',
  escalated: 'badge-escalated',
}

// `label` is optional and exists for the citizen portal, which shows the status
// in the citizen's own language and in plain words. The admin and officer
// screens pass nothing and keep the English labels they always had.
export default function StatusBadge({ status, label }) {
  const text = label ?? STATUS_LABELS[status] ?? status
  const tone = TONE_BY_STATUS[status] ?? 'badge-open'

  return (
    <span className={`badge ${tone}`}>
      <span className="badge-dot" aria-hidden="true" />
      {text}
    </span>
  )
}
