import { ArrowDownRight, ArrowUpRight } from 'lucide-react'

export default function StatCard({
  label,
  value,
  hint,
  trend,
  direction = 'up',
  trendTone = 'positive',
  icon: Icon,
  tone = 'blue',
}) {
  const TrendIcon = direction === 'down' ? ArrowDownRight : ArrowUpRight

  return (
    <article className={`stat-card tone-${tone}`}>
      <div className="stat-top">
        <span className="stat-icon" aria-hidden="true">
          <Icon size={19} />
        </span>
        {trend && (
          <span className={`stat-trend ${trendTone}`}>
            <TrendIcon size={12} aria-hidden="true" />
            {trend}
          </span>
        )}
      </div>
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </article>
  )
}
