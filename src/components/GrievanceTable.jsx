import { ChevronRight } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PriorityBadge from './PriorityBadge'
import StatusBadge from './StatusBadge'
import { slaInfo } from '../utils/format'

export default function GrievanceTable({ rows, compact = false }) {
  const navigate = useNavigate()

  return (
    <div className="table-scroll">
      <table className="data-table">
        <thead>
          <tr>
            <th>Grievance</th>
            {!compact && <th>Category</th>}
            <th>Priority</th>
            <th>Status</th>
            {!compact && <th>Owner</th>}
            <th>SLA</th>
            <th aria-label="Open case" />
          </tr>
        </thead>
        <tbody>
          {rows.map((grievance) => {
            const sla =
              grievance.status === 'resolved'
                ? { text: 'Closed', tone: 'ok' }
                : slaInfo(grievance.dueAt)

            return (
              <tr
                key={grievance.id}
                tabIndex={0}
                onClick={() => navigate(`/grievances/${grievance.id}`)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') navigate(`/grievances/${grievance.id}`)
                }}
              >
                <td>
                  <div className="cell-title" title={grievance.title}>
                    {grievance.title}
                  </div>
                  <div className="cell-sub">
                    {grievance.id} · {grievance.citizen}
                  </div>
                </td>
                {!compact && <td className="cell-muted">{grievance.category}</td>}
                <td>
                  <PriorityBadge priority={grievance.priority} />
                </td>
                <td>
                  <StatusBadge status={grievance.status} />
                  {/*
                    Automatic escalation preserves the real status, so a case
                    can be escalated while still reading 'Open'. The badge is
                    additive and only appears when the status does not already
                    say 'Escalated', so legacy rows show one badge, not two.
                  */}
                  {grievance.escalated === true && grievance.status !== 'escalated' && (
                    <span className="badge badge-escalated" title="Escalated for priority review">
                      <span className="badge-dot" aria-hidden="true" />
                      Escalated
                    </span>
                  )}
                </td>
                {!compact && (
                  <td>
                    <div className="cell-owner">{grievance.assignedTo}</div>
                    <div className="cell-sub">{grievance.assignedAgent}</div>
                  </td>
                )}
                <td>
                  <span className={`sla sla-${sla.tone}`}>{sla.text}</span>
                </td>
                <td className="chevron-cell">
                  <ChevronRight size={15} className="row-chevron" aria-hidden="true" />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
