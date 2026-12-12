import { Flag } from 'lucide-react'
import { PRIORITY_LABELS } from '../utils/constants'

export default function PriorityBadge({ priority }) {
  return (
    <span className={`priority priority-${priority}`}>
      <Flag size={10} aria-hidden="true" />
      {PRIORITY_LABELS[priority] ?? priority}
    </span>
  )
}
